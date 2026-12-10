import { BadRequestException, ConflictException, Injectable, NotFoundException } from "@nestjs/common";
import type { Lead, Prisma } from "generated/prisma/client";
import { pageBounds, type PageQueryDto } from "src/common/dto/page-query.dto";
import { PrismaService } from "src/database/prisma.service";
import { WazzupAccessService } from "src/modules/wazzup/wazzup-access.service";
import type { RecordSalesContactDto } from "../api/dto/sales/contact-workflow.dto";
import { salesOutreachTaskWhere } from "../domain/consultation-tasks";
import { assertDealNotPaused } from "../domain/deal-pause";
import { FIRST_CONTACT_TASK } from "../domain/first-contact-task";
import { leadTransaction } from "../domain/lead-transaction";
import { canUseNoAnswerCycle, noAnswerCycle } from "../domain/no-answer-cycle";
import { CONTACT_FOLLOW_UP_PREFIX, CONTACT_REMINDERS, contactKeys, isContactRestricted, linkedContactLeads } from "../domain/sales-contact-restriction";
import { recordSalesStageChange } from "../domain/sales-stage-transition";
import { LeadRealtimeGateway } from "../realtime/lead-realtime.gateway";

const order = [{ occurredAt: "desc" }, { id: "desc" }] satisfies Prisma.LeadContactAttemptOrderByWithRelationInput[];

