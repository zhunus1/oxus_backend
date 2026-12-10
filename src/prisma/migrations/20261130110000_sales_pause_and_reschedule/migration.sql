CREATE TABLE "SalesLeadPause" (
    "id" UUID NOT NULL,
    "leadId" INTEGER NOT NULL,
    "startedById" INTEGER NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "returnAt" TIMESTAMP(3) NOT NULL,
    "reason" TEXT NOT NULL,
    "cancelCallId" INTEGER,
    "endedAt" TIMESTAMP(3),
    "endedById" INTEGER,
    "resumeRequestId" UUID,
    CONSTRAINT "SalesLeadPause_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "SalesLeadPause_leadId_fkey" FOREIGN KEY ("leadId") REFERENCES "Lead"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "SalesLeadPause_leadId_startedAt_idx" ON "SalesLeadPause"("leadId", "startedAt");

ALTER TABLE "Lead" ADD COLUMN "activePauseId" UUID;
CREATE UNIQUE INDEX "Lead_activePauseId_key" ON "Lead"("activePauseId");
ALTER TABLE "Lead" ADD CONSTRAINT "Lead_activePauseId_fkey" FOREIGN KEY ("activePauseId") REFERENCES "SalesLeadPause"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "LeadExpertCall" ADD COLUMN "replacesCallId" INTEGER;
CREATE UNIQUE INDEX "LeadExpertCall_replacesCallId_key" ON "LeadExpertCall"("replacesCallId");
ALTER TABLE "LeadExpertCall" ADD CONSTRAINT "LeadExpertCall_replacesCallId_fkey" FOREIGN KEY ("replacesCallId") REFERENCES "LeadExpertCall"("id") ON DELETE SET NULL ON UPDATE CASCADE;
