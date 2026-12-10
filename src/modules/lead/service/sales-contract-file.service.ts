import type { PrepareLeadContractDto } from "../api/dto/sales/prepare-lead-contract.dto";
import { BadRequestException, ConflictException, ForbiddenException, HttpException, Injectable, Logger, NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import { Prisma } from "generated/prisma/client";
import { ContractDraftStorageService } from "src/common/utils/minio/contract-draft-storage.service";
import { PrismaService } from "src/database/prisma.service";
import { pastPaymentDate } from "src/modules/contract/domain/manual-contract";
import { CONTRACT_DRAFT_MAX_BYTES, contractFilePublicSelect } from "../domain/lead-contract-file";
import { salesCommercialActor } from "../domain/sales-commercial-access";
import { LEAD_PERMISSION, SALES_MANAGER_ROLE } from "../domain/lead.constants";
import { leadTransaction } from "../domain/lead-transaction";
import { findAgreedContractOffer, requireContractPreparer, salesDraftCommercialTerms, unsignedContractLead } from "../domain/sales-contract-preparation";
import { LeadRealtimeGateway } from "../realtime/lead-realtime.gateway";

export const CONTRACT_FILE_DECISIONS = ["APPROVED", "RETURNED"] as const;
export type ContractFileDecision = (typeof CONTRACT_FILE_DECISIONS)[number];
type FileReader = "MANAGER" | "PREPARER" | "EXPERT" | "COMPANY";

const draftSelect = {
  leadId: true,
  data: true,
  signedAt: true,
  revision: true,
  reviewRequired: true,
  reviewFile: { select: { ...contractFilePublicSelect, fileKey: true, leadId: true } },
  lead: {
    select: { status: true, salesStage: true, contractId: true, assignedSalesManagerId: true, assignedExpertUserId: true },
  },
} satisfies Prisma.LeadContractDraftSelect;
type Draft = Prisma.LeadContractDraftGetPayload<{ select: typeof draftSelect }>;

function publicFile(file: NonNullable<Draft["reviewFile"]>) {
  return {
    id: file.id,
    draftRevision: file.draftRevision,
    status: file.status,
    sizeBytes: file.sizeBytes,
    submittedAt: file.submittedAt,
    reviewedAt: file.reviewedAt,
    reviewReason: file.reviewReason,
  };
}

@Injectable()
export class SalesContractFileService {
  private readonly logger = new Logger(SalesContractFileService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: ContractDraftStorageService,
    private readonly realtime: LeadRealtimeGateway,
  ) {}

  async submit(actorId: number, leadId: number, revision: number, file?: Express.Multer.File) {
    if (!file?.buffer?.length || file.mimetype !== "application/pdf" || file.buffer.length > CONTRACT_DRAFT_MAX_BYTES)
      throw new BadRequestException("Upload a PDF contract up to 10 MiB");
    await this.editableDraft(this.prisma, actorId, leadId, revision);
    let upload: { id: string; fileKey: string } | undefined;
    try {
      await this.storage.uploadPrivateDocument(file, {
        signal: AbortSignal.timeout(30_000),
        beforeUpload: async fileKey => {
          // Keep an upload record even if storage or transaction acknowledgement is lost.
          upload = await leadTransaction(this.prisma, async tx => {
            await this.editableDraft(tx, actorId, leadId, revision);
            return tx.leadContractFile.create({
              data: { leadId, draftRevision: revision, fileKey, sizeBytes: file.buffer.length },
              select: { id: true, fileKey: true },
            });
          });
        },
      });
      if (!upload) throw new ServiceUnavailableException("Contract storage is unavailable");
      const uploadId = upload.id;
      const result = await leadTransaction(this.prisma, async tx => {
        const draft = await this.editableDraft(tx, actorId, leadId, revision);
        const current = await tx.leadContractFile.update({
          where: { id: uploadId, leadId, status: "UPLOADING" },
          data: { status: "SUBMITTED", submittedAt: new Date() },
          select: contractFilePublicSelect,
        });
        await tx.leadContractDraft.update({ where: { leadId }, data: { reviewFileId: current.id } });
        await tx.leadActivity.create({
          data: { leadId, actorUserId: actorId, type: "CONTRACT_FILE_SUBMITTED", metadata: { fileId: current.id, draftRevision: revision } },
        });
        return { lead: draft.lead, file: current };
      });
      this.changed(leadId, result.lead);
      return { leadId, file: result.file };
    } catch (error) {
      if (upload && error instanceof HttpException && [403, 404, 409].includes(error.getStatus())) await this.discard(upload);
      throw error;
    }
  }

  async managerStatus(actorId: number, leadId: number) {
    return this.prisma.$transaction(
      async tx => {
        const draft = await this.findDraft(tx, actorId, leadId, "MANAGER");
        const { reviewFile } = draft;
        const offer = draft.reviewRequired ? await findAgreedContractOffer(tx, { id: leadId, salesStage: draft.lead.salesStage }) : null;
        return {
          leadId,
          revision: draft.revision,
          reviewRequired: draft.reviewRequired,
          draft: draft.data,
          offer,
          file: reviewFile && publicFile(reviewFile),
        };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
  }

  async review(actorId: number, leadId: number, fileId: string, decision: ContractFileDecision, note?: string) {
    const reason = note?.trim() || null;
    if (!CONTRACT_FILE_DECISIONS.includes(decision) || (decision === "RETURNED" && !reason) || (reason && reason.length > 2000))
      throw new BadRequestException("Provide a review decision and explain why the file is returned");
    const result = await leadTransaction(this.prisma, async tx => {
      const draft = await this.findDraft(tx, actorId, leadId, "MANAGER");
      const current = draft.reviewFile;
      if (draft.signedAt || draft.lead.contractId || draft.lead.status !== "CONTRACT_PENDING") throw new ConflictException("Only unsigned contracts can be reviewed");
      if (!current || current.id !== fileId || current.draftRevision !== draft.revision) throw new ConflictException("The contract file changed. Refresh and retry.");
      if (current.status === decision && current.reviewReason === reason) return { lead: draft.lead, file: publicFile(current), changed: false };
      if (current.status !== "SUBMITTED" && !(current.status === "APPROVED" && decision === "RETURNED"))
        throw new ConflictException("This file needs to be submitted again before it can be reviewed");
      if (decision === "APPROVED") {
        await salesDraftCommercialTerms(tx, { id: leadId, salesStage: draft.lead.salesStage }, draft.data as unknown as PrepareLeadContractDto);
      }
      const file = await tx.leadContractFile.update({
        where: { id: fileId },
        data: { status: decision, reviewedAt: new Date(), reviewReason: reason },
        select: contractFilePublicSelect,
      });
      await tx.leadActivity.create({
        data: {
          leadId,
          actorUserId: actorId,
          type: "CONTRACT_FILE_REVIEWED",
          metadata: { fileId, draftRevision: draft.revision, from: current.status, to: decision, reason },
        },
      });
      return { lead: draft.lead, file, changed: true };
    });
    if (result.changed) this.changed(leadId, result.lead);
    return { leadId, file: result.file };
  }

  async companyApproval(actorId: number, leadId: number) {
    const draft = await this.findDraft(this.prisma, actorId, leadId, "COMPANY");
    const file = draft.reviewFile;
    if (!file || file.status !== "APPROVED" || file.draftRevision !== draft.revision) throw new NotFoundException("Approved contract file not found");
    return { leadId, file: publicFile(file) };
  }

  recordSent(actorId: number, leadId: number, fileId: string, timestamp: string) {
    const sentAt = pastPaymentDate(timestamp, "sentAt");
    return leadTransaction(this.prisma, async tx => {
      const draft = await this.findDraft(tx, actorId, leadId, "MANAGER");
      const prior = await tx.leadActivity.findFirst({
        where: { leadId, type: "CONTRACT_SENT", metadata: { path: ["fileId"], equals: fileId } },
        select: { id: true, metadata: true },
      });
      if (prior) {
        if ((prior.metadata as Prisma.JsonObject).sentAt !== sentAt.toISOString()) throw new ConflictException("A different send time was already recorded for this PDF");
        return { leadId, fileId, sentAt, changed: false };
      }
      const current = draft.reviewFile;
      if (!current || current.id !== fileId || current.draftRevision !== draft.revision || current.status !== "APPROVED" || !current.reviewedAt || sentAt < current.reviewedAt) {
        throw new ConflictException("Record a send time on or after approval of the current PDF");
      }
      await tx.leadActivity.create({
        data: { leadId, actorUserId: actorId, type: "CONTRACT_SENT", metadata: { fileId, draftRevision: draft.revision, sentAt: sentAt.toISOString() } },
      });
      return { leadId, fileId, sentAt, changed: true };
    });
  }

  async read(actorId: number, leadId: number, reader: FileReader, signal: AbortSignal) {
    const draft = await this.findDraft(this.prisma, actorId, leadId, reader);
    const file = draft.reviewFile;
    if (!file || file.draftRevision !== draft.revision || ((reader === "EXPERT" || reader === "COMPANY") && file.status !== "APPROVED"))
      throw new NotFoundException("Contract file not found");
    const result = await this.storage.streamPrivateDocument(file.fileKey, signal);
    if (result.contentType !== "application/pdf" || result.size !== file.sizeBytes) {
      result.stream.destroy();
      throw new ServiceUnavailableException("Contract storage is unavailable");
    }
    return result;
  }

  private async editableDraft(tx: Prisma.TransactionClient, actorId: number, leadId: number, revision: number) {
    const draft = await this.findDraft(tx, actorId, leadId, "PREPARER");
    if (!draft.reviewRequired || draft.revision !== revision || draft.lead.status !== "CONTRACT_PENDING")
      throw new ConflictException("The contract draft changed. Refresh and retry.");
    if (draft.reviewFile && draft.reviewFile.status !== "RETURNED") throw new ConflictException("This draft already has a submitted contract file");
    return draft;
  }

  private async findDraft(tx: Prisma.TransactionClient, actorId: number, leadId: number, reader: FileReader) {
    let lead: Prisma.LeadWhereInput;
    if (reader === "PREPARER") {
      await requireContractPreparer(tx, actorId);
      lead = { contractPreparerId: actorId, ...unsignedContractLead };
    } else if (reader === "COMPANY") {
      await salesCommercialActor(tx, actorId, "COMPANY");
      lead = { deletedAt: null };
    } else {
      const manager = reader === "MANAGER";
      const role = manager ? SALES_MANAGER_ROLE : "EXPERT";
      const permission = manager ? LEAD_PERMISSION.MANAGE_OWN : LEAD_PERMISSION.RESPOND_EXPERT_CALL;
      const actor = await tx.user.findFirst({
        where: { id: actorId, deletedAt: null, role: { code: role, deletedAt: null, permissions: { some: { code: permission, deletedAt: null } } } },
        select: { id: true },
      });
      if (!actor) throw new ForbiddenException("Contract file access denied");
      lead = { deletedAt: null, ...(manager ? { assignedSalesManagerId: actorId } : { assignedExpertUserId: actorId }) };
    }
    const draft = await tx.leadContractDraft.findFirst({ where: { leadId, lead }, select: draftSelect });
    if (!draft) throw new NotFoundException("Contract draft not found");
    if (draft.reviewFile && draft.reviewFile.leadId !== leadId) throw new ConflictException("The contract file does not belong to this draft");
    return draft;
  }

  private async discard(upload: { id: string; fileKey: string }) {
    try {
      const discarded = await this.prisma.leadContractFile.updateMany({ where: { id: upload.id, status: "UPLOADING" }, data: { status: "ABORTED" } });
      if (discarded.count) await this.storage.deletePrivateDocument(upload.fileKey, AbortSignal.timeout(30_000));
    } catch {
      this.logger.warn("Contract file upload cleanup deferred");
    }
  }

  private changed(leadId: number, lead: Draft["lead"]) {
    if (lead.assignedSalesManagerId) this.realtime.emitLeadUpdated(lead.assignedSalesManagerId, { id: leadId });
    if (lead.assignedExpertUserId) this.realtime.emitExpertLeadUpdated(lead.assignedExpertUserId, leadId);
  }
}
