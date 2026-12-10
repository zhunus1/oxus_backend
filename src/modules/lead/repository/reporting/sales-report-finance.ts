import { OXUS_TIMEZONE } from "src/common/calendar/work-calendar";
import { sql } from "./sales-report-scope";

export function reportMoney(now: Date) {
  return sql`
    money AS MATERIALIZED (
      SELECT r."leadId" AS lead_id, r.id, r.currency, r.amount, r."paidAt" AS at, false AS refund
      FROM "LeadPaymentReceipt" r JOIN leads l ON l.id = r."leadId"
      WHERE r."confirmedById" IS NOT NULL AND r."confirmedAt" <= ${now} AND r."paidAt" <= ${now} AND r.amount > 0
      UNION ALL
      SELECT l.id, i.id, c.currency, i.amount, i."paidAt", false
      FROM leads l JOIN "Contract" c ON c.id = l.contract_id JOIN "ContractInstallment" i ON i."contractId" = c.id
      WHERE i."confirmedByUserId" IS NOT NULL AND i."confirmedAt" <= ${now} AND i."paidAt" <= ${now} AND i.amount > 0
      UNION ALL
      SELECT r."leadId", r.id, r.currency, r.amount, r."refundedAt", true
      FROM "LeadPaymentRefund" r JOIN leads l ON l.id = r."leadId"
      WHERE r."confirmedById" IS NOT NULL AND r."confirmedAt" <= ${now} AND r."refundedAt" <= ${now} AND r.amount > 0
    ), first_payments AS (
      SELECT DISTINCT ON (lead_id) lead_id, id, at, currency, amount FROM money WHERE NOT refund
      ORDER BY lead_id, at, id
    )`;
}

export function reportOffers(now: Date) {
  return sql`
    offers AS MATERIALIZED (
      SELECT a.id, a."leadId" AS lead_id, a."actorUserId" AS manager_id, a."createdAt" AS at,
        a.metadata#>>'{evidence,offer,packageName}' AS package, a.metadata#>>'{evidence,offer,currency}' AS currency,
        (a.metadata#>>'{evidence,offer,amount}')::numeric AS amount,
        (a.metadata#>>'{evidence,offer,nextActionAt}')::timestamptz AT TIME ZONE 'UTC' AS next_at
      FROM "LeadActivity" a JOIN leads l ON l.id = a."leadId"
      WHERE a.type = 'LEAD_SALES_STAGE_CHANGED' AND a."createdAt" <= ${now}
        AND a.metadata->>'reason' = 'OFFER_ACCEPTED' AND a.metadata->>'to' = 'POTENTIAL_CLIENT'
        AND jsonb_typeof(a.metadata#>'{evidence,offer,amount}') = 'number'
        AND NULLIF(a.metadata#>>'{evidence,offer,packageName}', '') IS NOT NULL
        AND a.metadata#>>'{evidence,offer,currency}' ~ '^[A-Z]{3}$'
        AND a.metadata#>>'{evidence,offer,nextActionAt}' IS NOT NULL
    ), first_offers AS (
      SELECT DISTINCT ON (lead_id) * FROM offers WHERE amount > 0 AND next_at IS NOT NULL ORDER BY lead_id, at, id
    ), latest_offers AS (
      SELECT DISTINCT ON (lead_id) * FROM offers WHERE amount > 0 AND next_at IS NOT NULL ORDER BY lead_id, at DESC, id DESC
    )`;
}

export function reportContracts(now: Date) {
  return sql`
    contract_terms AS MATERIALIZED (
      SELECT l.id AS lead_id, l.contract_id, COALESCE(c.currency, change.currency, o.currency) AS currency,
        COALESCE(c.price::numeric, change."newPrice", o.amount) AS price, COALESCE(o.package, c."subscriptionTier"::text) AS package,
        o.at AS offer_at, o.next_at AS offer_due_at,
        c."supportStartedAt" AS support_at, c."manualConfirmedAt" AS manual_at, c."paidAt" AS paid_marker,
        c.status::text AS contract_status, c."createdAt" AS contract_at, draft."createdAt" AS draft_at, (draft."leadId" IS NOT NULL) AS has_draft,
        c."supportApprovedByUserId" AS support_approver_id,
        CASE WHEN c.status IN ('SIGNED', 'PAID') AND c."studentSignedAt" <= ${now} AND c."expertSignedAt" <= ${now}
          THEN GREATEST(c."studentSignedAt", c."expertSignedAt") END AS signed_at
      FROM leads l
      LEFT JOIN "Contract" c ON c.id = l.contract_id
      LEFT JOIN "LeadContractDraft" draft ON draft."leadId" = l.id
      LEFT JOIN latest_offers o ON o.lead_id = l.id
      LEFT JOIN LATERAL (
        SELECT r.currency, r."newPrice"
        FROM "LeadContractPriceChange" r
        WHERE r."leadId" = l.id AND r."appliedRevision" IS NOT NULL AND r."appliedAt" <= ${now}
        ORDER BY r."appliedRevision" DESC LIMIT 1
      ) change ON c.id IS NULL AND o.lead_id IS NOT NULL
      WHERE c.id IS NOT NULL OR draft."leadId" IS NOT NULL OR o.lead_id IS NOT NULL
    )`;
}

