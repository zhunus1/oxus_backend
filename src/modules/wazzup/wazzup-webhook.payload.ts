import { BadRequestException } from "@nestjs/common";
import { isISO8601, isUUID } from "class-validator";
import { normalizePhoneNumber } from "../lead/domain/phone-number";

export interface WazzupMessagePayload {
  messageId: string;
  channelId: string;
  phoneNumber: string;
  occurredAt: Date;
  type: string;
  text: string | null;
  contentUri: string | null;
  direction: "INBOUND" | "OUTBOUND";
  senderId: string | null;
  senderName: string | null;
  sentFromApp: boolean | null;
}

function invalidWebhook(): never {
  throw new BadRequestException({ code: "WAZZUP_INVALID_WEBHOOK", message: "Invalid Wazzup webhook" });
}

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function contentUrl(value: unknown): string | null {
  if (value == null || value === "") return null;
  if (typeof value !== "string") return invalidWebhook();
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return invalidWebhook();
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password) return invalidWebhook();
  return parsed.href;
}

function senderText(value: unknown): string | null {
  if (value == null) return null;
  if (typeof value !== "string" || value.length > 1000) return invalidWebhook();
  return value || null;
}

export function wazzupMessages(body: unknown, configuredChannelId: string): WazzupMessagePayload[] {
  if (!isObject(body)) return invalidWebhook();
  if (body.test === true && Object.keys(body).length === 1) return [];
  if (!("messages" in body) && !("statuses" in body)) return invalidWebhook();
  if (("messages" in body && !Array.isArray(body.messages)) || ("statuses" in body && !Array.isArray(body.statuses))) return invalidWebhook();
  if (!Array.isArray(body.messages)) return [];

  const messages: WazzupMessagePayload[] = [];
  for (const row of body.messages) {
    if (!isObject(row) || typeof row.status !== "string" || typeof row.chatType !== "string") return invalidWebhook();
    const inbound = row.status === "inbound" && (row.isEcho === false || row.isEcho === undefined);
    const outbound = row.isEcho === true && ["sent", "delivered", "read"].includes(row.status);
    if ((!inbound && !outbound) || row.chatType !== "whatsapp" || row.isEdited === true || row.isDeleted === true || row.type === "missing_call") {
      continue;
    }
    if (typeof row.channelId !== "string" || !isUUID(row.channelId, "4")) return invalidWebhook();
    const channelId = row.channelId.toLowerCase();
    if (configuredChannelId && configuredChannelId !== channelId) continue;

    if (typeof row.chatId !== "string") return invalidWebhook();
    const chatId = row.chatId.trim();
    // Wazzup's digit-only WhatsApp identifier already includes the country code.
    const phoneNumber = normalizePhoneNumber(/^\d+$/.test(chatId) ? `+${chatId}` : chatId);
    if (
      !phoneNumber ||
      typeof row.messageId !== "string" ||
      !isUUID(row.messageId, "4") ||
      typeof row.type !== "string" ||
      !row.type.trim() ||
      row.type.length > 64 ||
      typeof row.dateTime !== "string" ||
      !isISO8601(row.dateTime, { strict: true, strictSeparator: true }) ||
      !row.dateTime.includes("T") ||
      (row.text != null && typeof row.text !== "string")
    ) {
      return invalidWebhook();
    }
    const timestamp = /(?:Z|[+-]\d{2}(?::?\d{2})?)$/i.test(row.dateTime) ? row.dateTime : row.dateTime + "Z";
    const occurredAt = new Date(timestamp);
    if (!Number.isFinite(occurredAt.getTime())) return invalidWebhook();
    if (row.sentFromApp != null && typeof row.sentFromApp !== "boolean") return invalidWebhook();

    messages.push({
      messageId: row.messageId.toLowerCase(),
      channelId,
      phoneNumber,
      occurredAt,
      type: row.type,
      text: row.text ?? null,
      contentUri: contentUrl(row.contentUri),
      direction: inbound ? "INBOUND" : "OUTBOUND",
      senderId: outbound ? senderText(row.authorId) : null,
      senderName: senderText(outbound ? row.authorName : isObject(row.contact) ? row.contact.name : null),
      sentFromApp: row.sentFromApp ?? null,
    });
  }
  return messages;
}
