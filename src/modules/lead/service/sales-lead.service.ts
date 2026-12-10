import { BadRequestException, ConflictException, Injectable, NotFoundException } from "@nestjs/common";
import type { SalesTimelineQueryDto } from "../api/dto/sales/sales-timeline.dto";
import type { ChangeSalesStageDto } from "../api/dto/sales/change-sales-stage.dto";
import type { AcceptSalesOfferDto } from "../api/dto/sales/accept-sales-offer.dto";
import { CreateLeadCallbackDto } from "../api/dto/sales/create-lead-callback.dto";
import { CreateManualLeadDto } from "../api/dto/sales/create-manual-lead.dto";
import { SalesLeadFiltersDto, SalesLeadQueryDto } from "../api/dto/sales/sales-lead-query.dto";
import type { CreateSalesTaskDto, SalesTasksQueryDto, UpdateSalesTaskDto } from "../api/dto/sales/sales-task.dto";
import { UpdateLeadCallbackDto } from "../api/dto/sales/update-lead-callback.dto";
import { UpdateSalesLeadDto } from "../api/dto/sales/update-sales-lead.dto";
import { SalesLeadRepository } from "../repository/sales-lead.repository";
import { LeadRealtimeGateway } from "../realtime/lead-realtime.gateway";
import { LeadIngestionService } from "./lead-ingestion.service";
import { LeadNotificationService } from "./lead-notification.service";
import { DEFAULT_TASK_REMINDER_OFFSETS, SALES_CONTACT_CHANNEL_NAMES } from "../domain/lead.constants";

/** Coordinates Sales validation, transactional persistence, and post-commit notifications. */
@Injectable()
export class SalesLeadService {
  constructor(
    private readonly repo: SalesLeadRepository,
    private readonly ingestion: LeadIngestionService,
    private readonly realtime: LeadRealtimeGateway,
    private readonly notifications: LeadNotificationService,
  ) {}

  /** Preserves legacy manual ingestion and broadcasts only newly created leads. */
  async createManual(managerId: number, dto: CreateManualLeadDto) {
    const result = await this.ingestion.ingestManual(dto, managerId);
    if (result.created) this.realtime.emitLeadCreated(result.lead);
    return result;
  }

  async cities(managerId: number, query: SalesLeadFiltersDto) {
    return { data: await this.repo.cities(managerId, query) };
  }

  tasks(managerId: number, query: SalesTasksQueryDto, expert = false) {
    const from = query.dueFrom === undefined ? undefined : this.taskDate(query.dueFrom);
    const to = query.dueTo === undefined ? undefined : this.taskDate(query.dueTo);
    if (from && to && from >= to) throw new BadRequestException("dueTo must be after dueFrom");
    return this.repo.listTasks(managerId, query, { gte: from, lt: to }, expert);
  }

  async createTask(managerId: number, leadId: number, dto: CreateSalesTaskDto) {
    const task = await this.repo.createTask(
      leadId,
      managerId,
      {
        title: dto.title,
        dueAt: this.taskDate(dto.dueAt),
        reminderOffsets: [...(dto.reminderOffsets ?? DEFAULT_TASK_REMINDER_OFFSETS)].sort((a, b) => a - b),
        requestId: dto.requestId,
      },
      dto.purpose,
    );
    await this.notifications.schedule();
    this.realtime.emitLeadUpdated(managerId, { id: leadId });
    return task;
  }

  async updateTask(managerId: number, leadId: number, taskId: number, dto: UpdateSalesTaskDto, expert = false) {
    const { title, completed } = dto;
    const reminderOffsets = dto.reminderOffsets === undefined ? undefined : [...dto.reminderOffsets].sort((a, b) => a - b);
    const dueAt = dto.dueAt === undefined ? undefined : this.taskDate(dto.dueAt);
    if (title === undefined && dueAt === undefined && completed === undefined && reminderOffsets === undefined)
      throw new BadRequestException("Provide title, dueAt, reminderOffsets or completed");
    const { task, changed } = await this.repo.updateTask(leadId, managerId, taskId, { title, dueAt, completed, reminderOffsets }, expert);
    if (changed) {
      await this.notifications.schedule();
      if (expert) this.realtime.emitExpertLeadUpdated(managerId, leadId);
      else this.realtime.emitLeadUpdated(managerId, { id: leadId });
    }
    return task;
  }

