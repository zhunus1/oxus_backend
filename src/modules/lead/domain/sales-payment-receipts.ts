import { contractJourneyMilestone } from "src/modules/contract/domain/contract-journey";
import { USER_JOURNEY_EVENT } from "src/modules/user-journey/user-journey.constants";
import { Prisma, type LeadPaymentReceipt } from "generated/prisma/client";

export const confirmedLeadReceipt = (now: Date) =>
  ({
    paidAt: { lte: now },
    confirmedAt: { lte: now },
    confirmedById: { not: null },
  }) satisfies Prisma.LeadPaymentReceiptWhereInput;

export const confirmedLeadRefund = (now: Date) =>
  ({ refundedAt: { lte: now }, confirmedAt: { lte: now }, confirmedById: { not: null } }) satisfies Prisma.LeadPaymentRefundWhereInput;

export const confirmedInstallment = (now: Date) =>
  ({ paidAt: { lte: now }, confirmedAt: { lte: now }, confirmedByUserId: { not: null }, amount: { gt: 0 } }) satisfies Prisma.ContractInstallmentWhereInput;

export async function confirmedDealPayments(tx: Prisma.TransactionClient, leadId: number, currency: string, now: Date, contractId?: string) {
  const [receipts, historical, refunds] = await Promise.all([
    tx.leadPaymentReceipt.aggregate({
      where: { leadId, currency, ...confirmedLeadReceipt(now) },
      _sum: { amount: true },
      _max: { paidAt: true },
      _min: { paidAt: true },
    }),
    contractId
      ? tx.contractInstallment.aggregate({
          where: { contractId, ...confirmedInstallment(now) },
          _sum: { amount: true },
          _max: { paidAt: true },
          _min: { paidAt: true },
        })
      : null,
    tx.leadPaymentRefund.aggregate({ where: { leadId, currency, ...confirmedLeadRefund(now) }, _sum: { amount: true } }),
  ]);
  const receiptDate = receipts._max.paidAt;
  const historicalDate = historical?._max.paidAt ?? null;
  const firstReceiptAt = receipts._min.paidAt;
  const firstHistoricalAt = historical?._min.paidAt ?? null;
  const gross = (receipts._sum.amount ?? new Prisma.Decimal(0)).plus(historical?._sum.amount ?? 0);
  const refunded = refunds._sum.amount ?? new Prisma.Decimal(0);
  return {
    firstReceiptAt,
    firstPaidAt: firstReceiptAt && firstHistoricalAt ? (firstReceiptAt < firstHistoricalAt ? firstReceiptAt : firstHistoricalAt) : (firstReceiptAt ?? firstHistoricalAt),
    gross,
    refunded,
    amount: gross.minus(refunded),
    paidAt: receiptDate && historicalDate ? (receiptDate > historicalDate ? receiptDate : historicalDate) : (receiptDate ?? historicalDate),
  };
}

export function dealPaymentProgress(price: Prisma.Decimal, netPaid: Prisma.Decimal) {
  return {
    remaining: Prisma.Decimal.max(0, price.minus(netPaid)),
    paymentPercent: price.gt(0) ? netPaid.times(100).div(price).toFixed(2) : null,
    paymentRequirementMet: price.gt(0) && netPaid.times(2).gte(price),
  };
}

export async function recordSalesPaymentJourney(
  tx: Prisma.TransactionClient,
  contract: { id: string; studentId: number },
  receipt: Pick<LeadPaymentReceipt, "id" | "paidAt" | "amount" | "currency" | "confirmedById">,
) {
  const eventData = { contractId: contract.id, receiptId: receipt.id, amount: receipt.amount.toString(), currency: receipt.currency, actorUserId: receipt.confirmedById };
  const firstPayment = await contractJourneyMilestone(tx, contract.studentId, USER_JOURNEY_EVENT.PAYMENT_COMPLETED, receipt.paidAt, eventData);
  if (!firstPayment) {
    await tx.userJourneyEvent.create({
      data: { userId: contract.studentId, eventType: USER_JOURNEY_EVENT.CONTRACT_INSTALLMENT_PAID, occurredAt: receipt.paidAt, eventData },
    });
  }
}
