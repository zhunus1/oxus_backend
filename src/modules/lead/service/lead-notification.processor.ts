import { Processor, WorkerHost } from "@nestjs/bullmq";
import { Job } from "bullmq";
import { PrismaService } from "src/database/prisma.service";
import { LeadRealtimeGateway } from "../realtime/lead-realtime.gateway";
import { CONSULTATION_CONFIRMATION_REMINDER } from "../domain/consultation-tasks";
import { leadTransaction } from "../domain/lead-transaction";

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
    const notification = await leadTransaction(this.prisma, async tx => {
      const where = { id: job.data.notificationId, channel: "IN_APP", status: "PENDING", scheduledFor: { lte: now } };
      const pending = await tx.notificationLog.findFirst({ where });
      if (!pending) return null;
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
      return result.count === 1 ? { ...pending, status: "SENT", sentAt: now } : null;
    });
    if (notification) this.realtime.emitNotification(notification.userId, notification);
    return notification;
  }
}
