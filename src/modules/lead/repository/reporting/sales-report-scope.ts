import { BadRequestException } from "@nestjs/common";
import { Prisma, SalesStage } from "generated/prisma/client";
import { isISO8601 } from "class-validator";
import { calendarTime, offsetDateTime, parseCalendarDate, OXUS_TIMEZONE } from "src/common/calendar/work-calendar";
import type { SalesReportsQueryDto } from "../../api/dto/sales/sales-reports-query.dto";

const empty = Prisma.empty;
export const sql = Prisma.sql;
export const dbDay = (value: Prisma.Sql) => sql`((${value} AT TIME ZONE 'UTC') AT TIME ZONE ${OXUS_TIMEZONE})::date`;
export const inPeriod = (value: Prisma.Sql, range: ReportRange) => sql`${value} >= ${range.from} AND ${value} < ${range.to}`;
export type ReportRange = { from: Date; to: Date };

export const dimensions = {
  manager: "manager_id",
  branch: "branch",
  source: "source_id",
  school: "school",
  batch: "batch_id",
  inquiryType: "inquiry_type",
  expert: "expert_id",
  format: "format",
  service: "service",
  package: "package",
  currency: "currency",
  day: "day",
  plannedDay: "planned_day",
  stage: "stage",
  reason: "reason",
  student: "student_id",
  interest: "interest",
  qualification: "qualification",
} as const;
export type Dimension = keyof typeof dimensions;
export const eventDimensions = Object.keys(dimensions).filter(item => item !== "interest" && item !== "qualification") as Dimension[];
export const cohortDimensions: Dimension[] = ["manager", "branch", "source", "school", "batch", "inquiryType", "service", "day"];
export const currentDimensions = Object.keys(dimensions).filter(item => item !== "day" && item !== "plannedDay") as Dimension[];

export function groupDimensions(query: SalesReportsQueryDto, allowed: Dimension[]) {
  if (!query.groupBy) return [];
  const requested = [...new Set(query.groupBy.split(",").map(item => item.trim()))] as Dimension[];
  if (requested.some(item => !allowed.includes(item))) throw new BadRequestException("Unsupported reporting dimension");
  return requested;
}

function dateBoundary(value?: string) {
  if (!value) throw new BadRequestException("Both from and to are required");
  const day = parseCalendarDate(value);
  if (day) return calendarTime(day, 0);
  if (!offsetDateTime.test(value) || !isISO8601(value, { strict: true, strictSeparator: true }))
    throw new BadRequestException("Use a calendar date or ISO timestamp with a timezone");
  const date = new Date(value);
  if (!Number.isFinite(+date)) throw new BadRequestException("Invalid report period");
  return date;
}

export function reportRange(query: SalesReportsQueryDto, required: true): ReportRange;
export function reportRange(query: SalesReportsQueryDto, required: false): ReportRange | undefined;
export function reportRange(query: SalesReportsQueryDto, required: boolean) {
  if (!required && query.from === undefined && query.to === undefined) return undefined;
  const from = dateBoundary(query.from);
  const to = dateBoundary(query.to);
  if (from >= to) throw new BadRequestException("Report from must precede to");
  return { from, to };
}

type Column = (typeof dimensions)[Dimension];
const filterColumns: [keyof SalesReportsQueryDto, Column][] = [
  ["managerId", "manager_id"],
  ["branch", "branch"],
  ["sourceId", "source_id"],
  ["school", "school"],
  ["batchId", "batch_id"],
  ["inquiryType", "inquiry_type"],
  ["expertId", "expert_id"],
  ["format", "format"],
  ["service", "service"],
  ["package", "package"],
  ["currency", "currency"],
  ["stage", "stage"],
  ["reason", "reason"],
  ["studentId", "student_id"],
];

