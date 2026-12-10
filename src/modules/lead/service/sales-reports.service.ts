import { BadRequestException, ForbiddenException, Injectable } from "@nestjs/common";
import { Prisma } from "generated/prisma/client";
import { pageBounds } from "src/common/dto/page-query.dto";
import { OXUS_TIMEZONE } from "src/common/calendar/work-calendar";
import { PrismaService } from "src/database/prisma.service";
import type { SalesReportsQueryDto } from "../api/dto/sales/sales-reports-query.dto";
import { COMPANY_DIRECTOR_ROLE, LEAD_PERMISSION, SALES_DIRECTOR_ROLE } from "../domain/lead.constants";
import { reportCurrentRows, worklists, type Worklist } from "../repository/reporting/sales-report-current";
import { cohortMetricKeys, explicitDuplicate, reportEventRows, reportEventSources, reportMetrics, type Metric } from "../repository/reporting/sales-report-events";
import {
  checkReportFilters,
  cohortDimensions,
  currentDimensions,
  dbDay,
  eventDimensions,
  groupDimensions,
  historicalDimension,
  reportFilters,
  reportGroup,
  reportRange,
  sql,
} from "../repository/reporting/sales-report-scope";

const reportRoles = [SALES_DIRECTOR_ROLE, COMPANY_DIRECTOR_ROLE];
const worklistNames = Object.keys(worklists) as Worklist[];

@Injectable()
export class SalesReportsService {
  constructor(private readonly prisma: PrismaService) {}

  async catalog(userId: number) {
    await this.authorize(this.prisma, userId);
    return {
      timezone: OXUS_TIMEZONE,
      metrics: reportMetrics,
      worklists: worklistNames,
      dimensions: {
        events: eventDimensions,
        cohorts: cohortDimensions,
        worklists: currentDimensions,
        balances: currentDimensions,
      },
    };
  }

  events(userId: number, query: SalesReportsQueryDto, selected?: string) {
    checkReportFilters(query, eventDimensions);
    const groups = groupDimensions(query, eventDimensions);
    const range = reportRange(query, true);
    const now = new Date();
    if (selected !== undefined && !reportMetrics.some(metric => metric === selected)) throw new BadRequestException("Unknown reporting metric");
    const scope = reportEventRows(query, now, range, groups, selected as Metric | undefined);
    const definition = selected
      ? sql`
        SELECT metric, lead_id AS "leadId", event_id AS "eventId", at AT TIME ZONE 'UTC' AS "occurredAt",
          planned_at AT TIME ZONE 'UTC' AS "plannedAt", manager_id AS "managerId", branch, source_id AS "sourceId",
          school, batch_id AS "batchId", inquiry_type AS "inquiryType", expert_id AS "expertId", format, stage, reason,
          package, currency, trim_scale(amount)::text AS amount, round(minutes, 2)::float8 AS minutes
        FROM matching`
      : sql`
        SELECT metric, ${reportGroup(groups)} AS "group", currency, COUNT(*)::int AS events,
          COUNT(DISTINCT lead_id)::int AS deals, trim_scale(SUM(amount))::text AS amount,
          ROUND(AVG(minutes), 2)::float8 AS "averageMinutes"
        FROM matching GROUP BY metric, "group", currency`;
    const order = selected ? sql`"occurredAt" DESC, "leadId" ASC NULLS LAST, "batchId" ASC NULLS LAST, "eventId" ASC` : sql`metric, "group", currency`;
    return this.page(userId, query, scope, definition, order, { from: range.from, to: range.to, asOf: now });
  }

