import { Prisma } from "generated/prisma/client";
import type { SalesReportsQueryDto } from "../../api/dto/sales/sales-reports-query.dto";
import { CONSULTATION_BRIEF_SLA_MINUTES } from "../../domain/consultation-tasks";
import { dbDay, historicalDimension, inPeriod, liveAt, reportFilters, reportScope, sql, type Dimension, type ReportRange } from "./sales-report-scope";
import { reportContracts, reportMoney, reportOffers } from "./sales-report-finance";

export const reportMetrics = [
  "inboundReceived",
  "schoolReceived",
  "importedRows",
  "importedCreated",
  "importedLinked",
  "importedConflicts",
  "firstAssigned",
  "schoolAssigned",
  "firstAttempt",
  "firstAttemptDue",
  "firstAttemptOnTime",
  "firstAttemptLate",
  "firstAttemptMissing",
  "contactAttempts",
  "phoneCalls",
  "firstContact",
  "parentContacts",
  "interestConfirmed",
  "qualified",
  "stageEntered",
  "closedLost",
  "firstConsultationBooked",
  "consultationRequests",
  "consultationBookings",
  "consultationsPlanned",
  "consultationsHeld",
  "consultationNoShows",
  "consultationReschedules",
  "consultationCancelled",
  "consultationDeclined",
  "repeatConsultationsHeld",
  "briefDue",
  "briefOnTime",
  "briefLate",
  "briefMissing",
  "tasksCreated",
  "tasksCompleted",
  "taskDue",
  "taskOnTime",
  "taskLate",
  "taskOverdue",
  "callbacksScheduled",
  "callbacksCompleted",
  "callbacksOverdue",
  "offersAgreed",
  "contractsPrepared",
  "contractsSent",
  "signedContracts",
  "firstPaid",
  "payments",
  "refunds",
  "netCash",
  "handoffSubmitted",
  "handoffApproved",
  "handoffAccepted",
  "supportStarted",
] as const;
export type Metric = (typeof reportMetrics)[number];

type Fact = {
  lead: Prisma.Sql;
  at: Prisma.Sql;
  id?: Prisma.Sql;
  manager?: Prisma.Sql;
  expert?: Prisma.Sql;
  format?: Prisma.Sql;
  planned?: Prisma.Sql;
  package?: Prisma.Sql;
  currency?: Prisma.Sql;
  amount?: Prisma.Sql;
  minutes?: Prisma.Sql;
  stage?: Prisma.Sql;
  reason?: Prisma.Sql;
  source?: Prisma.Sql;
  school?: Prisma.Sql;
  batch?: Prisma.Sql;
  inquiryType?: Prisma.Sql;
};
function fact(metric: Metric | Prisma.Sql, f: Fact, from: Prisma.Sql) {
  const metricName = typeof metric === "string" ? sql`${metric}::text` : metric;
  const statement = sql`SELECT ${metricName} AS metric, ${f.lead} AS lead_id, ${f.at} AS at, (${f.id ?? f.lead})::text AS event_id,
    ${f.manager ?? sql`NULL::int`} AS manager_id, ${f.expert ?? sql`NULL::int`} AS expert_id,
    ${f.format ?? sql`NULL::text`} AS format, ${f.planned ?? sql`NULL::timestamp`} AS planned_at,
    ${f.package ?? sql`NULL::text`} AS package, ${f.currency ?? sql`NULL::text`} AS currency,
    ${f.amount ?? sql`NULL::numeric`} AS amount, ${f.minutes ?? sql`NULL::numeric`} AS minutes,
    ${f.stage ?? sql`NULL::text`} AS stage, ${f.reason ?? sql`NULL::text`} AS reason,
    ${f.source ?? sql`NULL::int`} AS source_id, ${f.school ?? sql`NULL::text`} AS school,
    ${f.batch ?? sql`NULL::text`} AS batch_id, ${f.inquiryType ?? sql`NULL::text`} AS inquiry_type
    ${from}`;
  return { metric: typeof metric === "string" ? metric : null, statement };
}

export const explicitDuplicate = sql`
  (lower(btrim(COALESCE(l.rejection_reason, '')) COLLATE "und-x-icu") IN ('duplicate', 'дубль', 'дубликат')
    OR EXISTS (SELECT 1 FROM "LeadActivity" d WHERE d."leadId" = l.id AND d.type = 'LEAD_REJECTED'
      AND (d.metadata->>'reasonCode' = 'DUPLICATE' OR d.metadata ? 'duplicateOfLeadId')))
`;

