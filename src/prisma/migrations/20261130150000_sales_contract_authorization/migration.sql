CREATE TYPE "LeadContractSigningParty" AS ENUM ('COMPANY', 'CLIENT');
CREATE TYPE "LeadContractSigningMethod" AS ENUM ('IN_OFFICE', 'APPROVED_REMOTE');

CREATE TABLE "LeadContractSignature" (
    "fileId" TEXT NOT NULL,
    "party" "LeadContractSigningParty" NOT NULL,
    "actorId" INTEGER NOT NULL,
    "method" "LeadContractSigningMethod" NOT NULL,
    "evidenceReference" TEXT NOT NULL,
    "signedAt" TIMESTAMP(3) NOT NULL,
    "recordedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "LeadContractSignature_pkey" PRIMARY KEY ("fileId", "party"),
    CONSTRAINT "LeadContractSignature_fileId_fkey" FOREIGN KEY ("fileId") REFERENCES "LeadContractFile"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "LeadContractSignature_actorId_fkey" FOREIGN KEY ("actorId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE TABLE "LeadPaymentReceipt" (
    "id" TEXT NOT NULL,
    "leadId" INTEGER NOT NULL,
    "reference" TEXT NOT NULL,
    "amount" DECIMAL(12,2) NOT NULL,
    "currency" TEXT NOT NULL,
    "paidAt" TIMESTAMP(3) NOT NULL,
    "registeredAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "registeredById" INTEGER NOT NULL,
    "confirmedAt" TIMESTAMP(3),
    "confirmedById" INTEGER,
    CONSTRAINT "LeadPaymentReceipt_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "LeadPaymentReceipt_amount_check" CHECK ("amount" > 0),
    CONSTRAINT "LeadPaymentReceipt_confirmation_check" CHECK (("confirmedAt" IS NULL) = ("confirmedById" IS NULL)),
    CONSTRAINT "LeadPaymentReceipt_leadId_fkey" FOREIGN KEY ("leadId") REFERENCES "Lead"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "LeadPaymentReceipt_registeredById_fkey" FOREIGN KEY ("registeredById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "LeadPaymentReceipt_confirmedById_fkey" FOREIGN KEY ("confirmedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "LeadPaymentReceipt_reference_key" ON "LeadPaymentReceipt"("reference");
CREATE INDEX "LeadPaymentReceipt_leadId_paidAt_idx" ON "LeadPaymentReceipt"("leadId", "paidAt");

INSERT INTO "Role" ("name", "code", "description") VALUES
    ('Company Director', 'COMPANY_DIRECTOR', 'Подписание договора от имени компании'),
    ('Accountant', 'ACCOUNTANT', 'Регистрация поступлений по данным бухгалтерии')
ON CONFLICT ("code") DO NOTHING;

INSERT INTO "Permission" ("name", "code", "description") VALUES
    ('Sign Sales Contract for Company', 'SALES_LEADS_SIGN_COMPANY_CONTRACT', 'Подпись директора компании'),
    ('Register Sales Payment', 'SALES_LEADS_REGISTER_PAYMENT', 'Регистрация факта платежа')
ON CONFLICT ("code") DO NOTHING;

INSERT INTO "_PermissionToRole" ("A", "B")
SELECT p.id, r.id FROM "Permission" p CROSS JOIN "Role" r
WHERE (p.code = 'SALES_LEADS_SIGN_COMPANY_CONTRACT' AND r.code = 'COMPANY_DIRECTOR')
   OR (p.code = 'SALES_LEADS_REGISTER_PAYMENT' AND r.code = 'ACCOUNTANT')
ON CONFLICT DO NOTHING;
