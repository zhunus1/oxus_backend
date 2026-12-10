import { Prisma } from "generated/prisma/client";
import type { SalesLeadFiltersDto } from "../api/dto/sales/sales-lead-query.dto";
import { CITY_ANSWER_JSON_PATH, CITY_OPTION_LABELS, GRADE_ANSWER_JSON_PATH } from "../domain/lead-city";
import { REPEAT_INQUIRY_SCHEMA_VERSION } from "../domain/lead.constants";

function snapshotAnswer(path: string) {
  return Prisma.sql`COALESCE(
    jsonb_path_query_first(submission."normalizedPayload" -> 'questionnaire', ${path}::jsonpath),
    jsonb_path_query_first(submission."rawPayload", ${path}::jsonpath)
  )`;
}

export const gradeAnswer = () => snapshotAnswer(GRADE_ANSWER_JSON_PATH);
export const snapshotLocale = () => Prisma.sql`COALESCE(submission."rawPayload" ->> 'locale', submission."normalizedPayload" ->> 'preferredLanguage')`;

function nonblankAnswer(field: string) {
  return Prisma.sql`CASE WHEN jsonb_typeof(answers.city -> ${field}::text) = 'string'
    THEN NULLIF(regexp_replace(answers.city ->> ${field}::text, '^[[:space:]]+|[[:space:]]+$', '', 'g'), '') END`;
}

export function questionnaireCity() {
  return Prisma.sql`COALESCE(
    ${nonblankAnswer("freeText")}, ${nonblankAnswer("answerText")}, ${nonblankAnswer("answer")},
    ${JSON.stringify(CITY_OPTION_LABELS)}::jsonb ->
      (CASE WHEN jsonb_typeof(answers.city -> 'optionIds') = 'array' THEN answers.city -> 'optionIds' ->> 0 ELSE answers.city ->> 'optionId' END) ->>
      (CASE WHEN ${snapshotLocale()} = 'kk' THEN 'kk' ELSE 'ru' END)
  )`;
}

export const cityAnswerJoin = () => Prisma.sql`CROSS JOIN LATERAL (SELECT ${snapshotAnswer(CITY_ANSWER_JSON_PATH)} AS city) AS answers`;

/** City buckets and list pages must use the same filter and visibility rules. */
export function matchingSalesLeads(managerId: number, query: SalesLeadFiltersDto, cities = false, readAll = false) {
  const withCity = cities || !!query.city;
  const conditions = [Prisma.sql`lead."deletedAt" IS NULL`];
  const owned = readAll ? Prisma.sql`true` : Prisma.sql`lead."assignedSalesManagerId" = ${managerId}`;
  if (withCity || query.branchCode || query.contactChannel || (query.status && query.status !== "NEW")) {
    conditions.push(owned);
  } else {
    conditions.push(Prisma.sql`(${owned} OR (
      lead."assignedSalesManagerId" IS NULL AND lead.status = 'NEW'
      AND lead."inquiryType" IS DISTINCT FROM 'SCHOOL_BASE' AND lead."salesStage" IS DISTINCT FROM 'SCHOOL_BASE'
    ))`);
  }
  if (query.status) conditions.push(Prisma.sql`lead.status = ${query.status}::"LeadStatus"`);
  if (query.salesStage === "UNPROCESSED") {
    conditions.push(
      readAll
        ? Prisma.sql`(lead."salesStage" = 'UNPROCESSED' OR (lead."salesStage" IS NULL AND lead."assignedSalesManagerId" IS NULL AND lead.status = 'NEW' AND lead."inquiryType" IS DISTINCT FROM 'SCHOOL_BASE'))`
        : Prisma.sql`(lead."assignedSalesManagerId" IS NULL OR lead."salesStage" = 'UNPROCESSED')`,
    );
  } else if (query.salesStage) {
    conditions.push(owned, Prisma.sql`lead."salesStage" = ${query.salesStage}::"SalesStage"`);
  }
  if (query.branchCode) conditions.push(Prisma.sql`lead."branchCode" = ${query.branchCode}`);
  if (query.source) conditions.push(Prisma.sql`COALESCE(lead."sourceId", lead."originSourceId") = (SELECT id FROM public."LeadSource" WHERE code = ${query.source})`);
  if (query.contactChannel) conditions.push(Prisma.sql`lead."contactChannel" = ${query.contactChannel}::"LeadContactChannel"`);
  const search = query.search?.trim();
  if (search) {
    const numericId = /^\d+$/.test(search) ? Number(search) : NaN;
    const id = Number.isSafeInteger(numericId) && numericId > 0 && numericId <= 2_147_483_647 ? numericId : null;
    const digits = search.replace(/\D/g, "");
    conditions.push(Prisma.sql`((${owned} AND (
      strpos(lower(lead."displayName" COLLATE "und-x-icu"), lower(${search}::text COLLATE "und-x-icu")) > 0 OR
      strpos(lower(lead."studentName" COLLATE "und-x-icu"), lower(${search}::text COLLATE "und-x-icu")) > 0 OR
      strpos(lower(lead.email COLLATE "und-x-icu"), lower(${search}::text COLLATE "und-x-icu")) > 0 OR
      strpos(lead.phone_number, ${digits.length >= 3 ? digits : search}) > 0
    )) ${id === null ? Prisma.empty : Prisma.sql`OR lead.id = ${id}`} )`);
  }

  return Prisma.sql`WITH scoped AS (
    SELECT lead.id, lead."createdAt" ${withCity ? Prisma.sql`, COALESCE(lead."cityOverride", ${questionnaireCity()}) AS city` : Prisma.empty}
    FROM public."Lead" AS lead
    ${
      withCity
        ? Prisma.sql`LEFT JOIN LATERAL (
      SELECT s."rawPayload", s."normalizedPayload" FROM public."LeadSubmission" AS s
      WHERE s."leadId" = lead.id AND s."schemaVersion" IS DISTINCT FROM ${REPEAT_INQUIRY_SCHEMA_VERSION} AND lead."cityOverride" IS NULL
      ORDER BY s."receivedAt" DESC, s.id DESC LIMIT 1
    ) AS submission ON true ${cityAnswerJoin()}`
        : Prisma.empty
    }
    WHERE ${Prisma.join(conditions, " AND ")}
  ), matched AS (
    SELECT * FROM scoped ${query.city ? Prisma.sql`WHERE lower(city COLLATE "und-x-icu") = lower(${query.city}::text COLLATE "und-x-icu")` : Prisma.empty}
  )`;
}
