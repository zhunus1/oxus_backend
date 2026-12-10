import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException, OnModuleInit, ServiceUnavailableException } from "@nestjs/common";
import { readableKcellCall } from "../telephony/kcell.service";
import { randomUUID } from "node:crypto";
import { Prisma } from "generated/prisma/client";
import type { LeadActivity } from "generated/prisma/client";
import { PrismaService } from "src/database/prisma.service";
import { SalesCommentStorageService } from "src/common/utils/minio/sales-comment-storage.service";
import { LeadRealtimeGateway } from "../realtime/lead-realtime.gateway";
import { SalesLeadRepository } from "../repository/sales-lead.repository";
import { leadTransaction } from "../domain/lead-transaction";
import { LEAD_PERMISSION, SALES_MANAGER_ROLE } from "../domain/lead.constants";
import { CommentAttachment, CommentContent, prepareSalesComment, SALES_COMMENT_CREATED, salesActivityPayload } from "../domain/sales-comment";
import { BackgroundRecovery } from "../infrastructure/background-recovery";

type UploadIntent = { id: number; details: { operationId: string; fileKey: string; state: string; activityId?: number } };
const actorInclude = { actorUser: { select: { id: true, firstname: true, lastname: true } } } as const;
const journal = { entityType: "SalesCommentUpload", action: "SALES_COMMENT_UPLOAD_PENDING" };

@Injectable()
export class SalesCommentService implements OnModuleInit {
  private readonly logger = new Logger(SalesCommentService.name);
  private readonly recovery = new BackgroundRecovery(
    () => this.recoverRolledBackUploads(),
    () => this.logger.warn("Sales comment storage recovery deferred"),
  );

  constructor(
    private readonly prisma: PrismaService,
    private readonly sales: SalesLeadRepository,
    private readonly storage: SalesCommentStorageService,
    private readonly realtime: LeadRealtimeGateway,
  ) {}

  onModuleInit() {
    this.recovery.trigger();
  }

  private async requireWrite(tx: Prisma.TransactionClient, actorId: number, leadId: number) {
    const actor = await tx.user.findFirst({
      where: { id: actorId, deletedAt: null, role: { code: SALES_MANAGER_ROLE, deletedAt: null, permissions: { some: { code: LEAD_PERMISSION.MANAGE_OWN, deletedAt: null } } } },
      select: { id: true },
    });
    if (!actor) throw new ForbiddenException("Sales deal management permission required");
    if (!(await tx.lead.findFirst({ where: { id: leadId, assignedSalesManagerId: actorId, deletedAt: null }, select: { id: true } })))
      throw new NotFoundException("Lead not found");
  }

  private replay(activity: LeadActivity, requestHash: string) {
    if (activity.type !== SALES_COMMENT_CREATED || (activity.metadata as unknown as CommentContent).requestHash !== requestHash)
      throw new ConflictException("This request ID was used for different comment content");
    return salesActivityPayload(activity);
  }

  async create(actorId: number, leadId: number, dto: { requestId: string; text?: string }, files: Express.Multer.File[] = []) {
    await this.requireWrite(this.prisma, actorId, leadId);
    const content = prepareSalesComment(actorId, dto.text, files);
    const requestId = dto.requestId.toLowerCase();
    const prior = await this.prisma.leadActivity.findUnique({ where: { leadId_requestId: { leadId, requestId } }, include: actorInclude });
    if (prior) return this.replay(prior, content.requestHash);
    const intents: UploadIntent[] = [],
      completed = new Set<number>(),
      attachments: CommentAttachment[] = [];
    let rollbackProven = true;
    let result: { activity: LeadActivity; created: boolean };
    try {
      for (const file of content.files) {
        let intent: UploadIntent | undefined;
        const uploaded = await this.storage.uploadPrivateDocument(file, {
          signal: AbortSignal.timeout(30_000),
          beforeUpload: async fileKey => {
            const details = { operationId: randomUUID(), fileKey, state: "PENDING" };
            const entry = await this.prisma.auditLog.create({ data: { ...journal, userId: actorId, entityId: leadId, details } });
            intent = { id: entry.id, details };
            intents.push(intent);
          },
        });
        if (!intent) throw new ServiceUnavailableException("Attachment upload was not journaled");
        completed.add(intent.id);
        attachments.push({ id: randomUUID(), originalName: file.originalName, sizeBytes: uploaded.size, mimeType: uploaded.contentType, fileKey: uploaded.fileKey });
      }
      rollbackProven = false;
      result = await leadTransaction(this.prisma, async tx => {
        rollbackProven = false;
        try {
          await this.requireWrite(tx, actorId, leadId);
          const prior = await tx.leadActivity.findUnique({ where: { leadId_requestId: { leadId, requestId } }, include: actorInclude });
          if (prior) {
            this.replay(prior, content.requestHash);
            return { activity: prior, created: false };
          }
          const activity = await tx.leadActivity.create({
            data: { leadId, actorUserId: actorId, requestId, type: SALES_COMMENT_CREATED, metadata: { text: content.text, attachments, requestHash: content.requestHash } },
            include: actorInclude,
          });
          for (const intent of intents)
            await tx.auditLog.update({ where: { id: intent.id }, data: { details: { ...intent.details, state: "COMMITTED", activityId: activity.id } } });
          return { activity, created: true };
        } catch (error) {
          rollbackProven = true;
          throw error;
        }
      });
      if (!result.created) await this.compensate(intents, completed, true);
    } catch (error) {
      await this.compensate(intents, completed, rollbackProven);
      throw error;
    }
    if (result.created) this.realtime.emitLeadUpdated(actorId, { id: leadId });
    return salesActivityPayload(result.activity);
  }