export function checkReportFilters(query: SalesReportsQueryDto, allowed: Dimension[]) {
  for (const [parameter, column] of filterColumns) {
    if (query[parameter] !== undefined && !allowed.some(dimension => dimensions[dimension] === column)) throw new BadRequestException("Unsupported reporting filter");
  }
  if (query.stage && !Object.values(SalesStage).some(stage => stage === query.stage)) throw new BadRequestException("Unknown commercial stage");
  if (query.currency && !/^[A-Z]{3}$/.test(query.currency)) throw new BadRequestException("Use a three-letter uppercase currency");
}

export function reportFilters(query: SalesReportsQueryDto, only = filterColumns.map(([key]) => key)) {
  const where = filterColumns.flatMap(([property, column]) => (query[property] === undefined || !only.includes(property) ? [] : [sql`${Prisma.raw(column)} = ${query[property]}`]));
  return where.length ? sql`AND ${Prisma.join(where, " AND ")}` : empty;
}

export function reportGroup(groupBy: Dimension[]) {
  if (!groupBy.length) return sql`'{}'::jsonb`;
  return sql`jsonb_build_object(${Prisma.join(groupBy.flatMap(key => [sql`${key}::text`, Prisma.raw(dimensions[key])]))})`;
}

export const dealScopeFilters: (keyof SalesReportsQueryDto)[] = ["sourceId", "school", "batchId", "inquiryType", "service", "studentId"];

export function reportScope(query: SalesReportsQueryDto, current = false, cohort?: ReportRange) {
  return sql`
    leads AS MATERIALIZED (
      SELECT record.* FROM (
        SELECT l.id, l."createdAt" AS created_at, l."acceptedAt" AS accepted_at, l."originSourceId" AS source_id,
          l."assignedSalesManagerId" AS owner_id, l."assignedExpertUserId" AS expert_id, l."studentId" AS student_id,
          l."contractId" AS contract_id, l."legacyPrepaymentMarker" AS legacy_prepayment_marker, l."salesStage"::text AS stage, l.status::text, l."branchCode" AS branch,
          COALESCE(origin.school_name, l."schoolName") AS school, COALESCE(origin.batch_id, assignment."batchId") AS batch_id,
          COALESCE(origin.acquired_at, l."createdAt") AS cohort_at,
          CASE WHEN l."inquiryType" = 'SCHOOL_BASE' OR origin.batch_id IS NOT NULL OR (l."inquiryType" IS NULL AND l."salesStage" = 'SCHOOL_BASE')
            THEN 'SCHOOL_BASE' ELSE 'INBOUND' END AS inquiry_type,
          l."serviceCode" AS service, l."familyInterestConfirmed" AS interest, l.qualification::text, l.role,
          l."rejectedAt" AS rejected_at, l."rejectionReason" AS rejection_reason, l."activePauseId" AS pause_id,
          l."deletedAt" AS deleted_at, l."convertedAt" AS converted_at, l."createdByUserId" AS creator_id,
          assignment."managerId" AS school_manager, assignment."assignedAt" AS school_assigned, assignment."firstContactDueAt" AS school_due,
          assignment."batchId" AS school_assignment_batch,
          l."studentName" AS student_name, l."displayName" AS display_name, l."cityOverride" AS city, l."admissionYear" AS admission_year,
          l."decisionParticipants" AS decision_participants, l."inquiryRequest" AS inquiry_request,
          (l."phone_number" IS NOT NULL OR l.email IS NOT NULL) AS has_contact
        FROM "Lead" l
        LEFT JOIN "SchoolLeadAssignment" assignment ON assignment."leadId" = l.id
        LEFT JOIN LATERAL (
          SELECT b.id AS batch_id, b."schoolName" AS school_name, b."createdAt" AS acquired_at
          FROM "SchoolLeadImportRow" r JOIN "SchoolLeadImportBatch" b ON b.id = r."batchId"
          WHERE (l."inquiryType" = 'SCHOOL_BASE' OR l."salesStage" = 'SCHOOL_BASE')
            AND r."leadId" = l.id AND b."sourceId" = l."originSourceId" AND r.outcome = 'CREATED'
          ORDER BY b."createdAt", b.id LIMIT 1
        ) origin ON TRUE
        WHERE ${current ? sql`l."deletedAt" IS NULL` : sql`TRUE`}
          ${query.sourceId === undefined ? empty : sql`AND l."originSourceId" = ${query.sourceId}`}
          ${query.studentId === undefined ? empty : sql`AND l."studentId" = ${query.studentId}`}
          ${query.service === undefined ? empty : sql`AND l."serviceCode" = ${query.service}`}
          ${!current || query.managerId === undefined ? empty : sql`AND l."assignedSalesManagerId" = ${query.managerId}`}
          ${!current || query.branch === undefined ? empty : sql`AND l."branchCode" = ${query.branch}`}
      ) record WHERE TRUE ${reportFilters(
        query,
        dealScopeFilters.filter(dimension => dimension !== "batchId"),
      )}
        ${query.batchId === undefined ? empty : sql`AND (record.batch_id = ${query.batchId} OR record.school_assignment_batch = ${query.batchId})`}
        ${cohort ? sql`AND record.deleted_at IS NULL AND ${inPeriod(sql`record.cohort_at`, cohort)}` : empty}
    )`;
}

