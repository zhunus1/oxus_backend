import { salesActivityPayload } from "../domain/sales-comment";
import { BadRequestException, ConflictException, Injectable, NotFoundException } from "@nestjs/common";
import { isDeepStrictEqual } from "node:util";
import { LeadStatus, Prisma } from "generated/prisma/client";
import { PrismaService } from "src/database/prisma.service";
import { ExpertLeadFiltersDto, ExpertLeadQueryDto } from "../api/dto/sales/expert-lead-query.dto";
import { ExpertFollowUpDto, ExpertQuestionnaireDto } from "../api/dto/sales/sales-v2.dto";
import { leadTransaction } from "../domain/lead-transaction";
import { leadStatusUpdate } from "../domain/lead-status";
import { contractFilePublicSelect } from "../domain/lead-contract-file";
import { consultationOutcomeStage } from "../domain/sales-stage-transition";
import { completeConsultationWork, scheduleConsultationRebooking } from "../domain/consultation-tasks";
import { assertUnheldConsultation, closeUnheldConsultation, noShowDeadline } from "../domain/unheld-consultation";
import { isContactRestricted } from "../domain/sales-contact-restriction";
import { assertContractAccess } from "src/modules/contract/domain/contract-access";
import { salesLeadDetailInclude, salesLeadListInclude } from "../repository/sales-lead.repository";
import { LeadRealtimeGateway } from "../realtime/lead-realtime.gateway";

