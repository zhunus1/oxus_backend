import { BadRequestException, PayloadTooLargeException } from "@nestjs/common";
import { createHash } from "node:crypto";
import type { LeadActivity } from "generated/prisma/client";
import { STUDENT_DOCUMENT_MAX_BYTES, validateStudentDocumentFile } from "src/common/utils/minio/student-document-file";

export const SALES_COMMENT_CREATED = "LEAD_COMMENT_CREATED";
export const SALES_COMMENT_MAX_FILES = 5;
export const SALES_COMMENT_MAX_BYTES = 100 * 1024 * 1024;
export const SALES_COMMENT_MULTIPART_LIMITS = {
  files: SALES_COMMENT_MAX_FILES,
  fileSize: STUDENT_DOCUMENT_MAX_BYTES,
  fields: 2,
  fieldSize: 16 * 1024,
  parts: SALES_COMMENT_MAX_FILES + 2,
};
export type CommentAttachment = { id: string; originalName: string; sizeBytes: number; mimeType: string; fileKey: string };
export type CommentContent = { text: string | null; attachments: CommentAttachment[]; requestHash: string };

const extensions: Record<string, string[]> = {
  "application/pdf": ["pdf"],
  "image/jpeg": ["jpg", "jpeg"],
  "image/png": ["png"],
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ["docx"],
};

export function prepareSalesComment(actorId: number, text: string | undefined, files: Express.Multer.File[]) {
  const content = text?.trim() || null;
  if ((!content && !files.length) || files.length > SALES_COMMENT_MAX_FILES) throw new BadRequestException("Provide text or up to five attachments");
  if (files.reduce((sum, file) => sum + file.size, 0) > SALES_COMMENT_MAX_BYTES) throw new PayloadTooLargeException("Attachments must not exceed 100 MiB in total");
  const prepared = files.map(file => {
    const validated = validateStudentDocumentFile(file);
    // Busboy decodes unlabelled filename parameters as Latin-1; browsers commonly send UTF-8 bytes.
    let filename = file.originalname;
    const bytes = Buffer.from(filename, "latin1");
    if (bytes.toString("latin1") === filename) {
      try {
        filename = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      } catch {
        /* Preserve genuinely Latin-1 filenames instead of replacing their characters. */
      }
    }
    const originalName = filename
      .replace(/\\/g, "/")
      .split("/")
      .pop()
      ?.replace(/\p{Cc}/gu, "")
      .trim();
    if (!originalName || originalName.length > 255 || !extensions[validated.contentType]?.includes(originalName.split(".").pop()!.toLowerCase()))
      throw new BadRequestException("Provide a filename matching the PDF, JPEG, PNG or DOCX content");
    return { buffer: Buffer.from(validated.buffer), size: validated.size, mimetype: validated.contentType, originalName };
  });
  const requestHash = createHash("sha256")
    .update(
      JSON.stringify({
        actorId,
        text: content,
        files: prepared.map(file => ({
          originalName: file.originalName,
          sizeBytes: file.size,
          mimeType: file.mimetype,
          sha256: createHash("sha256").update(file.buffer).digest("hex"),
        })),
      }),
    )
    .digest("hex");
  return { text: content, files: prepared, requestHash };
}

/** Internal storage keys and idempotency fingerprints never enter a Sales/Expert response. */
export function salesActivityPayload<T extends LeadActivity>(activity: T) {
  if (activity.type !== SALES_COMMENT_CREATED) return activity;
  const content = activity.metadata as unknown as CommentContent;
  return {
    ...activity,
    metadata: {
      text: content.text,
      attachments: content.attachments.map(file => ({
        id: file.id,
        originalName: file.originalName,
        sizeBytes: file.sizeBytes,
        mimeType: file.mimeType,
        downloadUrl: `/api/v1/sales/leads/${activity.leadId}/comments/${activity.id}/attachments/${file.id}/download`,
      })),
    },
  };
}
