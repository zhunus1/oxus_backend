import { Prisma } from "generated/prisma/client";
import { calendarTime, workDate } from "src/common/calendar/work-calendar";
import type { SalesReportsQueryDto } from "../../api/dto/sales/sales-reports-query.dto";
import { CONSULTATION_BRIEF_SLA_MINUTES } from "../../domain/consultation-tasks";
import { reportBalances, reportContracts, reportMoney, reportOffers } from "./sales-report-finance";
import { dbDay, inPeriod, reportFilters, reportScope, sql, type ReportRange } from "./sales-report-scope";
import { cityAnswerJoin, questionnaireCity } from "../sales-lead-filters";
import { REPEAT_INQUIRY_SCHEMA_VERSION } from "../../domain/lead.constants";

export const worklists = {
  pipeline: sql`stage IS NOT NULL`,
  unassigned: sql`inquiry_type = 'INBOUND' AND stage = 'UNPROCESSED' AND manager_id IS NULL`,
  school: sql`stage = 'SCHOOL_BASE'`,
  schoolAssigned: sql`stage = 'SCHOOL_BASE' AND manager_id IS NOT NULL`,
  schoolUnassigned: sql`stage = 'SCHOOL_BASE' AND manager_id IS NULL`,
  today: sql`active AND today`,
  noAnswer: sql`stage = 'NO_ANSWER'`,
  noAnswerAfterQualification: sql`stage = 'NO_ANSWER' AND ever_qualified`,
  parentNumberMissing: sql`active AND latest_contact = 'PARENT_NUMBER_MISSING'`,
  qualificationMissing: sql`active AND (interest = true OR stage = 'IN_PROGRESS') AND CARDINALITY(missing_qualification_fields) > 0`,
  missingNextAction: sql`active AND next_action_at IS NULL`,
  overdueTasks: sql`active AND overdue_tasks > 0`,
  consultations: sql`active AND meeting_at IS NOT NULL`,
  briefMissing: sql`missing_briefs > 0`,
  overdueBriefs: sql`overdue_briefs > 0`,
  thinking: sql`active AND stage = 'CONSULTATION_COMPLETED' AND offer_at IS NULL`,
  thinkingWithoutAction: sql`active AND stage = 'CONSULTATION_COMPLETED' AND offer_at IS NULL AND next_action_at IS NULL`,
  potential: sql`active AND stage = 'POTENTIAL_CLIENT' AND offer_at IS NOT NULL`,
  contract: sql`active AND (offer_at IS NOT NULL OR contract_id IS NOT NULL OR has_draft) AND signed_at IS NULL`,
  payments: sql`active AND price IS NOT NULL AND remaining > 0`,
  overduePayments: sql`active AND overdue > 0`,
  paidWithoutSignature: sql`active AND first_paid IS NOT NULL AND signed_at IS NULL`,
  startPaymentMissing: sql`active AND support_at IS NULL AND (signed_at IS NOT NULL OR first_paid IS NOT NULL) AND price > 0 AND net * 2 < price`,
  readyForHandoff: sql`active AND support_at IS NULL AND signed_at IS NOT NULL AND net * 2 >= price AND contract_id IS NOT NULL
    AND handoff_approved_at IS NULL AND handoff_accepted_at IS NULL AND status = 'CONTRACT_PENDING'`,
  pendingHandoff: sql`active AND first_paid IS NOT NULL AND support_at IS NULL`,
  expertPending: sql`active AND support_at IS NULL AND signed_at IS NOT NULL AND net * 2 >= price AND support_approver_id IS NOT NULL
    AND handoff_approved_at IS NOT NULL AND handoff_accepted_at IS NULL AND handoff_issue IS NULL`,
  supportStarted: sql`support_at IS NOT NULL`,
  debts: sql`remaining > 0 AND (first_paid IS NOT NULL OR signed_at IS NOT NULL) AND stage IS DISTINCT FROM 'CLOSED_LOST'`,
  pauses: sql`active AND pause_until IS NOT NULL`,
  migrationReview: sql`financial_issue IS NOT NULL`,
} as const;
export type Worklist = keyof typeof worklists;

