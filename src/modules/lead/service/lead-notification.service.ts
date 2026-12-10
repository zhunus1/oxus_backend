import { BackgroundRecovery } from "../infrastructure/background-recovery";
import { Cron } from "@nestjs/schedule";
import { InjectQueue } from "@nestjs/bullmq";
import { Injectable, Logger, NotFoundException, OnModuleInit } from "@nestjs/common";
import { Queue } from "bullmq";
import type { NotificationLog } from "generated/prisma/client";
import { PrismaService } from "src/database/prisma.service";
import { NotificationQueryDto } from "../api/dto/sales/notification-query.dto";
import { isTaskSlaNotification, LEAD_BRIEF_OVERDUE, LEAD_PAYMENT_OVERDUE, notificationPayload } from "../domain/notification-payload";
import { salesSlaDirector, SALES_DIRECTOR_ROLE, SALES_MANAGER_ROLE } from "../domain/lead.constants";

const leadAccess = { select: { assignedSalesManagerId: true, assignedExpertUserId: true, deletedAt: true } };
type NotificationWithLead = NotificationLog & { lead: { assignedSalesManagerId: number | null; assignedExpertUserId: number | null; deletedAt: Date | null } | null };

/** Schedules persistent in-app reminders and restores due jobs after queue outages. */
@Injectable()
export class LeadNotificationService implements OnModuleInit {
  private readonly logger = new Logger(LeadNotificationService.name);
  private readonly recovery = new BackgroundRecovery(
    () => this.recoverPending(),
    () => this.logger.error("Reminder recovery failed; the next scheduled pass will retry"),
  );

  constructor(
    private readonly prisma: PrismaService,
    @InjectQueue("lead-notifications") private readonly queue: Queue,
  ) {}

  /** Starts recovery of due reminders when the module becomes available. */
  onModuleInit() {
    this.recovery.trigger();
  }

  /** Requeues due reminders from the database in bounded batches after queue outages. */
  @Cron("0 * * * * *", { waitForCompletion: true })
  recover(): Promise<void> {
    return this.recovery.run();
  }

  /** Dispatches due persisted reminders in bounded batches; queue reconnects never hold an HTTP request. */
  private async recoverPending() {
    const dueBy = new Date(Date.now() + 60_000);
    let afterId = 0;
    while (true) {
      const pending = await this.prisma.notificationLog.findMany({
        where: { channel: "IN_APP", status: "PENDING", scheduledFor: { lte: dueBy }, id: { gt: afterId } },
        select: { id: true, scheduledFor: true },
        orderBy: { id: "asc" },
        take: 100,
      });
      await Promise.all(pending.map(notification => this.enqueueReminder(notification)));
      if (pending.length < 100) return;
      afterId = pending[pending.length - 1].id;
    }
  }

  /** Wakes background delivery after the reminder transaction commits; the database supplies the current state. */
  async schedule(): Promise<void> {
    this.recovery.trigger();
  }

  /** Enqueues a persisted reminder, retrying retained failed jobs from older deployments. */
  private async enqueueReminder(notification: { id: number; scheduledFor: Date }) {
    try {
      const job = await this.queue.add(
        "deliver",
        { notificationId: notification.id },
        {
          jobId: `lead-notification-${notification.id}`,
          delay: Math.max(0, notification.scheduledFor.getTime() - Date.now()),
          attempts: 3,
          backoff: { type: "exponential", delay: 1000 },
          removeOnComplete: true,
          removeOnFail: true,
        },
      );
      // Older deployments retained failed jobs, so adding the same ID alone cannot revive them.
      if ((await job.getState()) === "failed") await job.retry();
    } catch {
      this.logger.warn(`Could not enqueue lead notification ${notification.id}; recovery will retry`);
    }
  }

