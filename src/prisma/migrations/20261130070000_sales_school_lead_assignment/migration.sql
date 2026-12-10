CREATE TABLE "SchoolLeadAssignment" (
    "leadId" INTEGER NOT NULL,
    "batchId" TEXT NOT NULL,
    "externalRowId" TEXT NOT NULL,
    "managerId" INTEGER,
    "assignedById" INTEGER,
    "taskId" INTEGER,
    "assignedAt" TIMESTAMP(3) NOT NULL,
    "firstContactDueAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SchoolLeadAssignment_pkey" PRIMARY KEY ("leadId"),
    CONSTRAINT "SchoolLeadAssignment_leadId_fkey" FOREIGN KEY ("leadId") REFERENCES "Lead" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "SchoolLeadAssignment_batchId_externalRowId_fkey" FOREIGN KEY ("batchId", "externalRowId") REFERENCES "SchoolLeadImportRow" ("batchId", "externalRowId") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "SchoolLeadAssignment_managerId_fkey" FOREIGN KEY ("managerId") REFERENCES "User" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "SchoolLeadAssignment_assignedById_fkey" FOREIGN KEY ("assignedById") REFERENCES "User" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "SchoolLeadAssignment_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "LeadTask" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "SchoolLeadAssignment_taskId_key" ON "SchoolLeadAssignment" ("taskId");
CREATE UNIQUE INDEX "SchoolLeadAssignment_batchId_externalRowId_key" ON "SchoolLeadAssignment" ("batchId", "externalRowId");

INSERT INTO "Permission" ("name", "code", "description")
VALUES ('Assign Sales School Leads', 'SALES_LEADS_ASSIGN_SCHOOL_BASE', 'Выдача школьных сделок менеджеру с первым делом')
ON CONFLICT ("code") DO NOTHING;

INSERT INTO "_PermissionToRole" ("A", "B")
SELECT p."id", r."id" FROM "Permission" p CROSS JOIN "Role" r
WHERE p."code" = 'SALES_LEADS_ASSIGN_SCHOOL_BASE' AND r."code" = 'SALES_DIRECTOR'
ON CONFLICT DO NOTHING;
