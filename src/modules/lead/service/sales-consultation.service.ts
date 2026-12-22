import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from "@nestjs/common";
import { Prisma, type Lead } from "generated/prisma/client";
import { pageBounds, type PageQueryDto } from "src/common/dto/page-query.dto";
import { PrismaService } from "src/database/prisma.service";
import { cancelConsultationWork, scheduleConsultationRebooking } from "../domain/consultation-tasks";
import { LEAD_ACTIVITY, LEAD_PERMISSION, SALES_DIRECTOR_ROLE } from "../domain/lead.constants";
import { leadTransaction } from "../domain/lead-transaction";
import { completedCalls, preConsultationStage, recordSalesStageChange, scheduledCalls } from "../domain/sales-stage-transition";
import { noShowDeadline } from "../domain/unheld-consultation";
import { LeadRealtimeGateway } from "../realtime/lead-realtime.gateway";

export const CONSULTATION_CORRECTION_OUTCOMES = ["NO_SHOW", "RESCHEDULED", "CANCELLED"] as const;
export type ConsultationCorrection = { outcome: (typeof CONSULTATION_CORRECTION_OUTCOMES)[number]; reason: string };

const correctionType = LEAD_ACTIVITY.CONSULTATION_OUTCOME_CORRECTED;
const callSelect = {
  id: true,
  expertUserId: true,
  format: true,
  startTime: true,
  endTime: true,
  status: true,
  outcome: true,
  completedAt: true,
  heldAt: true,
  plannedParticipants: true,
  actualParticipants: true,
  isRepeat: true,
  responseComment: true,
} satisfies Prisma.LeadExpertCallSelect;
const correctionSelect = { id: true, actorUserId: true, createdAt: true, metadata: true } satisfies Prisma.LeadActivitySelect;

