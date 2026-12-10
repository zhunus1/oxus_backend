import { Injectable, Logger, OnModuleInit } from "@nestjs/common";
import { Cron } from "@nestjs/schedule";
import { randomUUID } from "node:crypto";
import { Prisma } from "generated/prisma/client";
import { PrismaService } from "src/database/prisma.service";
import { loadStaffCalendar } from "src/common/calendar/staff-calendar.repository";
import { CALENDAR_DAY_MS, staffDay, workDate } from "src/common/calendar/work-calendar";
import { leadTransaction } from "../domain/lead-transaction";
import { activeSalesManager, PAYMENT_CONTROL_TASK_PREFIX, salesSlaDirector } from "../domain/lead.constants";
import { LEAD_PAYMENT_OVERDUE } from "../domain/notification-payload";
import { loadPaymentControl, nextPaymentTask } from "../domain/sales-payment-control";
import { BackgroundRecovery } from "../infrastructure/background-recovery";
import { LeadNotificationService } from "./lead-notification.service";

@Injectable()
export class SalesPaymentControlService implements OnModuleInit {
  private readonly logger = new Logger(SalesPaymentControlService.name);
  private readonly recovery = new BackgroundRecovery(
    () => this.reconcile(),
    () => this.logger.error("Sales payment control reconciliation will retry"),
  );

  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: LeadNotificationService,
  ) {}

  onModuleInit() {
    this.recovery.trigger();
  }

  @Cron("0 * * * * *", { waitForCompletion: true })
  recover() {
    return this.recovery.run();
  }

  async reconcile(now = new Date()) {
    let afterId = 0;
    let changed = false;
    while (true) {
      const leads = await this.prisma.$queryRaw<{ id: number }[]>`
        SELECT l.id
        FROM "Lead" l LEFT JOIN "Contract" c ON c.id = l."contractId"
        WHERE l.id > ${afterId} AND (
          EXISTS (
            SELECT 1 FROM "LeadTask" t WHERE t."leadId" = l.id AND t."automationKey" LIKE 'PAYMENT!_CONTROL:%' ESCAPE '!'
              AND t."completedAt" IS NULL AND t."cancelledAt" IS NULL
          )
          OR (l."deletedAt" IS NULL AND l."assignedSalesManagerId" IS NOT NULL
            AND l.status <> 'REJECTED' AND l."salesStage" IS DISTINCT FROM 'CLOSED_LOST' AND (
              (c.id IS NULL AND (l.status = 'CONVERTED' OR (l."salesStage" = 'PREPAYMENT_RECEIVED' AND NOT EXISTS (
                SELECT 1 FROM "LeadPaymentReceipt" r WHERE r."leadId" = l.id AND r."confirmedAt" <= ${now} AND r."paidAt" <= ${now}
              ))))
              OR (c.id IS NOT NULL AND (
                (c.status <> 'PAID' AND (c."paidAt" IS NOT NULL OR c."supportStartedAt" IS NOT NULL OR c."manualConfirmedAt" IS NOT NULL
                  OR l."salesStage" = 'PREPAYMENT_RECEIVED' OR l.status = 'CONVERTED'
                  OR EXISTS (SELECT 1 FROM "ContractInstallment" i WHERE i."contractId" = c.id AND i."paidAt" IS NOT NULL)
                  OR EXISTS (SELECT 1 FROM "LeadPaymentReceipt" r WHERE r."leadId" = l.id AND r."confirmedAt" <= ${now})))
                OR (c.status = 'PAID' AND c.price::numeric >
                    COALESCE((SELECT SUM(r.amount) FROM "LeadPaymentReceipt" r WHERE r."leadId" = l.id AND r.currency = c.currency
                      AND r."confirmedById" IS NOT NULL AND r."confirmedAt" <= ${now} AND r."paidAt" <= ${now}), 0)
                    + COALESCE((SELECT SUM(i.amount) FROM "ContractInstallment" i WHERE i."contractId" = c.id AND i.amount > 0
                      AND i."confirmedByUserId" IS NOT NULL AND i."confirmedAt" <= ${now} AND i."paidAt" <= ${now}), 0)
                    - COALESCE((SELECT SUM(r.amount) FROM "LeadPaymentRefund" r WHERE r."leadId" = l.id AND r.currency = c.currency
                      AND r."confirmedById" IS NOT NULL AND r."confirmedAt" <= ${now} AND r."refundedAt" <= ${now}), 0))
              ))
            )
          )
        ) ORDER BY l.id LIMIT 100
      `;
      for (const { id } of leads) {
        try {
          const result = await leadTransaction(this.prisma, tx => this.reconcileLead(tx, id, now));
          changed ||= result;
        } catch {
          this.logger.warn(`Could not reconcile Sales payment control for deal ${id}; recovery will retry`);
        }
      }
      if (leads.length < 100) break;
      afterId = leads[leads.length - 1].id;
    }
    if (changed) await this.notifications.schedule();
  }

  private async reconcileLead(tx: Prisma.TransactionClient, leadId: number, now: Date) {
    const [control, current] = await Promise.all([
      loadPaymentControl(tx, leadId, now),
      tx.leadTask.findFirst({
        where: { leadId, automationKey: { startsWith: PAYMENT_CONTROL_TASK_PREFIX }, completedAt: null, cancelledAt: null },
      }),
    ]);
    let changed = false;
    const requested = nextPaymentTask(control);
    const managerId = control?.lead.assignedSalesManagerId;
    const owner = requested && managerId ? await tx.user.findFirst({ where: { ...activeSalesManager, id: managerId }, select: { id: true } }) : null;
    const next = owner ? requested : null;
    const installmentId = current?.automationKey?.split(":")[1];
    let task = current;
    if (current && (!next || next.installmentId !== installmentId || +next.overdueFrom !== +current.dueAt)) {
      const covered = control?.financial?.schedule.find(item => item.installmentId === installmentId)?.amount === "0";
      await tx.leadTask.update({ where: { id: current.id }, data: covered ? { completedAt: now } : { cancelledAt: now } });
      task = null;
      changed = true;
    }
    if (!next || !owner) return changed;

    if (!task) {
      task = await tx.leadTask.create({
        data: {
          leadId,
          assigneeId: owner.id,
          automationKey: `${PAYMENT_CONTROL_TASK_PREFIX}${next.installmentId}:${randomUUID()}`,
          title: "Проверить оплату по графику",
          dueAt: next.overdueFrom,
          createdAt: now,
        },
      });
      changed = true;
    } else if (task.assigneeId !== owner.id) {
      task = await tx.leadTask.update({ where: { id: task.id }, data: { assigneeId: owner.id } });
      changed = true;
    }

    if (!next.overdue) return changed;
    const directors = await tx.user.findMany({ where: salesSlaDirector, select: { id: true } });
    if (!directors.length) return changed;
    // A historic or newly reopened balance is reported when it comes back into control.
    const reportFrom = new Date(Math.max(+task.createdAt, +next.overdueFrom));
    const calendar = await loadStaffCalendar(tx, owner.id, "SALES_MANAGER", { gte: workDate(reportFrom) });
    let scheduledFor: Date | null = null;
    const firstDay = +workDate(reportFrom);
    const lastOverride = Math.max(firstDay, ...calendar.individual.keys(), ...calendar.company.keys());
    for (let day = new Date(firstDay); +day <= lastOverride + 7 * CALENDAR_DAY_MS; day = new Date(+day + CALENDAR_DAY_MS)) {
      const window = staffDay(calendar, day).windows.find(candidate => candidate.endTime > reportFrom);
      if (window) {
        scheduledFor = window.startTime > reportFrom ? window.startTime : reportFrom;
        break;
      }
    }
    if (!scheduledFor) return changed;
    const notifications = await tx.notificationLog.createMany({
      data: directors.map(({ id }) => ({
        leadId,
        taskId: task.id,
        userId: id,
        channel: "IN_APP",
        type: LEAD_PAYMENT_OVERDUE,
        status: "PENDING",
        content: "",
        scheduledFor,
        deliveryKey: `${LEAD_PAYMENT_OVERDUE}:${task.id}:${id}`,
        metadata: { params: { leadId, taskId: task.id, dueDate: next.dueDate } },
      })),
      skipDuplicates: true,
    });
    return changed || notifications.count > 0;
  }
}