function assignmentFacts(now: Date) {
  return sql`
    assignments AS MATERIALIZED (
      SELECT l.id AS lead_id, LEAST(accepted."createdAt", l.school_assigned, l.accepted_at) AS at,
        COALESCE(accepted."actorUserId", l.school_manager, CASE WHEN history.found THEN history.previous ELSE l.owner_id END) AS manager_id,
        COALESCE((accepted.metadata->>'firstContactDueAt')::timestamptz AT TIME ZONE 'UTC', l.school_due, task."dueAt") AS due_at,
        COALESCE(accepted.id::text, l.id::text) AS id
      FROM leads l
      LEFT JOIN LATERAL (
        SELECT a.id, a."actorUserId", a."createdAt", a.metadata FROM "LeadActivity" a
        WHERE a."leadId" = l.id AND a.type = 'LEAD_ACCEPTED' AND a."createdAt" <= ${now}
        ORDER BY a."createdAt", a.id LIMIT 1
      ) accepted ON TRUE
      LEFT JOIN LATERAL (
        SELECT (a.metadata->>'previousManagerId')::int AS previous, true AS found FROM "LeadActivity" a
        WHERE a."leadId" = l.id AND a.type = 'LEAD_RESPONSIBLE_CHANGED' ORDER BY a."createdAt", a.id LIMIT 1
      ) history ON accepted.id IS NULL AND l.school_manager IS NULL AND l.accepted_at IS NOT NULL
      LEFT JOIN "LeadTask" task ON task."leadId" = l.id AND task."automationKey" = 'FIRST_CONTACT'
      WHERE LEAST(accepted."createdAt", l.school_assigned, l.accepted_at) <= ${now}
    ), attempts AS MATERIALIZED (
      SELECT a."leadId" AS lead_id, a.id, a."occurredAt" AS at, a."actorUserId" AS manager_id, a.channel::text,
        a.outcome::text, a.direction::text
      FROM "LeadContactAttempt" a JOIN leads l ON l.id = a."leadId"
      WHERE a."occurredAt" <= ${now} AND a.channel IS NOT NULL
        AND a.outcome NOT IN ('PARENT_NUMBER_MISSING', 'MESSAGE_CHANNEL_UNAVAILABLE')
    ), first_attempts AS (
      SELECT DISTINCT ON (lead_id) * FROM attempts ORDER BY lead_id, at, id
    ), first_after_assignment AS (
      SELECT DISTINCT ON (a.lead_id) a.lead_id, a.at, a.manager_id
      FROM attempts a JOIN assignments f ON f.lead_id = a.lead_id AND a.at >= f.at
      ORDER BY a.lead_id, a.at, a.id
    ), first_contacts AS (
      SELECT DISTINCT ON (lead_id) * FROM attempts WHERE outcome IN ('CONTACTED', 'CALL_BACK_REQUESTED', 'REFUSED')
      ORDER BY lead_id, at, id
    )`;
}

