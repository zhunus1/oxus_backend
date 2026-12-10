import type { SalesPhoneCall } from "generated/prisma/client";
import { BadRequestException } from "@nestjs/common";
import { isISO8601 } from "class-validator";
import { normalizePhoneNumber } from "../domain/phone-number";

export type KcellFact = {
  providerCallId: string;
  phoneNumber: string;
  direction: "INBOUND" | "OUTBOUND";
  pbxUser: string | null;
  extension: string | null;
  employeeName: string | null;
  startedAt: Date | null;
  lastEvent: string | null;
  result: string | null;
  durationSeconds: number | null;
  totalDurationSeconds: number | null;
  waitSeconds: number | null;
  recordingUrl: string | null;
  finalSource: string | null;
};
const invalid = (): never => {
  throw new BadRequestException("Invalid Kcell callback");
};
export const record = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : invalid());
const text = (v: unknown, required = false): string | null => {
  if (v == null || v === "") {
    if (required) return invalid();
    return null;
  }
  if (typeof v !== "string" || v.length > 2048 || /\p{Cc}/u.test(v)) return invalid();
  return v;
};
const seconds = (v: unknown): number | null => {
  if (v == null || v === "") return null;
  if ((typeof v !== "number" && typeof v !== "string") || !/^\d+$/.test(String(v)) || !Number.isSafeInteger(Number(v)) || Number(v) > 2147483647) return invalid();
  return Number(v);
};
const results: Record<string, string> = {
  success: "SUCCESS",
  missed: "MISSED",
  noanswer: "NO_ANSWER",
  cancel: "CANCELLED",
  busy: "BUSY",
  notavailable: "NOT_AVAILABLE",
  notallowed: "NOT_ALLOWED",
  notfound: "NOT_FOUND",
};
export function parseKcellCallback(value: unknown): KcellFact {
  return parse(record(value), false);
}
export function parseKcellHistory(value: unknown): KcellFact {
  return parse(record(value), true);
}
function parse(row: Record<string, unknown>, api: boolean): KcellFact {
  const event = !api && row.cmd === "event";
  if (!api && !event && row.cmd !== "history") return invalid();
  const providerCallId = text(api ? row.uid : row.callid, true)!;
  if (providerCallId.length > 256) return invalid();
  const phone = text(api ? row.client : row.phone, true)!;
  const phoneNumber = normalizePhoneNumber(/^\d+$/.test(phone) ? "+" + phone : phone);
  if (!phoneNumber) return invalid();
  const direction = event ? row.direction : row.type;
  if (direction !== "in" && direction !== "out") return invalid();
  let startedAt: Date | null = null;
  if (!event) {
    let date = text(row.start, true)!;
    if (!api) {
      if (!/^\d{8}T\d{6}Z$/.test(date)) return invalid();
      date = date.replace(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/, "$1-$2-$3T$4:$5:$6Z");
    }
    if (!isISO8601(date, { strict: true, strictSeparator: true }) || !/(Z|[+-]\d{2}:\d{2})$/.test(date)) return invalid();
    startedAt = new Date(date);
    if (!Number.isFinite(+startedAt)) return invalid();
  }
  const status = event ? null : text(row.status, true)!;
  const result = status ? results[status.toLowerCase()] : null;
  if (status && !result) return invalid();
  const lastEvent = event ? text(row.type, true) : null;
  if (lastEvent && !["INCOMING", "OUTGOING", "ACCEPTED", "COMPLETED", "CANCELLED", "TRANSFERRED"].includes(lastEvent)) return invalid();
  const recordingUrl = text(api ? row.record : row.link);
  if (recordingUrl) {
    let url: URL;
    try {
      url = new URL(recordingUrl);
    } catch {
      return invalid();
    }
    if (url.protocol !== "https:" || url.username || url.password || url.hash) return invalid();
  }
  const duration = event ? null : seconds(row.duration);
  if (!event && duration === null) return invalid();
  return {
    providerCallId,
    phoneNumber,
    direction: direction === "in" ? "INBOUND" : "OUTBOUND",
    startedAt,
    lastEvent,
    result,
    pbxUser: text(row.user, !api),
    extension: text(row.ext),
    employeeName: api ? text(row.user_name) : null,
    durationSeconds: api ? duration : null,
    totalDurationSeconds: api ? null : duration,
    waitSeconds: seconds(row.wait),
    recordingUrl,
    finalSource: event ? null : api ? "HISTORY_API" : "HISTORY_CALLBACK",
  };
}

export function phoneCallPayload(call: SalesPhoneCall, leadId: number) {
  const available = call.result === "SUCCESS" && !!call.recordingUrl;
  return {
    id: call.id,
    providerCallId: call.providerCallId,
    direction: call.direction,
    phoneNumber: call.phoneNumber,
    startedAt: call.startedAt,
    lastEvent: call.lastEvent,
    result: call.result,
    durationSeconds: call.durationSeconds,
    totalDurationSeconds: call.totalDurationSeconds,
    waitSeconds: call.waitSeconds,
    employee: { userId: call.employeeId, pbxUser: call.pbxUser, extension: call.extension, name: call.employeeName },
    recording: {
      available,
      playbackUrl: available ? `/api/v1/sales/leads/${leadId}/calls/${call.id}/recording` : null,
      downloadUrl: available ? `/api/v1/sales/leads/${leadId}/calls/${call.id}/recording?download=true` : null,
    },
  };
}
