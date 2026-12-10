import type { Lead } from "generated/prisma/client";
import { normalizePhoneNumber } from "./phone-number";

function defaultTitle(id: number) {
  return `Заявка №${id}`;
}

function realName(value: string | null) {
  const name = value?.trim();
  return name && name.toLowerCase() !== "нужно изменить имя" && !normalizePhoneNumber(name) ? name : undefined;
}

export function salesStudentName(lead: Pick<Lead, "studentName" | "role" | "displayName">) {
  return realName(lead.studentName) || (lead.role === "student" ? realName(lead.displayName) : undefined);
}

export function salesQueuePreview(lead: Pick<Lead, "id" | "status" | "createdAt">) {
  return { id: lead.id, status: lead.status, salesStage: "UNPROCESSED" as const, title: defaultTitle(lead.id), dealName: defaultTitle(lead.id), createdAt: lead.createdAt };
}

export function salesDealName(lead: Pick<Lead, "id" | "dealName">) {
  return lead.dealName?.trim() || defaultTitle(lead.id);
}

/** Ambiguous historical answers remain in the submission, without an arbitrary working choice. */
export function salesCountryIds(value: unknown): number[] {
  const ids = Array.isArray(value) ? [...new Set(value.filter((id): id is number => typeof id === "number" && Number.isInteger(id) && id > 0))] : [];
  return ids.length === 1 ? ids : [];
}

export function salesLeadTitle(lead: Pick<Lead, "id" | "studentName" | "role" | "displayName">, city?: string | null, country?: string | null) {
  const studentName = salesStudentName(lead);
  const parts = [studentName, city?.trim(), country?.trim()].filter(Boolean);
  if (parts.length) return parts.join(" — ");
  const displayName = realName(lead.displayName);
  if (lead.role === "parent" && displayName) return `${displayName} (родитель)`;
  return displayName || defaultTitle(lead.id);
}
