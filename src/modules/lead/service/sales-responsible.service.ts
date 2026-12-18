import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from "@nestjs/common";
import { Prisma } from "generated/prisma/client";
import type { PageQueryDto } from "src/common/dto/page-query.dto";
import { listActiveSalesManagers } from "../repository/active-sales-managers";
import { PrismaService } from "src/database/prisma.service";
import { WazzupAccessService } from "src/modules/wazzup/wazzup-access.service";
import { CONSULTATION_CONFIRMATION_REMINDER, SALES_CONSULTATION_TASK_KINDS } from "../domain/consultation-tasks";
import { PAUSE_NEXT_PREFIX, PAUSE_RETURN_NOTIFICATION, PAUSE_RETURN_PREFIX } from "../domain/deal-pause";
import { FIRST_CONTACT_TASK } from "../domain/first-contact-task";
import {
  PAYMENT_CONTROL_TASK_PREFIX,
  activeSalesManager,
  LEAD_ACTIVITY,
  LEAD_PERMISSION,
  SALES_DIRECTOR_ROLE,
  SALES_MANAGER_ROLE,
  SALES_HANDOFF_MATERIALS_TASK,
} from "../domain/lead.constants";
import { leadTransaction } from "../domain/lead-transaction";
import { LEAD_RESPONSIBLE_ASSIGNED } from "../domain/notification-payload";
import { CONTACT_FOLLOW_UP_PREFIX } from "../domain/sales-contact-restriction";
import { LeadRealtimeGateway } from "../realtime/lead-realtime.gateway";

const salesTaskScope = [
  { automationKey: null },
  { automationKey: FIRST_CONTACT_TASK },
  { automationKey: { startsWith: PAYMENT_CONTROL_TASK_PREFIX } },
  { automationKey: { startsWith: CONTACT_FOLLOW_UP_PREFIX } },
  { automationKey: { startsWith: SALES_HANDOFF_MATERIALS_TASK } },
  { automationKey: { startsWith: PAUSE_RETURN_PREFIX } },
  { automationKey: { startsWith: PAUSE_NEXT_PREFIX } },
  {
    AND: [{ automationKey: { startsWith: "CALL:" } }, { OR: SALES_CONSULTATION_TASK_KINDS.map(kind => ({ automationKey: { endsWith: `:${kind}` } })) }],
  },
] satisfies Prisma.LeadTaskWhereInput[];