function consultationFacts(now: Date) {
  return sql`
    calls AS MATERIALIZED (
      SELECT c.id, c."leadId" AS lead_id, COALESCE(c."bookedByManagerId", initial."actorUserId") AS booker,
        c."expertUserId" AS expert_id, COALESCE((initial.metadata->>'expertUserId')::int, c."expertUserId") AS booking_expert_id,
        c.format::text, c."createdAt" AS requested_at,
        CASE WHEN NOT c."shortNotice" THEN c."createdAt" ELSE confirmation."createdAt" END AS booked_at,
        COALESCE((initial.metadata->>'startTime')::timestamptz AT TIME ZONE 'UTC', c."startTime") AS initial_planned_at,
        c."startTime" AS planned_at,
        c."respondedAt" AS responded_at, c."completedAt" AS completed_at, c."replacesCallId" AS replaces,
        c."isRepeat" AS is_repeat, c.status::text, c.outcome,
        CASE WHEN c.status = 'COMPLETED' AND c.outcome = 'FOLLOW_UP'
          AND c."startTime" <= COALESCE(c."heldAt", c."completedAt") AND c."completedAt" <= ${now}
         THEN COALESCE(c."heldAt", c."completedAt") END AS held_at
      FROM "LeadExpertCall" c JOIN leads l ON l.id = c."leadId"
      LEFT JOIN LATERAL (
        SELECT a."actorUserId", a.metadata FROM "LeadActivity" a WHERE a."leadId" = c."leadId"
          AND a.type = 'EXPERT_CALL_REQUESTED' AND a.metadata->>'callId' = c.id::text ORDER BY a."createdAt", a.id LIMIT 1
      ) initial ON TRUE
      LEFT JOIN LATERAL (
        SELECT a."createdAt" FROM "LeadActivity" a WHERE a."leadId" = c."leadId" AND c."shortNotice"
          AND a.type = 'EXPERT_CALL_CONFIRMED' AND a.metadata->>'callId' = c.id::text AND a."createdAt" <= ${now}
        ORDER BY a."createdAt", a.id LIMIT 1
      ) confirmation ON TRUE
      WHERE c."createdAt" <= ${now}
    ), first_bookings AS (
      SELECT DISTINCT ON (lead_id) * FROM calls WHERE booked_at IS NOT NULL ORDER BY lead_id, booked_at, id
    ), held_calls AS (
      SELECT c.*, ROW_NUMBER() OVER (PARTITION BY c.lead_id ORDER BY c.held_at, c.id) AS held_number
      FROM calls c WHERE c.held_at IS NOT NULL
    ), call_schedule_changes AS (
      SELECT changes.* FROM (
        SELECT a.id, a.type, c.lead_id, c.expert_id, c.format, a."actorUserId" AS manager_id, a."createdAt" AS at,
          (a.metadata->>'startTime')::timestamptz AT TIME ZONE 'UTC' AS planned_at,
          COALESCE(a.metadata->>'previousStartTime', LAG(a.metadata->>'startTime') OVER (PARTITION BY c.id ORDER BY a."createdAt", a.id)) AS previous_start,
          COALESCE(a.metadata->>'previousEndTime', LAG(a.metadata->>'endTime') OVER (PARTITION BY c.id ORDER BY a."createdAt", a.id)) AS previous_end,
          a.metadata->>'startTime' AS start_time, a.metadata->>'endTime' AS end_time
        FROM calls c JOIN "LeadActivity" a ON a."leadId" = c.lead_id AND a.metadata->>'callId' = c.id::text
        WHERE a.type IN ('EXPERT_CALL_REQUESTED', 'EXPERT_CALL_UPDATED') AND a."createdAt" <= ${now}
      ) changes WHERE changes.type = 'EXPERT_CALL_UPDATED' AND changes.previous_start IS NOT NULL
        AND (changes.previous_start, changes.previous_end) IS DISTINCT FROM (changes.start_time, changes.end_time)
    ), briefs AS (
      SELECT c.*, c.held_at + (${CONSULTATION_BRIEF_SLA_MINUTES}::int * INTERVAL '1 minute') AS due_at,
        b."submittedAt" AS submitted_at
      FROM calls c LEFT JOIN LATERAL (
        SELECT x."submittedAt" FROM "LeadConsultationBrief" x WHERE x."callId" = c.id AND x."submittedAt" <= ${now}
        ORDER BY x.revision LIMIT 1
      ) b ON TRUE WHERE c.held_at IS NOT NULL
    )`;
}

function activityFacts(now: Date) {
  return sql`
    milestones AS (
      SELECT DISTINCT ON (fact.lead_id, fact.metric, fact.stage)
        fact.lead_id, fact.id, fact.manager_id, fact.at, fact.metric, fact.stage
      FROM (
        SELECT a."leadId" AS lead_id, a.id, a."actorUserId" AS manager_id, a."createdAt" AS at, mark.metric, mark.stage
        FROM "LeadActivity" a JOIN leads l ON l.id = a."leadId"
        CROSS JOIN LATERAL (VALUES
          ('interestConfirmed', (a.type = 'LEAD_DETAILS_UPDATED' AND a.metadata #>> '{changes,familyInterestConfirmed,to}' = 'true')
            OR (a.type = 'LEAD_CREATED' AND a.metadata->>'familyInterestConfirmed' = 'true'), NULL::text),
          ('qualified', (a.type = 'LEAD_DETAILS_UPDATED' AND a.metadata #>> '{changes,qualification,to}' = 'QUALIFIED')
            OR (a.type = 'LEAD_CREATED' AND a.metadata->>'qualification' = 'QUALIFIED'), NULL::text),
          ('stageEntered', true, CASE WHEN a.type = 'LEAD_SALES_STAGE_CHANGED' THEN a.metadata->>'to'
            WHEN a.type = 'LEAD_ACCEPTED' THEN a.metadata->>'salesStage'
            WHEN a.type = 'LEAD_CREATED' THEN COALESCE(a.metadata->>'salesStage', CASE WHEN a."actorUserId" IS NULL
              AND a.metadata->>'source' IN ('express', 'landing-calculator', 'legacy-contact-form', 'whatsapp') THEN 'UNPROCESSED' END) END)
        ) mark(metric, included, stage)
        WHERE a.type IN ('LEAD_DETAILS_UPDATED', 'LEAD_CREATED', 'LEAD_SALES_STAGE_CHANGED', 'LEAD_ACCEPTED')
          AND a."createdAt" <= ${now} AND mark.included AND (mark.metric <> 'stageEntered' OR mark.stage IS NOT NULL)
        UNION ALL
        SELECT l.id, s.id, l.creator_id, s."receivedAt", mark.metric, mark.stage
        FROM leads l JOIN "LeadSubmission" s ON s."leadId" = l.id AND s."schemaVersion" = 'office-manual-v2'
        CROSS JOIN LATERAL (VALUES
          ('interestConfirmed', s."rawPayload"->>'familyInterestConfirmed' = 'true', NULL::text),
          ('qualified', s."rawPayload"->>'qualification' = 'QUALIFIED', NULL::text),
          ('stageEntered', true, COALESCE(s."rawPayload"->>'salesStage', 'UNPROCESSED'))
        ) mark(metric, included, stage)
        WHERE s."receivedAt" <= ${now} AND mark.included
        UNION ALL
        SELECT l.id, 0, NULL::int, l.cohort_at, 'stageEntered', CASE WHEN l.inquiry_type = 'SCHOOL_BASE' THEN 'SCHOOL_BASE' ELSE 'UNPROCESSED' END
        FROM leads l WHERE l.inquiry_type = 'SCHOOL_BASE' AND l.batch_id IS NOT NULL AND l.cohort_at <= ${now}
        UNION ALL
        SELECT l.id, 0, a.manager_id, l.school_assigned, 'stageEntered', 'SCHOOL_BASE'
        FROM leads l JOIN assignments a ON a.lead_id = l.id
        WHERE l.school_assigned IS NOT NULL AND l.school_assigned <= ${now}
      ) fact ORDER BY fact.lead_id, fact.metric, fact.stage, fact.at, fact.id
    )`;
}