function controlActivity(now: Date) {
  const today = workDate(now);
  const todayStart = calendarTime(today, 0);
  const tomorrowStart = calendarTime(today, 1440);
  return sql`
    open_actions AS (
      SELECT l.id AS lead_id, t."dueAt" AS at, COALESCE(sales_task_alert_due(t), t."dueAt") AS deadline
      FROM leads l JOIN "LeadTask" t ON t."leadId" = l.id AND t."assigneeId" = l.owner_id
      WHERE t."completedAt" IS NULL AND t."cancelledAt" IS NULL
      UNION ALL
      SELECT l.id, c."scheduledFor", c."scheduledFor"
      FROM leads l JOIN "LeadCallback" c ON c."leadId" = l.id AND c."salesManagerId" = l.owner_id WHERE c.status = 'SCHEDULED'
      UNION ALL
      SELECT c."leadId", c."startTime", NULL::timestamp FROM leads l JOIN "LeadExpertCall" c ON c."leadId" = l.id
      WHERE c."endTime" > ${now} AND (c.status = 'CONFIRMED' OR (c.status = 'REQUESTED' AND NOT c."shortNotice"))
    ), work AS (
      SELECT lead_id, MIN(at) AS next_action_at,
        COUNT(*) FILTER (WHERE deadline <= ${now})::int AS overdue_tasks,
        BOOL_OR(at >= ${todayStart} AND at < ${tomorrowStart}) AS today
      FROM open_actions GROUP BY lead_id
    ), pending_meetings AS (
      SELECT DISTINCT ON (c."leadId") c."leadId" AS lead_id, c."startTime" AS meeting_at, c."expertUserId" AS expert_id, c.format::text
      FROM leads l JOIN "LeadExpertCall" c ON c."leadId" = l.id
      WHERE c.status = 'CONFIRMED' OR (c.status = 'REQUESTED' AND NOT c."shortNotice") ORDER BY c."leadId", c."startTime", c.id
    ), brief_control AS (
      SELECT c."leadId" AS lead_id, COUNT(*)::int AS missing_briefs,
        COUNT(*) FILTER (WHERE COALESCE(c."heldAt", c."completedAt") + (${CONSULTATION_BRIEF_SLA_MINUTES}::int * INTERVAL '1 minute') <= ${now})::int AS overdue_briefs,
        MIN(COALESCE(c."heldAt", c."completedAt") + (${CONSULTATION_BRIEF_SLA_MINUTES}::int * INTERVAL '1 minute')) AS first_brief_due
      FROM leads l JOIN "LeadExpertCall" c ON c."leadId" = l.id
      WHERE c.status = 'COMPLETED' AND c.outcome = 'FOLLOW_UP' AND c."startTime" <= ${now} AND c."completedAt" <= ${now}
        AND NOT EXISTS (SELECT 1 FROM "LeadConsultationBrief" b WHERE b."callId" = c.id)
      GROUP BY c."leadId"
    ), last_live_contact AS (
      SELECT DISTINCT ON (a."leadId") a."leadId" AS lead_id, a."occurredAt" AS at, a.id
      FROM leads l JOIN "LeadContactAttempt" a ON a."leadId" = l.id AND a."occurredAt" <= ${now}
      WHERE a.outcome IN ('CONTACTED', 'CALL_BACK_REQUESTED', 'REFUSED')
      ORDER BY a."leadId", a."occurredAt" DESC, a.id DESC
    ), contact_control AS (
      SELECT a."leadId" AS lead_id, COUNT(*) FILTER (WHERE a.channel IS NOT NULL)::int AS attempts,
        COUNT(*) FILTER (WHERE miss.in_cycle)::int AS no_answer_calls,
        COUNT(DISTINCT ${dbDay(sql`a."occurredAt"`)}) FILTER (WHERE miss.in_cycle)::int AS no_answer_days
      FROM leads l JOIN "LeadContactAttempt" a ON a."leadId" = l.id AND a."occurredAt" <= ${now}
      LEFT JOIN last_live_contact prev ON prev.lead_id = l.id
      CROSS JOIN LATERAL (SELECT a.channel = 'PHONE' AND a.direction = 'OUTBOUND' AND a.outcome = 'NO_ANSWER'
        AND (prev.id IS NULL OR (a."occurredAt", a.id) > (prev.at, prev.id)) AS in_cycle) miss
      GROUP BY a."leadId"
    )`;
}

