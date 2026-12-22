import { BadRequestException } from "@nestjs/common";
import { getLocalDateParts, zonedLocalToUtc } from "src/common/helpers/timezone";
import { MEETING_BOOKING_MIN_LEAD_MS } from "src/common/constants/booking.constants";

export const activeBookingExpert = { deletedAt: null, role: { code: "EXPERT", deletedAt: null }, consultantProfile: { isActive: true } } as const;

const CONSULTATION_MINUTES = 60;
const BOOKING_STEP_MINUTES = 15;
const BRIEF_BUFFER_MINUTES = 15;

export const SALES_RESERVATION_MS = (CONSULTATION_MINUTES + BRIEF_BUFFER_MINUTES) * 60_000;

export function expertReservedUntil(endTime: Date) {
  return new Date(endTime.getTime() + BRIEF_BUFFER_MINUTES * 60_000);
}

export function isShortNotice(startTime: Date, now: Date) {
  return startTime.getTime() - now.getTime() < MEETING_BOOKING_MIN_LEAD_MS;
}

export function assertLeadBookingTime(startTime: Date, endTime: Date, timezone: string) {
  const start = getLocalDateParts(startTime, timezone);
  if (
    endTime.getTime() - startTime.getTime() !== CONSULTATION_MINUTES * 60_000 ||
    startTime.getUTCSeconds() !== 0 ||
    startTime.getUTCMilliseconds() !== 0 ||
    start.minuteOfDay % BOOKING_STEP_MINUTES !== 0
  ) {
    throw new BadRequestException("Sales consultations require 60 minutes, starting on a 15-minute boundary in the expert timezone");
  }
}

/** Returns possible start times, each with enough room for the consultation and the expert's brief. */
export function splitLeadSlots(day: { year: number; month: number; day: number }, startMinute: number, endMinute: number, timezone: string) {
  const result: { startTime: Date; endTime: Date; reservedUntil: Date }[] = [];
  const windowEnd = zonedLocalToUtc(day.year, day.month, day.day, endMinute, timezone);
  const from = Math.ceil(startMinute / BOOKING_STEP_MINUTES) * BOOKING_STEP_MINUTES;
  for (let minute = from; minute < endMinute; minute += BOOKING_STEP_MINUTES) {
    const startTime = zonedLocalToUtc(day.year, day.month, day.day, minute, timezone);
    const localStart = getLocalDateParts(startTime, timezone);
    if (localStart.minuteOfDay !== minute) continue; // This wall-clock time can be skipped when clocks move forward.
    const endTime = new Date(startTime.getTime() + CONSULTATION_MINUTES * 60_000);
    const reservedUntil = expertReservedUntil(endTime);
    if (reservedUntil <= windowEnd) result.push({ startTime, endTime, reservedUntil });
  }
  return result;
}
