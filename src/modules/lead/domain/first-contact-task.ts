import type { Prisma } from "generated/prisma/client";
import { loadStaffCalendar } from "src/common/calendar/staff-calendar.repository";
import { firstContactDeadline, salesWorkDate } from "./first-contact-deadline";

export const FIRST_CONTACT_TASK = "FIRST_CONTACT";

export function firstContactTaskData(leadId: number, managerId: number, dueAt: Date, title = "Первый контакт") {
  return { leadId, assigneeId: managerId, title, automationKey: FIRST_CONTACT_TASK, dueAt };
}

export async function firstContactDueAt(tx: Prisma.TransactionClient, managerId: number, assignedAt: Date) {
  const calendar = await loadStaffCalendar(tx, managerId, "SALES_MANAGER", { gte: salesWorkDate(assignedAt) });
  return firstContactDeadline(assignedAt, calendar);
}
