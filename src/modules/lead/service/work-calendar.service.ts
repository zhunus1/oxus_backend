import { BadRequestException, Injectable, NotFoundException } from "@nestjs/common";
import type { Prisma } from "generated/prisma/client";
import { expertDayWindows } from "src/common/calendar/expert-availability";
import { loadStaffCalendar } from "src/common/calendar/staff-calendar.repository";
import {
  CALENDAR_DAY_MS,
  OXUS_SHIFT,
  OXUS_TIMEZONE,
  type WorkWindow,
  calendarTime,
  containsWorkInterval,
  parseCalendarDate,
  restrictExpertWindows,
  staffDay,
  workDate,
} from "src/common/calendar/work-calendar";
import { lockExpertBookings } from "src/common/database/expert-booking-lock";
import { PrismaService } from "src/database/prisma.service";
import type { CalendarRangeDto, SetStaffWeekDto, SetWorkdayDto } from "../api/dto/sales/work-calendar.dto";
import { leadTransaction } from "../domain/lead-transaction";

function checkedDate(date: string) {
  const value = parseCalendarDate(date);
  if (!value) throw new BadRequestException("Use a valid calendar date in YYYY-MM-DD format");
  return value;
}

function checkedRange(query: CalendarRangeDto) {
  const first = checkedDate(query.from);
  const last = checkedDate(query.to);
  if (first > last || +last - +first >= 62 * CALENDAR_DAY_MS) throw new BadRequestException("Select a calendar range of up to 62 days");
  return { first, last };
}

function normalizedShift(input: SetStaffWeekDto["shifts"][number] | SetWorkdayDto) {
  const { startMinute = OXUS_SHIFT.startMinute, endMinute = OXUS_SHIFT.endMinute } = input;
  let { breakStartMinute, breakEndMinute } = input;
  if (breakStartMinute === undefined && breakEndMinute === undefined) {
    const start = Math.max(startMinute, OXUS_SHIFT.breakStartMinute);
    const end = Math.min(endMinute, OXUS_SHIFT.breakEndMinute);
    [breakStartMinute, breakEndMinute] = start < end ? [start, end] : [null, null];
  }
  if (
    startMinute >= endMinute ||
    breakStartMinute === undefined ||
    breakEndMinute === undefined ||
    (breakStartMinute === null) !== (breakEndMinute === null) ||
    (breakStartMinute !== null &&
      breakEndMinute !== null &&
      (breakStartMinute < startMinute || breakEndMinute > endMinute || breakStartMinute >= breakEndMinute || (breakStartMinute === startMinute && breakEndMinute === endMinute)))
  ) {
    throw new BadRequestException("Provide a valid shift and a break within it, or set both break times to null");
  }
  return { startMinute, endMinute, breakStartMinute, breakEndMinute };
}

@Injectable()
export class WorkCalendarService {
  constructor(private readonly prisma: PrismaService) {}

  company(query: CalendarRangeDto) {
    const { first, last } = checkedRange(query);
    return this.prisma.companyWorkdayOverride.findMany({ where: { date: { gte: first, lte: last } }, orderBy: { date: "asc" } });
  }

  staff(userId: number, query: CalendarRangeDto) {
    const { first, last } = checkedRange(query);
    return this.prisma.$transaction(
      async tx => {
        const person = await this.staffUser(tx, userId);
        const now = new Date();
        const from = calendarTime(first, 0);
        const to = calendarTime(last, 1440);
        const role = person.role.code === "EXPERT" ? "EXPERT" : "SALES_MANAGER";
        const calendar = await loadStaffCalendar(tx, userId, role, { gte: new Date(+first - CALENDAR_DAY_MS), lte: new Date(+last + CALENDAR_DAY_MS) });
        const days: (ReturnType<typeof staffDay> & { date: string })[] = [];
        for (let day = first; day <= last; day = new Date(+day + CALENDAR_DAY_MS)) days.push({ date: day.toISOString().slice(0, 10), ...staffDay(calendar, day) });
        const working = days.flatMap(day => day.windows);
        const [tasks, consultations, crm, expertWeekly] = await Promise.all([
          tx.leadTask.findMany({
            where: { assigneeId: userId, cancelledAt: null, completedAt: null, dueAt: { gte: from, lt: to }, lead: { deletedAt: null } },
            select: { id: true, leadId: true, dueAt: true },
            orderBy: { dueAt: "asc" },
          }),
          role === "EXPERT"
            ? tx.consultation.findMany({
                where: { consultant: { userId }, status: { in: ["REQUESTED", "CONFIRMED"] }, startTime: { lt: to }, endTime: { gt: new Date(Math.max(+now, +from)) } },
                select: { id: true, startTime: true, endTime: true },
                orderBy: { startTime: "asc" },
              })
            : ([] as (WorkWindow & { id: number })[]),
          tx.leadExpertCall.findMany({
            where: {
              ...(role === "EXPERT" ? { expertUserId: userId, lead: { deletedAt: null } } : { lead: { assignedSalesManagerId: userId, deletedAt: null } }),
              status: { in: ["REQUESTED", "CONFIRMED"] },
              startTime: { lt: to },
              endTime: { gt: new Date(Math.max(+now, +from)) },
            },
            select: { id: true, leadId: true, startTime: true, endTime: true, reservedUntil: true },
            orderBy: { startTime: "asc" },
          }),
          role === "EXPERT" ? tx.expertSchedule.findMany({ where: { expertId: userId } }) : [],
        ]);
        const zone = person.timezone || OXUS_TIMEZONE;
        const expertFits = (start: Date, end: Date) => containsWorkInterval(expertDayWindows(workDate(start, zone), zone, expertWeekly, calendar), start, end);
        return {
          userId,
          role,
          timezone: OXUS_TIMEZONE,
          weeklyConfigured: !!calendar.week,
          week: calendar.week,
          days,
          conflicts: {
            tasks: tasks.filter(task => !containsWorkInterval(working, task.dueAt, task.dueAt)),
            consultations: consultations.filter(item => !containsWorkInterval(restrictExpertWindows(calendar, [item], item), item.startTime, item.endTime)),
            salesConsultations: crm.filter(item =>
              role === "EXPERT" ? !expertFits(item.startTime, item.reservedUntil ?? item.endTime) : !containsWorkInterval(working, item.startTime, item.endTime),
            ),
          },
        };
      },
      { isolationLevel: "RepeatableRead" },
    );
  }

