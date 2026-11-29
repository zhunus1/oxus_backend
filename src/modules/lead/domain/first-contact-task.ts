import type { Prisma } from "generated/prisma/client";
import { firstContactDeadline, salesWorkDate } from "./first-contact-deadline";

export const FIRST_CONTACT_TASK = "FIRST_CONTACT";

export async function assignFirstContactTask(tx: Prisma.TransactionClient, leadId: number, managerId: number, assignedAt: Date) {
  const overrides = await tx.salesWorkdayOverride.findMany({ where: { managerId, date: { gte: salesWorkDate(assignedAt) } } });
  return tx.leadTask.upsert({
    where: { leadId_automationKey: { leadId, automationKey: FIRST_CONTACT_TASK } },
    create: { leadId, assigneeId: managerId, title: "Первый контакт", automationKey: FIRST_CONTACT_TASK, dueAt: firstContactDeadline(assignedAt, overrides) },
    update: { assigneeId: managerId },
  });
}
