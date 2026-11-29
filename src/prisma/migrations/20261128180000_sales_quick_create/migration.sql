CREATE TYPE "LeadInquiryType" AS ENUM ('INBOUND', 'SCHOOL_BASE');
CREATE TYPE "SalesQualification" AS ENUM ('QUALIFIED', 'NEEDS_CLARIFICATION', 'NOT_QUALIFIED');

ALTER TABLE "Lead"
    ADD COLUMN "studentId" INTEGER,
    ADD COLUMN "studentName" TEXT,
    ADD COLUMN "schoolName" TEXT,
    ADD COLUMN "admissionYear" INTEGER,
    ADD COLUMN "serviceCode" TEXT,
    ADD COLUMN "inquiryType" "LeadInquiryType",
    ADD COLUMN "familyInterestConfirmed" BOOLEAN,
    ADD COLUMN "inquiryRequest" TEXT,
    ADD COLUMN "qualification" "SalesQualification",
    ADD CONSTRAINT "Lead_studentId_fkey" FOREIGN KEY ("studentId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

CREATE UNIQUE INDEX "Lead_studentId_admissionYear_serviceCode_key" ON "Lead"("studentId", "admissionYear", "serviceCode");
