import { Prisma } from "generated/prisma/client";
import { leadGradeFromAnswer } from "../domain/lead-city";
import { PRIMARY_LEAD_SUBMISSIONS } from "../domain/lead.constants";
import { defaultDealName, salesCountryIds, salesLeadTitle } from "../domain/sales-lead-display";
import { cityAnswerJoin, gradeAnswer, questionnaireCity, snapshotLocale } from "./sales-lead-filters";

export const latestDisplaySubmission = {
  where: PRIMARY_LEAD_SUBMISSIONS,
  orderBy: [{ receivedAt: "desc" }, { id: "desc" }],
  take: 1,
  select: { id: true },
} satisfies Prisma.Lead$submissionsArgs;

export const dealNameSelect = {
  id: true,
  studentName: true,
  role: true,
  displayName: true,
  dealName: true,
  cityOverride: true,
  gradeOverride: true,
  targetCountriesOverride: true,
  submissions: latestDisplaySubmission,
} satisfies Prisma.LeadSelect;

type DealNameRow = Prisma.LeadGetPayload<{ select: typeof dealNameSelect }>;
export type QuestionnaireRow = { id: number; city: string | null; locale: string | null; grade: Prisma.JsonValue; gradeAnswer: Prisma.JsonValue; countries: Prisma.JsonValue };
const countrySelect = { id: true, isoCode: true, nameRu: true, nameEn: true, nameKk: true } as const;
export type Country = Prisma.CountryGetPayload<{ select: typeof countrySelect }>;

/** Fetches only fields used by Sales from the selected snapshots. */
export async function questionnaireRows(db: Pick<Prisma.TransactionClient, "$queryRaw">, submissionIds: number[]): Promise<QuestionnaireRow[]> {
  if (!submissionIds.length) return [];
  return db.$queryRaw<QuestionnaireRow[]>(Prisma.sql`
    SELECT submission.id, ${questionnaireCity()} AS city, ${snapshotLocale()} AS locale,
      ${gradeAnswer()} AS "gradeAnswer",
      COALESCE(submission."normalizedPayload" -> 'grade', submission."rawPayload" -> 'grade') AS grade,
      COALESCE(submission."normalizedPayload" -> 'countryIds', submission."rawPayload" -> 'countryIds') AS countries
    FROM public."LeadSubmission" AS submission ${cityAnswerJoin()}
    WHERE submission.id IN (${Prisma.join(submissionIds)})
  `);
}

export async function countryRows(db: Prisma.TransactionClient, ids: number[]) {
  const rows = ids.length ? await db.country.findMany({ where: { id: { in: [...new Set(ids)] } }, select: countrySelect }) : [];
  return new Map(rows.map(country => [country.id, country]));
}

export function presentDeal<T extends Omit<DealNameRow, "submissions"> & { source?: unknown; originSource?: unknown; legacyPrepaymentMarker?: boolean }>(
  lead: T,
  snapshot: QuestionnaireRow | undefined,
  countries: Map<number, Country>,
) {
  const { cityOverride, gradeOverride, targetCountriesOverride, ...data } = lead;
  delete data.legacyPrepaymentMarker;
  const grade = gradeOverride ?? (snapshot ? leadGradeFromAnswer(snapshot.grade, snapshot.gradeAnswer, snapshot.locale) : null);
  const city = cityOverride ?? snapshot?.city ?? null;
  const targetCountryIds = salesCountryIds(targetCountriesOverride ?? snapshot?.countries);
  const targetCountry = countries.get(targetCountryIds[0]) ?? null;
  const title = salesLeadTitle(lead, city, targetCountry?.nameRu || targetCountry?.nameEn || targetCountry?.nameKk || targetCountry?.isoCode);
  const savedName = lead.dealName?.trim();
  const generatedNames = [defaultDealName(lead.id), `Заявка #${lead.id}`, `Заявка №${lead.id}`, `Сделка №${lead.id}`];
  return {
    ...data,
    source: lead.source ?? lead.originSource ?? null,
    city,
    grade,
    targetCountryIds,
    targetCountry,
    title,
    dealName: savedName && !generatedNames.includes(savedName) ? savedName : title,
  };
}

export async function dealPageDisplay<T extends DealNameRow>(db: Prisma.TransactionClient, leads: T[]) {
  const rows = await questionnaireRows(
    db,
    leads.flatMap(lead => lead.submissions.map(submission => submission.id)),
  );
  const snapshots = new Map(rows.map(row => [row.id, row]));
  const snapshotFor = (lead: DealNameRow) => snapshots.get(lead.submissions[0]?.id);
  const countries = await countryRows(
    db,
    leads.flatMap(lead => salesCountryIds(lead.targetCountriesOverride ?? snapshotFor(lead)?.countries)),
  );
  return new Map(leads.map(lead => [lead.id, presentDeal(lead, snapshotFor(lead), countries)]));
}