function acquisitionEvents(now: Date, query: SalesReportsQueryDto) {
  const lead = { lead: sql`l.id`, at: sql`l.cohort_at` };
  const assigned = { lead: sql`a.lead_id`, at: sql`a.at`, id: sql`a.id`, manager: sql`a.manager_id`, planned: sql`a.due_at` };
  const imported = {
    lead: sql`row."leadId"`,
    at: sql`b."createdAt"`,
    id: sql`row."externalRowId"`,
    source: sql`b."sourceId"`,
    school: sql`b."schoolName"`,
    batch: sql`b.id`,
    inquiryType: sql`'SCHOOL_BASE'::text`,
  };
  const importFrom = sql`
    FROM "SchoolLeadImportRow" row JOIN "SchoolLeadImportBatch" b ON b.id = row."batchId"
    WHERE b."createdAt" <= ${now}
      ${query.batchId === undefined ? Prisma.empty : sql`AND b.id = ${query.batchId}`}
      ${query.sourceId === undefined ? Prisma.empty : sql`AND b."sourceId" = ${query.sourceId}`}
      ${query.school === undefined ? Prisma.empty : sql`AND b."schoolName" = ${query.school}`}
      ${query.studentId === undefined && query.service === undefined ? Prisma.empty : sql`AND row."leadId" IN (SELECT id FROM leads)`}
  `;
  const resolvedHere = sql`COALESCE(row.resolution->>'batchId' = b.id AND row.resolution->>'externalRowId' = row."externalRowId", false)`;
  return [
    fact("inboundReceived", lead, sql`FROM leads l WHERE l.inquiry_type = 'INBOUND' AND l.cohort_at <= ${now}`),
    fact("schoolReceived", lead, sql`FROM leads l WHERE l.inquiry_type = 'SCHOOL_BASE' AND l.cohort_at <= ${now}`),
    fact("importedRows", imported, importFrom),
    fact("importedCreated", imported, sql`${importFrom} AND row.outcome = 'CREATED' AND NOT ${resolvedHere}`),
    fact("importedLinked", imported, sql`${importFrom} AND row.outcome = 'LINKED' AND NOT ${resolvedHere}`),
    fact("importedConflicts", imported, sql`${importFrom} AND (row.outcome = 'REVIEW_REQUIRED' OR ${resolvedHere})`),
    fact(
      "firstAssigned",
      {
        ...assigned,
        batch: sql`l.school_assignment_batch`,
        minutes: sql`CASE WHEN a.at >= l.cohort_at THEN EXTRACT(EPOCH FROM (a.at - l.cohort_at)) / 60
      WHEN a.manager_id = l.creator_id AND a.at = l.accepted_at THEN 0 END`,
      },
      sql`FROM assignments a JOIN leads l ON l.id = a.lead_id`,
    ),
    fact(
      "schoolAssigned",
      { lead: sql`l.id`, at: sql`l.school_assigned`, manager: sql`l.school_manager`, planned: sql`l.school_due`, batch: sql`l.school_assignment_batch` },
      sql`FROM leads l WHERE l.school_assigned <= ${now}`,
    ),
  ];
}