  cohorts(userId: number, query: SalesReportsQueryDto) {
    checkReportFilters(query, cohortDimensions);
    const groups = groupDimensions(query, cohortDimensions);
    const range = reportRange(query, true);
    const now = new Date();
    const metricKeys = Object.entries(cohortMetricKeys);
    const cohortSums = Prisma.join(metricKeys.flatMap(([metric, name]) => [sql`${name}::text`, sql`COUNT(*) FILTER (WHERE evidence ? ${metric})::int`]));
    const rates = Prisma.join(
      metricKeys.flatMap(([metric, name]) => [sql`${name}::text`, sql`ROUND(100.0 * COUNT(*) FILTER (WHERE evidence ? ${metric}) / NULLIF(COUNT(*), 0), 2)`]),
    );
    // Assignments and milestone rows are subsets of their respective cohorts. The full joins preserve that scope
    // and avoid nested-loop plans when PostgreSQL underestimates the size of a school acquisition period.
    const scope = sql`
      WITH ${reportEventSources(query, now, Object.keys(cohortMetricKeys) as Metric[], range)},
      cohort AS MATERIALIZED (
        SELECT l.id, l.cohort_at, l.source_id, l.school, l.batch_id, l.inquiry_type, l.service, assignment.manager_id,
          CASE WHEN branch_history.found THEN branch_history.value ELSE l.branch END AS branch, ${dbDay(sql`l.cohort_at`)} AS day,
          l.cohort_at <= ${now} AND NOT ${explicitDuplicate} AS eligible
        FROM leads l FULL JOIN assignments assignment ON assignment.lead_id = l.id
        ${historicalDimension("branch", sql`l.cohort_at`, groups.includes("branch") || query.branch !== undefined)}
      ), matching AS (SELECT * FROM cohort WHERE eligible ${reportFilters(query)}),
      milestones_by_deal AS (
        SELECT e.lead_id, jsonb_object_agg(e.metric, true) AS evidence
        FROM events e JOIN matching m ON m.id = e.lead_id AND e.at >= m.cohort_at
        WHERE e.metric = ANY(${Object.keys(cohortMetricKeys)}::text[]) AND e.at <= ${now}
        GROUP BY e.lead_id
      )`;
    const definition = sql`
      SELECT ${reportGroup(groups)} AS "group",
        jsonb_build_object('cohort', COUNT(*)::int, ${cohortSums}) AS counts,
        jsonb_build_object(${rates}) AS "conversionPercent"
      FROM matching FULL JOIN milestones_by_deal ON milestones_by_deal.lead_id = matching.id
      GROUP BY "group"`;
    return this.page(userId, query, scope, definition, sql`"group"`, { from: range.from, to: range.to, asOf: now });
  }

  lists(userId: number, query: SalesReportsQueryDto, listName?: string) {
    checkReportFilters(query, currentDimensions);
    const groups = groupDimensions(query, currentDimensions);
    const range = reportRange(query, false);
    const now = new Date();
    if (listName !== undefined && !worklistNames.some(list => list === listName)) throw new BadRequestException("Unknown Sales worklist");
    const scope = reportCurrentRows(query, now, range);
    const rows = listName
      ? sql`
        SELECT lead_id AS "leadId", manager_id AS "managerId", expert_id AS "expertId", student_id AS "studentId", source_id AS "sourceId",
          branch, school, batch_id AS "batchId", inquiry_type AS "inquiryType", stage, package, interest, qualification, reason,
          next_action_at AT TIME ZONE 'UTC' AS "nextActionAt", assigned_at AT TIME ZONE 'UTC' AS "assignedAt",
          meeting_at AT TIME ZONE 'UTC' AS "meetingAt", first_brief_due AT TIME ZONE 'UTC' AS "briefDueAt",
          offer_due_at AT TIME ZONE 'UTC' AS "offerDueAt", pause_until AT TIME ZONE 'UTC' AS "pauseUntil",
          contract_id AS "contractId", signed_at AT TIME ZONE 'UTC' AS "signedAt", first_paid AT TIME ZONE 'UTC' AS "firstPaidAt",
          handoff_submitted_at AT TIME ZONE 'UTC' AS "handoffSubmittedAt", handoff_approved_at AT TIME ZONE 'UTC' AS "handoffApprovedAt",
          handoff_accepted_at AT TIME ZONE 'UTC' AS "handoffAcceptedAt", support_at AT TIME ZONE 'UTC' AS "supportStartedAt",
          attempts, no_answer_calls AS "noAnswerCalls", no_answer_days AS "noAnswerDays", overdue_tasks AS "overdueTasks", missing_briefs AS "missingBriefs",
          missing_qualification_fields AS "missingQualificationFields", family_concerns AS "familyConcerns",
          currency, trim_scale(price)::text AS price, trim_scale(gross)::text AS gross, trim_scale(refunded)::text AS refunded,
          trim_scale(net)::text AS net, trim_scale(remaining)::text AS remaining, trim_scale(overdue)::text AS overdue,
          next_due AS "nextPaymentDate", financial_issue AS "reviewReason"
        FROM matching WHERE ${worklists[listName as Worklist]}`
      : sql`
        SELECT candidate.metric, ${reportGroup(groups)} AS "group", COUNT(*)::int AS deals
        FROM matching CROSS JOIN LATERAL (VALUES ${Prisma.join(worklistNames.map(name => sql`(${name}::text, ${worklists[name]})`))}) candidate(metric, included)
        WHERE candidate.included GROUP BY candidate.metric, "group"`;
    return this.page(userId, query, scope, rows, listName ? sql`"nextActionAt" ASC NULLS LAST, "leadId"` : sql`metric, "group"`, { asOf: now });
  }

