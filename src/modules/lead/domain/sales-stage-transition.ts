import { ConflictException } from "@nestjs/common";
import type { Lead, Prisma, SalesStage } from "generated/prisma/client";
import { LEAD_ACTIVITY } from "./lead.constants";
import { noAnswerCycle } from "./no-answer-cycle";
import { assertDealNotPaused } from "./deal-pause";
import { assertContactAllowed } from "./sales-contact-restriction";

const stageOrder: Record<SalesStage, number> = {
  UNPROCESSED: 0,
  ASSIGNED: 1,
  SCHOOL_BASE: 1,
  NO_ANSWER: 2,
  IN_PROGRESS: 3,
  CONSULTATION_SCHEDULED: 4,
  CONSULTATION_COMPLETED: 5,
  POTENTIAL_CLIENT: 6,
  PREPAYMENT_RECEIVED: 7,
  CLOSED_LOST: 8,
};

export const activeCalls = { status: { in: ["REQUESTED", "CONFIRMED"] } } satisfies Prisma.LeadExpertCallWhereInput;
export const scheduledCalls = { OR: [{ status: "CONFIRMED" }, { status: "REQUESTED", shortNotice: false }] } satisfies Prisma.LeadExpertCallWhereInput;

export function hasWorkingQualification(lead: Partial<Pick<Lead, "familyInterestConfirmed" | "inquiryRequest" | "qualification">>) {
  return lead.familyInterestConfirmed === true && !!lead.inquiryRequest?.trim() && (lead.qualification === "QUALIFIED" || lead.qualification === "NEEDS_CLARIFICATION");
}

export function preConsultationStage(lead: Lead): SalesStage {
  return hasWorkingQualification(lead) ? "IN_PROGRESS" : lead.inquiryType === "SCHOOL_BASE" ? "SCHOOL_BASE" : "ASSIGNED";
}

export function completedCalls(now: Date): Prisma.LeadExpertCallWhereInput {
  // Older bookings may have been closed by contract preparation with outcome CONTRACT.
  return { status: "COMPLETED", outcome: "FOLLOW_UP", startTime: { lte: now }, completedAt: { lte: now } };
}

export function bookingStage(lead: Pick<Lead, "salesStage">): SalesStage | undefined {
  if (lead.salesStage === null || stageOrder[lead.salesStage] < stageOrder.CONSULTATION_SCHEDULED) return "CONSULTATION_SCHEDULED";
}

