import { BadRequestException, ConflictException, Injectable, NotFoundException } from "@nestjs/common";
import { isDeepStrictEqual } from "node:util";
import type { Prisma } from "generated/prisma/client";
import { pageBounds, type PageQueryDto } from "src/common/dto/page-query.dto";
import { PrismaService } from "src/database/prisma.service";
import type { SaveConsultationBriefDto } from "../api/dto/sales/consultation-brief.dto";
import { consultationBriefDeadline, consultationBriefKey } from "../domain/consultation-tasks";
import { leadTransaction } from "../domain/lead-transaction";
import { recordBriefEscalation } from "../domain/task-sla-notification";
import { LeadRealtimeGateway } from "../realtime/lead-realtime.gateway";

const materialsSelect = {
  id: true,
  leadId: true,
  expertUserId: true,
  status: true,
  outcome: true,
  startTime: true,
  endTime: true,
  format: true,
  officeAddress: true,
  replacesCallId: true,
  plannedParticipants: true,
  actualParticipants: true,
  bookingDecisionParticipants: true,
  bookedByManagerId: true,
  isRepeat: true,
  repeatPurpose: true,
  completedAt: true,
  heldAt: true,
  questionnaire: true,
} satisfies Prisma.LeadExpertCallSelect;

const revisionSelect = {
  revision: true,
  requestId: true,
  submittedById: true,
  submittedAt: true,
  content: true,
} satisfies Prisma.LeadConsultationBriefSelect;

function heldConsultation<T extends { status: string; outcome: string | null; startTime: Date; completedAt: Date | null }>(call: T, now: Date): call is T & { completedAt: Date } {
  return call.status === "COMPLETED" && call.outcome === "FOLLOW_UP" && call.startTime <= now && call.completedAt !== null && call.completedAt <= now;
}

function briefState(call: { status: string; outcome: string | null; startTime: Date; completedAt: Date | null; heldAt: Date | null }, first?: Date) {
  const now = new Date();
  const held = heldConsultation(call, now);
  const endedAt = call.heldAt ?? call.completedAt;
  const briefDueAt = endedAt && (held || call.heldAt || first) ? consultationBriefDeadline(endedAt) : null;
  if (!held || !briefDueAt) return { briefDueAt, briefStatus: first ? "VOIDED" : "NOT_APPLICABLE" };
  if (first) return { briefDueAt, briefStatus: first > briefDueAt ? "SUBMITTED_LATE" : "SUBMITTED" };
  return { briefDueAt, briefStatus: now > briefDueAt ? "OVERDUE" : "PENDING" };
}

