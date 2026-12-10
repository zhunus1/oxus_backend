-- Add provider facts only. No fabricated calls, attempts, employee mappings or historical dates.
CREATE TABLE "SalesPhoneCall" (
 "id" SERIAL NOT NULL PRIMARY KEY,
 "providerCallId" TEXT NOT NULL,
 "leadId" INTEGER,
 "contactAttemptId" INTEGER,
 "phoneNumber" TEXT NOT NULL,
 "direction" "LeadContactDirection" NOT NULL,
 "pbxUser" TEXT,
 "extension" TEXT,
 "employeeId" INTEGER,
 "employeeName" TEXT,
 "startedAt" TIMESTAMP(3),
 "lastEvent" TEXT,
 "result" TEXT,
 "durationSeconds" INTEGER,
 "totalDurationSeconds" INTEGER,
 "waitSeconds" INTEGER,
 "recordingUrl" TEXT,
 "finalSource" TEXT,
 "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 "updatedAt" TIMESTAMP(3) NOT NULL,
 CONSTRAINT "SalesPhoneCall_leadId_fkey" FOREIGN KEY ("leadId") REFERENCES "Lead"("id") ON DELETE SET NULL ON UPDATE CASCADE,
 CONSTRAINT "SalesPhoneCall_contactAttemptId_fkey" FOREIGN KEY ("contactAttemptId") REFERENCES "LeadContactAttempt"("id") ON DELETE SET NULL ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "SalesPhoneCall_providerCallId_key" ON "SalesPhoneCall"("providerCallId");
CREATE UNIQUE INDEX "SalesPhoneCall_contactAttemptId_key" ON "SalesPhoneCall"("contactAttemptId");
CREATE INDEX "SalesPhoneCall_leadId_startedAt_id_idx" ON "SalesPhoneCall"("leadId","startedAt","id");
CREATE INDEX "SalesPhoneCall_phoneNumber_startedAt_id_idx" ON "SalesPhoneCall"("phoneNumber","startedAt","id");
