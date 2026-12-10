CREATE TYPE "LeadContactOutcome" AS ENUM ('NO_ANSWER', 'MESSAGE_SENT', 'MESSAGE_CHANNEL_UNAVAILABLE', 'CONTACTED', 'CALL_BACK_REQUESTED', 'WRONG_NUMBER', 'PARENT_NUMBER_MISSING', 'REFUSED');
CREATE TYPE "LeadContactDirection" AS ENUM ('OUTBOUND', 'INBOUND');

CREATE TABLE "LeadContactAttempt" (
    "id" SERIAL NOT NULL,
    "leadId" INTEGER NOT NULL,
    "requestId" UUID NOT NULL,
    "actorUserId" INTEGER NOT NULL,
    "occurredAt" TIMESTAMP(3) NOT NULL,
    "channel" "LeadContactChannel",
    "outcome" "LeadContactOutcome" NOT NULL,
    "direction" "LeadContactDirection" NOT NULL DEFAULT 'OUTBOUND',
    "note" TEXT,
    "nextActionAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "LeadContactAttempt_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "LeadContactAttempt_leadId_fkey" FOREIGN KEY ("leadId") REFERENCES "Lead" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "LeadContactAttempt_leadId_requestId_key" ON "LeadContactAttempt" ("leadId", "requestId");
CREATE INDEX "LeadContactAttempt_leadId_occurredAt_id_idx" ON "LeadContactAttempt" ("leadId", "occurredAt", "id");

CREATE TABLE "SalesContactRestriction" (
    "contactKey" TEXT NOT NULL,
    "originLeadId" INTEGER NOT NULL,
    "createdById" INTEGER NOT NULL,
    "reason" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "SalesContactRestriction_pkey" PRIMARY KEY ("contactKey")
);
ALTER TABLE "LeadTask" ADD COLUMN "contactTask" BOOLEAN NOT NULL DEFAULT false;

CREATE FUNCTION "salesContactPhone"(input text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $$
    SELECT CASE
        WHEN value !~ '^\+?[0-9[:space:]().-]+$' THEN NULL
        WHEN left(value, 1) <> '+' AND length(digits) = 11 AND left(digits, 1) = '8' THEN '+7' || substr(digits, 2)
        WHEN left(value, 1) <> '+' AND length(digits) = 10 AND left(digits, 1) = '7' THEN '+7' || digits
        WHEN length(digits) BETWEEN 8 AND 15 THEN '+' || digits
    END
    FROM (SELECT btrim(input) AS value, regexp_replace(input, '[^0-9]', '', 'g') AS digits) AS parsed
$$;

CREATE INDEX "Lead_sales_contact_phone_idx" ON "Lead" ("salesContactPhone"("phone_number")) WHERE "deletedAt" IS NULL;
CREATE INDEX "Lead_sales_contact_email_idx" ON "Lead" (lower(btrim("email"))) WHERE "deletedAt" IS NULL;
