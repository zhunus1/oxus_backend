import { Injectable } from "@nestjs/common";
import { PrismaService } from "src/database/prisma.service";
import { ConsultationStatus } from "generated/prisma/enums";
import { ExpertSchedule } from "generated/prisma/client";
import { lockExpertBookings } from "src/common/database/expert-booking-lock";
import { loadExpertCalendar } from "src/common/calendar/staff-calendar.repository";
import { leadTransaction } from "src/modules/lead/domain/lead-transaction";
import { overlappingLeadCalls } from "src/modules/lead/domain/lead-call-reservation";
import { ExpertScheduleItemDto } from "../api/dto/expert-schedule-item.dto";

@Injectable()
export class ExpertScheduleRepository {
  constructor(private readonly prisma: PrismaService) {}

  async findByExpertUserId(expertUserId: number): Promise<ExpertSchedule[]> {
    return this.prisma.expertSchedule.findMany({
      where: { expertId: expertUserId },
      orderBy: [{ dayOfWeek: "asc" }, { startMinute: "asc" }],
    });
  }

  async replaceSchedule(expertUserId: number, items: ExpertScheduleItemDto[]): Promise<void> {
    await leadTransaction(this.prisma, async tx => {
      await lockExpertBookings(tx, expertUserId);
      const where = { expertId: expertUserId };
      const previous = await tx.expertSchedule.findMany({ where, orderBy: [{ dayOfWeek: "asc" }, { startMinute: "asc" }] });
      const replacements = items.map(({ dayOfWeek, startMinute, endMinute }) => ({ expertId: expertUserId, dayOfWeek, startMinute, endMinute }));
      await tx.auditLog.create({
        data: {
          userId: expertUserId,
          action: "EXPERT_AVAILABILITY_UPDATED",
          entityType: "ExpertSchedule",
          entityId: expertUserId,
          details: { previous: JSON.parse(JSON.stringify(previous)), replacements },
        },
      });
      await tx.expertSchedule.deleteMany({ where });
      await tx.expertSchedule.createMany({ data: replacements });
    });
  }

  staffCalendar(expertUserId: number, from: Date, to: Date) {
    return loadExpertCalendar(this.prisma, expertUserId, from, to);
  }

  async findConsultantProfileByUserId(userId: number) {
    return this.prisma.consultantProfile.findUnique({
      where: { userId },
      include: {
        user: {
          select: { timezone: true },
        },
      },
    });
  }

  async findConsultationsForExpertInRange(consultantProfileId: number, rangeStart: Date, rangeEnd: Date) {
    return this.prisma.consultation.findMany({
      where: {
        consultantProfileId,
        status: {
          not: ConsultationStatus.CANCELLED,
        },
        startTime: {
          lt: rangeEnd,
        },
        endTime: {
          gt: rangeStart,
        },
      },
      orderBy: {
        startTime: "asc",
      },
      select: {
        id: true,
        startTime: true,
        endTime: true,
        status: true,
      },
    });
  }

  async findLeadCallsForExpertInRange(expertUserId: number, rangeStart: Date, rangeEnd: Date) {
    return this.prisma.leadExpertCall.findMany({
      where: {
        expertUserId,
        ...overlappingLeadCalls(rangeStart, rangeEnd),
      },
      orderBy: { startTime: "asc" },
      select: { id: true, startTime: true, endTime: true, reservedUntil: true, status: true },
    });
  }

  async findConsultationsForExpertOnDate(consultantProfileId: number, dayStart: Date, dayEnd: Date) {
    return this.prisma.consultation.findMany({
      where: {
        consultantProfileId,
        status: {
          not: ConsultationStatus.CANCELLED,
        },
        startTime: {
          lt: dayEnd,
        },
        endTime: {
          gt: dayStart,
        },
      },
      orderBy: {
        startTime: "asc",
      },
      select: {
        id: true,
        startTime: true,
        endTime: true,
        status: true,
      },
    });
  }
}
