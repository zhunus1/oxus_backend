ALTER TABLE "Lead"
    ADD COLUMN "cityOverride" TEXT,
    ADD COLUMN "gradeOverride" TEXT,
    ADD COLUMN "targetCountriesOverride" JSONB,
    ADD COLUMN "branchCode" TEXT;

CREATE INDEX "Lead_assignedSalesManagerId_branchCode_idx" ON "Lead"("assignedSalesManagerId", "branchCode");
