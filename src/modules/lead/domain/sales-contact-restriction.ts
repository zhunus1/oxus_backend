import { ConflictException } from "@nestjs/common";
import type { Prisma } from "generated/prisma/client";
import { normalizePhoneNumber } from "./phone-number";

type Contact = { phoneNumber?: string | null; email?: string | null };
type RestrictionStore = Pick<Prisma.TransactionClient, "salesContactRestriction">;

export const CONTACT_FOLLOW_UP_PREFIX = "CONTACT_FOLLOW_UP:";
export const CONTACT_REMINDERS = ["LEAD_CALLBACK_REMINDER", "LEAD_CONSULTATION_CONFIRMATION_REMINDER"] as const;

export function contactKeys(contact: Contact) {
  const phone = contact.phoneNumber && normalizePhoneNumber(contact.phoneNumber);
  const email = contact.email?.trim().toLowerCase();
  return [...(phone ? [`PHONE:${phone}`] : []), ...(email ? [`EMAIL:${email}`] : [])];
}

export async function restrictedKeys(db: RestrictionStore, contacts: Contact[]) {
  const keys = [...new Set(contacts.flatMap(contactKeys))];
  if (!keys.length) return new Set<string>();
  const restricted = await db.salesContactRestriction.findMany({ where: { contactKey: { in: keys } }, select: { contactKey: true } });
  return new Set(restricted.map(row => row.contactKey));
}

export async function isContactRestricted(db: RestrictionStore, contact: Contact) {
  const keys = contactKeys(contact);
  if (!keys.length) return false;
  return (await db.salesContactRestriction.findFirst({ where: { contactKey: { in: keys } }, select: { contactKey: true } })) !== null;
}

export async function assertContactAllowed(db: RestrictionStore, contact: Contact) {
  if (await isContactRestricted(db, contact)) throw new ConflictException({ code: "CONTACT_RESTRICTED", message: "The contact requested no further outreach" });
}

export async function isLeadContactRestricted(db: Pick<Prisma.TransactionClient, "lead" | "salesContactRestriction">, leadId: number) {
  const lead = await db.lead.findUnique({ where: { id: leadId }, select: { phoneNumber: true, email: true } });
  return lead ? isContactRestricted(db, lead) : false;
}

export function linkedContactLeads(tx: Prisma.TransactionClient, keys: string[]) {
  const phones = keys.filter(key => key.startsWith("PHONE:")).map(key => key.slice(6));
  const emails = keys.filter(key => key.startsWith("EMAIL:")).map(key => key.slice(6));
  return tx.$queryRaw<{ id: number; assignedSalesManagerId: number | null }[]>`
    SELECT id, "assignedSalesManagerId" FROM "Lead"
    WHERE "deletedAt" IS NULL AND (
      "salesContactPhone"("phone_number") = ANY(${phones}::text[]) OR lower(btrim(email)) = ANY(${emails}::text[])
    )
  `;
}
