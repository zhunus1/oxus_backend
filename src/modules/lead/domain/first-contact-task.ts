import type { Prisma } from "generated/prisma/client";
import { loadStaffCalendar } from "src/common/calendar/staff-calendar.repository";
import { firstContactDeadline, salesWorkDate } from "./first-contact-deadline";

export const FIRST_CONTACT_TASK = "FIRST_CONTACT";

export function firstContactTaskData(leadId: number, managerId: number, dueAt: Date, title = "Первый контакт") {
  return { leadId, assigneeId: managerId, title, automationKey: FIRST_CONTACT_TASK, dueAt };
}

export async function assignFirstContactTask(tx: Prisma.TransactionClient, leadId: number, managerId: number, assignedAt: Date) {
  const calendar = await loadStaffCalendar(tx, managerId, "SALES_MANAGER", { gte: salesWorkDate(assignedAt) });
  return tx.leadTask.upsert({
    where: { leadId_automationKey: { leadId, automationKey: FIRST_CONTACT_TASK } },
    create: firstContactTaskData(leadId, managerId, firstContactDeadline(assignedAt, calendar)),
    update: { assigneeId: managerId },
  });
}
