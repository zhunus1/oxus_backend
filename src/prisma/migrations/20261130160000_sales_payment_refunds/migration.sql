CREATE TABLE "LeadPaymentRefund" (
    "id" TEXT NOT NULL,
    "leadId" INTEGER NOT NULL,
    "receiptId" TEXT,
    "installmentId" TEXT,
    "reference" TEXT NOT NULL,
    "amount" DECIMAL(12,2) NOT NULL,
    "currency" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "evidenceReference" TEXT NOT NULL,
    "refundedAt" TIMESTAMP(3) NOT NULL,
    "registeredAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "registeredById" INTEGER NOT NULL,
    "companyApprovedAt" TIMESTAMP(3),
    "companyApprovedById" INTEGER,
    "confirmedAt" TIMESTAMP(3),
    "confirmedById" INTEGER,
    CONSTRAINT "LeadPaymentRefund_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "LeadPaymentRefund_source_check" CHECK (num_nonnulls("receiptId", "installmentId") = 1),
    CONSTRAINT "LeadPaymentRefund_amount_check" CHECK ("amount" > 0),
    CONSTRAINT "LeadPaymentRefund_company_approval_check" CHECK (("companyApprovedAt" IS NULL) = ("companyApprovedById" IS NULL)),
    CONSTRAINT "LeadPaymentRefund_confirmation_check" CHECK (("confirmedAt" IS NULL) = ("confirmedById" IS NULL) AND ("confirmedAt" IS NULL OR "companyApprovedAt" IS NOT NULL)),
    CONSTRAINT "LeadPaymentRefund_leadId_fkey" FOREIGN KEY ("leadId") REFERENCES "Lead"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "LeadPaymentRefund_receiptId_fkey" FOREIGN KEY ("receiptId") REFERENCES "LeadPaymentReceipt"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "LeadPaymentRefund_installmentId_fkey" FOREIGN KEY ("installmentId") REFERENCES "ContractInstallment"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "LeadPaymentRefund_registeredById_fkey" FOREIGN KEY ("registeredById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "LeadPaymentRefund_companyApprovedById_fkey" FOREIGN KEY ("companyApprovedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "LeadPaymentRefund_confirmedById_fkey" FOREIGN KEY ("confirmedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "LeadPaymentRefund_reference_key" ON "LeadPaymentRefund"("reference");
CREATE INDEX "LeadPaymentRefund_leadId_refundedAt_idx" ON "LeadPaymentRefund"("leadId", "refundedAt");
CREATE INDEX "LeadPaymentRefund_receiptId_confirmedAt_idx" ON "LeadPaymentRefund"("receiptId", "confirmedAt");
CREATE INDEX "LeadPaymentRefund_installmentId_confirmedAt_idx" ON "LeadPaymentRefund"("installmentId", "confirmedAt");

INSERT INTO "Permission" ("name", "code", "description") VALUES
    ('Register Sales Refund', 'SALES_LEADS_REGISTER_REFUND', 'Регистрация факта возврата'),
    ('Approve Company Refund', 'SALES_LEADS_APPROVE_COMPANY_REFUND', 'Согласование возврата директором компании'),
    ('Confirm Sales Refund', 'SALES_LEADS_CONFIRM_REFUND', 'Подтверждение возврата директором по продажам')
ON CONFLICT ("code") DO NOTHING;

INSERT INTO "_PermissionToRole" ("A", "B")
SELECT p.id, r.id FROM "Permission" p CROSS JOIN "Role" r
WHERE (p.code = 'SALES_LEADS_REGISTER_REFUND' AND r.code = 'ACCOUNTANT')
   OR (p.code = 'SALES_LEADS_APPROVE_COMPANY_REFUND' AND r.code = 'COMPANY_DIRECTOR')
   OR (p.code = 'SALES_LEADS_CONFIRM_REFUND' AND r.code = 'SALES_DIRECTOR')
ON CONFLICT DO NOTHING;
