CREATE TABLE "WazzupInboundMessage" (
    "messageId" UUID NOT NULL,
    "channelId" UUID NOT NULL,
    "phoneNumber" TEXT NOT NULL,
    "occurredAt" TIMESTAMP(3) NOT NULL,
    "type" TEXT NOT NULL,
    "text" TEXT,
    "contentUri" TEXT,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "WazzupInboundMessage_pkey" PRIMARY KEY ("messageId")
);

CREATE INDEX "WazzupInboundMessage_phoneNumber_occurredAt_messageId_idx"
    ON "WazzupInboundMessage" ("phoneNumber", "occurredAt", "messageId");
CREATE INDEX "WazzupInboundMessage_occurredAt_messageId_idx"
    ON "WazzupInboundMessage" ("occurredAt", "messageId");
CREATE INDEX "User_sales_contact_phone_idx"
    ON "User" ("salesContactPhone"("phoneNumber")) WHERE "deletedAt" IS NULL;
