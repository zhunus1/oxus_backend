ALTER TABLE "SchoolLeadImportRow" ADD COLUMN "resolution" JSONB;

CREATE INDEX "SchoolLeadImportRow_review_queue_idx"
    ON "SchoolLeadImportRow" ("outcome", "batchId", "lineNumber");