function contactEvents(now: Date) {
  const attempt = { lead: sql`a.lead_id`, at: sql`a.at`, id: sql`a.id`, manager: sql`a.manager_id`, reason: sql`a.outcome` };
  const deadline = { lead: sql`a.lead_id`, at: sql`a.due_at`, id: sql`a.id`, manager: sql`a.manager_id`, planned: sql`a.due_at` };
  const sla = sql`FROM assignments a LEFT JOIN first_after_assignment f ON f.lead_id = a.lead_id WHERE a.due_at IS NOT NULL`;
  return [
    fact("firstAttempt", attempt, sql`FROM first_attempts a`),
    fact("firstContact", attempt, sql`FROM first_contacts a`),
    fact("contactAttempts", attempt, sql`FROM attempts a`),
    fact("phoneCalls", attempt, sql`FROM attempts a WHERE a.channel = 'PHONE' AND a.direction = 'OUTBOUND'`),
    fact(
      "parentContacts",
      attempt,
      sql`FROM attempts a JOIN leads l ON l.id = a.lead_id ${historicalDimension("role", sql`a.at`)}
      WHERE a.outcome IN ('CONTACTED', 'CALL_BACK_REQUESTED', 'REFUSED') AND (CASE WHEN role_history.found THEN role_history.value ELSE l.role END) = 'parent'`,
    ),
    fact("firstAttemptDue", deadline, sla),
    fact("firstAttemptOnTime", deadline, sql`${sla} AND f.at <= a.due_at`),
    fact("firstAttemptLate", deadline, sql`${sla} AND f.at > a.due_at`),
    fact("firstAttemptMissing", deadline, sql`${sla} AND f.at IS NULL AND a.due_at <= ${now}`),
    fact(
      sql`m.metric`,
      { lead: sql`m.lead_id`, at: sql`m.at`, id: sql`m.id`, manager: sql`CASE WHEN m.metric <> 'stageEntered' THEN m.manager_id END`, stage: sql`m.stage` },
      sql`FROM milestones m`,
    ),
    fact(
      "closedLost",
      { lead: sql`l.id`, at: sql`l.rejected_at`, reason: sql`l.rejection_reason`, stage: sql`'CLOSED_LOST'::text` },
      sql`FROM leads l WHERE l.rejected_at <= ${now} AND NOT ${explicitDuplicate}`,
    ),
  ];
}

function appointmentEvents(now: Date) {
  const call = { lead: sql`c.lead_id`, id: sql`c.id`, expert: sql`c.expert_id`, format: sql`c.format`, planned: sql`c.planned_at`, reason: sql`c.outcome` };
  const booked = { ...call, at: sql`c.booked_at`, manager: sql`c.booker`, expert: sql`c.booking_expert_id`, planned: sql`c.initial_planned_at` };
  const held = { ...call, at: sql`c.held_at` };
  const outcome = { ...call, at: sql`c.completed_at` };
  const due = { ...call, at: sql`c.due_at` };
  return [
    fact("firstConsultationBooked", booked, sql`FROM first_bookings c`),
    fact("consultationRequests", { ...booked, at: sql`c.requested_at` }, sql`FROM calls c`),
    fact("consultationBookings", booked, sql`FROM calls c WHERE c.booked_at IS NOT NULL`),
    fact("consultationsPlanned", { ...call, at: sql`c.planned_at` }, sql`FROM calls c WHERE c.booked_at IS NOT NULL AND c.status IN ('REQUESTED', 'CONFIRMED', 'COMPLETED')`),
    fact("consultationsHeld", held, sql`FROM calls c WHERE c.held_at IS NOT NULL`),
    fact("consultationNoShows", outcome, sql`FROM calls c WHERE c.outcome = 'NO_SHOW'`),
    fact("consultationReschedules", outcome, sql`FROM calls c WHERE c.outcome = 'RESCHEDULED'`),
    fact(
      "consultationReschedules",
      booked,
      sql`FROM calls c JOIN calls prior ON prior.id = c.replaces WHERE prior.outcome IS DISTINCT FROM 'RESCHEDULED' AND c.booked_at IS NOT NULL`,
    ),
    fact("consultationReschedules", { ...call, at: sql`c.at`, manager: sql`c.manager_id`, reason: sql`'RESCHEDULED'::text` }, sql`FROM call_schedule_changes c`),
    fact("consultationCancelled", outcome, sql`FROM calls c WHERE c.outcome = 'CANCELLED'`),
    fact(
      "consultationCancelled",
      { ...call, at: sql`a."createdAt"`, reason: sql`a.metadata->>'reason'` },
      sql`FROM calls c JOIN "LeadActivity" a
      ON a."leadId" = c.lead_id AND a.type = 'EXPERT_CALL_CANCELLED' AND a.metadata->>'callId' = c.id::text
      WHERE c.status = 'CANCELLED' AND c.outcome IS DISTINCT FROM 'CANCELLED' AND a."createdAt" <= ${now}`,
    ),
    fact("consultationDeclined", { ...call, at: sql`c.responded_at` }, sql`FROM calls c WHERE c.status = 'DECLINED'`),
    fact("repeatConsultationsHeld", held, sql`FROM held_calls c WHERE COALESCE(c.is_repeat, c.held_number > 1)`),
    fact("briefDue", due, sql`FROM briefs c`),
    fact("briefOnTime", due, sql`FROM briefs c WHERE c.submitted_at <= c.due_at`),
    fact("briefLate", due, sql`FROM briefs c WHERE c.submitted_at > c.due_at`),
    fact("briefMissing", due, sql`FROM briefs c WHERE c.submitted_at IS NULL AND c.due_at <= ${now}`),
  ];
}