export const liveAt = (at: Prisma.Sql) => sql`(l.deleted_at IS NULL OR l.deleted_at > ${at})`;

export function historicalDimension(kind: "owner" | "branch" | "role", at: Prisma.Sql, enabled = true, needsHistory = sql`TRUE`) {
  if (!enabled) return sql`LEFT JOIN (SELECT NULL::text AS value, false AS found) ${Prisma.raw(kind + "_history")} ON TRUE`;
  if (kind === "owner") {
    return sql`LEFT JOIN LATERAL (
      SELECT history_event.metadata->>'managerId' AS value, true AS found FROM "LeadActivity" history_event
      WHERE ${needsHistory} AND history_event."leadId" = l.id AND history_event.type = 'LEAD_RESPONSIBLE_CHANGED'
        AND history_event."createdAt" <= ${at}
      ORDER BY history_event."createdAt" DESC, history_event.id DESC LIMIT 1
    ) owner_history ON TRUE`;
  }
  const key = kind === "branch" ? "branchCode" : kind;
  const before = sql`history_event.metadata #>> ARRAY['changes', ${key}::text, 'from']`;
  const after = sql`history_event.metadata #>> ARRAY['changes', ${key}::text, 'to']`;
  const changed = sql`(history_event.metadata->'changes') ? ${key}`;
  const alias = Prisma.raw(kind + "_history");
  return sql`
    LEFT JOIN LATERAL (
      SELECT COALESCE(past.found, future.found, false) AS found,
        CASE WHEN past.found THEN past.value ELSE future.value END AS value
      FROM (SELECT 1) anchor
      LEFT JOIN LATERAL (
        SELECT ${after} AS value, true AS found
        FROM "LeadActivity" history_event
        WHERE history_event."leadId" = l.id AND history_event.type = 'LEAD_DETAILS_UPDATED' AND history_event."createdAt" <= ${at} AND ${changed}
        ORDER BY history_event."createdAt" DESC, history_event.id DESC LIMIT 1
      ) past ON TRUE
      LEFT JOIN LATERAL (
        SELECT ${before} AS value, true AS found
        FROM "LeadActivity" history_event
        WHERE NOT COALESCE(past.found, false) AND history_event."leadId" = l.id AND history_event.type = 'LEAD_DETAILS_UPDATED'
          AND history_event."createdAt" > ${at} AND ${changed}
        ORDER BY history_event."createdAt", history_event.id LIMIT 1
      ) future ON TRUE
    ) ${alias} ON l.id IS NOT NULL`;
}
