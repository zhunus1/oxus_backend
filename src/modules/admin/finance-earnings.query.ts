import { Prisma } from "generated/prisma/client";

export function contractFinanceReceipts(now: Date) {
  return Prisma.sql`
    SELECT
      CASE WHEN signature."fileId" IS NOT NULL THEN l."assignedExpertUserId" ELSE c."signedByUserId" END AS "expertId",
      c.currency, c.status, c.price::numeric AS price,
      COALESCE(legacy.paid, CASE WHEN c.status = 'PAID' AND signature."fileId" IS NULL AND receipts.paid IS NULL
        THEN c.price::numeric ELSE 0 END) + COALESCE(receipts.paid, 0) - COALESCE(refunds.amount, 0) AS paid
    FROM "Contract" c
    LEFT JOIN "Lead" l ON l."contractId" = c.id
    LEFT JOIN "LeadContractDraft" d ON d."leadId" = l.id
    LEFT JOIN "LeadContractSignature" signature ON signature."fileId" = d."reviewFileId" AND signature.party = 'COMPANY'
    LEFT JOIN (
      SELECT "contractId", COALESCE(SUM(amount) FILTER (WHERE "paidAt" IS NOT NULL), 0) AS paid
      FROM "ContractInstallment" GROUP BY "contractId"
    ) legacy ON legacy."contractId" = c.id
    LEFT JOIN (
      SELECT "leadId", currency, SUM(amount) AS paid FROM "LeadPaymentReceipt"
      WHERE "confirmedById" IS NOT NULL AND "confirmedAt" <= ${now} AND "paidAt" <= ${now}
      GROUP BY "leadId", currency
    ) receipts ON receipts."leadId" = l.id AND receipts.currency = c.currency
    LEFT JOIN (
      SELECT "leadId", currency, SUM(amount) AS amount FROM "LeadPaymentRefund"
      WHERE "confirmedById" IS NOT NULL AND "confirmedAt" <= ${now} AND "refundedAt" <= ${now}
      GROUP BY "leadId", currency
    ) refunds ON refunds."leadId" = l.id AND refunds.currency = c.currency
  `;
}

/** Aggregate receipts before contracts so a fully paid installment plan is counted once. */
export function expertEarningsTotalsQuery(expertId: number) {
  return Prisma.sql`
    SELECT currency, COUNT(*) AS count,
      SUM(CASE WHEN status IN ('SIGNED', 'PAID') THEN price ELSE 0 END) AS "totalSignedAmount",
      SUM(paid) AS "totalPaidAmount",
      SUM(CASE WHEN status IN ('SIGNED', 'PAID') THEN GREATEST(price - paid, 0) ELSE 0 END) AS "signedUnpaidAmount"
    FROM (${contractFinanceReceipts(new Date())}) totals
    WHERE "expertId" = ${expertId}
    GROUP BY currency ORDER BY currency
  `;
}
