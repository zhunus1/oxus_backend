import { calendarTime } from "src/common/calendar/work-calendar";
import { Prisma, type Contract, type ContractInstallment, type Lead } from "generated/prisma/client";
import { findAgreedContractOffer } from "./sales-contract-preparation";
import { confirmedDealPayments, confirmedLeadRefund, dealPaymentProgress } from "./sales-payment-receipts";

export const PAYMENT_HISTORY_UNVERIFIED = "PAYMENT_HISTORY_UNVERIFIED";
export const PAYMENT_SCHEDULE_UNVERIFIED = "PAYMENT_SCHEDULE_UNVERIFIED";
export const paymentReviewReasons = [PAYMENT_HISTORY_UNVERIFIED, PAYMENT_SCHEDULE_UNVERIFIED];

type FinancialLead = Pick<Lead, "id" | "status" | "salesStage" | "legacyPrepaymentMarker"> & {
  contract: Pick<Contract, "id" | "price" | "currency" | "status" | "paidAt" | "manualConfirmedAt" | "supportStartedAt"> | null;
};
type ScheduleRow = Pick<ContractInstallment, "id" | "number" | "amount" | "dueDate" | "paidAt" | "confirmedAt" | "confirmedByUserId">;

export const planOrder = [{ dueDate: "asc" }, { number: "asc" }] satisfies Prisma.ContractInstallmentOrderByWithRelationInput[];

export function isVerifiedInstallment(row: ScheduleRow, now: Date) {
  return !!(row.paidAt && row.paidAt <= now && row.confirmedAt && row.confirmedAt <= now && row.confirmedByUserId && row.amount.gt(0));
}

/** Historical installments are applied to their named line. Other verified money covers the earliest open line. */
export function allocatePaymentSchedule(rows: readonly ScheduleRow[], netPaid: Prisma.Decimal, linkedRefunds: ReadonlyMap<string, Prisma.Decimal>, now: Date) {
  const zero = new Prisma.Decimal(0);
  const credits = rows.map(row => (isVerifiedInstallment(row, now) ? Prisma.Decimal.max(0, row.amount.minus(linkedRefunds.get(row.id) ?? 0)) : zero));
  let unallocated = Prisma.Decimal.max(0, netPaid.minus(credits.reduce((total, amount) => total.plus(amount), zero)));
  return rows.map((row, index) => {
    const extra = Prisma.Decimal.min(row.amount.minus(credits[index]), unallocated);
    unallocated = unallocated.minus(extra);
    const paid = credits[index].plus(extra);
    const remaining = row.amount.minus(paid);
    const overdueFrom = calendarTime(row.dueDate, 1440);
    return {
      installmentId: row.id,
      number: row.number,
      dueDate: row.dueDate.toISOString().slice(0, 10),
      overdueFrom,
      plannedAmount: row.amount.toString(),
      paid: paid.toString(),
      amount: remaining.toString(),
      overdue: remaining.gt(0) && now >= overdueFrom,
    };
  });
}

export async function financialControl(tx: Prisma.TransactionClient, lead: FinancialLead, rows: ScheduleRow[], now: Date) {
  const zero = new Prisma.Decimal(0);
  const contract = lead.contract;
  const terms = contract ?? (await findAgreedContractOffer(tx, lead));
  const paidMarker = lead.status === "CONVERTED" || lead.legacyPrepaymentMarker || !!contract?.supportStartedAt || !!contract?.manualConfirmedAt;
  if (!terms) return { financial: null, issue: paidMarker ? PAYMENT_HISTORY_UNVERIFIED : null };
  const currency = terms.currency;
  const price = new Prisma.Decimal("price" in terms ? terms.price : terms.amount);
  const payments = await confirmedDealPayments(tx, lead.id, currency, now, contract?.id);
  const progress = dealPaymentProgress(price, payments.amount);
  const incompleteHistory =
    ((paidMarker || contract?.paidAt || contract?.status === "PAID") && payments.gross.isZero()) ||
    ((contract?.status === "PAID" || contract?.paidAt) && payments.gross.lt(price)) ||
    rows.some(row => (row.paidAt || row.confirmedAt) && !isVerifiedInstallment(row, now));
  const matchesPlan = rows.length > 0 && rows.every(row => row.amount.gt(0)) && rows.reduce((sum, row) => sum.plus(row.amount), zero).equals(price);
  const issue = incompleteHistory ? PAYMENT_HISTORY_UNVERIFIED : contract && payments.gross.gt(0) && progress.remaining.gt(0) && !matchesPlan ? PAYMENT_SCHEDULE_UNVERIFIED : null;
  const refundRows =
    matchesPlan && !issue && rows.some(row => isVerifiedInstallment(row, now))
      ? await tx.leadPaymentRefund.groupBy({
          by: ["installmentId"],
          where: { leadId: lead.id, currency, installmentId: { not: null }, ...confirmedLeadRefund(now) },
          _sum: { amount: true },
        })
      : [];
  const linkedRefunds = new Map(refundRows.map(refund => [refund.installmentId!, refund._sum.amount ?? zero]));
  const schedule = matchesPlan && !issue ? allocatePaymentSchedule(rows, payments.amount, linkedRefunds, now) : [];
  const nextPayment = schedule.find(row => row.amount !== "0") ?? null;
  const overdueAmount = schedule.filter(row => row.overdue).reduce((total, row) => total.plus(row.amount), zero);
  return {
    issue,
    financial: {
      currency,
      price: price.toString(),
      grossPaidAmount: payments.gross.toString(),
      refundedAmount: payments.refunded.toString(),
      netPaidAmount: payments.amount.toString(),
      remainingAmount: progress.remaining.toString(),
      paymentPercent: progress.paymentPercent,
      paymentRequirementMet: progress.paymentRequirementMet,
      paymentStatus: incompleteHistory ? "REVIEW_REQUIRED" : progress.remaining.isZero() ? "PAID" : payments.amount.gt(0) ? "PARTIALLY_PAID" : "UNPAID",
      firstPaidAt: payments.firstPaidAt,
      scheduleStatus: issue ? "REVIEW_REQUIRED" : matchesPlan ? "VERIFIED" : contract ? "MISSING" : "PENDING_SIGNATURE",
      schedule,
      nextPayment,
      overdueAmount: overdueAmount.toString(),
    },
  };
}

export async function loadPaymentControl(tx: Prisma.TransactionClient, leadId: number, now: Date) {
  const lead = await tx.lead.findUnique({
    where: { id: leadId },
    include: {
      contract: { include: { installments: { orderBy: planOrder } } },
    },
  });
  if (!lead || lead.deletedAt) return null;
  return { lead, ...(await financialControl(tx, lead, lead.contract?.installments ?? [], now)) };
}

export function nextPaymentTask(control: Awaited<ReturnType<typeof loadPaymentControl>>) {
  if (!control || control.issue || control.lead.status === "REJECTED" || control.lead.salesStage === "CLOSED_LOST" || !control.financial?.firstPaidAt) return null;
  return control.financial.nextPayment;
}