  /** Returns the user notification history, optionally including pending reminders. */
  async list(userId: number, query: NotificationQueryDto, role: string | boolean = false) {
    const statuses = ["SENT", ...(query.includeScheduled ? ["PENDING"] : []), ...(query.includeCancelled ? ["CANCELLED"] : [])];
    const where = {
      userId,
      channel: "IN_APP",
      status: statuses.length === 1 ? "SENT" : { in: statuses },
      ...(query.unreadOnly ? { readAt: null } : {}),
    } as const;
    const [data, total] = await Promise.all([
      this.prisma.notificationLog.findMany({
        where,
        include: { lead: leadAccess },
        skip: (query.page - 1) * query.limit,
        take: query.limit,
        orderBy: [{ scheduledFor: "desc" }, { id: "desc" }],
      }),
      this.prisma.notificationLog.count({ where }),
    ]);
    const access = await this.historyAccess(userId, role, data);
    return {
      data: data.map(row => this.historyPayload(row, userId, role, access)),
      meta: { page: query.page, limit: query.limit, total, totalPages: Math.ceil(total / query.limit) },
    };
  }

  /** Counts delivered unread in-app notifications for this user. */
  unreadCount(userId: number) {
    return this.prisma.notificationLog.count({ where: { userId, channel: "IN_APP", status: "SENT", readAt: null } }).then(count => ({ count }));
  }

  /** Marks a delivered notification as read only for its recipient. */
  async markRead(userId: number, notificationId: number, role: string | boolean = false) {
    const result = await this.prisma.notificationLog.updateMany({
      where: { id: notificationId, userId, channel: "IN_APP", status: "SENT" },
      data: { readAt: new Date() },
    });
    if (result.count !== 1) throw new NotFoundException("Notification not found");
    const notification = await this.prisma.notificationLog.findUniqueOrThrow({ where: { id: notificationId }, include: { lead: leadAccess } });
    return this.historyPayload(notification, userId, role, await this.historyAccess(userId, role, [notification]));
  }

  private async historyAccess(userId: number, role: string | boolean, rows: NotificationWithLead[]) {
    const taskIds = role === "EXPERT" ? rows.flatMap(row => (row.taskId && isTaskSlaNotification(row.type) && row.lead?.assignedExpertUserId !== userId ? [row.taskId] : [])) : [];
    const [director, tasks] = await Promise.all([
      role === SALES_DIRECTOR_ROLE && rows.some(row => row.leadId !== null)
        ? this.prisma.user.findFirst({ where: { id: userId, ...salesSlaDirector }, select: { id: true } })
        : null,
      taskIds.length
        ? this.prisma.leadTask.findMany({
            where: { id: { in: taskIds }, assigneeId: userId, expertCall: { expertUserId: userId } },
            select: { id: true },
          })
        : [],
    ]);
    return { isDirector: !!director, taskIds: new Set(tasks.map(task => task.id)) };
  }

  private historyPayload({ lead, ...row }: NotificationWithLead, userId: number, role: string | boolean, access: { isDirector: boolean; taskIds: Set<number> }) {
    const visible = !!lead && !lead.deletedAt;
    const manager = visible && (role === true || role === SALES_MANAGER_ROLE) && lead.assignedSalesManagerId === userId;
    const expert = visible && role === "EXPERT" && lead.assignedExpertUserId === userId;
    const director = visible && access.isDirector;
    let includeDetails = row.leadId === null || role === false || manager || expert || director;
    if (isTaskSlaNotification(row.type)) {
      const previousConsultation = visible && role === "EXPERT" && row.taskId !== null && access.taskIds.has(row.taskId);
      includeDetails = row.type === LEAD_BRIEF_OVERDUE || row.type === LEAD_PAYMENT_OVERDUE ? director : manager || expert || previousConsultation;
    }
    return notificationPayload(row, includeDetails);
  }

  /** Marks all delivered unread notifications for the recipient in one update. */
  async markAllRead(userId: number) {
    const result = await this.prisma.notificationLog.updateMany({
      where: { userId, channel: "IN_APP", status: "SENT", readAt: null },
      data: { readAt: new Date() },
    });
    return { updated: result.count };
  }
}
