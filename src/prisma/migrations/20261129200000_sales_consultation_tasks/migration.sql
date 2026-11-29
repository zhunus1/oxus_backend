ALTER TABLE "LeadExpertCall" ADD COLUMN "scheduleVersion" INTEGER NOT NULL DEFAULT 1;

ALTER TABLE "LeadTask"
    ADD COLUMN "expertCallId" INTEGER,
    ADD COLUMN "cancelledAt" TIMESTAMP(3),
    ADD CONSTRAINT "LeadTask_expertCallId_fkey"
        FOREIGN KEY ("expertCallId") REFERENCES "LeadExpertCall"("id") ON DELETE SET NULL ON UPDATE CASCADE;

CREATE INDEX "LeadTask_expertCallId_cancelledAt_idx" ON "LeadTask"("expertCallId", "cancelledAt");