  balances(userId: number, query: SalesReportsQueryDto) {
    checkReportFilters(query, currentDimensions);
    const groups = groupDimensions(query, currentDimensions);
    const range = reportRange(query, false);
    const now = new Date();
    const scope = reportCurrentRows(query, now, range);
    const rows = sql`
      SELECT ${reportGroup(groups)} AS "group", currency, COUNT(*)::int AS deals,
        trim_scale(SUM(price))::text AS "contractValue", trim_scale(SUM(gross))::text AS gross,
        trim_scale(SUM(refunded))::text AS refunded, trim_scale(SUM(net))::text AS net,
        trim_scale(SUM(remaining))::text AS remaining, trim_scale(SUM(overdue))::text AS overdue,
        COUNT(*) FILTER (WHERE remaining > 0)::int AS "dealsInDebt",
        COUNT(*) FILTER (WHERE overdue > 0)::int AS "dealsOverdue",
        COUNT(*) FILTER (WHERE financial_issue IS NOT NULL)::int AS "dealsToReview"
      FROM matching WHERE price > 0 AND currency IS NOT NULL AND (signed_at IS NOT NULL OR first_paid IS NOT NULL OR support_at IS NOT NULL)
      GROUP BY currency, "group"`;
    return this.page(userId, query, scope, rows, sql`currency, "group"`, { asOf: now });
  }

  private async authorize(db: Pick<Prisma.TransactionClient, "$queryRaw">, userId: number) {
    // Report plans cost seconds in LLVM compilation. Apply the transaction-local setting in
    // the existing authorization round trip. A standalone catalog read ends its transaction here.
    const reader = await db.$queryRaw<{ jit: string }[]>`
      SELECT set_config('jit', 'off', true) AS jit
      FROM "User" u
      JOIN "Role" r ON r.id = u."roleId"
      JOIN "_PermissionToRole" grant_link ON grant_link."B" = r.id
      JOIN "Permission" p ON p.id = grant_link."A"
      WHERE u.id = ${userId} AND u."deletedAt" IS NULL
        AND r.code IN (${Prisma.join(reportRoles)}) AND r."deletedAt" IS NULL
        AND p.code = ${LEAD_PERMISSION.READ_REPORTS} AND p."deletedAt" IS NULL`;
    if (!reader.length) throw new ForbiddenException("Sales reporting access required");
  }

  private page(userId: number, query: SalesReportsQueryDto, scope: Prisma.Sql, definition: Prisma.Sql, order: Prisma.Sql, timing: object) {
    const { page, limit, skip } = pageBounds(query);
    return this.prisma.$transaction(
      async tx => {
        await this.authorize(tx, userId);
        const [{ data, total }] = await tx.$queryRaw<{ data: unknown[]; total: number }[]>`
        ${scope}, report_rows AS MATERIALIZED (${definition})
        SELECT COALESCE((
          SELECT jsonb_agg(to_jsonb(result) ORDER BY ${order}) FROM (SELECT * FROM report_rows ORDER BY ${order} LIMIT ${limit} OFFSET ${skip}) result
        ), '[]'::jsonb) AS data, (SELECT COUNT(*)::int FROM report_rows) AS total
      `;
        return { data, meta: { page, limit, total, totalPages: Math.ceil(total / limit), ...timing } };
      },
      { isolationLevel: "RepeatableRead", timeout: 30_000 },
    );
  }
}