/** The same allocation as allocatePaymentSchedule, across all selected deals at once. */
export function reportBalances(now: Date) {
  return sql`
    money_totals AS (
      SELECT lead_id, currency, MIN(at) FILTER (WHERE NOT refund) AS first_paid,
        COALESCE(SUM(amount) FILTER (WHERE NOT refund), 0) AS gross,
        COALESCE(SUM(amount) FILTER (WHERE refund), 0) AS refunded
      FROM money GROUP BY lead_id, currency
    ), installment_refunds AS (
      SELECT r."installmentId" AS installment_id, SUM(r.amount) AS refunded
      FROM "LeadPaymentRefund" r JOIN money m ON m.refund AND m.id = r.id
      WHERE r."installmentId" IS NOT NULL GROUP BY r."installmentId"
    ), plan_lines AS MATERIALIZED (
      SELECT t.lead_id, i.id, i.number, i."dueDate" AS due_date, i.amount,
        CASE WHEN proof.verified THEN GREATEST(0, i.amount - COALESCE(r.refunded, 0)) ELSE 0 END AS credited,
        ((i."paidAt" IS NOT NULL OR i."confirmedAt" IS NOT NULL) AND NOT proof.verified) AS unverified
      FROM contract_terms t JOIN "ContractInstallment" i ON i."contractId" = t.contract_id
      LEFT JOIN installment_refunds r ON r.installment_id = i.id
      CROSS JOIN LATERAL (SELECT COALESCE(
        i."paidAt" <= ${now} AND i."confirmedAt" <= ${now} AND i."confirmedByUserId" IS NOT NULL AND i.amount > 0, false
      ) AS verified) proof
    ), plan_totals AS (
      SELECT lead_id, SUM(amount) AS planned, SUM(credited) AS credited, BOOL_AND(amount > 0) AS positive, BOOL_OR(unverified) AS unverified
      FROM plan_lines GROUP BY lead_id
    ), financial_inputs AS (
      SELECT l.id AS lead_id, COALESCE(t.currency, first.currency) AS currency, t.price, t.signed_at, t.support_at, t.support_approver_id,
        t.contract_id, t.has_draft, t.package, t.offer_at, t.offer_due_at,
        money.first_paid, COALESCE(money.gross, 0) AS gross, COALESCE(money.refunded, 0) AS refunded,
        COALESCE(money.gross, 0) - COALESCE(money.refunded, 0) AS net, plan.credited,
        COALESCE(plan.positive AND plan.planned = t.price, false) AS plan_verified,
        COALESCE(plan.unverified, false) OR COALESCE(
          ((l.status = 'CONVERTED' OR l.stage = 'PREPAYMENT_RECEIVED' OR t.support_at IS NOT NULL
             OR t.manual_at IS NOT NULL OR t.paid_marker IS NOT NULL OR t.contract_status = 'PAID') AND COALESCE(money.gross, 0) = 0)
          OR ((t.contract_status = 'PAID' OR t.paid_marker IS NOT NULL) AND COALESCE(money.gross, 0) < t.price), false
        ) AS history_unverified
      FROM leads l LEFT JOIN contract_terms t ON t.lead_id = l.id
      LEFT JOIN first_payments first ON first.lead_id = l.id
      LEFT JOIN money_totals money ON money.lead_id = l.id AND money.currency = COALESCE(t.currency, first.currency)
      LEFT JOIN plan_totals plan ON plan.lead_id = l.id
    ), financial_base AS MATERIALIZED (
      SELECT f.*, CASE WHEN f.price > 0 AND NOT f.history_unverified THEN GREATEST(0, f.price - f.net) END AS remaining,
        CASE WHEN f.history_unverified THEN 'PAYMENT_HISTORY_UNVERIFIED'
          WHEN f.contract_id IS NOT NULL AND f.gross > 0 AND f.price > f.net AND NOT f.plan_verified THEN 'PAYMENT_SCHEDULE_UNVERIFIED'
        END AS financial_issue
      FROM financial_inputs f
    ), plan_remaining AS (
      SELECT line.lead_id, line.due_date,
        GREATEST(0, line.amount - line.credited - GREATEST(0, f.net - f.credited -
          COALESCE(SUM(line.amount - line.credited) OVER (PARTITION BY line.lead_id ORDER BY line.due_date, line.number
            ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0))) AS remaining
      FROM plan_lines line JOIN financial_base f ON f.lead_id = line.lead_id
      WHERE f.plan_verified AND f.financial_issue IS NULL
    ), plan_status AS (
      SELECT lead_id, MIN(due_date) FILTER (WHERE remaining > 0) AS next_due,
        COALESCE(SUM(remaining) FILTER (WHERE remaining > 0 AND
          (((due_date + 1)::timestamp AT TIME ZONE ${OXUS_TIMEZONE}) AT TIME ZONE 'UTC') <= ${now}), 0) AS overdue
      FROM plan_remaining GROUP BY lead_id
    ), balances AS MATERIALIZED (
      SELECT f.*, p.next_due, CASE WHEN f.plan_verified AND f.financial_issue IS NULL THEN COALESCE(p.overdue, 0) END AS overdue
      FROM financial_base f LEFT JOIN plan_status p ON p.lead_id = f.lead_id
    )`;
}
