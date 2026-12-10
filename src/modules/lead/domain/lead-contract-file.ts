import { ConflictException } from "@nestjs/common";
import type { LeadContractDraft, Prisma } from "generated/prisma/client";

export const CONTRACT_DRAFT_MAX_BYTES = 10 * 1024 * 1024;

export const contractFilePublicSelect = {
  id: true,
  draftRevision: true,
  status: true,
  sizeBytes: true,
  submittedAt: true,
  reviewedAt: true,
  reviewReason: true,
} satisfies Prisma.LeadContractFileSelect;

export async function requireApprovedContractFile(tx: Prisma.TransactionClient, draft: Pick<LeadContractDraft, "leadId" | "reviewFileId" | "revision">) {
  const approval =
    draft.reviewFileId &&
    (await tx.leadContractFile.findFirst({
      where: { id: draft.reviewFileId, leadId: draft.leadId, draftRevision: draft.revision, status: "APPROVED" },
      select: { id: true, reviewedAt: true },
    }));
  if (!approval) {
    throw new ConflictException({
      statusCode: 409,
      error: "Conflict",
      code: "LEAD_CONTRACT_FILE_APPROVAL_REQUIRED",
      message: "The Sales manager must approve the current contract file before signing",
    });
  }
  return approval;
}
