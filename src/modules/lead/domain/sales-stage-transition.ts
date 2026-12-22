import { ConflictException } from "@nestjs/common";
import type { Lead, Prisma, SalesStage } from "generated/prisma/client";
import { LEAD_ACTIVITY } from "./lead.constants";
import { normalizePhoneNumber } from "./phone-number";
import { salesStudentName } from "./sales-lead-display";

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

export function consultationBookingRequired() {
  return new ConflictException({ code: "CONSULTATION_BOOKING_REQUIRED", message: "Book an expert slot and obtain confirmation if required" });
}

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
  // The unique active-call index allows only one current booking per deal.
  if (target === undefined) return { consultationDate: null };
  await recordSalesStageChange(tx, lead, actorId, target, outcome, { callId, outcome });
  return { salesStage: target, consultationDate: null };
}

type StageCard = Pick<
  Lead,
  "id" | "studentName" | "role" | "displayName" | "studyAbroadPlan" | "assignedSalesManagerId" | "firstName" | "lastName" | "phoneNumber" | "inquiryType" | "status" | "salesStage"
> & { city: string | null; targetCountry: unknown; source: unknown };

/** Manual Kanban placement requires saved card data, with factual workflows handled by their own endpoints. */
export function assertSalesStageFields(card: StageCard, target: SalesStage, reason?: string) {
  if (target === "CLOSED_LOST") return;
  const fields: string[] = [];
  if (!salesStudentName(card)) fields.push("studentName");
  if (!card.city?.trim()) fields.push("city");
  if (!card.targetCountry) fields.push("targetCountryIds");
  if (!card.studyAbroadPlan) fields.push("studyAbroadPlan");
  if (!card.assignedSalesManagerId) fields.push("assignedSalesManagerId");
  if (!card.firstName?.trim()) fields.push("firstName");
  if (!card.lastName?.trim()) fields.push("lastName");
  if (!card.phoneNumber || !normalizePhoneNumber(card.phoneNumber)) fields.push("phone");
  if (!card.inquiryType) fields.push("inquiryType");
  if (!card.source) fields.push("source");
  if ((card.salesStage === "CLOSED_LOST" || card.status === "REJECTED") && !reason?.trim()) fields.push("reason");
  if (fields.length) {
    throw new ConflictException({
      code: "LEAD_STAGE_FIELDS_REQUIRED",
      message: "Fill in the required deal fields before changing the stage",
      targetStage: target,
      fields,
    });
  }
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
