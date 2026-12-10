ALTER TABLE "LeadExpertCall"
    ADD COLUMN "plannedParticipants" JSONB,
    ADD COLUMN "actualParticipants" JSONB,
    ADD COLUMN "bookingDecisionParticipants" TEXT,
    ADD COLUMN "bookedByManagerId" INTEGER,
    ADD COLUMN "isRepeat" BOOLEAN,
    ADD COLUMN "repeatPurpose" TEXT,
    ADD COLUMN "heldAt" TIMESTAMP(3);

CREATE TABLE "LeadConsultationBrief" (
    "callId" INTEGER NOT NULL,
    "revision" INTEGER NOT NULL,
    "requestId" UUID NOT NULL,
    "submittedById" INTEGER NOT NULL,
    "submittedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "content" JSONB NOT NULL,
    CONSTRAINT "LeadConsultationBrief_pkey" PRIMARY KEY ("callId", "revision"),
    CONSTRAINT "LeadConsultationBrief_callId_fkey" FOREIGN KEY ("callId") REFERENCES "LeadExpertCall"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "LeadConsultationBrief_callId_requestId_key" ON "LeadConsultationBrief"("callId", "requestId");