const tabStatuses: Record<ExpertLeadQueryDto["tab"], LeadStatus[]> = {
  NEW: ["CALL_SCHEDULED", "OFFICE_INVITED"],
  FOLLOW_UP: ["RECALL"],
  SIGNING: ["CONTRACT_PENDING"],
  SIGNED: ["CONVERTED"],
  CONTRACTS: ["CONTRACT_PENDING", "CONVERTED"],
  ARCHIVE: ["REJECTED", "NEW"],
};
const signedPendingLead = { status: "CONTRACT_PENDING", contract: { status: { in: ["SIGNED", "PAID"] } } } satisfies Prisma.LeadWhereInput;
/** Handles assigned Expert cards, consultation outcomes, and incremental questionnaire snapshots. */
@Injectable()
export class ExpertLeadService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly realtime: LeadRealtimeGateway,
  ) {}

  /** Paginates the expert assigned leads by workflow tab without exposing other experts cards. */
  async list(expertId: number, query: ExpertLeadQueryDto) {
    const tabFilter: Prisma.LeadWhereInput =
      query.tab === "SIGNED"
        ? { OR: [{ status: "CONVERTED" }, signedPendingLead] }
        : { status: { in: tabStatuses[query.tab] }, ...(query.tab === "SIGNING" ? { NOT: signedPendingLead } : {}) };
    const where = { ...this.filters(expertId, query), AND: [tabFilter] };
    const [data, total] = await Promise.all([
      this.prisma.lead.findMany({
        where,
        include: salesLeadListInclude,
        skip: (query.page - 1) * query.limit,
        take: query.limit,
        orderBy: [{ statusChangedAt: "desc" }, { id: "desc" }],
      }),
      this.prisma.lead.count({ where }),
    ]);
    return { data, meta: { page: query.page, limit: query.limit, total, totalPages: Math.ceil(total / query.limit) } };
  }

  private filters(expertId: number, query: ExpertLeadFiltersDto): Prisma.LeadWhereInput {
    const search = query.search?.trim();
    return {
      assignedExpertUserId: expertId,
      deletedAt: null,
      ...(query.source ? { originSource: { code: query.source } } : {}),
      ...(search
        ? {
            OR: [
              { displayName: { contains: search, mode: "insensitive" } },
              { phoneNumber: { contains: search.replace(/[^\d+]/g, "") || search } },
              { email: { contains: search, mode: "insensitive" } },
            ],
          }
        : {}),
    };
  }

  /** Aggregates assigned lead statuses into the Expert tab counters. */
  async summary(expertId: number, query: ExpertLeadFiltersDto = {}) {
    const where = this.filters(expertId, query);
    const { groups, awaitingHandoff } = await this.prisma.$transaction(
      async tx => {
        const groups = await tx.lead.groupBy({ by: ["status"], where, _count: { _all: true } });
        const awaitingHandoff = await tx.lead.count({ where: { ...where, AND: [signedPendingLead] } });
        return { groups, awaitingHandoff };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
    const counts = Object.fromEntries(
      Object.entries(tabStatuses).map(([tab, statuses]) => [tab, groups.filter(g => statuses.includes(g.status)).reduce((sum, g) => sum + g._count._all, 0)]),
    );
    counts.SIGNING -= awaitingHandoff;
    counts.SIGNED += awaitingHandoff;
    return counts;
  }

  /** Loads an assigned card with its questionnaire, consultation history, and contract summary. */
  async detail(expertId: number, leadId: number) {
    const lead = await this.prisma.lead.findFirst({
      where: { id: leadId, assignedExpertUserId: expertId, deletedAt: null },
      include: {
        ...salesLeadDetailInclude,
        contractDraft: { include: { reviewFile: { select: contractFilePublicSelect } } },
        expertCalls: { orderBy: [{ createdAt: "desc" }, { id: "desc" }], include: { expertUser: { select: { id: true, firstname: true, lastname: true } } } },
        activities: { orderBy: [{ pinnedAt: { sort: "desc", nulls: "last" } }, { createdAt: "desc" }, { id: "desc" }] },
        contract: {
          select: {
            id: true,
            status: true,
            studentId: true,
            subscriptionTier: true,
            price: true,
            currency: true,
            paymentType: true,
            installmentCount: true,
            manualConfirmedAt: true,
            supportStartedAt: true,
            supportApprovedByUserId: true,
            studentSignedAt: true,
            scanFileKey: true,
            partyDetails: true,
            installments: { orderBy: { number: "asc" } },
          },
        },
      },
    });
    if (!lead) throw new NotFoundException("Lead not found");
    if (lead.contractId) await assertContractAccess(this.prisma, lead.contractId, expertId);
    return { ...lead, activities: lead.activities.map(salesActivityPayload) };
  }

  /** Idempotently marks work on an assigned consultation lead; it does not claim a lead or confirm a meeting. */
  async start(expertId: number, leadId: number) {
    const result = await this.prisma.lead.updateMany({
      where: { id: leadId, assignedExpertUserId: expertId, deletedAt: null, expertStartedAt: null, status: { in: tabStatuses.NEW } },
      data: { expertStartedAt: new Date() },
    });
    if (result.count) this.realtime.emitExpertLeadUpdated(expertId, leadId);
    return this.detail(expertId, leadId);
  }

  /** Merges validated questionnaire fields atomically and clears answers hidden by disabled options. */
  async saveQuestionnaire(expertId: number, leadId: number, dto: ExpertQuestionnaireDto) {
    const lead = await leadTransaction(this.prisma, async tx => {
      const existing = await this.owned(tx, expertId, leadId);
      if (
        dto.birthDate &&
        (!/^\d{4}-\d{2}-\d{2}$/.test(dto.birthDate) || new Date(dto.birthDate).toISOString().slice(0, 10) !== dto.birthDate || new Date(dto.birthDate) >= new Date())
      )
        throw new BadRequestException("Birth date must be a past calendar date");
      if (dto.citizenshipCountryId && !(await tx.country.findUnique({ where: { id: dto.citizenshipCountryId }, select: { id: true } })))
        throw new BadRequestException("Unknown citizenship country");
      const previous = (existing.expertQuestionnaire ?? {}) as Prisma.JsonObject;
      const answers = { ...previous, ...JSON.parse(JSON.stringify(dto)), version: "expert-v2" };
      if (answers.nonEnglishStudy === false) answers.studyLanguages = [];
      if (answers.specialConditions === false) answers.specialConditionsComment = null;
      await tx.leadActivity.create({ data: { leadId, actorUserId: expertId, type: "EXPERT_QUESTIONNAIRE_SAVED" } });
      return tx.lead.update({ where: { id: leadId }, data: { expertQuestionnaire: answers } });
    });
    this.changed(lead);
    return lead;
  }

  /** Records the consultation outcome and returns the lead to Sales while retaining its expert. */
  async followUp(expertId: number, leadId: number, dto: ExpertFollowUpDto) {
    const result = await leadTransaction(this.prisma, async tx => {
      const lead = await this.owned(tx, expertId, leadId);
      const call = await tx.leadExpertCall.findFirst({
        where: { leadId, expertUserId: expertId, ...(dto.callId ? { id: dto.callId } : { status: { in: ["REQUESTED", "CONFIRMED"] } }) },
        orderBy: { createdAt: "desc" },
      });
      if (!call) throw new ConflictException("No active consultation");
      const nextActionAt = dto.nextActionAt ? new Date(dto.nextActionAt) : undefined;
      const comment = dto.comment?.trim() ?? null;
      const actualParticipants = dto.actualParticipants?.map(({ name, role }) => ({ name, role }));
      const declaredHeldAt = dto.heldAt ? new Date(dto.heldAt) : undefined;
      if (dto.callId && call.outcome === dto.reason) {
        const prior = await tx.leadActivity.findFirst({
          where: { leadId, actorUserId: expertId, type: "EXPERT_FOLLOW_UP", metadata: { path: ["callId"], equals: call.id } },
          select: { metadata: true },
        });
        const recorded = prior?.metadata as { comment: string | null; nextActionAt?: string | null; declaredHeldAt?: string | null } | undefined;
        if (
          recorded &&
          recorded.comment === comment &&
          (recorded.nextActionAt ?? null) === (nextActionAt?.toISOString() ?? null) &&
          (recorded.declaredHeldAt ?? null) === (declaredHeldAt?.toISOString() ?? null) &&
          isDeepStrictEqual(call.actualParticipants, actualParticipants ?? null)
        ) {
          return { lead, call, notification: null, changed: false };
        }
        throw new ConflictException("The consultation already has a different recorded outcome");
      }
      if (!["CALL_SCHEDULED", "OFFICE_INVITED"].includes(lead.status)) throw new ConflictException("Lead is not awaiting a consultation outcome");
      const managerId = lead.assignedSalesManagerId ?? call.salesManagerId;
      const completedAt = new Date();
      const heldAt = declaredHeldAt ?? completedAt;
      if (dto.reason !== "FOLLOW_UP" && (actualParticipants || declaredHeldAt)) throw new BadRequestException("Actual participants and end time require a held consultation");
      if (nextActionAt && (dto.reason === "NO_SHOW" || !(nextActionAt > (dto.reason === "FOLLOW_UP" ? heldAt : completedAt))))
        throw new BadRequestException("Provide the next action time after the consultation or reschedule");
      if (dto.reason === "FOLLOW_UP") {
        if (call.startTime > completedAt) throw new ConflictException("Consultation has not started yet");
        if (call.status !== "CONFIRMED") throw new ConflictException("Confirm the consultation before recording its outcome");
        if (call.plannedParticipants && (!actualParticipants?.length || !declaredHeldAt))
          throw new BadRequestException("Provide the actual consultation participants and end time");
        if (!(heldAt >= call.startTime && heldAt <= completedAt)) throw new BadRequestException("The actual end must be between the scheduled start and the current time");
        await tx.leadExpertCall.update({
          where: { id: call.id },
          data: {
            status: "COMPLETED",
            completedAt,
            heldAt,
            actualParticipants,
            outcome: dto.reason,
            responseComment: comment,
            questionnaire: lead.expertQuestionnaire ?? Prisma.JsonNull,
          },
        });
        if (call.meetingId) await tx.meeting.update({ where: { id: call.meetingId }, data: { status: "COMPLETED" } });
        await completeConsultationWork(tx, call, completedAt, managerId, nextActionAt, heldAt);
      } else {
        assertUnheldConsultation(call, dto.reason, completedAt);
        await closeUnheldConsultation(tx, call, dto.reason, comment, completedAt, lead.expertQuestionnaire ?? Prisma.JsonNull);
        const noShow = dto.reason === "NO_SHOW";
        await scheduleConsultationRebooking(tx, call, managerId, noShow ? noShowDeadline(call.startTime) : (nextActionAt ?? completedAt), noShow);
      }
      await tx.notificationLog.updateMany({ where: { leadId, type: "LEAD_EXPERT_CALL_REQUEST", status: "PENDING" }, data: { status: "CANCELLED" } });
      const updated = await tx.lead.update({
        where: { id: leadId },
        data: { ...leadStatusUpdate(lead.status, "RECALL"), callbackReason: "FOLLOW_UP", ...(await consultationOutcomeStage(tx, lead, expertId, dto.reason, call.id)) },
      });
      await tx.leadActivity.create({
        data: {
          leadId,
          actorUserId: expertId,
          type: "EXPERT_FOLLOW_UP",
          metadata: {
            callId: call.id,
            reason: dto.reason,
            comment,
            nextActionAt: nextActionAt?.toISOString() ?? null,
            declaredHeldAt: declaredHeldAt?.toISOString() ?? null,
            ...(dto.reason === "FOLLOW_UP" ? { heldAt: heldAt.toISOString(), actualParticipants: actualParticipants ?? null } : {}),
          },
        },
      });
      const notification =
        lead.activePauseId || (await isContactRestricted(tx, lead))
          ? null
          : await tx.notificationLog.create({
              data: {
                leadId,
                userId: managerId,
                channel: "IN_APP",
                type: "LEAD_FOLLOW_UP",
                status: "SENT",
                sentAt: new Date(),
                scheduledFor: new Date(),
                content: "",
                metadata: { leadId, reason: dto.reason, params: { leadName: lead.displayName ?? null, leadId, reason: dto.reason } },
              },
            });
      return { lead: updated, call, notification, changed: true };
    });
    if (result.changed) {
      this.changed(result.lead);
      this.realtime.emitExpertCallRemoved(expertId, result.call.id);
      if (result.notification) this.realtime.emitNotification(result.notification.userId, result.notification);
    }
    return result.lead;
  }

  /** Requires a live assigned lead that has neither entered contracting nor been rejected. */
  private async owned(tx: Prisma.TransactionClient, expertId: number, leadId: number) {
    const lead = await tx.lead.findFirst({ where: { id: leadId, assignedExpertUserId: expertId, deletedAt: null } });
    if (!lead) throw new NotFoundException("Lead not found");
    if (lead.contractId || ["CONTRACT_PENDING", "CONVERTED", "REJECTED"].includes(lead.status)) throw new ConflictException("Lead cannot be edited in its current state");
    return lead;
  }

  /** Notifies the assigned Sales manager and Expert after a lead transaction commits. */
  private changed(lead: { id: number; assignedSalesManagerId: number | null; assignedExpertUserId: number | null }) {
    if (lead.assignedSalesManagerId) this.realtime.emitLeadUpdated(lead.assignedSalesManagerId, lead);
    if (lead.assignedExpertUserId) this.realtime.emitExpertLeadUpdated(lead.assignedExpertUserId, lead.id);
  }
}
