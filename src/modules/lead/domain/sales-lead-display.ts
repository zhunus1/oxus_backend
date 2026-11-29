import type { Lead } from "generated/prisma/client";
import { normalizePhoneNumber } from "./phone-number";

function defaultTitle(id: number) {
  return `Заявка №${id}`;
}

function realName(value: string | null) {
  const name = value?.trim();
  return name && name.toLowerCase() !== "нужно изменить имя" && !normalizePhoneNumber(name) ? name : undefined;
}

export function salesQueuePreview(lead: Pick<Lead, "id" | "status" | "createdAt">) {
  return { id: lead.id, status: lead.status, salesStage: "UNPROCESSED" as const, title: defaultTitle(lead.id), createdAt: lead.createdAt };
}

export function salesLeadTitle(lead: Pick<Lead, "id" | "studentName" | "role" | "displayName">, city?: string | null) {
  const displayName = realName(lead.displayName);
  const studentName = realName(lead.studentName) || (lead.role === "student" ? displayName : undefined);
  if (studentName) return city ? `${studentName} — ${city}` : studentName;
  if (lead.role === "parent" && displayName) return `${displayName} (родитель)`;
  return displayName || defaultTitle(lead.id);
}
