ALTER TABLE "LeadExpertCall"
    ADD COLUMN "reservedUntil" TIMESTAMP(3),
    ADD COLUMN "shortNotice" BOOLEAN NOT NULL DEFAULT false;