@Injectable()
export class ConsultationBriefService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly realtime: LeadRealtimeGateway,
  ) {}

  list(managerId: number, leadId: number, query: PageQueryDto) {
    const { page, limit, skip } = pageBounds(query);
    return this.prisma.$transaction(
      async tx => {
        const lead = await tx.lead.findFirst({ where: { id: leadId, assignedSalesManagerId: managerId, deletedAt: null }, select: { id: true } });
        if (!lead) throw new NotFoundException("Lead not found");
        const [calls, total] = await Promise.all([
          tx.leadExpertCall.findMany({
            where: { leadId },
            skip,
            take: limit,
            orderBy: [{ startTime: "desc" }, { id: "desc" }],
            select: {
              id: true,
              expertUserId: true,
              status: true,
              outcome: true,
              startTime: true,
              completedAt: true,
              heldAt: true,
              isRepeat: true,
              briefs: { where: { revision: 1 }, select: { submittedAt: true } },
            },
          }),
          tx.leadExpertCall.count({ where: { leadId } }),
        ]);
        return {
          data: calls.map(({ briefs, ...call }) => ({ ...call, ...briefState(call, briefs[0]?.submittedAt) })),
          meta: { page, limit, total, totalPages: Math.ceil(total / limit) },
        };
      },
      { isolationLevel: "RepeatableRead" },
    );
  }

  read(actorId: number, leadId: number, callId: number, actor: "EXPERT" | "MANAGER", query: PageQueryDto) {
    const { page, limit, skip } = pageBounds(query);
    return this.prisma.$transaction(
      async tx => {
        const call = await this.owned(tx, actorId, leadId, callId, actor, materialsSelect);
        const where = { callId };
        const [brief, first, history, total] = await Promise.all([
          tx.leadConsultationBrief.findFirst({ where, orderBy: { revision: "desc" }, select: revisionSelect }),
          tx.leadConsultationBrief.findUnique({ where: { callId_revision: { callId, revision: 1 } }, select: { submittedAt: true } }),
          tx.leadConsultationBrief.findMany({ where, orderBy: { revision: "desc" }, skip, take: limit, select: revisionSelect }),
          tx.leadConsultationBrief.count({ where }),
        ]);
        return { ...call, brief, ...briefState(call, first?.submittedAt), history, meta: { page, limit, total, totalPages: Math.ceil(total / limit) } };
      },
      { isolationLevel: "RepeatableRead" },
    );
  }

  async save(expertId: number, leadId: number, callId: number, dto: SaveConsultationBriefDto) {
    const { expectedRevision, requestId, ...payload } = dto;
    const { offer } = payload;
    const quoted = [offer.packageName, offer.scope, offer.price, offer.currency, offer.terms];
    const calculation = [offer.calculationOwner, offer.calculationDueAt];
    const hasQuote = quoted.every(value => value !== undefined);
    const hasCalculation = calculation.every(value => value !== undefined);
    if ((!hasQuote && !hasCalculation) || (!hasCalculation && calculation.some(value => value !== undefined)) || (offer.price !== undefined) !== (offer.currency !== undefined)) {
      throw new BadRequestException("Provide the quoted package, scope, price, currency and terms, or a calculation owner and deadline");
    }
    const id = requestId.toLowerCase();
    const content = JSON.parse(JSON.stringify(payload)) as Prisma.InputJsonObject;
    const result = await leadTransaction(this.prisma, async tx => {
      const call = await this.owned(tx, expertId, leadId, callId, "EXPERT", {
        id: true,
        scheduleVersion: true,
        status: true,
        outcome: true,
        startTime: true,
        completedAt: true,
        heldAt: true,
        lead: { select: { assignedSalesManagerId: true } },
      });
      if (!heldConsultation(call, new Date())) throw new ConflictException("Record the consultation as held before submitting a brief");
      const managerId = call.lead.assignedSalesManagerId;
      const prior = await tx.leadConsultationBrief.findUnique({ where: { callId_requestId: { callId, requestId: id } }, select: revisionSelect });
      if (prior) {
        if (prior.submittedById !== expertId || prior.revision !== expectedRevision + 1 || !isDeepStrictEqual(prior.content, content))
          throw new ConflictException("This request ID already records a different brief revision");
        return { brief: prior, managerId, changed: false, escalations: [] };
      }
      const latest = await tx.leadConsultationBrief.findFirst({ where: { callId }, orderBy: { revision: "desc" }, select: revisionSelect });
      if ((latest?.revision ?? 0) !== expectedRevision) throw new ConflictException("The brief has changed. Refresh before saving.");
      if (latest && isDeepStrictEqual(latest.content, content)) return { brief: latest, managerId, changed: false, escalations: [] };

      const submittedAt = new Date();
      const brief = await tx.leadConsultationBrief.create({
        data: { callId, revision: expectedRevision + 1, submittedById: expertId, requestId: id, submittedAt, content },
        select: revisionSelect,
      });
      const taskKey = consultationBriefKey(call);
      const escalationTask = !latest
        ? await tx.leadTask.findUnique({
            where: { leadId_automationKey: { leadId, automationKey: taskKey } },
            select: { id: true, dueAt: true },
          })
        : null;
      const endedAt = call.heldAt ?? call.completedAt;
      const dueAt = escalationTask?.dueAt ?? consultationBriefDeadline(endedAt);
      const escalations = !latest && dueAt < submittedAt ? await recordBriefEscalation(tx, { leadId, callId, taskId: escalationTask?.id ?? null, dueAt }, submittedAt) : [];
      await tx.leadTask.updateMany({
        where: { leadId, expertCallId: callId, automationKey: taskKey, completedAt: null, cancelledAt: null },
        data: { completedAt: submittedAt },
      });
      await tx.leadActivity.create({
        data: { leadId, actorUserId: expertId, type: "CONSULTATION_BRIEF_SAVED", metadata: { callId, revision: brief.revision } },
      });
      return { brief, managerId, changed: true, escalations };
    });

    if (result.changed) {
      if (result.managerId) this.realtime.emitLeadUpdated(result.managerId, { id: leadId });
      this.realtime.emitExpertLeadUpdated(expertId, leadId);
      for (const notice of result.escalations) this.realtime.emitNotification(notice.userId, notice);
    }
    return { brief: result.brief };
  }

  private async owned<Select extends Prisma.LeadExpertCallSelect>(
    tx: Prisma.TransactionClient,
    actorId: number,
    leadId: number,
    callId: number,
    actor: "EXPERT" | "MANAGER",
    select: Select,
  ) {
    const call = await tx.leadExpertCall.findFirst({
      where: {
        id: callId,
        leadId,
        ...(actor === "EXPERT" ? { expertUserId: actorId } : {}),
        lead: { deletedAt: null, ...(actor === "MANAGER" ? { assignedSalesManagerId: actorId } : {}) },
      },
      select,
    });
    if (!call) throw new NotFoundException("Consultation not found");
    return call;
  }
}