@Injectable()
export class SalesResponsibleService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly realtime: LeadRealtimeGateway,
    private readonly wazzup: WazzupAccessService,
  ) {}

  managers(actorId: number, query: PageQueryDto) {
    return this.prisma.$transaction(
      async tx => {
        await this.requireReassignment(tx, actorId);
        return listActiveSalesManagers(tx, query);
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
  }

  private async requireReassignment(tx: Prisma.TransactionClient, actorId: number) {
    const actor = await tx.user.findFirst({
      where: {
        id: actorId,
        deletedAt: null,
        role: { code: { in: [SALES_MANAGER_ROLE, SALES_DIRECTOR_ROLE] }, deletedAt: null, permissions: { some: { code: LEAD_PERMISSION.REASSIGN, deletedAt: null } } },
      },
      select: { id: true },
    });
    if (!actor) throw new ForbiddenException("Sales deal reassignment permission required");
  }

  async change(actorId: number, leadId: number, dto: { expectedManagerId: number; managerId: number; requestId: string }) {
    const { expectedManagerId, managerId } = dto;
    const requestId = dto.requestId.toLowerCase();
    const result = await leadTransaction(this.prisma, async tx => {
      await this.requireReassignment(tx, actorId);

      const lead = await tx.lead.findFirst({
        where: { id: leadId, deletedAt: null },
        select: { assignedSalesManagerId: true, acceptedAt: true, phoneNumber: true },
      });
      if (!lead) throw new NotFoundException("Lead not found");
      const previousManagerId = lead.assignedSalesManagerId;
      const prior = await tx.leadActivity.findFirst({
        where: { leadId, actorUserId: actorId, type: LEAD_ACTIVITY.RESPONSIBLE_CHANGED, metadata: { path: ["requestId"], equals: requestId } },
        select: { metadata: true },
      });
      if (prior) {
        const recorded = prior.metadata as { previousManagerId: number; managerId: number };
        if (recorded.previousManagerId !== expectedManagerId || recorded.managerId !== managerId)
          throw new ConflictException("This request ID has already been used for a different reassignment");
        if (previousManagerId !== managerId) throw new ConflictException("This reassignment has been superseded. Refresh the deal.");
        return { revokedUsers: [recorded.previousManagerId], notification: null };
      }
      if (previousManagerId !== expectedManagerId) throw new ConflictException("Deal owner has changed. Refresh and retry.");
      if (previousManagerId === managerId) return null;
      const manager = await tx.user.findFirst({ where: { ...activeSalesManager, id: managerId }, select: { id: true } });
      if (!manager) throw new BadRequestException("Select an active Sales manager with access to owned deals and tasks");

      const now = new Date();
      await tx.lead.update({ where: { id: leadId }, data: { assignedSalesManagerId: managerId } });
      const { overdueTaskCount, ...transferred } = await this.transferOpenWork(tx, leadId, previousManagerId, managerId, now);
      const revokedUsers = lead.acceptedAt && lead.phoneNumber ? [previousManagerId] : [];
      await this.wazzup.invalidateUsers(tx, revokedUsers);
      const activity = await tx.leadActivity.create({
        data: { leadId, actorUserId: actorId, type: LEAD_ACTIVITY.RESPONSIBLE_CHANGED, metadata: { requestId, previousManagerId, managerId, ...transferred } },
        select: { id: true },
      });
      const notification = await tx.notificationLog.create({
        data: {
          leadId,
          userId: managerId,
          type: LEAD_RESPONSIBLE_ASSIGNED,
          channel: "IN_APP",
          status: "SENT",
          content: "",
          scheduledFor: now,
          sentAt: now,
          deliveryKey: `${LEAD_RESPONSIBLE_ASSIGNED}:${activity.id}`,
          metadata: { params: { leadId, transferredTaskCount: transferred.transferredTaskCount, overdueTaskCount } },
        },
      });
      return { revokedUsers, notification, transferred };
    });

    if (!result?.notification) {
      if (result) await this.wazzup.synchronizeUsers(result.revokedUsers);
      return { leadId, managerId, changed: false, transferredTaskCount: 0, transferredCallbackCount: 0, transferredConsultationCount: 0 };
    }
    this.realtime.emitLeadUpdated(expectedManagerId, { id: leadId });
    this.realtime.emitLeadUpdated(managerId, { id: leadId });
    this.realtime.emitNotification(managerId, result.notification);
    await this.wazzup.synchronizeUsers(result.revokedUsers);
    return { leadId, managerId, changed: true, ...result.transferred };
  }

  private async transferOpenWork(tx: Prisma.TransactionClient, leadId: number, previousManagerId: number, managerId: number, now: Date) {
    const tasks = await tx.leadTask.updateManyAndReturn({
      where: { leadId, assigneeId: previousManagerId, completedAt: null, cancelledAt: null, OR: salesTaskScope },
      data: { assigneeId: managerId },
      select: { automationKey: true, dueAt: true },
    });
    const callbacks = await tx.leadCallback.updateManyAndReturn({
      where: { leadId, salesManagerId: previousManagerId, status: "SCHEDULED" },
      data: { salesManagerId: managerId },
      select: { id: true },
    });
    const calls = await tx.leadExpertCall.updateManyAndReturn({
      where: { leadId, salesManagerId: previousManagerId, startTime: { gt: now }, status: { in: ["REQUESTED", "CONFIRMED"] } },
      data: { salesManagerId: managerId },
      select: { invitationId: true },
    });
    const invitationIds = calls.flatMap(call => (call.invitationId ? [call.invitationId] : []));
    if (invitationIds.length) {
      await tx.leadMeetingInvitation.updateMany({ where: { id: { in: invitationIds }, leadId, salesManagerId: previousManagerId }, data: { salesManagerId: managerId } });
    }

    // Delayed jobs contain the notification ID and read its recipient at delivery time.
    const transferredReminders: Prisma.NotificationLogWhereInput[] = [
      { type: CONSULTATION_CONFIRMATION_REMINDER, deliveryKey: { in: tasks.flatMap(task => (task.automationKey ? [`${task.automationKey}:REMINDER`] : [])) } },
      { type: PAUSE_RETURN_NOTIFICATION, deliveryKey: { in: tasks.flatMap(task => (task.automationKey?.startsWith(PAUSE_RETURN_PREFIX) ? [task.automationKey] : [])) } },
      ...callbacks.map(callback => ({ type: "LEAD_CALLBACK_REMINDER", metadata: { path: ["callbackId"], equals: callback.id } })),
    ];
    const pending = { leadId, userId: previousManagerId, channel: "IN_APP", status: "PENDING" };
    await tx.notificationLog.updateMany({
      where: { ...pending, OR: transferredReminders },
      data: { userId: managerId },
    });
    await tx.notificationLog.updateMany({
      where: { ...pending, type: { in: ["LEAD_CALLBACK_REMINDER", CONSULTATION_CONFIRMATION_REMINDER, PAUSE_RETURN_NOTIFICATION, LEAD_RESPONSIBLE_ASSIGNED] } },
      data: { status: "CANCELLED" },
    });
    return {
      transferredTaskCount: tasks.length,
      transferredCallbackCount: callbacks.length,
      transferredConsultationCount: calls.length,
      overdueTaskCount: tasks.filter(task => task.dueAt < now).length,
    };
  }
}
