import { indexWorkdays } from "src/common/calendar/staff-calendar.repository";
import { CALENDAR_DAY_MS, type DayRule, type StaffCalendar, staffDay, workDate } from "src/common/calendar/work-calendar";

export const salesWorkDate = workDate;
type CalendarInput = StaffCalendar | readonly DayRule[];

function calendar(input: CalendarInput): StaffCalendar {
  return "individual" in input ? input : { individual: indexWorkdays(input), company: new Map(), week: null };
}

export function firstContactDeadline(acceptedAt: Date, schedule: CalendarInput): Date {
  return addSalesWorkingMinutes(acceptedAt, 30, schedule);
}

export function isSalesWorkingTime(at: Date, schedule?: StaffCalendar | DayRule) {
  const work = schedule && "individual" in schedule ? schedule : calendar(schedule ? [schedule] : []);
  return staffDay(work, salesWorkDate(at)).windows.some(({ startTime, endTime }) => at >= startTime && at < endTime);
}

export function endOfSalesWorkday(at: Date, schedule: CalendarInput): Date {
  const work = calendar(schedule);
  for (let day = salesWorkDate(at); ; day = new Date(+day + CALENDAR_DAY_MS)) {
    const end = staffDay(work, day).windows.at(-1)?.endTime;
    if (end && end > at) return end;
  }
}

export function addSalesWorkingMinutes(at: Date, minutes: number, schedule: CalendarInput): Date {
  const work = calendar(schedule);
  let remaining = minutes * 60_000;
  for (let day = salesWorkDate(at); ; day = new Date(+day + CALENDAR_DAY_MS)) {
    for (const { startTime, endTime } of staffDay(work, day).windows) {
      const start = Math.max(+at, +startTime);
      const available = +endTime - start;
      if (available <= 0) continue;
      if (available >= remaining) return new Date(start + remaining);
      remaining -= available;
    }
  }
}