  setWeek(actorId: number, userId: number, dto: SetStaffWeekDto) {
    const shifts = dto.shifts.map(shift => ({ dayOfWeek: shift.dayOfWeek, ...normalizedShift(shift) })).sort((a, b) => a.dayOfWeek - b.dayOfWeek);
    if (shifts.length !== 6 || new Set(shifts.map(shift => shift.dayOfWeek)).size !== 6) throw new BadRequestException("Specify six distinct working weekdays");
    return leadTransaction(this.prisma, async tx => {
      const person = await this.staffUser(tx, userId);
      if (person.role.code === "EXPERT") await lockExpertBookings(tx, userId);
      const previous = await tx.staffWorkWeek.findUnique({ where: { userId } });
      const next = await tx.staffWorkWeek.upsert({ where: { userId }, update: { shifts }, create: { userId, shifts } });
      await this.audit(tx, actorId, userId, "StaffWorkWeek", previous, next);
      return next;
    });
  }

  setDate(actorId: number, userId: number | null, rawDate: string, dto: SetWorkdayDto) {
    const date = checkedDate(rawDate);
    const values = {
      ...normalizedShift(dto),
      isWorking: dto.isWorking ?? false,
      active: dto.active ?? true,
      reason: dto.reason,
    };
    return leadTransaction(this.prisma, async tx => {
      if (userId === null) {
        const previous = await tx.companyWorkdayOverride.findUnique({ where: { date } });
        const next = await tx.companyWorkdayOverride.upsert({ where: { date }, update: values, create: { date, ...values } });
        await this.audit(tx, actorId, 0, "CompanyWorkdayOverride", previous, next);
        return next;
      }
      const person = await this.staffUser(tx, userId);
      if (person.role.code === "EXPERT") {
        await lockExpertBookings(tx, userId);
        const where = { expertId_date: { expertId: userId, date } };
        const previous = await tx.expertWorkdayOverride.findUnique({ where });
        const next = await tx.expertWorkdayOverride.upsert({ where, update: values, create: { expertId: userId, date, ...values } });
        await this.audit(tx, actorId, userId, "ExpertWorkdayOverride", previous, next);
        return next;
      }
      const where = { managerId_date: { managerId: userId, date } };
      const previous = await tx.salesWorkdayOverride.findUnique({ where });
      const next = await tx.salesWorkdayOverride.upsert({ where, update: values, create: { managerId: userId, date, ...values } });
      await this.audit(tx, actorId, userId, "SalesWorkdayOverride", previous, next);
      return next;
    });
  }

  private async staffUser(tx: Prisma.TransactionClient, userId: number) {
    const user = await tx.user.findFirst({
      where: { id: userId, deletedAt: null, role: { code: { in: ["SALES_MANAGER", "EXPERT"] }, deletedAt: null } },
      select: { timezone: true, role: { select: { code: true } } },
    });
    if (!user) throw new NotFoundException("Staff member not found");
    return user;
  }

  private audit(tx: Prisma.TransactionClient, actorId: number, entityId: number, entityType: string, previous: unknown, next: unknown) {
    return tx.auditLog.create({
      data: {
        userId: actorId,
        entityType,
        entityId,
        action: "WORK_CALENDAR_UPDATED",
        details: JSON.parse(JSON.stringify({ previous, next })),
      },
    });
  }
}