  async removeTask(managerId: number, leadId: number, taskId: number) {
    await this.repo.removeTask(leadId, managerId, taskId);
    this.realtime.emitLeadUpdated(managerId, { id: leadId });
  }

  /** Adds pagination metadata to the manager-scoped lead list. */
  async list(managerId: number, query: SalesLeadQueryDto) {
    const { data, total } = await this.repo.list(managerId, query);
    return {
      data,
      meta: {
        page: query.page,
        limit: query.limit,
        total,
        totalPages: Math.ceil(total / query.limit),
      },
    };
  }

  /** Counts visible Sales deals. */
  summary(managerId: number) {
    return this.repo.summary(managerId);
  }

  /** Returns a visible lead card or hides inaccessible leads behind a not-found response. */
  async detail(managerId: number, leadId: number) {
    const lead = (await this.repo.findOwnedDetail(leadId, managerId)) ?? (await this.repo.findUnassignedPreview(leadId));
    if (!lead) throw new NotFoundException("Lead not found");
    return lead;
  }

  async updateDetails(managerId: number, leadId: number, dto: UpdateSalesLeadDto) {
    const { lead, changed } = await this.repo.updateDetails(leadId, managerId, dto);
    if (changed) this.realtime.emitLeadUpdated(managerId, { id: leadId });
    return lead;
  }

  async changeStage(managerId: number, leadId: number, dto: ChangeSalesStageDto) {
    const result = await this.repo.changeStage(leadId, managerId, dto);
    if (result.changed) {
      this.realtime.emitLeadUpdated(managerId, { id: leadId });
      for (const call of result.cancelledExpertCalls) this.realtime.emitExpertCallRemoved(call.expertUserId, call.id);
      if (result.lead.assignedExpertUserId) this.realtime.emitExpertLeadUpdated(result.lead.assignedExpertUserId, leadId);
    }
    return result.lead;
  }

  async acceptOffer(managerId: number, leadId: number, dto: AcceptSalesOfferDto) {
    const { lead, changed } = await this.repo.acceptOffer(leadId, managerId, dto, this.taskDate(dto.nextActionAt));
    if (changed) this.realtime.emitLeadUpdated(managerId, { id: leadId });
    return lead;
  }

  async confirmPrepayment(actorId: number, leadId: number, installmentId: string) {
    const { managerId, changed } = await this.repo.confirmPrepayment(leadId, actorId, installmentId);
    if (changed && managerId) this.realtime.emitLeadUpdated(managerId, { id: leadId });
    return { id: leadId, salesStage: "PREPAYMENT_RECEIVED", installmentId };
  }

  prepayment(actorId: number, leadId: number) {
    return this.repo.prepayment(leadId, actorId);
  }

  /** Claims a lead for Sales and broadcasts the winning manager after the commit. */
  async accept(managerId: number, leadId: number) {
    const lead = await this.repo.accept(leadId, managerId);
    if (!lead) throw new ConflictException("Lead was already accepted or is no longer available");
    this.realtime.emitLeadAccepted(leadId, managerId, lead);
    return lead;
  }