export function reportCurrentRows(query: SalesReportsQueryDto, now: Date, range?: ReportRange) {
  return sql`
    WITH ${reportScope(query, true)}, ${reportMoney(now)}, ${reportOffers(now)}, ${reportContracts(now)}, ${reportBalances(now)}, ${controlActivity(now)},
    current_rows AS (
      SELECT l.id AS lead_id, l.owner_id AS manager_id, COALESCE(meeting.expert_id, h."expertUserId", l.expert_id) AS expert_id,
        l.student_id, l.branch, l.source_id, l.school, l.batch_id, l.inquiry_type, l.service, l.stage, l.status,
        meeting.format, f.package, f.currency, l.interest, l.qualification,
        l.created_at, COALESCE(l.school_assigned, l.accepted_at) AS assigned_at, action.next_action_at, action.today,
        COALESCE(action.overdue_tasks, 0) AS overdue_tasks, meeting.meeting_at,
        COALESCE(brief.missing_briefs, 0) AS missing_briefs, COALESCE(brief.overdue_briefs, 0) AS overdue_briefs, brief.first_brief_due,
        COALESCE(contact.attempts, 0) AS attempts, COALESCE(contact.no_answer_calls, 0) AS no_answer_calls, COALESCE(contact.no_answer_days, 0) AS no_answer_days,
        newest.outcome AS latest_contact, l.qualification = 'QUALIFIED' OR EXISTS (
          SELECT 1 FROM "LeadActivity" a WHERE a."leadId" = l.id AND a.type IN ('LEAD_DETAILS_UPDATED', 'LEAD_CREATED')
            AND (a.metadata #>> '{changes,qualification,to}' = 'QUALIFIED' OR a.metadata->>'qualification' = 'QUALIFIED')
        ) AS ever_qualified,
        ARRAY_REMOVE(ARRAY[
          CASE WHEN COALESCE(
            CASE WHEN lower(btrim(l.student_name) COLLATE "und-x-icu") NOT IN ('', 'нужно изменить имя') AND "salesContactPhone"(l.student_name) IS NULL THEN l.student_name END,
            CASE WHEN l.role = 'student' AND lower(btrim(l.display_name) COLLATE "und-x-icu") NOT IN ('', 'нужно изменить имя')
              AND "salesContactPhone"(l.display_name) IS NULL THEN l.display_name END
          ) IS NULL THEN 'studentName' END,
          CASE WHEN COALESCE(NULLIF(btrim(l.city), ''), ${questionnaireCity()}) IS NULL THEN 'city' END,
          CASE WHEN l.admission_year IS NULL OR l.admission_year NOT BETWEEN 1900 AND 9999 THEN 'admissionYear' END,
          CASE WHEN NULLIF(btrim(l.decision_participants), '') IS NULL THEN 'decisionParticipants' END,
          CASE WHEN NULLIF(btrim(l.inquiry_request), '') IS NULL THEN 'inquiryRequest' END,
          CASE WHEN l.qualification IS DISTINCT FROM 'QUALIFIED' THEN 'qualification' END,
          CASE WHEN l.interest IS DISTINCT FROM true THEN 'familyInterestConfirmed' END
        ], NULL) AS missing_qualification_fields,
        f.price, f.gross, f.refunded, f.net, f.remaining, f.overdue, f.next_due, f.first_paid,
        f.signed_at, f.support_at, f.support_approver_id, f.contract_id, f.has_draft, f.financial_issue, f.offer_at, f.offer_due_at,
        h."submittedAt" AS handoff_submitted_at, h."approvedAt" AS handoff_approved_at, h."acceptedAt" AS handoff_accepted_at,
        h."missingReason" AS handoff_issue, pause."returnAt" AS pause_until, consultation.concerns AS family_concerns,
        (l.owner_id IS NOT NULL AND l.status <> 'REJECTED' AND l.stage IS DISTINCT FROM 'CLOSED_LOST'
          AND (l.status <> 'CONVERTED' OR f.support_at IS NULL OR f.remaining > 0)) AS active,
        COALESCE(h."missingReason", f.financial_issue, l.rejection_reason,
          CASE WHEN f.support_at IS NULL AND f.first_paid IS NOT NULL AND f.signed_at IS NULL THEN 'UNSIGNED'
            WHEN f.support_at IS NULL AND f.signed_at IS NOT NULL AND f.net * 2 < f.price THEN 'INITIAL_PAYMENT_NOT_MET'
            WHEN f.support_at IS NULL AND h."approvedAt" IS NOT NULL THEN 'AWAITING_EXPERT' END,
          consultation.concerns) AS reason
      FROM leads l JOIN balances f ON f.lead_id = l.id
      LEFT JOIN work action ON action.lead_id = l.id
      LEFT JOIN pending_meetings meeting ON meeting.lead_id = l.id
      LEFT JOIN brief_control brief ON brief.lead_id = l.id
      LEFT JOIN contact_control contact ON contact.lead_id = l.id
      LEFT JOIN "LeadSupportHandoff" h ON h."leadId" = l.id AND h."contractId" = l.contract_id AND h."expertUserId" = l.expert_id
      LEFT JOIN "SalesLeadPause" pause ON pause.id = l.pause_id
      LEFT JOIN LATERAL (
        SELECT s."rawPayload", s."normalizedPayload" FROM "LeadSubmission" s WHERE s."leadId" = l.id
          AND s."schemaVersion" IS DISTINCT FROM ${REPEAT_INQUIRY_SCHEMA_VERSION} AND NULLIF(btrim(l.city), '') IS NULL
        ORDER BY s."receivedAt" DESC, s.id DESC LIMIT 1
      ) submission ON TRUE ${cityAnswerJoin()}
      LEFT JOIN LATERAL (
        SELECT b.content->>'familyConcerns' AS concerns FROM "LeadExpertCall" c JOIN "LeadConsultationBrief" b ON b."callId" = c.id
        WHERE c."leadId" = l.id AND c.status = 'COMPLETED' AND c.outcome = 'FOLLOW_UP' AND b."submittedAt" <= ${now}
        ORDER BY COALESCE(c."heldAt", c."completedAt") DESC, c.id DESC, b.revision DESC LIMIT 1
      ) consultation ON l.stage IN ('CONSULTATION_COMPLETED', 'POTENTIAL_CLIENT')
      LEFT JOIN LATERAL (
        SELECT a.outcome::text FROM "LeadContactAttempt" a WHERE a."leadId" = l.id AND a."occurredAt" <= ${now}
        ORDER BY a."occurredAt" DESC, a.id DESC LIMIT 1
      ) newest ON TRUE
    ), matching AS (
      SELECT * FROM current_rows WHERE TRUE ${reportFilters(query)}
        ${range ? sql`AND ${inPeriod(sql`created_at`, range)}` : Prisma.empty}
    )
  `;
}
