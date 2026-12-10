import { Processor, WorkerHost } from "@nestjs/bullmq";
import { Job } from "bullmq";
import { PrismaService } from "src/database/prisma.service";
import { validateWazzupNotification } from "src/modules/wazzup/wazzup-contact";
import { LeadRealtimeGateway } from "../realtime/lead-realtime.gateway";
import { CONSULTATION_CONFIRMATION_REMINDER } from "../domain/consultation-tasks";
import { PAUSE_RETURN_NOTIFICATION, PAUSE_RETURN_PREFIX } from "../domain/deal-pause";
import { leadTransaction } from "../domain/lead-transaction";
import { CONTACT_REMINDERS, isLeadContactRestricted } from "../domain/sales-contact-restriction";
import { LEAD_PAYMENT_OVERDUE, LEAD_RESPONSIBLE_ASSIGNED, LEAD_TASK_ASSIGNED, LEAD_TASK_OVERDUE, LEAD_TASK_REMINDER, LEAD_WAZZUP_INBOUND } from "../domain/notification-payload";
import { validatePaymentEscalation, validateTaskAlert } from "../domain/task-sla-notification";

@Processor("lead-notifications")
export class LeadNotificationProcessor extends WorkerHost {
  constructor(
    private readonly prisma: PrismaService,
    private readonly realtime: LeadRealtimeGateway,
  ) {
    super();
  }

  async process(job: Job<{ notificationId: number }>) {
    const now = new Date();
    const delivery = await leadTransaction(this.prisma, async tx => {
      const where = { id: job.data.notificationId, channel: "IN_APP", status: "PENDING", scheduledFor: { lte: now } };
      const pending = await tx.notificationLog.findFirst({ where });
      if (!pending) return null;
      if (pending.type === LEAD_WAZZUP_INBOUND) {
        const target = await validateWazzupNotification(tx, pending);
        const fields = target ? { status: "SENT", sentAt: now, leadId: target.leadId } : { status: "CANCELLED" };
        const result = await tx.notificationLog.updateMany({ where, data: fields });
        return target && result.count === 1 ? { notification: { ...pending, ...fields }, escalations: [] } : null;
      }
      if (pending.type === LEAD_TASK_ASSIGNED || pending.type === LEAD_TASK_OVERDUE || pending.type === LEAD_TASK_REMINDER) {
        const { deliver, escalations } = await validateTaskAlert(tx, pending, now);
        const result = await tx.notificationLog.updateMany({ where, data: deliver ? { status: "SENT", sentAt: now } : { status: "CANCELLED" } });
        return { notification: result.count === 1 && deliver ? { ...pending, status: "SENT", sentAt: now } : null, escalations };
      }
      if (pending.type === LEAD_PAYMENT_OVERDUE && !(await validatePaymentEscalation(tx, pending, now))) {
        await tx.notificationLog.updateMany({ where, data: { status: "CANCELLED" } });
        return null;
      }
      if (
        pending.type === LEAD_RESPONSIBLE_ASSIGNED &&
        pending.leadId &&
        !(await tx.lead.findFirst({
          where: { id: pending.leadId, assignedSalesManagerId: pending.userId, deletedAt: null, status: { not: "REJECTED" } },
          select: { id: true },
        }))
      ) {
        await tx.notificationLog.updateMany({ where, data: { status: "CANCELLED" } });
        return null;
      }
      if (pending.leadId && CONTACT_REMINDERS.some(type => type === pending.type) && (await isLeadContactRestricted(tx, pending.leadId))) {
        await tx.notificationLog.updateMany({ where, data: { status: "CANCELLED" } });
        return null;
      }
      if (pending.type === "LEAD_CALLBACK_REMINDER") {
        const metadata = pending.metadata as { callbackId?: number } | null;
        const callbackId = metadata?.callbackId;
        if (
          callbackId &&
          pending.leadId &&
          !(await tx.leadCallback.findFirst({
            where: {
              id: callbackId,
              leadId: pending.leadId,
              status: "SCHEDULED",
              salesManagerId: pending.userId,
              scheduledFor: pending.scheduledFor,
              lead: { assignedSalesManagerId: pending.userId, deletedAt: null, activePauseId: null },
            },
            select: { id: true },
          }))
        ) {
          await tx.notificationLog.updateMany({ where, data: { status: "CANCELLED" } });
          return null;
        }
      }
      if (pending.type === PAUSE_RETURN_NOTIFICATION) {
        const metadata = pending.metadata as { pauseId?: string } | null;
        const pauseId = metadata?.pauseId;
        const current =
          pending.leadId &&
          pauseId &&
          (await tx.leadTask.findFirst({
            where: {
              leadId: pending.leadId,
              automationKey: PAUSE_RETURN_PREFIX + pauseId,
              assigneeId: pending.userId,
              cancelledAt: null,
              completedAt: null,
              lead: { deletedAt: null, activePauseId: pauseId, assignedSalesManagerId: pending.userId },
            },
            select: { id: true },
          }));
        if (!current) {
          await tx.notificationLog.updateMany({ where, data: { status: "CANCELLED" } });
          return null;
        }
      }
      if (pending.type === CONSULTATION_CONFIRMATION_REMINDER) {
        const metadata = pending.metadata as { automationKey?: string; params?: { startTime?: string } } | null;
        const startsAt = new Date(metadata?.params?.startTime ?? "");
        const current =
          pending.leadId &&
          typeof metadata?.automationKey === "string" &&
          startsAt > now &&
          (await tx.leadTask.findFirst({
            where: {
              leadId: pending.leadId,
              automationKey: metadata.automationKey,
              assigneeId: pending.userId,
              cancelledAt: null,
              completedAt: null,
              lead: { deletedAt: null, assignedSalesManagerId: pending.userId },
              expertCall: { startTime: startsAt, status: { in: ["REQUESTED", "CONFIRMED"] } },
            },
            select: { id: true },
          }));
        if (!current) {
          await tx.notificationLog.updateMany({ where, data: { status: "CANCELLED" } });
          return null;
        }
      }
      const result = await tx.notificationLog.updateMany({ where, data: { status: "SENT", sentAt: now } });
      return result.count === 1 ? { notification: { ...pending, status: "SENT", sentAt: now }, escalations: [] } : null;
    });
    const notification = delivery?.notification ?? null;
    if (notification) this.realtime.emitNotification(notification.userId, notification);
    for (const escalation of delivery?.escalations ?? []) this.realtime.emitNotification(escalation.userId, escalation);
    return notification;
  }
}
