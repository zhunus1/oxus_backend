CREATE TYPE "SalesStage" AS ENUM ('UNPROCESSED', 'ASSIGNED');

-- Historical leads will be classified separately using verified business events.
ALTER TABLE "Lead" ADD COLUMN "salesStage" "SalesStage";

CREATE TABLE "LeadTask" (
    "id" SERIAL NOT NULL,
    "leadId" INTEGER NOT NULL,
    "assigneeId" INTEGER,
    "title" TEXT NOT NULL,
    "automationKey" TEXT,
    "dueAt" TIMESTAMP(3) NOT NULL,
    "completedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "LeadTask_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "LeadTask_leadId_fkey" FOREIGN KEY ("leadId") REFERENCES "Lead"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "LeadTask_assigneeId_fkey" FOREIGN KEY ("assigneeId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "LeadTask_leadId_automationKey_key" ON "LeadTask"("leadId", "automationKey");
CREATE INDEX "LeadTask_assigneeId_dueAt_idx" ON "LeadTask"("assigneeId", "dueAt");

CREATE TABLE "SalesWorkdayOverride" (
    "managerId" INTEGER NOT NULL,
    "date" DATE NOT NULL,
    "isWorking" BOOLEAN NOT NULL,
    "startMinute" INTEGER NOT NULL DEFAULT 585,
    "endMinute" INTEGER NOT NULL DEFAULT 1140,
    "breakStartMinute" INTEGER DEFAULT 780,
    "breakEndMinute" INTEGER DEFAULT 840,
    CONSTRAINT "SalesWorkdayOverride_pkey" PRIMARY KEY ("managerId", "date"),
    CONSTRAINT "SalesWorkdayOverride_managerId_fkey" FOREIGN KEY ("managerId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "SalesWorkdayOverride_valid_shift" CHECK (
        "startMinute" >= 0 AND "startMinute" < "endMinute" AND "endMinute" <= 1440
        AND (
            ("breakStartMinute" IS NULL AND "breakEndMinute" IS NULL)
            OR (
                "breakStartMinute" IS NOT NULL AND "breakEndMinute" IS NOT NULL
                AND "startMinute" <= "breakStartMinute" AND "breakStartMinute" < "breakEndMinute" AND "breakEndMinute" <= "endMinute"
                AND ("startMinute" < "breakStartMinute" OR "breakEndMinute" < "endMinute")
            )
        )
    )
);