function taskFacts(now: Date) {
  return sql`
    task_audit_completions AS (
      SELECT DISTINCT ON (a."leadId", a.metadata->>'taskId') a."leadId" AS lead_id, a.metadata->>'taskId' AS task_id,
        a."actorUserId" AS actor_id, (a.metadata#>>'{after,completedAt}')::timestamptz AT TIME ZONE 'UTC' AS completed_at,
        (a.metadata#>>'{after,dueAt}')::timestamptz AT TIME ZONE 'UTC' AS due_at
      FROM "LeadActivity" a JOIN leads l ON l.id = a."leadId" WHERE a.type = 'LEAD_TASK_UPDATED' AND a."createdAt" <= ${now}
        AND a.metadata#>>'{before,completedAt}' IS NULL AND a.metadata#>>'{after,completedAt}' IS NOT NULL
      ORDER BY a."leadId", a.metadata->>'taskId', (a.metadata#>>'{after,completedAt}')::timestamptz, a.id
    ), report_tasks AS MATERIALIZED (
      SELECT t."leadId" AS lead_id, t.id::text AS id, t."createdAt" AS created_at, t."dueAt" AS scheduled_for,
        t."completedAt" AS currently_completed_at, t."cancelledAt" AS cancelled_at, t."assigneeId" AS current_assignee,
        COALESCE(a.due_at, t."dueAt") AS due_at, COALESCE(a.completed_at, t."completedAt") AS completed_at, a.actor_id AS completed_by
      FROM "LeadTask" t JOIN leads l ON l.id = t."leadId" LEFT JOIN task_audit_completions a ON a.lead_id = t."leadId" AND a.task_id = t.id::text
      WHERE t."createdAt" <= ${now} AND COALESCE(t."automationKey", '') NOT LIKE 'CALL:%:MEETING'
        AND COALESCE(t."automationKey", '') NOT LIKE 'CALL:%:BRIEF' AND COALESCE(t."automationKey", '') NOT LIKE 'SUPPORT_HANDOFF:EXPERT:%'
      UNION ALL
      SELECT l.id, removed.metadata->>'taskId', created."createdAt", (removed.metadata->>'dueAt')::timestamptz AT TIME ZONE 'UTC',
        (removed.metadata->>'completedAt')::timestamptz AT TIME ZONE 'UTC', removed."createdAt", NULL::int,
        COALESCE(a.due_at, (removed.metadata->>'dueAt')::timestamptz AT TIME ZONE 'UTC'),
        COALESCE(a.completed_at, (removed.metadata->>'completedAt')::timestamptz AT TIME ZONE 'UTC'), a.actor_id
      FROM leads l JOIN "LeadActivity" removed ON removed."leadId" = l.id AND removed.type = 'LEAD_TASK_DELETED'
      LEFT JOIN "LeadActivity" created ON created."leadId" = l.id AND created.type = 'LEAD_TASK_CREATED' AND created.metadata->>'taskId' = removed.metadata->>'taskId'
      LEFT JOIN task_audit_completions a ON a.lead_id = l.id AND a.task_id = removed.metadata->>'taskId'
      WHERE removed."createdAt" <= ${now}
    )`;
}

