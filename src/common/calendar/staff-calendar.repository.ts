import type { Prisma } from "generated/prisma/client";
import { type DayRule, type StaffCalendar, type WeekShift, workDate } from "./work-calendar";

export async function loadStaffCalendar(db: Prisma.TransactionClient, userId: number, role: "EXPERT" | "SALES_MANAGER", date: Prisma.DateTimeFilter): Promise<StaffCalendar> {
  const [individual, company, week] = await Promise.all([
    role === "EXPERT"
      ? db.expertWorkdayOverride.findMany({ where: { expertId: userId, date, active: true } })
      : db.salesWorkdayOverride.findMany({ where: { managerId: userId, date, active: true } }),
    db.companyWorkdayOverride.findMany({ where: { date, active: true } }),
    db.staffWorkWeek.findUnique({ where: { userId }, select: { shifts: true } }),
  ]);
  return {
    individual: indexWorkdays(individual),
    company: indexWorkdays(company),
    week: week ? (week.shifts as WeekShift[]) : null,
  };
}

export function indexWorkdays(overrides: readonly DayRule[]) {
  return new Map(overrides.map(rule => [+rule.date, rule]));
}

export function loadExpertCalendar(db: Prisma.TransactionClient, expertId: number, from: Date, to: Date) {
  return loadStaffCalendar(db, expertId, "EXPERT", { gte: workDate(from), lte: workDate(new Date(+to - 1)) });
}
