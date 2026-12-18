ALTER TABLE "Lead"
  ADD COLUMN "consultationDate" TIMESTAMP(3),
  ADD COLUMN "legacyPrepaymentMarker" BOOLEAN NOT NULL DEFAULT false;

-- Existing payment-marked deals may require reconciliation even if no receipt was imported.
UPDATE "Lead" SET "legacyPrepaymentMarker" = true WHERE "salesStage" = 'PREPAYMENT_RECEIVED';

CREATE TABLE "SalesLeadNumberReservation" (
    "id" INTEGER NOT NULL,
    "managerId" INTEGER NOT NULL,
    "requestId" UUID NOT NULL,
    "consumedLeadId" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "SalesLeadNumberReservation_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "SalesLeadNumberReservation_managerId_requestId_key"
ON "SalesLeadNumberReservation"("managerId", "requestId");
