import { getLocalDateParts, zonedLocalToUtc } from "src/common/helpers/timezone";

const SALES_TIMEZONE = "Asia/Almaty";
const DEFAULT_SHIFT = { startMinute: 585, endMinute: 1140, breakStartMinute: 780, breakEndMinute: 840 };

type WorkdayOverride = {
  date: Date;
  isWorking: boolean;
  startMinute: number;
  endMinute: number;
  breakStartMinute: number | null;
  breakEndMinute: number | null;
};

/** Returns the Almaty calendar date encoded for a PostgreSQL DATE field. */
export function salesWorkDate(at: Date) {
  const { year, month, day } = getLocalDateParts(at, SALES_TIMEZONE);
  return new Date(Date.UTC(year, month - 1, day));
}

export function firstContactDeadline(acceptedAt: Date, overrides: readonly WorkdayOverride[]): Date {
  return addSalesWorkingMinutes(acceptedAt, 30, overrides);
}

export function addSalesWorkingMinutes(acceptedAt: Date, minutes: number, overrides: readonly WorkdayOverride[]): Date {
  const byDate = new Map(overrides.map(override => [override.date.getTime(), override]));
  let remaining = minutes * 60_000;
  const day = salesWorkDate(acceptedAt);

  for (; ; day.setUTCDate(day.getUTCDate() + 1)) {
    const override = byDate.get(day.getTime());
    if (!(override?.isWorking ?? day.getUTCDay() !== 0)) continue;
    const shift = override ?? DEFAULT_SHIFT;
    const windows =
      shift.breakStartMinute !== null && shift.breakEndMinute !== null
        ? [
            [shift.startMinute, shift.breakStartMinute],
            [shift.breakEndMinute, shift.endMinute],
          ]
        : [[shift.startMinute, shift.endMinute]];

    const toTime = (minute: number) => zonedLocalToUtc(day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate(), minute, SALES_TIMEZONE).getTime();
    for (const [start, end] of windows) {
      const from = Math.max(acceptedAt.getTime(), toTime(start));
      const available = Math.max(0, toTime(end) - from);
      if (available >= remaining) return new Date(from + remaining);
      remaining -= available;
    }
  }
}
