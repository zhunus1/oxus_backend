-- The existing handler persisted incoming messages only. Preserve all previous facts.
CREATE TYPE "WazzupMessageDirection" AS ENUM ('INBOUND', 'OUTBOUND');

ALTER TABLE "WazzupInboundMessage"
  ADD COLUMN "direction" "WazzupMessageDirection" NOT NULL DEFAULT 'INBOUND',
  ADD COLUMN "senderId" TEXT,
  ADD COLUMN "senderName" TEXT,
  ADD COLUMN "sentFromApp" BOOLEAN;
