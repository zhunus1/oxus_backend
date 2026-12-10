import type { Prisma } from "generated/prisma/client";
import { loadExpertCalendar } from "./staff-calendar.repository";
import { calendarTime, calendarWeekday, containsWorkInterval, localWindows, restrictExpertWindows, type MinuteWindow, type StaffCalendar, workDate } from "./work-calendar";

export function expertDayWindows(day: Date, zone: string, weekly: readonly (MinuteWindow & { dayOfWeek: number })[], calendar: StaffCalendar) {
  const range = { startTime: calendarTime(day, 0, zone), endTime: calendarTime(day, 1440, zone) };
  const base = localWindows(
    day,
    weekly.filter(slot => slot.dayOfWeek === calendarWeekday(day)),
    zone,
  );
  return restrictExpertWindows(calendar, base, range, true);
}

export async function expertSlotFits(db: Prisma.TransactionClient, id: number, zone: string, startTime: Date, endTime: Date) {
  const day = workDate(startTime, zone);
  const rangeStart = calendarTime(day, 0, zone);
  const rangeEnd = calendarTime(day, 1440, zone);
  if (endTime > rangeEnd) return false;
  const [weekly, calendar] = await Promise.all([
    db.expertSchedule.findMany({
      where: { expertId: id, dayOfWeek: calendarWeekday(day) },
      select: { dayOfWeek: true, startMinute: true, endMinute: true },
    }),
    loadExpertCalendar(db, id, rangeStart, rangeEnd),
  ]);
  return containsWorkInterval(expertDayWindows(day, zone, weekly, calendar), startTime, endTime);
}

/** Fixed-time ordinary requests retain their existing scheduling rules plus explicit staff restrictions. */
export async function expertCalendarPermits(db: Prisma.TransactionClient, id: number, startTime: Date, endTime: Date) {
  const calendar = await loadExpertCalendar(db, id, startTime, endTime);
  // Staff shifts define a single working day. Existing unconfigured ordinary calendars have no weekly constraint.
  if (calendar.week && +workDate(startTime) !== +workDate(new Date(+endTime - 1))) return false;
  const range = { startTime, endTime };
  return containsWorkInterval(restrictExpertWindows(calendar, [range], range), startTime, endTime);
}
