import { parseCalendarDate } from "src/common/calendar/work-calendar";
import { BadRequestException, ConflictException, ForbiddenException } from "@nestjs/common";
import { Prisma, type Lead } from "generated/prisma/client";
import { commercialTerms } from "src/modules/contract/domain/manual-contract";
import type { PrepareLeadContractDto } from "../api/dto/sales/prepare-lead-contract.dto";
import { CONTRACT_PREPARER_ROLE, LEAD_ACTIVITY, LEAD_PERMISSION } from "./lead.constants";
import { activeCalls, completedCalls } from "./sales-stage-transition";

export const activeContractPreparer = {
  deletedAt: null,
  role: { code: CONTRACT_PREPARER_ROLE, deletedAt: null, permissions: { some: { code: LEAD_PERMISSION.PREPARE_ASSIGNED_CONTRACT, deletedAt: null } } },
} satisfies Prisma.UserWhereInput;

export async function requireContractPreparer(tx: Prisma.TransactionClient, actorId: number) {
  if (!(await tx.user.findFirst({ where: { id: actorId, ...activeContractPreparer }, select: { id: true } }))) {
    throw new ForbiddenException("Assigned contract preparation permission required");
  }
}

export const unsignedContractLead = {
  deletedAt: null,
  contractId: null,
  status: { in: ["RECALL", "CONTRACT_PENDING"] },
  AND: [{ OR: [{ salesStage: null }, { salesStage: { not: "CLOSED_LOST" } }] }, { OR: [{ contractDraft: null }, { contractDraft: { signedAt: null } }] }],
} satisfies Prisma.LeadWhereInput;

export const acceptedContractOfferActivity = {
  type: LEAD_ACTIVITY.SALES_STAGE_CHANGED,
  AND: [
    { metadata: { path: ["to"], equals: "POTENTIAL_CLIENT" } },
    { metadata: { path: ["reason"], equals: "OFFER_ACCEPTED" } },
    { metadata: { path: ["evidence", "offer", "packageName"], string_contains: "" } },
  ],
} satisfies Prisma.LeadActivityWhereInput;

export async function requireHeldConsultationForContract(tx: Prisma.TransactionClient, leadId: number) {
  const held = await tx.leadExpertCall.findFirst({
    where: { leadId, ...completedCalls(new Date()), lead: { expertCalls: { none: activeCalls } } },
    select: { id: true },
  });
  if (!held) {
    throw new ConflictException({
      statusCode: 409,
      error: "Conflict",
      code: "LEAD_CONSULTATION_NOT_RECORDED",
      message: "Record the consultation as held and resolve any active bookings before preparing a contract",
    });
  }
}

export async function findRecordedContractOffer(tx: Prisma.TransactionClient, leadId: number) {
  const activity = await tx.leadActivity.findFirst({
    where: { leadId, ...acceptedContractOfferActivity },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: { id: true, metadata: true },
  });
  const offer = (activity?.metadata as { evidence?: { offer?: { packageName?: string; amount?: number; currency?: string } } } | null)?.evidence?.offer;
  if (!activity || !offer || typeof offer.amount !== "number" || !Number.isFinite(offer.amount) || offer.amount <= 0 || !offer.currency || !offer.packageName) {
    return null;
  }
  const changed = await tx.leadContractPriceChange.findFirst({
    where: { leadId, appliedRevision: { not: null } },
    orderBy: { appliedRevision: "desc" },
    select: { id: true, newPrice: true, currency: true, appliedRevision: true },
  });
  return {
    offerActivityId: activity.id,
    packageName: offer.packageName,
    amount: changed?.newPrice.toNumber() ?? offer.amount,
    currency: changed?.currency ?? offer.currency,
    priceChangeId: changed?.id ?? null,
    priceRevision: changed?.appliedRevision ?? 0,
  };
}

export function findAgreedContractOffer(tx: Prisma.TransactionClient, lead: Pick<Lead, "id" | "salesStage">) {
  return findRecordedContractOffer(tx, lead.id);
}

export async function agreedContractOffer(tx: Prisma.TransactionClient, lead: Pick<Lead, "id" | "salesStage">) {
  const offer = await findAgreedContractOffer(tx, lead);
  if (!offer) throw new ConflictException("Record the family's agreed offer before assigning or preparing the contract");
  return offer;
}

export async function requireMatchingContractOffer(tx: Prisma.TransactionClient, lead: Pick<Lead, "id" | "salesStage">, terms: { price?: unknown; currency?: unknown }) {
  const offer = await agreedContractOffer(tx, lead);
  if (terms.price !== offer.amount || terms.currency !== offer.currency) throw new ConflictException("The contract price and currency must match the agreed offer");
  return offer;
}

export async function salesDraftCommercialTerms(
  tx: Prisma.TransactionClient,
  lead: Pick<Lead, "id" | "salesStage">,
  draft: Pick<PrepareLeadContractDto, "price" | "currency" | "subscriptionTier" | "paymentType" | "installmentCount" | "paymentSchedule">,
) {
  const offer = await requireMatchingContractOffer(tx, lead, draft);
  const approvedPrice = offer.priceChangeId ? new Prisma.Decimal(offer.amount) : undefined;
  const terms = commercialTerms(draft.price, draft.currency, draft.subscriptionTier, draft.paymentType, draft.installmentCount, false, false, approvedPrice);
  return { terms, schedule: agreedPaymentSchedule(draft.paymentSchedule, draft.price, terms.installmentCount) };
}

function agreedPaymentSchedule(plan: PrepareLeadContractDto["paymentSchedule"], price: number, count: number) {
  if (plan === undefined || plan === null) return null;
  if (!Array.isArray(plan) || plan.length !== count) throw new BadRequestException("The agreed schedule must match the installment count");
  let total = new Prisma.Decimal(0);
  let lastDate: Date | null = null;
  const rows = plan.map((row, index) => {
    const dueDate = row && parseCalendarDate(row.dueDate);
    if (!dueDate || (lastDate && lastDate > dueDate) || typeof row.amount !== "string" || !/^\d{1,10}(?:\.\d{1,2})?$/.test(row.amount)) {
      throw new BadRequestException("Provide valid schedule dates in order and exact amounts");
    }
    const amount = new Prisma.Decimal(row.amount);
    if (!amount.gt(0)) throw new BadRequestException("Every agreed installment must be positive");
    total = total.plus(amount);
    lastDate = dueDate;
    return { number: index + 1, amount, dueDate };
  });
  if (!total.equals(price)) throw new BadRequestException("The agreed installments must add up to the current contract price");
  return rows;
}