@Injectable()
export class SalesConsultationService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly realtime: LeadRealtimeGateway,
  ) {}

  list(actorId: number, leadId: number, query: PageQueryDto) {
    const { page, limit, skip } = pageBounds(query);
    return this.prisma.$transaction(
      async tx => {
        await this.requireDirector(tx, actorId);
        const lead = await tx.lead.findFirst({ where: { id: leadId, deletedAt: null }, select: { id: true, salesStage: true } });
        if (!lead) throw new NotFoundException("Lead not found");
        const calls = await tx.leadExpertCall.findMany({ where: { leadId }, orderBy: [{ startTime: "desc" }, { id: "desc" }], skip, take: limit, select: callSelect });
        const total = await tx.leadExpertCall.count({ where: { leadId } });
        const corrections = calls.length
          ? await tx.leadActivity.findMany({
              where: { leadId, type: correctionType, OR: calls.map(call => ({ metadata: { path: ["callId"], equals: call.id } })) },
              select: correctionSelect,
            })
          : [];
        const byCall = new Map(corrections.map(correction => [(correction.metadata as Prisma.JsonObject).callId, correction]));
        return { ...lead, data: calls.map(call => ({ ...call, correction: byCall.get(call.id) ?? null })), meta: { page, limit, total, totalPages: Math.ceil(total / limit) } };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
  }

  async correct(actorId: number, leadId: number, callId: number, decision: ConsultationCorrection) {
    const reason = typeof decision.reason === "string" ? decision.reason.trim() : "";
    if (!CONSULTATION_CORRECTION_OUTCOMES.includes(decision.outcome) || !reason || reason.length > 2000)
      throw new BadRequestException("Select a correction outcome and provide its reason");

    const result = await leadTransaction(this.prisma, async tx => {
      await this.requireDirector(tx, actorId);
      const original = await tx.leadExpertCall.findFirst({
        where: { id: callId, leadId, lead: { deletedAt: null } },
        select: { ...callSelect, leadId: true, scheduleVersion: true, meetingId: true, lead: true, meeting: { select: { status: true } } },
      });
      if (!original) throw new NotFoundException("Consultation not found");
      const lead = original.lead;
      const prior = await tx.leadActivity.findFirst({
        where: { leadId, type: correctionType, metadata: { path: ["callId"], equals: callId } },
        select: correctionSelect,
      });
      if (prior) {
        if (original.outcome !== decision.outcome || (prior.metadata as Prisma.JsonObject).reason !== reason)
          throw new ConflictException("This consultation already has a different correction");
        const call = await tx.leadExpertCall.findUniqueOrThrow({ where: { id: callId }, select: callSelect });
        return { lead, call, correction: prior, changed: false };
      }

      const now = new Date();
      if (original.status !== "COMPLETED" || original.outcome !== "FOLLOW_UP" || !original.completedAt || original.startTime > now || original.completedAt > now)
        throw new ConflictException("Only consultations recorded as held can be corrected");
      const call = await tx.leadExpertCall.update({
        where: { id: callId },
        data: { outcome: decision.outcome, status: decision.outcome === "CANCELLED" ? "CANCELLED" : "COMPLETED", responseComment: reason },
        select: callSelect,
      });
      if (original.meetingId) await tx.meeting.update({ where: { id: original.meetingId }, data: { status: "CANCELLED" } });
      await cancelConsultationWork(tx, leadId, [callId], now);

      const { salesStage, needsRebooking, booking } = await this.stageAfterCorrection(tx, lead, now);
      if (salesStage && salesStage !== lead.salesStage) {
        await tx.lead.update({ where: { id: leadId }, data: { salesStage, consultationDate: booking?.startTime ?? null } });
        await recordSalesStageChange(
          tx,
          lead,
          actorId,
          salesStage,
          reason,
          booking
            ? { callId: booking.id, consultationDate: booking.startTime.toISOString(), correctedCallId: callId, outcome: decision.outcome }
            : { callId, outcome: decision.outcome },
        );
      }
      if (needsRebooking && lead.assignedSalesManagerId && !lead.contractId && !["CONTRACT_PENDING", "CONVERTED", "REJECTED"].includes(lead.status))
        await scheduleConsultationRebooking(
          tx,
          original,
          lead.assignedSalesManagerId,
          decision.outcome === "NO_SHOW" ? noShowDeadline(original.startTime) : now,
          decision.outcome === "NO_SHOW",
        );

      const correction = await tx.leadActivity.create({
        data: {
          leadId,
          type: correctionType,
          actorUserId: actorId,
          metadata: {
            callId,
            reason,
            from: {
              outcome: original.outcome,
              status: original.status,
              responseComment: original.responseComment,
              completedAt: original.completedAt.toISOString(),
              heldAt: original.heldAt?.toISOString() ?? null,
              meetingStatus: original.meeting?.status ?? null,
              salesStage: lead.salesStage,
            },
            to: { outcome: call.outcome, status: call.status, meetingStatus: original.meetingId ? "CANCELLED" : null, salesStage },
          },
        },
        select: correctionSelect,
      });
      return { lead: { ...lead, salesStage }, call, correction, changed: true };
    });

    const { lead, call, correction } = result;
    if (result.changed) {
      if (lead.assignedSalesManagerId) this.realtime.emitLeadUpdated(lead.assignedSalesManagerId, { id: leadId });
      this.realtime.emitExpertLeadUpdated(call.expertUserId, leadId);
      if (lead.assignedExpertUserId && lead.assignedExpertUserId !== call.expertUserId) this.realtime.emitExpertLeadUpdated(lead.assignedExpertUserId, leadId);
    }
    return { id: leadId, salesStage: lead.salesStage, call, correction };
  }

  private async stageAfterCorrection(tx: Prisma.TransactionClient, lead: Lead, now: Date) {
    const where = { leadId: lead.id };
    if (lead.salesStage !== "CONSULTATION_COMPLETED" || (await tx.leadExpertCall.findFirst({ where: { ...where, ...completedCalls(now) }, select: { id: true } }))) {
      return { salesStage: lead.salesStage, needsRebooking: false };
    }
    const booking = await tx.leadExpertCall.findFirst({ where: { ...where, ...scheduledCalls, startTime: { gt: now } }, select: { id: true, startTime: true } });
    if (booking) return { salesStage: "CONSULTATION_SCHEDULED" as const, needsRebooking: false, booking };
    return { salesStage: preConsultationStage(lead), needsRebooking: true };
  }

  private async requireDirector(tx: Prisma.TransactionClient, actorId: number) {
    const director = await tx.user.findFirst({
      where: {
        id: actorId,
        deletedAt: null,
        role: { code: SALES_DIRECTOR_ROLE, deletedAt: null, permissions: { some: { code: LEAD_PERMISSION.CORRECT_CONSULTATION, deletedAt: null } } },
      },
      select: { id: true },
    });
    if (!director) throw new ForbiddenException("Consultation correction permission required");
  }
}
