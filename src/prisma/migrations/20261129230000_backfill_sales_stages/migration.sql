BEGIN;

WITH candidates AS MATERIALIZED (
    SELECT l.id, l.status, decision.stage, decision.reason
    FROM "Lead" l
    CROSS JOIN LATERAL public.sales_historical_lead_stage(l.id, CURRENT_TIMESTAMP AT TIME ZONE 'UTC') decision
    WHERE l."deletedAt" IS NULL AND l."salesStage" IS NULL
        AND NOT EXISTS (SELECT 1 FROM "SalesMigrationReview" r WHERE r."leadId" = l.id)
), classified AS (
    UPDATE "Lead" l SET "salesStage" = candidates.stage FROM candidates
    WHERE l.id = candidates.id AND l."salesStage" IS NULL AND l."deletedAt" IS NULL AND candidates.stage IS NOT NULL
    RETURNING l.id, l."salesStage"
), needs_review AS (
    INSERT INTO "SalesMigrationReview" ("leadId", "originalStatus", "reason")
    SELECT id, status, reason FROM candidates WHERE stage IS NULL
    ON CONFLICT ("leadId") DO NOTHING
)
INSERT INTO "LeadActivity" ("leadId", "type", "metadata")
SELECT id, 'SALES_MIGRATION_CLASSIFIED', jsonb_build_object('salesStage', "salesStage")
FROM classified;

COMMIT;
