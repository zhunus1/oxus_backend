import { BadRequestException, ConflictException, Injectable, NotFoundException } from "@nestjs/common";
import type { Prisma } from "generated/prisma/client";
import { PrismaService } from "src/database/prisma.service";
import type { RecordUnheldConsultationDto, ResumeSalesPauseDto, StartSalesPauseDto } from "../api/dto/sales/deal-actions.dto";
import { ordinaryOutreachTaskWhere, scheduleConsultationRebooking } from "../domain/consultation-tasks";
import { closePauseWork, PAUSE_NEXT_PREFIX, PAUSE_RETURN_NOTIFICATION, PAUSE_RETURN_PREFIX } from "../domain/deal-pause";
import { leadStatusUpdate } from "../domain/lead-status";
import { leadTransaction } from "../domain/lead-transaction";
import { assertContactAllowed } from "../domain/sales-contact-restriction";
import { consultationOutcomeStage } from "../domain/sales-stage-transition";
import { assertUnheldConsultation, closeUnheldConsultation, noShowDeadline } from "../domain/unheld-consultation";
import { LeadRealtimeGateway } from "../realtime/lead-realtime.gateway";
import { LeadNotificationService } from "./lead-notification.service";

@Injectable()
export class SalesDealActionsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly realtime: LeadRealtimeGateway,
    private readonly notifications: LeadNotificationService,
  ) {}

  async pauseStatus(actorId: number, leadId: number) {
    return this.prisma.$transaction(
      async tx => {
        const lead = await this.owned(tx, actorId, leadId);
        const pause = lead.activePauseId ? await tx.salesLeadPause.findUniqueOrThrow({ where: { id: lead.activePauseId } }) : null;
        return { pause, overdue: !!pause && pause.returnAt <= new Date() };
      },
      { isolationLevel: "RepeatableRead" },
    );
  }

  async pause(actorId: number, leadId: number, dto: StartSalesPauseDto) {
    const id = dto.requestId.toLowerCase();
    const returnAt = new Date(dto.returnAt);
    const cancelCallId = dto.cancelCallId ?? null;
    const result = await leadTransaction(this.prisma, async tx => {
      const lead = await this.owned(tx, actorId, leadId);
      const prior = await tx.salesLeadPause.findUnique({ where: { id } });
      if (prior) {
        if (prior.leadId !== leadId || prior.reason !== dto.reason || +prior.returnAt !== +returnAt || prior.cancelCallId !== cancelCallId)
          throw new ConflictException("This request ID already records a different pause");
        return { pause: prior, changed: false, cancelledCall: null };
      }
      if (lead.activePauseId) throw new ConflictException("This deal already has an active pause");
      if (lead.salesStage === "NO_ANSWER" || lead.status === "REJECTED") throw new ConflictException("A pause requires an active deal outside the no-answer cycle");
      const now = new Date();
      if (!(returnAt > now)) throw new BadRequestException("The agreed return time must be in the future");
      const pause = await tx.salesLeadPause.create({ data: { id, leadId, startedById: actorId, returnAt, reason: dto.reason, cancelCallId } });
      let cancelledCall: Awaited<ReturnType<typeof closeUnheldConsultation>> | null = null;
      if (cancelCallId !== null) {
        const call = await tx.leadExpertCall.findFirst({ where: { id: cancelCallId, leadId } });
        if (!call) throw new NotFoundException("Consultation not found");
        assertUnheldConsultation(call, "CANCELLED", now);
        cancelledCall = await closeUnheldConsultation(tx, call, "CANCELLED", dto.reason, now);
      }
      await tx.lead.update({
        where: { id: leadId },
        data: { activePauseId: id, ...(cancelledCall ? leadStatusUpdate(lead.status, "RECALL") : {}) },
      });
      await tx.leadTask.updateMany({
        where: { leadId, completedAt: null, cancelledAt: null, ...ordinaryOutreachTaskWhere },
        data: { cancelledAt: now },
      });
      await tx.leadCallback.updateMany({ where: { leadId, status: "SCHEDULED" }, data: { status: "CANCELLED", cancelledAt: now } });
      await tx.notificationLog.updateMany({ where: { leadId, type: "LEAD_CALLBACK_REMINDER", status: "PENDING" }, data: { status: "CANCELLED" } });
      await tx.leadTask.create({
        data: {
          leadId,
          assigneeId: actorId,
          automationKey: PAUSE_RETURN_PREFIX + id,
          title: "Проверить возврат к работе по сделке",
          dueAt: returnAt,
        },
      });
      await tx.notificationLog.create({
        data: {
          leadId,
          userId: actorId,
          type: PAUSE_RETURN_NOTIFICATION,
          channel: "IN_APP",
          status: "PENDING",
          content: "",
          scheduledFor: returnAt,
          deliveryKey: PAUSE_RETURN_PREFIX + id,
          metadata: { pauseId: id, params: { leadId } },
        },
      });
      await tx.leadActivity.create({
        data: {
          leadId,
          actorUserId: actorId,
          type: "LEAD_PAUSED",
          metadata: { pauseId: id, reason: dto.reason, salesStage: lead.salesStage, returnAt: returnAt.toISOString(), cancelCallId },
        },
      });
      return { pause, changed: true, cancelledCall };
    });
    if (result.changed) {
      this.realtime.emitLeadUpdated(actorId, { id: leadId });
      if (result.cancelledCall) {
        this.realtime.emitExpertCallRemoved(result.cancelledCall.expertUserId, result.cancelledCall.id);
        this.realtime.emitExpertLeadUpdated(result.cancelledCall.expertUserId, leadId);
      }
      await this.notifications.schedule();
    }
    return { pause: result.pause };
  }

  async resume(actorId: number, leadId: number, pauseId: string, dto: ResumeSalesPauseDto) {
    const requestId = dto.requestId.toLowerCase();
    const dueAt = new Date(dto.dueAt);
    const contactTask = dto.purpose !== "INTERNAL";
    const result = await leadTransaction(this.prisma, async tx => {
      const lead = await this.owned(tx, actorId, leadId);
      const pause = await tx.salesLeadPause.findFirst({ where: { id: pauseId, leadId } });
      if (!pause) throw new NotFoundException("Pause not found");
      const automationKey = PAUSE_NEXT_PREFIX + pause.id;
      if (pause.endedAt) {
        const task = await tx.leadTask.findUnique({ where: { leadId_automationKey: { leadId, automationKey } } });
        if (pause.resumeRequestId !== requestId || !task || task.title !== dto.title || +task.dueAt !== +dueAt || task.contactTask !== contactTask)
          throw new ConflictException("This pause has already ended");
        return { pause, task, changed: false };
      }
      if (lead.activePauseId !== pause.id) throw new ConflictException("This pause is no longer active");
      const now = new Date();
      if (!(dueAt > now)) throw new BadRequestException("The next action must have a future deadline");
      if (contactTask) await assertContactAllowed(tx, lead);
      const updated = await tx.salesLeadPause.update({ where: { id: pause.id }, data: { endedAt: now, endedById: actorId, resumeRequestId: requestId } });
      await tx.lead.update({ where: { id: leadId }, data: { activePauseId: null } });
      await closePauseWork(tx, leadId, pause.id, now, true);
      const task = await tx.leadTask.create({ data: { leadId, assigneeId: actorId, title: dto.title, dueAt, automationKey, contactTask } });
      await tx.leadActivity.create({ data: { leadId, actorUserId: actorId, type: "LEAD_RESUMED", metadata: { pauseId, taskId: task.id } } });
      return { pause: updated, task, changed: true };
    });
    if (result.changed) this.realtime.emitLeadUpdated(actorId, { id: leadId });
    return { pause: result.pause, nextAction: result.task };
  }

  async recordOutcome(actorId: number, leadId: number, callId: number, dto: RecordUnheldConsultationDto) {
    if (dto.outcome === "NO_SHOW" && dto.nextActionAt) throw new BadRequestException("A no-show uses the project's ten-minute deadline");
    const result = await leadTransaction(this.prisma, async tx => {
      const lead = await this.owned(tx, actorId, leadId);
      const call = await tx.leadExpertCall.findFirst({ where: { id: callId, leadId } });
      if (!call) throw new NotFoundException("Consultation not found");
      const prior = await tx.leadActivity.findFirst({
        where: { leadId, type: "LEAD_CONSULTATION_OUTCOME", metadata: { path: ["callId"], equals: callId } },
        select: { metadata: true },
      });
      const requestedAt = dto.nextActionAt ? new Date(dto.nextActionAt) : undefined;
      if (prior) {
        const decision = prior.metadata as { outcome: string; reason: string; nextActionAt: string | null };
        if (decision.outcome !== dto.outcome || decision.reason !== dto.reason || decision.nextActionAt !== (requestedAt?.toISOString() ?? null))
          throw new ConflictException("The consultation already has a different outcome");
        return { call, changed: false };
      }
      if (lead.contractId || ["CONTRACT_PENDING", "CONVERTED", "REJECTED"].includes(lead.status))
        throw new ConflictException("The deal cannot record a consultation outcome in its current state");
      const now = new Date();
      if (requestedAt && !(requestedAt > now)) throw new BadRequestException("The next action must have a future deadline");
      assertUnheldConsultation(call, dto.outcome, now);
      const updated = await closeUnheldConsultation(tx, call, dto.outcome, dto.reason, now);
      await tx.lead.update({
        where: { id: leadId },
        data: { ...leadStatusUpdate(lead.status, "RECALL"), callbackReason: "FOLLOW_UP", ...(await consultationOutcomeStage(tx, lead, actorId, dto.outcome, callId)) },
      });
      await scheduleConsultationRebooking(tx, call, actorId, dto.outcome === "NO_SHOW" ? noShowDeadline(call.startTime) : (requestedAt ?? now), dto.outcome === "NO_SHOW");
      await tx.leadActivity.create({
        data: {
          leadId,
          actorUserId: actorId,
          type: "LEAD_CONSULTATION_OUTCOME",
          metadata: { callId, outcome: dto.outcome, reason: dto.reason, nextActionAt: requestedAt?.toISOString() ?? null },
        },
      });
      return { call: updated, changed: true };
    });
    if (result.changed) {
      this.realtime.emitLeadUpdated(actorId, { id: leadId });
      this.realtime.emitExpertCallRemoved(result.call.expertUserId, callId);
      this.realtime.emitExpertLeadUpdated(result.call.expertUserId, leadId);
    }
    return result.call;
  }

  private async owned(tx: Prisma.TransactionClient, actorId: number, leadId: number) {
    const lead = await tx.lead.findFirst({ where: { id: leadId, assignedSalesManagerId: actorId, deletedAt: null } });
    if (!lead) throw new NotFoundException("Lead not found");
    return lead;
  }
}
