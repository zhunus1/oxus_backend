import { BadRequestException, Injectable, NotFoundException } from "@nestjs/common";
import { PrismaService } from "src/database/prisma.service";
import { GetAvailableSlotsDto } from "src/modules/expert-schedule/api/dto/get-available-slots.dto";
import { getLocalDateParts, incrementCalendarDay, localDateKey, rangesOverlap, zonedLocalToUtc } from "src/common/helpers/timezone";
import { isShortNotice, splitLeadSlots } from "../domain/lead-booking";
import { overlappingLeadCalls } from "../domain/lead-call-reservation";

/** Builds first-consultation availability from expert schedules and existing bookings. */
@Injectable()
export class LeadAvailabilityService {
  constructor(private readonly prisma: PrismaService) {}

  /** Returns one-hour client slots with a protected 15-minute buffer in the expert's working windows. */
  async slots(expertUserId: number, dto: GetAvailableSlotsDto) {
    const from = new Date(dto.from);
    const to = new Date(dto.to);
    if (!Number.isFinite(from.getTime()) || !Number.isFinite(to.getTime()) || from > to || to.getTime() - from.getTime() > 62 * 86400_000) {
      throw new BadRequestException("Availability range must be valid and no longer than 62 days");
    }
    const expert = await this.prisma.user.findFirst({
      where: { id: expertUserId, role: { code: "EXPERT" }, deletedAt: null, consultantProfile: { isActive: true } },
      select: { timezone: true, consultantProfile: { select: { id: true } }, expertSchedules: true },
    });
    if (!expert?.consultantProfile) throw new NotFoundException("Expert not found");
    const timezone = expert.timezone || "Asia/Almaty";
    let day = getLocalDateParts(from, timezone);
    const last = getLocalDateParts(to, timezone);
    const after = incrementCalendarDay(last.year, last.month, last.day);
    const rangeStart = zonedLocalToUtc(day.year, day.month, day.day, 0, timezone);
    const rangeEnd = zonedLocalToUtc(after.year, after.month, after.day, 0, timezone);
    const [calls, consultations] = await Promise.all([
      this.prisma.leadExpertCall.findMany({
        where: { expertUserId, ...overlappingLeadCalls(rangeStart, rangeEnd) },
        select: { startTime: true, endTime: true, reservedUntil: true },
      }),
      this.prisma.consultation.findMany({
        where: { consultantProfileId: expert.consultantProfile.id, status: { not: "CANCELLED" }, startTime: { lt: rangeEnd }, endTime: { gt: rangeStart } },
        select: { startTime: true, endTime: true },
      }),
    ]);
    const bookings = [...calls.map(call => ({ startTime: call.startTime, endTime: call.reservedUntil ?? call.endTime })), ...consultations];
    const now = new Date();
    const slots: { startTime: Date; endTime: Date; reservedUntil: Date; available: boolean; reason: "BUSY" | "PAST" | null; requiresExpertConfirmation: boolean }[] = [];
    while (localDateKey(day) <= localDateKey(last)) {
      for (const schedule of expert.expertSchedules.filter(s => s.dayOfWeek === day.dayOfWeek)) {
        for (const slot of splitLeadSlots(day, schedule.startMinute, schedule.endMinute, timezone)) {
          const busy = bookings.some(b => rangesOverlap(slot.startTime, slot.reservedUntil, b.startTime, b.endTime));
          const reason = busy ? "BUSY" : slot.startTime <= now ? "PAST" : null;
          slots.push({ ...slot, available: reason === null, reason, requiresExpertConfirmation: reason === null && isShortNotice(slot.startTime, now) });
        }
      }
      const next = incrementCalendarDay(day.year, day.month, day.day);
      day = getLocalDateParts(zonedLocalToUtc(next.year, next.month, next.day, 12 * 60, timezone), timezone);
    }
    slots.sort((a, b) => a.startTime.getTime() - b.startTime.getTime());
    return { expertUserId, timezone, slots };
  }
}
