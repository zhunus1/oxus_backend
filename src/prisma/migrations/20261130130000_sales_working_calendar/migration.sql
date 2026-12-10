ALTER TABLE "SalesWorkdayOverride" ADD COLUMN "reason" TEXT, ADD COLUMN "active" BOOLEAN NOT NULL DEFAULT true;

CREATE TABLE "StaffWorkWeek" (
    "userId" INTEGER NOT NULL,
    "shifts" JSONB NOT NULL,
    CONSTRAINT "StaffWorkWeek_pkey" PRIMARY KEY ("userId"),
    CONSTRAINT "StaffWorkWeek_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE TABLE "ExpertWorkdayOverride" (
    "expertId" INTEGER NOT NULL,
    "date" DATE NOT NULL,
    "isWorking" BOOLEAN NOT NULL,
    "startMinute" INTEGER NOT NULL,
    "endMinute" INTEGER NOT NULL,
    "breakStartMinute" INTEGER,
    "breakEndMinute" INTEGER,
    "reason" TEXT NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    CONSTRAINT "ExpertWorkdayOverride_pkey" PRIMARY KEY ("expertId", "date"),
    CONSTRAINT "ExpertWorkdayOverride_expertId_fkey" FOREIGN KEY ("expertId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE TABLE "CompanyWorkdayOverride" (
    "date" DATE NOT NULL,
    "isWorking" BOOLEAN NOT NULL,
    "startMinute" INTEGER NOT NULL,
    "endMinute" INTEGER NOT NULL,
    "breakStartMinute" INTEGER,
    "breakEndMinute" INTEGER,
    "reason" TEXT NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    CONSTRAINT "CompanyWorkdayOverride_pkey" PRIMARY KEY ("date")
);

INSERT INTO "Permission" ("name", "code", "description")
VALUES ('Manage Sales Working Calendar', 'SALES_CALENDAR_MANAGE', 'Индивидуальные графики, выходные и исключения отдела продаж')
ON CONFLICT ("code") DO NOTHING;

INSERT INTO "_PermissionToRole" ("A", "B")
SELECT p."id", r."id" FROM "Permission" p CROSS JOIN "Role" r
WHERE p."code" = 'SALES_CALENDAR_MANAGE' AND r."code" = 'SALES_DIRECTOR'
ON CONFLICT DO NOTHING;