export async function consultationOutcomeStage(
  tx: Prisma.TransactionClient,
  lead: Lead,
  actorId: number,
  outcome: "FOLLOW_UP" | "NO_SHOW" | "RESCHEDULED" | "DECLINED" | "CANCELLED",
  callId: number,
) {
  let target: SalesStage | undefined;
  if (outcome === "FOLLOW_UP") {
    if (lead.salesStage === null || stageOrder[lead.salesStage] < stageOrder.CONSULTATION_COMPLETED) target = "CONSULTATION_COMPLETED";
  } else if (lead.salesStage === "CONSULTATION_SCHEDULED") {
    const booking = await tx.leadActivity.findFirst({
      where: {
        leadId: lead.id,
        type: LEAD_ACTIVITY.SALES_STAGE_CHANGED,
        AND: [{ metadata: { path: ["to"], equals: "CONSULTATION_SCHEDULED" } }, { metadata: { path: ["evidence", "callId"], equals: callId } }],
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      select: { metadata: true },
    });
    const previous = (booking?.metadata as Prisma.JsonObject | undefined)?.from;
    if (await tx.leadExpertCall.findFirst({ where: { leadId: lead.id, ...completedCalls(new Date()) }, select: { id: true } })) {
      target = "CONSULTATION_COMPLETED";
    } else if (previous === "SCHOOL_BASE" || previous === "NO_ANSWER" || previous === "IN_PROGRESS" || previous === "POTENTIAL_CLIENT") {
      target = previous;
    } else {
      target = preConsultationStage(lead);
    }
  }
  if (target === undefined) return {};
  await recordSalesStageChange(tx, lead, actorId, target, outcome, { callId, outcome });
  return { salesStage: target };
}

async function nextStep(tx: Prisma.TransactionClient, lead: Lead, managerId: number, now: Date) {
  const task = await tx.leadTask.findFirst({
    where: { leadId: lead.id, assigneeId: managerId, completedAt: null, cancelledAt: null, dueAt: { gt: now } },
    orderBy: [{ dueAt: "asc" }, { id: "asc" }],
    select: { id: true },
  });
  if (task) return { nextTaskId: task.id };
  const callback = await tx.leadCallback.findFirst({
    where: { leadId: lead.id, salesManagerId: managerId, status: "SCHEDULED", scheduledFor: { gt: now } },
    orderBy: [{ scheduledFor: "asc" }, { id: "asc" }],
    select: { id: true },
  });
  if (!callback) throw new ConflictException("Schedule the next action before changing the stage");
  return { nextCallbackId: callback.id };
}

/** Validates the destination against facts already recorded on the deal. */
export async function salesStageEvidence(tx: Prisma.TransactionClient, lead: Lead, managerId: number, target: SalesStage, reason?: string): Promise<Prisma.InputJsonObject> {
  if (target === "UNPROCESSED" || target === "ASSIGNED") throw new ConflictException("Use the lead assignment workflow to move to this stage");
  if (target === "POTENTIAL_CLIENT") throw new ConflictException("The agreed paid offer must be recorded before moving to this stage");
  if (target === "PREPAYMENT_RECEIVED") throw new ConflictException("The payment confirmation workflow controls this stage");
  if (lead.salesStage === "PREPAYMENT_RECEIVED" || lead.status === "CONVERTED") throw new ConflictException("A paid or converted deal cannot be moved manually");
  if (await tx.leadContractDraft.findFirst({ where: { leadId: lead.id, signedAt: { not: null } }, select: { leadId: true } })) {
    throw new ConflictException("A signed contract prevents a manual stage change");
  }
  const contractStarted = !!lead.contractId || lead.status === "CONTRACT_PENDING";
  const movingBack = lead.salesStage !== null && stageOrder[target] < stageOrder[lead.salesStage];
  if ((movingBack || target === "CLOSED_LOST" || lead.status === "REJECTED") && !reason?.trim())
    throw new ConflictException("Provide the reason for closing or moving the deal back");

  const now = new Date();
  if (target === "CLOSED_LOST") {
    if (contractStarted) throw new ConflictException("The deal is already in the contract process");
    return {};
  }

  if (target === "CONSULTATION_SCHEDULED" || target === "CONSULTATION_COMPLETED") {
    if (
      lead.contractId &&
      (await tx.contractInstallment.findFirst({
        where: { contractId: lead.contractId, paidAt: { not: null }, confirmedAt: { not: null }, confirmedByUserId: { not: null }, amount: { gt: 0 } },
        select: { id: true },
      }))
    )
      throw new ConflictException("A confirmed payment prevents this transition");
    const call = await tx.leadExpertCall.findFirst({
      where: { leadId: lead.id, ...(target === "CONSULTATION_SCHEDULED" ? scheduledCalls : completedCalls(now)) },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      select: { id: true, format: true },
    });
    if (!call) throw new ConflictException(target === "CONSULTATION_SCHEDULED" ? "A saved consultation booking is required" : "A consultation recorded as held is required");
    return { callId: call.id, format: call.format };
  }

  if (
    contractStarted ||
    lead.status === "CALL_SCHEDULED" ||
    lead.status === "OFFICE_INVITED" ||
    (await tx.leadExpertCall.findFirst({
      where: { leadId: lead.id, OR: [activeCalls, completedCalls(now)] },
      select: { id: true },
    }))
  )
    throw new ConflictException("A deal with an active or held consultation or an ongoing contract cannot return to an early stage");

  if (target === "SCHOOL_BASE") {
    const student = lead.studentId || lead.studentName?.trim() || (lead.role === "student" && lead.displayName?.trim());
    if (lead.inquiryType !== "SCHOOL_BASE" || !lead.schoolName?.trim() || !student || !(lead.phoneNumber || lead.email) || lead.familyInterestConfirmed) {
      throw new ConflictException("School base requires an identified school inquiry, a contact and family interest still to be confirmed");
    }
  }
  if (target === "IN_PROGRESS") {
    if (!hasWorkingQualification(lead)) throw new ConflictException("Confirm family interest and record the request and qualification first");
    const contact = await tx.leadContactAttempt.findFirst({
      where: { leadId: lead.id, outcome: { in: ["CONTACTED", "CALL_BACK_REQUESTED"] }, occurredAt: { lte: now } },
      select: { id: true },
    });
    const call = !contact && (await tx.salesPhoneCall.findFirst({ where: { leadId: lead.id, result: "SUCCESS", startedAt: { lte: now } }, select: { id: true } }));
    if (!contact && !call) throw new ConflictException({ code: "CONTACT_NOT_RECORDED", message: "Record an actual dialogue with the family before moving into work" });
  }
  if (target === "NO_ANSWER") {
    assertDealNotPaused(lead);
    await assertContactAllowed(tx, lead);
    if (await tx.leadContactAttempt.findFirst({ where: { leadId: lead.id }, select: { id: true } })) {
      if (!(await noAnswerCycle(tx, lead.id)).callCount) throw new ConflictException("Record an unanswered call in the current cycle");
      return nextStep(tx, lead, managerId, now);
    }
    const attempt =
      lead.phoneNumber &&
      (await tx.leadCallback.findFirst({
        where: { leadId: lead.id, reason: "NO_ANSWER", status: "COMPLETED", completedAt: { lte: now } },
        orderBy: [{ completedAt: "desc" }, { id: "desc" }],
        select: { id: true },
      }));
    if (!attempt) throw new ConflictException("Record a completed call attempt with the NO_ANSWER outcome first");
    return { callbackId: attempt.id, ...(await nextStep(tx, lead, managerId, now)) };
  }
  return nextStep(tx, lead, managerId, now);
}

export function recordSalesStageChange(
  tx: Prisma.TransactionClient,
  lead: Pick<Lead, "id" | "salesStage">,
  actorId: number,
  target: SalesStage,
  reason?: string,
  evidence: Prisma.InputJsonObject = {},
) {
  return tx.leadActivity.create({
    data: { leadId: lead.id, actorUserId: actorId, type: LEAD_ACTIVITY.SALES_STAGE_CHANGED, metadata: { from: lead.salesStage, to: target, reason: reason ?? null, evidence } },
  });
}