function taskEvents(now: Date) {
  const task = { lead: sql`t.lead_id`, id: sql`t.id`, planned: sql`t.due_at` };
  const deadline = { ...task, at: sql`t.due_at` };
  const callback = { lead: sql`c."leadId"`, id: sql`c.id`, planned: sql`c."scheduledFor"` };
  const callbacks = sql`FROM "LeadCallback" c JOIN leads l ON l.id = c."leadId"`;
  return [
    fact("tasksCreated", { ...task, at: sql`t.created_at` }, sql`FROM report_tasks t`),
    fact("tasksCompleted", { ...task, at: sql`t.completed_at`, manager: sql`t.completed_by` }, sql`FROM report_tasks t WHERE t.completed_at <= ${now}`),
    fact("taskDue", deadline, sql`FROM report_tasks t WHERE t.cancelled_at IS NULL OR t.cancelled_at > t.due_at`),
    fact("taskOnTime", deadline, sql`FROM report_tasks t WHERE t.completed_at <= t.due_at AND t.completed_at <= ${now}`),
    fact("taskLate", deadline, sql`FROM report_tasks t WHERE t.completed_at > t.due_at AND t.completed_at <= ${now}`),
    fact(
      "taskOverdue",
      { ...task, at: sql`t.scheduled_for`, planned: sql`t.scheduled_for`, manager: sql`t.current_assignee` },
      sql`FROM report_tasks t WHERE t.cancelled_at IS NULL AND t.currently_completed_at IS NULL AND t.scheduled_for <= ${now}`,
    ),
    fact("callbacksScheduled", { ...callback, at: sql`c."createdAt"` }, sql`${callbacks} WHERE c."createdAt" <= ${now}`),
    fact("callbacksCompleted", { ...callback, at: sql`c."completedAt"` }, sql`${callbacks} WHERE c."completedAt" <= ${now}`),
    fact(
      "callbacksOverdue",
      { ...callback, at: sql`c."scheduledFor"`, manager: sql`c."salesManagerId"` },
      sql`${callbacks} WHERE c.status = 'SCHEDULED' AND c."scheduledFor" <= ${now}`,
    ),
  ];
}

function commercialEvents(now: Date) {
  const offer = {
    lead: sql`o.lead_id`,
    id: sql`o.id`,
    at: sql`o.at`,
    manager: sql`o.manager_id`,
    package: sql`o.package`,
    planned: sql`o.next_at`,
    currency: sql`o.currency`,
    amount: sql`o.amount`,
  };
  const payment = { lead: sql`p.lead_id`, id: sql`p.id`, at: sql`p.at`, currency: sql`p.currency`, amount: sql`p.amount` };
  const handoff = { lead: sql`h."leadId"`, expert: sql`h."expertUserId"` };
  const activity = { lead: sql`a."leadId"`, id: sql`a.id`, at: sql`a."createdAt"` };
  const recorded = sql`FROM "LeadActivity" a JOIN leads l ON l.id = a."leadId" WHERE a."createdAt" <= ${now}`;
  return [
    fact("offersAgreed", offer, sql`FROM first_offers o`),
    fact("contractsPrepared", activity, sql`${recorded} AND a.type = 'CONTRACT_PREPARED'`),
    fact(
      "contractsPrepared",
      { lead: sql`t.lead_id`, at: sql`COALESCE(t.draft_at, t.contract_at)` },
      sql`FROM contract_terms t WHERE COALESCE(t.draft_at, t.contract_at) <= ${now}
        AND NOT EXISTS (SELECT 1 FROM "LeadActivity" a WHERE a."leadId" = t.lead_id AND a.type = 'CONTRACT_PREPARED')`,
    ),
    fact(
      "contractsSent",
      { ...activity, at: sql`(a.metadata->>'sentAt')::timestamptz AT TIME ZONE 'UTC'` },
      sql`${recorded} AND a.type = 'CONTRACT_SENT' AND a.metadata->>'sentAt' IS NOT NULL`,
    ),
    fact(
      "signedContracts",
      { lead: sql`t.lead_id`, at: sql`t.signed_at`, id: sql`COALESCE(t.contract_id, t.lead_id::text)`, amount: sql`t.price`, currency: sql`t.currency`, package: sql`t.package` },
      sql`FROM contract_terms t WHERE t.signed_at IS NOT NULL`,
    ),
    fact("firstPaid", payment, sql`FROM first_payments p`),
    fact("payments", payment, sql`FROM money p WHERE NOT p.refund`),
    fact("refunds", payment, sql`FROM money p WHERE p.refund`),
    fact("netCash", { ...payment, amount: sql`CASE WHEN p.refund THEN -p.amount ELSE p.amount END` }, sql`FROM money p`),
    fact(
      "handoffSubmitted",
      { ...activity, manager: sql`a."actorUserId"`, expert: sql`(a.metadata->>'expertUserId')::int` },
      sql`${recorded} AND a.type = 'SUPPORT_HANDOFF_SUBMITTED'`,
    ),
    fact(
      "handoffSubmitted",
      { ...handoff, at: sql`h."submittedAt"`, manager: sql`h."submittedById"` },
      sql`FROM "LeadSupportHandoff" h JOIN leads l ON l.id = h."leadId" WHERE h."submittedAt" <= ${now}
        AND NOT EXISTS (SELECT 1 FROM "LeadActivity" a WHERE a."leadId" = h."leadId" AND a.type = 'SUPPORT_HANDOFF_SUBMITTED')`,
    ),
    fact("handoffApproved", { ...activity, expert: sql`(a.metadata->>'expertUserId')::int` }, sql`${recorded} AND a.type = 'SUPPORT_HANDOFF_APPROVED'`),
    fact(
      "handoffApproved",
      { ...handoff, at: sql`h."approvedAt"` },
      sql`FROM "LeadSupportHandoff" h JOIN leads l ON l.id = h."leadId" WHERE h."approvedAt" <= ${now}
        AND NOT EXISTS (SELECT 1 FROM "LeadActivity" a WHERE a."leadId" = h."leadId" AND a.type = 'SUPPORT_HANDOFF_APPROVED')`,
    ),
    fact("handoffAccepted", { ...handoff, at: sql`h."acceptedAt"` }, sql`FROM "LeadSupportHandoff" h JOIN leads l ON l.id = h."leadId" WHERE h."acceptedAt" <= ${now}`),
    fact(
      "supportStarted",
      { lead: sql`t.lead_id`, at: sql`t.support_at`, expert: sql`COALESCE(h."expertUserId", l.expert_id)` },
      sql`FROM contract_terms t JOIN leads l ON l.id = t.lead_id LEFT JOIN "LeadSupportHandoff" h ON h."leadId" = t.lead_id WHERE t.support_at <= ${now}`,
    ),
  ];
}