  /** Validates callback timing, persists the transition, then schedules its durable reminder. */
  async createCallback(managerId: number, leadId: number, dto: CreateLeadCallbackDto) {
    await this.requireOwned(managerId, leadId);
    const scheduledFor = this.parseCallbackTime(dto.scheduledFor, !dto.requestId);
    const result = await this.repo.createCallback(leadId, managerId, scheduledFor, dto.comment?.trim(), dto.reason, dto.requestId);
    if (result.notification) await this.notifications.schedule();
    this.realtime.emitLeadUpdated(managerId, result.lead);
    if (result.lead.assignedExpertUserId) this.realtime.emitExpertLeadUpdated(result.lead.assignedExpertUserId, leadId);
    return { lead: result.lead, callback: result.callback };
  }

  /** Updates only an editable callback and schedules a replacement reminder when needed. */
  async updateCallback(managerId: number, leadId: number, callbackId: number, dto: UpdateLeadCallbackDto) {
    await this.requireOwned(managerId, leadId);
    const scheduledFor = dto.scheduledFor ? this.parseCallbackTime(dto.scheduledFor) : undefined;
    const result = await this.repo.updateCallback(callbackId, leadId, managerId, {
      scheduledFor,
      status: dto.status,
      comment: dto.comment?.trim(),
      reason: dto.reason,
    });
    if (result.kind === "not_found") throw new NotFoundException("Lead callback not found");
    if (result.kind === "not_editable") throw new ConflictException("A completed or cancelled callback cannot be changed");
    if (result.notification) await this.notifications.schedule();
    this.realtime.emitLeadUpdated(managerId, result.lead);
    if (result.lead.assignedExpertUserId) this.realtime.emitExpertLeadUpdated(result.lead.assignedExpertUserId, leadId);
    return { lead: result.lead, callback: result.callback };
  }

  /** Requires a rejection reason and notifies participants after closing the lead. */
  async reject(managerId: number, leadId: number, reason: string, closeReasonCode?: "NO_ANSWER") {
    await this.requireOwned(managerId, leadId);
    const normalizedReason = reason.trim();
    if (!normalizedReason) throw new BadRequestException("reason must not be empty");
    const result = await this.repo.reject(leadId, managerId, normalizedReason, closeReasonCode);
    for (const call of result.cancelledExpertCalls) {
      this.realtime.emitExpertCallRemoved(call.expertUserId, call.id);
    }
    this.realtime.emitLeadUpdated(managerId, result.lead);
    if (result.lead.assignedExpertUserId) this.realtime.emitExpertLeadUpdated(result.lead.assignedExpertUserId, leadId);
    return result.lead;
  }

  /** History follows current deal read rights, including authorized commercial directors. */
  async activities(managerId: number, leadId: number, query: SalesTimelineQueryDto = { limit: 20 }) {
    return this.repo.timeline(managerId, leadId, query);
  }

  /** Returns the enabled source catalogue used by Sales. */
  sources() {
    return this.repo.sources();
  }

  channels() {
    return Object.entries(SALES_CONTACT_CHANNEL_NAMES).map(([code, name]) => ({ code, name }));
  }

  /** Checks current Sales ownership before validating a requested action. */
  private async requireOwned(managerId: number, leadId: number) {
    const lead = await this.repo.findOwnedById(leadId, managerId);
    if (!lead) throw new NotFoundException("Lead not found");
    return lead;
  }

  /** Rejects past or invalid callback times and enforces fifteen-minute boundaries. */
  private parseCallbackTime(value: string, requireFuture = true): Date {
    const scheduledFor = new Date(value);
    if (Number.isNaN(scheduledFor.getTime()) || (requireFuture && scheduledFor <= new Date())) {
      throw new BadRequestException("scheduledFor must be a valid future date");
    }
    if (scheduledFor.getUTCMinutes() % 15 !== 0 || scheduledFor.getUTCSeconds() !== 0 || scheduledFor.getUTCMilliseconds() !== 0) {
      throw new BadRequestException("scheduledFor must use a 15-minute increment");
    }
    return scheduledFor;
  }

  private taskDate(value: string) {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) throw new BadRequestException("Invalid task date or timezone offset");
    return date;
  }
}
