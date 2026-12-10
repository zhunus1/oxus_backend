import { BadRequestException, Injectable, NotFoundException } from "@nestjs/common";
import { PrismaService } from "src/database/prisma.service";
import { GetAvailableSlotsDto } from "src/modules/expert-schedule/api/dto/get-available-slots.dto";
import { getLocalDateParts, rangesOverlap } from "src/common/helpers/timezone";
import { isShortNotice, splitLeadSlots } from "../domain/lead-booking";
import { overlappingLeadCalls } from "../domain/lead-call-reservation";
import { expertDayWindows } from "src/common/calendar/expert-availability";
import { loadExpertCalendar } from "src/common/calendar/staff-calendar.repository";
import { availabilityDay, CALENDAR_DAY_MS, calendarTime, parseAvailabilityDate } from "src/common/calendar/work-calendar";

/** Builds first-consultation availability from expert schedules and existing bookings. */
@Injectable()
export class LeadAvailabilityService {
  constructor(private readonly prisma: PrismaService) {}

  /** Returns one-hour client slots with a protected 15-minute buffer in the expert's working windows. */
  async slots(expertUserId: number, dto: GetAvailableSlotsDto) {
    const from = parseAvailabilityDate(dto.from);
    const to = parseAvailabilityDate(dto.to);
    if (!Number.isFinite(from.getTime()) || !Number.isFinite(to.getTime()) || from > to || to.getTime() - from.getTime() > 62 * 86400_000) {
      throw new BadRequestException("Availability range must be valid and no longer than 62 days");
    }
    const expert = await this.prisma.user.findFirst({
      where: { id: expertUserId, role: { code: "EXPERT" }, deletedAt: null, consultantProfile: { isActive: true } },
      select: { timezone: true, consultantProfile: { select: { id: true } }, expertSchedules: true },
    });
    if (!expert?.consultantProfile) throw new NotFoundException("Expert not found");
    const timezone = expert.timezone || "Asia/Almaty";
    const first = availabilityDay(dto.from, from, timezone);
    const last = availabilityDay(dto.to, to, timezone);
    const rangeStart = calendarTime(first, 0, timezone);
    const rangeEnd = calendarTime(last, 1440, timezone);
    const [calls, consultations, calendar] = await Promise.all([
      this.prisma.leadExpertCall.findMany({
        where: { expertUserId, ...overlappingLeadCalls(rangeStart, rangeEnd) },
        select: { startTime: true, endTime: true, reservedUntil: true },
      }),
      this.prisma.consultation.findMany({
        where: { consultantProfileId: expert.consultantProfile.id, status: { not: "CANCELLED" }, startTime: { lt: rangeEnd }, endTime: { gt: rangeStart } },
        select: { startTime: true, endTime: true },
      }),
      loadExpertCalendar(this.prisma, expertUserId, rangeStart, rangeEnd),
    ]);
    const bookings = [...calls.map(call => ({ startTime: call.startTime, endTime: call.reservedUntil ?? call.endTime })), ...consultations];
    const now = new Date();
    const slots: { startTime: Date; endTime: Date; reservedUntil: Date; available: boolean; reason: "BUSY" | "PAST" | null; requiresExpertConfirmation: boolean }[] = [];
    for (let date = first; date <= last; date = new Date(+date + CALENDAR_DAY_MS)) {
      const day = { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate() };
      const dayEnd = calendarTime(date, 1440, timezone);
      for (const window of expertDayWindows(date, timezone, expert.expertSchedules, calendar)) {
        const start = getLocalDateParts(window.startTime, timezone).minuteOfDay;
        const end = +window.endTime === +dayEnd ? 1440 : getLocalDateParts(window.endTime, timezone).minuteOfDay;
        for (const slot of splitLeadSlots(day, start, end, timezone)) {
          if (slot.startTime < window.startTime || slot.reservedUntil > window.endTime) continue;
          const busy = bookings.some(b => rangesOverlap(slot.startTime, slot.reservedUntil, b.startTime, b.endTime));
          const reason = busy ? "BUSY" : slot.startTime <= now ? "PAST" : null;
          slots.push({ ...slot, available: reason === null, reason, requiresExpertConfirmation: reason === null && isShortNotice(slot.startTime, now) });
        }
      }
    }
    slots.sort((a, b) => a.startTime.getTime() - b.startTime.getTime());
    return { expertUserId, timezone, slots };
  }
}