  async pin(actorId: number, leadId: number, activityId: number | string, pinned: boolean) {
    const result = await leadTransaction(this.prisma, async tx => {
      await this.requireWrite(tx, actorId, leadId);
      if (typeof activityId === "string") {
        if (!/^phone:[1-9]\d*$/.test(activityId) || !Number.isSafeInteger(Number(activityId.slice(6))) || Number(activityId.slice(6)) > 2147483647)
          throw new BadRequestException("Invalid call reference");
        const call = await readableKcellCall(tx, actorId, leadId, Number(activityId.slice(6)));
        if (!call.startedAt) throw new NotFoundException("Call has no factual timeline time");
        const marker = await tx.leadActivity.findFirst({ where: { leadId, type: "PHONE_CALL_PIN", metadata: { path: ["phoneCallId"], equals: call.id } }, include: actorInclude });
        if (marker && !!marker.pinnedAt === pinned) return { activity: marker, changed: false };
        const data = { pinnedAt: pinned ? new Date() : null };
        const activity = marker
          ? await tx.leadActivity.update({ where: { id: marker.id }, data, include: actorInclude })
          : await tx.leadActivity.create({ data: { leadId, actorUserId: actorId, type: "PHONE_CALL_PIN", metadata: { phoneCallId: call.id }, ...data }, include: actorInclude });
        return { activity, changed: true };
      }
      const activity = await tx.leadActivity.findFirst({ where: { id: activityId, leadId }, include: actorInclude });
      if (!activity) throw new NotFoundException("Activity not found");
      if (!!activity.pinnedAt === pinned) return { activity, changed: false };
      const updated = await tx.leadActivity.update({ where: { id: activityId }, data: { pinnedAt: pinned ? new Date() : null }, include: actorInclude });
      return { activity: updated, changed: true };
    });
    if (result.changed) this.realtime.emitLeadUpdated(actorId, { id: leadId });
    return salesActivityPayload(result.activity);
  }

  async download(actorId: number, leadId: number, activityId: number, attachmentId: string, signal?: AbortSignal) {
    await this.sales.assertActivityReadAccess(actorId, leadId);
    const activity = await this.prisma.leadActivity.findFirst({ where: { id: activityId, leadId, type: SALES_COMMENT_CREATED } });
    const file = (activity?.metadata as unknown as CommentContent | undefined)?.attachments.find(file => file.id === attachmentId.toLowerCase());
    if (!file) throw new NotFoundException("Attachment not found");
    const result = await this.storage.streamPrivateDocument(file.fileKey, signal);
    try {
      await this.sales.assertActivityReadAccess(actorId, leadId);
      if (result.size !== file.sizeBytes || result.contentType !== file.mimeType) throw new ServiceUnavailableException("Attachment storage is unavailable");
      return { ...result, filename: file.originalName };
    } catch (error) {
      result.stream.destroy();
      throw error;
    }
  }

  /** Delete only confirmed uploads whose publication definitely rolled back; preserve ambiguous outcomes. */
  private async compensate(intents: UploadIntent[], completed: Set<number>, rollbackProven: boolean) {
    if (!rollbackProven) {
      this.logger.warn("Sales comment publication outcome is unknown; durable journal retained");
      return;
    }
    for (const intent of intents) {
      if (!completed.has(intent.id)) continue; // An interrupted PUT can still land later: never erase its recovery evidence.
      await this.cleanRolledBackUpload(intent);
    }
  }

  private async cleanRolledBackUpload(intent: UploadIntent) {
    try {
      const row = await this.prisma.auditLog.findFirst({ where: { id: intent.id, ...journal }, select: { details: true } });
      if ((row?.details as unknown as UploadIntent["details"] | undefined)?.state === "COMMITTED") return;
      const referenced = await this.prisma.leadActivity.findFirst({
        where: { type: SALES_COMMENT_CREATED, metadata: { path: ["attachments"], array_contains: [{ fileKey: intent.details.fileKey }] } },
        select: { id: true },
      });
      if (referenced) return;
      await this.prisma.auditLog.update({ where: { id: intent.id }, data: { details: { ...intent.details, state: "ROLLED_BACK" } } });
      await this.storage.deletePrivateDocument(intent.details.fileKey, AbortSignal.timeout(30_000));
      await this.prisma.auditLog.update({ where: { id: intent.id }, data: { details: { ...intent.details, state: "CLEANED" } } });
    } catch {
      this.logger.warn("Sales comment storage compensation deferred; durable journal retained");
    }
  }

  /** Safe restart/operator recovery; unresolved PUT/COMMIT acknowledgements require reconciliation, never blind deletion. */
  async recoverRolledBackUploads() {
    let afterId = 0;
    while (true) {
      const rows = await this.prisma.auditLog.findMany({
        where: { ...journal, id: { gt: afterId }, details: { path: ["state"], equals: "ROLLED_BACK" } },
        orderBy: { id: "asc" },
        take: 100,
        select: { id: true, details: true },
      });
      for (const row of rows) {
        afterId = row.id;
        await this.cleanRolledBackUpload({ id: row.id, details: row.details as unknown as UploadIntent["details"] });
      }
      if (rows.length < 100) return;
    }
  }
}
