BEGIN;
ALTER TABLE "LeadActivity" ADD COLUMN "requestId" UUID, ADD COLUMN "pinnedAt" TIMESTAMP(3);
CREATE UNIQUE INDEX "LeadActivity_leadId_requestId_key" ON "LeadActivity"("leadId", "requestId");
-- Existing activity contents, IDs, authors, dates and commercial facts are untouched.
COMMIT;
