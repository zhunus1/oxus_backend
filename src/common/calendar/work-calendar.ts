import { getLocalDateParts, zonedLocalToUtc } from "../helpers/timezone";

export const OXUS_TIMEZONE = "Asia/Almaty";
export const CALENDAR_DAY_MS = 86_400_000;
export const OXUS_SHIFT = { startMinute: 9 * 60 + 45, endMinute: 19 * 60, breakStartMinute: 13 * 60, breakEndMinute: 14 * 60 };

export type MinuteWindow = { startMinute: number; endMinute: number };
export type Shift = MinuteWindow & { breakStartMinute: number | null; breakEndMinute: number | null };
export type WeekShift = Shift & { dayOfWeek: number };
export type DayRule = Shift & { date: Date; isWorking: boolean; reason?: string | null };
export type WorkWindow = { startTime: Date; endTime: Date };
export type StaffCalendar = {
  individual: ReadonlyMap<number, DayRule>;
  company: ReadonlyMap<number, DayRule>;
  week: readonly WeekShift[] | null;
};

export const offsetDateTime = /T.+(?:Z|[+-]\d{2}:\d{2})$/i;

export function parseCalendarDate(value: string) {
  const parsed = new Date(`${value}T00:00:00Z`);
  return /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(+parsed) && parsed.toISOString().slice(0, 10) === value ? parsed : null;
}

export function parseAvailabilityDate(value: string) {
  return parseCalendarDate(value) ?? new Date(offsetDateTime.test(value) ? value : NaN);
}

export function availabilityDay(value: string, instant: Date, timezone: string) {
  return parseCalendarDate(value) ?? workDate(instant, timezone);
}

/** Encode the local calendar day as UTC midnight for comparison against PostgreSQL DATE columns. */
export function workDate(at: Date, timezone = OXUS_TIMEZONE) {
  const { year, month, day } = getLocalDateParts(at, timezone);
  return new Date(Date.UTC(year, month - 1, day));
}

export function calendarTime(day: Date, minutes: number, timezone = OXUS_TIMEZONE) {
  return zonedLocalToUtc(day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate(), minutes, timezone);
}

export function shiftWindows(shift: Shift): MinuteWindow[] {
  if (shift.breakStartMinute === null || shift.breakEndMinute === null) return [shift];
  return [
    { startMinute: shift.startMinute, endMinute: shift.breakStartMinute },
    { startMinute: shift.breakEndMinute, endMinute: shift.endMinute },
  ].filter(window => window.startMinute < window.endMinute);
}

export function datedWindows(rule: DayRule, timezone = OXUS_TIMEZONE) {
  return rule.isWorking ? localWindows(rule.date, shiftWindows(rule), timezone) : [];
}

export function localWindows(day: Date, windows: readonly MinuteWindow[], timezone: string) {
  return windows
    .map(window => ({
      startTime: calendarTime(day, window.startMinute, timezone),
      endTime: calendarTime(day, window.endMinute, timezone),
    }))
    .filter(window => window.startTime < window.endTime);
}

export function calendarWeekday(day: Date) {
  return day.getUTCDay() || 7;
}

export function containsWorkInterval(windows: readonly WorkWindow[], startTime: Date, endTime: Date) {
  return windows.some(window => window.startTime <= startTime && endTime <= window.endTime);
}

export function staffDay(calendar: StaffCalendar, day: Date) {
  const exception = calendar.individual.get(+day) ?? calendar.company.get(+day);
  if (exception) return { windows: datedWindows(exception), reason: exception.reason ?? null };
  const shift = calendar.week ? calendar.week.find(shift => shift.dayOfWeek === calendarWeekday(day)) : calendarWeekday(day) !== 7 ? OXUS_SHIFT : undefined;
  return { windows: shift ? localWindows(day, shiftWindows(shift), OXUS_TIMEZONE) : [], reason: null };
}

function intersect(windows: readonly WorkWindow[], allowed: readonly WorkWindow[]): WorkWindow[] {
  return windows.flatMap(window =>
    allowed
      .map(other => ({
        startTime: window.startTime > other.startTime ? window.startTime : other.startTime,
        endTime: window.endTime < other.endTime ? window.endTime : other.endTime,
      }))
      .filter(segment => segment.startTime < segment.endTime),
  );
}

/** Apply explicit staff rules in Almaty even when an existing expert schedule uses another timezone. */
export function restrictExpertWindows(calendar: StaffCalendar, base: WorkWindow[], range: WorkWindow, allowPersonalAvailability = false) {
  if (calendar.individual.size === 0 && calendar.company.size === 0 && !calendar.week) return base;
  let result = base;
  const first = +workDate(range.startTime);
  const last = +workDate(new Date(+range.endTime - 1));
  const dates = calendar.week
    ? Array.from({ length: (last - first) / CALENDAR_DAY_MS + 1 }, (_, i) => first + i * CALENDAR_DAY_MS)
    : [...new Set([...calendar.individual.keys(), ...calendar.company.keys()])].filter(day => day >= first && day <= last).sort((a, b) => a - b);
  for (const date of dates) {
    const day = new Date(date);
    const personal = calendar.individual.get(+day);
    if (!personal && !calendar.company.has(+day) && !calendar.week) continue;
    const start = calendarTime(day, 0);
    const end = calendarTime(day, 1440);
    const outside = result.flatMap(window =>
      [
        { startTime: window.startTime, endTime: window.endTime < start ? window.endTime : start },
        { startTime: window.startTime > end ? window.startTime : end, endTime: window.endTime },
      ].filter(segment => segment.startTime < segment.endTime),
    );
    const allowed = staffDay(calendar, day).windows;
    result = [...outside, ...intersect(personal && allowPersonalAvailability ? [range] : result, allowed)];
    if (result.length === 0 && !allowPersonalAvailability) break;
  }
  return result.sort((a, b) => +a.startTime - +b.startTime);
}
