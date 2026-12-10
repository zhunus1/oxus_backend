CREATE TYPE "LeadContractFileStatus" AS ENUM ('UPLOADING', 'ABORTED', 'SUBMITTED', 'APPROVED', 'RETURNED');

ALTER TABLE "LeadContractDraft"
    ADD COLUMN "reviewRequired" BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN "revision" INTEGER NOT NULL DEFAULT 1,
    ADD COLUMN "reviewFileId" TEXT;

CREATE TABLE "LeadContractFile" (
    "id" TEXT NOT NULL,
    "leadId" INTEGER NOT NULL,
    "draftRevision" INTEGER NOT NULL,
    "fileKey" TEXT NOT NULL,
    "sizeBytes" INTEGER NOT NULL,
    "status" "LeadContractFileStatus" NOT NULL DEFAULT 'UPLOADING',
    "submittedAt" TIMESTAMP(3),
    "reviewedAt" TIMESTAMP(3),
    "reviewReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LeadContractFile_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "LeadContractFile_leadId_fkey" FOREIGN KEY ("leadId") REFERENCES "LeadContractDraft" ("leadId") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "LeadContractFile_fileKey_key" ON "LeadContractFile" ("fileKey");
CREATE INDEX "LeadContractFile_leadId_createdAt_idx" ON "LeadContractFile" ("leadId", "createdAt");
CREATE UNIQUE INDEX "LeadContractDraft_reviewFileId_key" ON "LeadContractDraft" ("reviewFileId");

ALTER TABLE "LeadContractDraft" ADD CONSTRAINT "LeadContractDraft_reviewFileId_fkey"
    FOREIGN KEY ("reviewFileId") REFERENCES "LeadContractFile" ("id") ON DELETE SET NULL ON UPDATE CASCADE;
