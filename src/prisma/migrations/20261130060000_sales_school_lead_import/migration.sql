CREATE TYPE "SchoolLeadImportOutcome" AS ENUM ('CREATED', 'LINKED', 'REVIEW_REQUIRED');

CREATE TABLE "SchoolLeadImportBatch" (
    "id" TEXT NOT NULL,
    "sourceId" INTEGER NOT NULL,
    "schoolCode" TEXT NOT NULL,
    "schoolName" TEXT NOT NULL,
    "externalBatchId" TEXT NOT NULL,
    "inputHash" TEXT NOT NULL,
    "createdById" INTEGER,
    "createdCount" INTEGER NOT NULL DEFAULT 0,
    "linkedCount" INTEGER NOT NULL DEFAULT 0,
    "reviewCount" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "SchoolLeadImportBatch_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "SchoolLeadImportBatch_sourceId_fkey" FOREIGN KEY ("sourceId") REFERENCES "LeadSource" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "SchoolLeadImportBatch_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE TABLE "SchoolLeadImportRow" (
    "batchId" TEXT NOT NULL,
    "externalRowId" TEXT NOT NULL,
    "lineNumber" INTEGER NOT NULL,
    "externalStudentId" TEXT,
    "admissionYear" INTEGER,
    "serviceCode" TEXT,
    "data" JSONB NOT NULL,
    "leadId" INTEGER,
    "outcome" "SchoolLeadImportOutcome" NOT NULL,
    "reason" TEXT,
    CONSTRAINT "SchoolLeadImportRow_pkey" PRIMARY KEY ("batchId", "externalRowId"),
    CONSTRAINT "SchoolLeadImportRow_batchId_fkey" FOREIGN KEY ("batchId") REFERENCES "SchoolLeadImportBatch" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "SchoolLeadImportRow_leadId_fkey" FOREIGN KEY ("leadId") REFERENCES "Lead" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "SchoolLeadImportBatch_sourceId_schoolCode_externalBatchId_key" ON "SchoolLeadImportBatch" ("sourceId", "schoolCode", "externalBatchId");
CREATE INDEX "SchoolLeadImportBatch_createdAt_id_idx" ON "SchoolLeadImportBatch" ("createdAt", "id");
CREATE INDEX "SchoolLeadImportRow_externalRowId_idx" ON "SchoolLeadImportRow" ("externalRowId");
CREATE INDEX "SchoolLeadImportRow_student_period_idx" ON "SchoolLeadImportRow" ("externalStudentId", "admissionYear", "serviceCode");
CREATE INDEX "SchoolLeadImportRow_leadId_idx" ON "SchoolLeadImportRow" ("leadId");

INSERT INTO "Permission" ("name", "code", "description")
VALUES ('Import Sales School Leads', 'SALES_LEADS_IMPORT_SCHOOL_BASE', 'Импорт и просмотр партий школьной базы')
ON CONFLICT ("code") DO NOTHING;

INSERT INTO "_PermissionToRole" ("A", "B")
SELECT p."id", r."id" FROM "Permission" p CROSS JOIN "Role" r
WHERE p."code" = 'SALES_LEADS_IMPORT_SCHOOL_BASE' AND r."code" = 'SALES_DIRECTOR'
ON CONFLICT DO NOTHING;