export const cohortMetricKeys = {
  firstAttempt: "attempted",
  interestConfirmed: "interested",
  qualified: "qualified",
  consultationsHeld: "held",
  offersAgreed: "offered",
  firstPaid: "paid",
  closedLost: "lost",
} as const;

export function reportEventSources(query: SalesReportsQueryDto, now: Date, only?: Metric[], cohort?: ReportRange) {
  // Literal metric names enable the planner to skip unrelated event branches for drill-downs.
  const facts = [...acquisitionEvents(now, query), ...contactEvents(now), ...appointmentEvents(now), ...taskEvents(now), ...commercialEvents(now)];
  const selected = facts.filter(fact => !only || fact.metric === null || only.includes(fact.metric));
  return sql`
    ${reportScope(query, false, cohort)}, ${assignmentFacts(now)}, ${consultationFacts(now)}, ${activityFacts(now)},
    ${reportMoney(now)}, ${reportOffers(now)}, ${reportContracts(now)}, ${taskFacts(now)},
    events AS (${Prisma.join(
      selected.map(fact => fact.statement),
      " UNION ALL ",
    )})
  `;
}

export function reportEventRows(query: SalesReportsQueryDto, now: Date, range: ReportRange, groups: Dimension[], metric?: Metric) {
  const manager = groups.includes("manager") || query.managerId !== undefined || metric !== undefined;
  const branch = groups.includes("branch") || query.branch !== undefined || metric !== undefined;
  return sql`
    WITH ${reportEventSources(query, now, metric ? [metric] : undefined)},
    period_events AS MATERIALIZED (
      SELECT e.* FROM events e WHERE ${inPeriod(sql`e.at`, range)}
        ${metric === undefined ? Prisma.empty : sql`AND e.metric = ${metric}`}
    ), event_rows AS (
      SELECT e.metric, e.lead_id, e.event_id, e.at, e.planned_at, e.amount, e.minutes, e.stage, e.reason, e.currency, e.expert_id, e.format,
        COALESCE(e.manager_id, CASE WHEN owner_history.found THEN owner_history.value::int ELSE assignment.manager_id END) AS manager_id,
        CASE WHEN branch_history.found THEN branch_history.value ELSE l.branch END AS branch,
        COALESCE(e.source_id, l.source_id) AS source_id, COALESCE(e.school, l.school) AS school,
        COALESCE(e.batch_id, l.batch_id) AS batch_id, COALESCE(e.inquiry_type, l.inquiry_type) AS inquiry_type,
        l.student_id, l.service, COALESCE(e.package, offer.package) AS package,
        ${dbDay(sql`e.at`)} AS day, ${dbDay(sql`e.planned_at`)} AS planned_day
      FROM period_events e LEFT JOIN leads l ON l.id = e.lead_id
      LEFT JOIN assignments assignment ON assignment.lead_id = e.lead_id AND assignment.at <= e.at
      LEFT JOIN first_offers offer ON offer.lead_id = e.lead_id
      ${historicalDimension("owner", sql`e.at`, manager, sql`e.manager_id IS NULL`)}
      ${historicalDimension("branch", sql`e.at`, branch)}
      WHERE l.id IS NULL OR ${liveAt(sql`e.at`)}
    ), matching AS (SELECT * FROM event_rows WHERE TRUE ${reportFilters(query)})
  `;
}