@Injectable()
export class SalesContactService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly realtime: LeadRealtimeGateway,
    private readonly wazzup: WazzupAccessService,
  ) {}

  list(actorId: number, leadId: number, query: PageQueryDto) {
    const { page, limit, skip } = pageBounds(query);
    return this.prisma.$transaction(
      async tx => {
        const lead = await this.owned(tx, actorId, leadId);
        const where = { leadId };
        const [data, total, cycle, contactRestricted] = await Promise.all([
          tx.leadContactAttempt.findMany({ where, skip, take: limit, orderBy: order }),
          tx.leadContactAttempt.count({ where }),
          noAnswerCycle(tx, leadId),
          isContactRestricted(tx, lead),
        ]);
        return { data, cycle, contactRestricted, meta: { page, limit, total, totalPages: Math.ceil(total / limit) } };
      },
      { isolationLevel: "RepeatableRead" },
    );
  }

  async record(actorId: number, leadId: number, dto: RecordSalesContactDto) {
    const attemptData = this.attemptData(dto);
    const result = await leadTransaction(this.prisma, async tx => {
      const lead = await this.owned(tx, actorId, leadId);
      const prior = await tx.leadContactAttempt.findUnique({ where: { leadId_requestId: { leadId, requestId: attemptData.requestId } } });
      if (prior) {
        if (prior.actorUserId !== actorId || JSON.stringify(pickAttempt(prior)) !== JSON.stringify(attemptData))
          throw new ConflictException("This attempt ID already records a different event");
        const linked = dto.phoneCallId ? await this.linkPhoneCall(tx, leadId, prior, dto.phoneCallId) : false;
        return { attempt: prior, changed: linked };
      }
      const now = new Date();
      if (attemptData.occurredAt > now || (attemptData.nextActionAt && attemptData.nextActionAt <= now))
        throw new BadRequestException("Use a past or current attempt time and a future next action");
      const restricted = await isContactRestricted(tx, lead);
      const factualNote = dto.outcome === "PARENT_NUMBER_MISSING" || dto.outcome === "MESSAGE_CHANNEL_UNAVAILABLE";
      const outreach = attemptData.nextActionAt || (attemptData.direction === "OUTBOUND" && !factualNote);
      if (outreach) {
        if (restricted) throw new ConflictException({ code: "CONTACT_RESTRICTED", message: "The contact requested no further outreach" });
        assertDealNotPaused(lead);
      }
      const early = await canUseNoAnswerCycle(tx, lead);
      const failure = ["NO_ANSWER", "MESSAGE_SENT", "MESSAGE_CHANNEL_UNAVAILABLE", "WRONG_NUMBER", "PARENT_NUMBER_MISSING"].includes(dto.outcome);
      if (early && failure && !restricted && !attemptData.nextActionAt) throw new BadRequestException("Provide the next agreed action time");
      if (dto.outcome === "REFUSED" && attemptData.nextActionAt) throw new BadRequestException("A recorded refusal cannot schedule another outreach action");
      if (lead.status === "REJECTED" && (attemptData.nextActionAt || (attemptData.direction === "OUTBOUND" && !factualNote))) {
        throw new ConflictException("A closed deal cannot schedule or record further outreach");
      }
      const attempt = await tx.leadContactAttempt.create({ data: { ...attemptData, leadId, actorUserId: actorId } });
      if (dto.phoneCallId) await this.linkPhoneCall(tx, leadId, attempt, dto.phoneCallId);
      const latest = await tx.leadContactAttempt.findFirst({ where: { leadId }, orderBy: order, select: { id: true } });
      if (!factualNote) {
        await tx.leadTask.updateMany({
          where: { leadId, automationKey: FIRST_CONTACT_TASK, completedAt: null, cancelledAt: null, createdAt: { lte: attempt.occurredAt } },
          data: { completedAt: attempt.occurredAt },
        });
      }
      if (latest?.id === attempt.id) await this.followUp(tx, lead, actorId, attempt, early, failure, now);
      return { attempt, changed: true };
    });
    if (result.changed) this.realtime.emitLeadUpdated(actorId, { id: leadId });
    return { attempt: result.attempt };
  }

  async restrict(actorId: number, leadId: number, reason: string) {
    const result = await leadTransaction(this.prisma, async tx => {
      const lead = await this.owned(tx, actorId, leadId);
      const keys = contactKeys(lead);
      if (!keys.length) throw new ConflictException("The deal has no identifiable phone or email to restrict");
      const { count } = await tx.salesContactRestriction.createMany({
        data: keys.map(contactKey => ({ contactKey, originLeadId: leadId, createdById: actorId, reason })),
        skipDuplicates: true,
      });
      const related = await linkedContactLeads(tx, keys);
      const ids = related.map(row => row.id);
      const affected = [...new Set(related.flatMap(row => (row.assignedSalesManagerId === null ? [] : [row.assignedSalesManagerId])))];
      const admins = await tx.user.findMany({ where: { role: { code: "ADMIN" }, wazzupAccess: { isNot: null } }, select: { id: true } });
      const users = [...new Set([...affected, ...admins.map(admin => admin.id)])];
      if (count) {
        await tx.leadTask.updateMany({
          where: { leadId: { in: ids }, completedAt: null, cancelledAt: null, ...salesOutreachTaskWhere },
          data: { cancelledAt: new Date() },
        });
        await this.cancelCallbacks(tx, ids);
        await tx.leadActivity.createMany({
          data: ids.map(id => ({ leadId: id, actorUserId: actorId, type: "LEAD_CONTACT_RESTRICTED", metadata: { reason, originLeadId: leadId } })),
        });
        await this.wazzup.invalidateUsers(tx, users);
      }
      return { related, users, changed: count > 0 };
    });
    if (result.changed) {
      for (const { id, assignedSalesManagerId } of result.related) {
        if (assignedSalesManagerId !== null) this.realtime.emitLeadUpdated(assignedSalesManagerId, { id });
      }
    }
    await this.wazzup.synchronizeUsers(result.users);
    return { contactRestricted: true };
  }

  private async followUp(tx: Prisma.TransactionClient, lead: Lead, actorId: number, attempt: ReturnType<typeof pickAttempt>, early: boolean, failure: boolean, now: Date) {
    const leadId = lead.id;
    const open = { leadId, automationKey: { startsWith: CONTACT_FOLLOW_UP_PREFIX }, completedAt: null, cancelledAt: null };
    await this.cancelCallbacks(tx, [leadId], true);
    if (!failure) {
      await tx.leadTask.updateMany({ where: open, data: { completedAt: now } });
    }
    if (attempt.nextActionAt) {
      const cycle = early && failure ? await noAnswerCycle(tx, leadId) : null;
      const title = cycle?.readyToClose ? "Проверить историю недозвона" : "Следующее действие по контакту";
      const pending = await tx.leadTask.findFirst({ where: open, select: { id: true } });
      if (pending) await tx.leadTask.update({ where: { id: pending.id }, data: { title, dueAt: attempt.nextActionAt } });
      else
        await tx.leadTask.create({
          data: {
            leadId,
            assigneeId: actorId,
            title,
            dueAt: attempt.nextActionAt,
            contactTask: true,
            automationKey: CONTACT_FOLLOW_UP_PREFIX + attempt.requestId,
          },
        });
    }
    if (!early) return;
    const nextStage =
      attempt.outcome === "NO_ANSWER"
        ? "NO_ANSWER"
        : attempt.outcome === "CONTACTED"
          ? "IN_PROGRESS"
          : attempt.outcome === "CALL_BACK_REQUESTED" && lead.inquiryType === "SCHOOL_BASE" && !lead.familyInterestConfirmed
            ? "SCHOOL_BASE"
            : attempt.outcome === "CALL_BACK_REQUESTED"
              ? "IN_PROGRESS"
              : undefined;
    if (nextStage && nextStage !== lead.salesStage) {
      await tx.lead.update({ where: { id: leadId }, data: { salesStage: nextStage } });
      await recordSalesStageChange(tx, lead, actorId, nextStage, attempt.note ?? undefined, { requestId: attempt.requestId, outcome: attempt.outcome });
    }
  }

  private async cancelCallbacks(tx: Prisma.TransactionClient, leadIds: number[], noAnswerOnly = false) {
    const callbacks = await tx.leadCallback.updateManyAndReturn({
      where: { leadId: { in: leadIds }, status: "SCHEDULED", ...(noAnswerOnly ? { reason: "NO_ANSWER" } : {}) },
      data: { status: "CANCELLED", cancelledAt: new Date() },
      select: { id: true },
    });
    if (!noAnswerOnly || callbacks.length) {
      await tx.notificationLog.updateMany({
        where: {
          leadId: { in: leadIds },
          status: "PENDING",
          ...(noAnswerOnly
            ? { type: "LEAD_CALLBACK_REMINDER", OR: callbacks.map(callback => ({ metadata: { path: ["callbackId"], equals: callback.id } })) }
            : { type: { in: [...CONTACT_REMINDERS] } }),
        },
        data: { status: "CANCELLED" },
      });
    }
  }

  private async linkPhoneCall(tx: Prisma.TransactionClient, leadId: number, attempt: { id: number; channel: string | null; direction: string }, phoneCallId: number) {
    const call = await tx.salesPhoneCall.findFirst({ where: { id: phoneCallId, leadId } });
    if (!call || attempt.channel !== "PHONE" || call.direction !== attempt.direction || !call.result)
      throw new ConflictException("The attempt must refer to a completed provider call on this deal");
    const linked = await tx.salesPhoneCall.findFirst({ where: { contactAttemptId: attempt.id } });
    if ((linked && linked.id !== phoneCallId) || (call.contactAttemptId !== null && call.contactAttemptId !== attempt.id))
      throw new ConflictException("This call or attempt already has another explicit link");
    if (call.contactAttemptId === attempt.id) return false;
    await tx.salesPhoneCall.update({ where: { id: phoneCallId }, data: { contactAttemptId: attempt.id } });
    return true;
  }

  private async owned(tx: Prisma.TransactionClient, actorId: number, leadId: number) {
    const lead = await tx.lead.findFirst({ where: { id: leadId, assignedSalesManagerId: actorId, deletedAt: null } });
    if (!lead) throw new NotFoundException("Lead not found");
    return lead;
  }

  private attemptData(dto: RecordSalesContactDto) {
    const data = {
      requestId: dto.requestId.toLowerCase(),
      occurredAt: new Date(dto.occurredAt),
      channel: dto.channel ?? null,
      outcome: dto.outcome,
      direction: dto.direction ?? "OUTBOUND",
      note: dto.note?.trim() || null,
      nextActionAt: dto.nextActionAt ? new Date(dto.nextActionAt) : null,
    } satisfies ReturnType<typeof pickAttempt>;
    if (["NO_ANSWER", "WRONG_NUMBER"].includes(data.outcome) && (data.channel !== "PHONE" || data.direction !== "OUTBOUND"))
      throw new BadRequestException("A missed call or wrong number requires an outbound phone attempt");
    if (data.outcome === "MESSAGE_SENT" && (!data.channel || !["WHATSAPP", "EMAIL", "OTHER"].includes(data.channel) || data.direction !== "OUTBOUND"))
      throw new BadRequestException("Specify the messaging channel actually used");
    if (["PARENT_NUMBER_MISSING", "MESSAGE_CHANNEL_UNAVAILABLE"].includes(data.outcome)) {
      if (!data.note || data.channel || data.direction !== "OUTBOUND") throw new BadRequestException("Describe the unavailable contact channel without recording a sent message");
    } else if (!data.channel) throw new BadRequestException("Specify the contact channel");
    return data;
  }
}

function pickAttempt({ requestId, occurredAt, channel, outcome, direction, note, nextActionAt }: Prisma.LeadContactAttemptGetPayload<object>) {
  return { requestId, occurredAt, channel, outcome, direction, note, nextActionAt };
}
