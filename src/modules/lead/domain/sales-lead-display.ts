import type { Lead } from "generated/prisma/client";
import { normalizePhoneNumber } from "./phone-number";

export function defaultDealName(id: number) {
  return `Сделка #${id}`;
}

function realName(value: string | null) {
  const name = value?.trim();
  return name && name.toLowerCase() !== "нужно изменить имя" && !normalizePhoneNumber(name) ? name : undefined;
}

export function salesStudentName(lead: Pick<Lead, "studentName" | "role" | "displayName">) {
  return realName(lead.studentName) || (lead.role === "student" ? realName(lead.displayName) : undefined);
}

export function salesQueuePreview(lead: Pick<Lead, "id" | "status" | "createdAt">) {
  return { id: lead.id, status: lead.status, salesStage: "UNPROCESSED" as const, title: defaultDealName(lead.id), dealName: defaultDealName(lead.id), createdAt: lead.createdAt };
}

/** Ambiguous historical answers remain in the submission, without an arbitrary working choice. */
export function salesCountryIds(value: unknown): number[] {
  const ids = Array.isArray(value) ? [...new Set(value.filter((id): id is number => typeof id === "number" && Number.isInteger(id) && id > 0))] : [];
  return ids.length === 1 ? ids : [];
}

export function salesLeadTitle(lead: Pick<Lead, "id" | "studentName" | "role" | "displayName">, city?: string | null, country?: string | null) {
  const studentName = salesStudentName(lead);
  const cityName = city?.trim();
  const countryName = country?.trim();
  return studentName && cityName && countryName ? `${studentName} — ${cityName} — ${countryName}` : defaultDealName(lead.id);
}
