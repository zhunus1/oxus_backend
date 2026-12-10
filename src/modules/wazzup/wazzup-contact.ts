import type { Prisma } from "generated/prisma/client";
import { COMPANY_DIRECTOR_ROLE, LEAD_PERMISSION, SALES_DIRECTOR_ROLE, SALES_MANAGER_ROLE } from "../lead/domain/lead.constants";
import { LEAD_WAZZUP_INBOUND } from "../lead/domain/notification-payload";
import { linkedContactLeads } from "../lead/domain/sales-contact-restriction";

export const wazzupCustomerRoles = ["STUDENT", "SCHOOLBOY", "PARENT"];
const managesDeals = { some: { code: LEAD_PERMISSION.MANAGE_OWN, deletedAt: null } };

export const wazzupSalesDirector = {
  deletedAt: null,
  role: {
    code: SALES_DIRECTOR_ROLE,
    deletedAt: null,
    permissions: { some: { code: LEAD_PERMISSION.REASSIGN, deletedAt: null } },
  },
} satisfies Prisma.UserWhereInput;

export const wazzupSalesManager = {
  deletedAt: null,
  role: { code: SALES_MANAGER_ROLE, deletedAt: null, permissions: managesDeals },
} satisfies Prisma.UserWhereInput;

// The same commercial read grant used for deal cards; it grants no sending rights.
export const wazzupDealDirectorReader = {
  deletedAt: null,
  role: {
    code: { in: [SALES_DIRECTOR_ROLE, COMPANY_DIRECTOR_ROLE] },
    deletedAt: null,
    permissions: { some: { code: LEAD_PERMISSION.READ_REPORTS, deletedAt: null } },
  },
} satisfies Prisma.UserWhereInput;

export async function wazzupContact(tx: Prisma.TransactionClient, phoneNumber: string) {
  const directLeads = await linkedContactLeads(tx, [`PHONE:${phoneNumber}`]);
  const accounts = await tx.$queryRaw<{ id: number }[]>`
    SELECT u.id FROM "User" u JOIN "Role" r ON u."roleId" = r.id
    WHERE u."deletedAt" IS NULL AND r."deletedAt" IS NULL
      AND r.code = ANY(${wazzupCustomerRoles}::text[]) AND "salesContactPhone"(u."phoneNumber") = ${phoneNumber}
  `;
  const studentLeads = accounts.length
    ? await tx.lead.findMany({
        where: { studentId: { in: accounts.map(account => account.id) }, deletedAt: null },
        select: { id: true, assignedSalesManagerId: true },
      })
    : [];
  const leads = [...new Map([...directLeads, ...studentLeads].map(lead => [lead.id, lead])).values()];
  const owners = new Set(leads.map(lead => lead.assignedSalesManagerId));
  return {
    isKnown: !!(accounts.length || leads.length),
    owner: owners.size === 1 ? leads[0].assignedSalesManagerId : null,
    leadId: leads.length === 1 ? leads[0].id : null,
  };
}

export async function wazzupNotificationTargets(tx: Prisma.TransactionClient, contact: Awaited<ReturnType<typeof wazzupContact>>) {
  if (contact.owner !== null) {
    const current = await tx.user.findFirst({ where: { id: contact.owner, ...wazzupSalesManager }, select: { id: true } });
    if (current) return [{ userId: current.id, leadId: contact.leadId }];
  }

  const directors = await tx.user.findMany({ where: wazzupSalesDirector, select: { id: true } });
  return directors.map(director => ({ userId: director.id, leadId: null }));
}

export function wazzupNotifications(messageId: string, targets: { userId: number; leadId: number | null }[]) {
  const scheduledFor = new Date();
  return targets.map(({ userId, leadId }) => ({
    userId,
    leadId,
    type: LEAD_WAZZUP_INBOUND,
    channel: "IN_APP",
    status: "PENDING",
    content: "Новое входящее сообщение WhatsApp",
    scheduledFor,
    deliveryKey: `WAZZUP_INBOUND:${messageId}:${userId}`,
    metadata: { params: { messageId } },
  }));
}

export async function validateWazzupNotification(tx: Prisma.TransactionClient, pending: { userId: number; metadata: Prisma.JsonValue }) {
  const metadata = pending.metadata as { params?: { messageId?: string } } | null;
  const messageId = metadata?.params?.messageId;
  if (!messageId) return null;

  const message = await tx.wazzupInboundMessage.findUnique({ where: { messageId }, select: { phoneNumber: true, direction: true } });
  if (!message || message.direction !== "INBOUND") return null;

  const targets = await wazzupNotificationTargets(tx, await wazzupContact(tx, message.phoneNumber));
  const current = targets.find(target => target.userId === pending.userId);
  if (!current && targets.length) {
    const replacements = wazzupNotifications(messageId, targets);
    await tx.notificationLog.createMany({ data: replacements, skipDuplicates: true });
    await tx.notificationLog.updateMany({
      where: { deliveryKey: { in: replacements.map(alert => alert.deliveryKey) }, status: "CANCELLED", sentAt: null },
      data: { status: "PENDING" },
    });
  }
  return current ?? null;
}
