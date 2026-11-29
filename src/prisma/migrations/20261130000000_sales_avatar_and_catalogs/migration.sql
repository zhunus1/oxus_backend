ALTER TABLE "User" ADD COLUMN "avatarUrl" VARCHAR(2048);

CREATE TYPE "LeadContactChannel" AS ENUM ('PHONE', 'WHATSAPP', 'EMAIL', 'IN_PERSON', 'OTHER');
ALTER TABLE "Lead" ADD COLUMN "contactChannel" "LeadContactChannel";
CREATE INDEX "Lead_assignedSalesManagerId_contactChannel_idx" ON "Lead"("assignedSalesManagerId", "contactChannel");

INSERT INTO "LeadSource" ("code", "name", "isActive", "createdAt", "updatedAt")
VALUES ('whatsapp', 'WhatsApp', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
       ('phone-call', 'Звонок', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
       ('school-base', 'Школьная база', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
ON CONFLICT ("code") DO NOTHING;
