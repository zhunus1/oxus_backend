CREATE TABLE "LeadContractPriceChange" (
    "id" TEXT NOT NULL,
    "leadId" INTEGER NOT NULL,
    "offerActivityId" INTEGER NOT NULL,
    "priorRevision" INTEGER NOT NULL,
    "appliedRevision" INTEGER,
    "previousPrice" DECIMAL(12,2) NOT NULL,
    "newPrice" DECIMAL(12,2) NOT NULL,
    "currency" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "requestedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "requestedById" INTEGER NOT NULL,
    "companyApprovedAt" TIMESTAMP(3),
    "companyApprovedById" INTEGER,
    "approvedAt" TIMESTAMP(3),
    "approvedById" INTEGER,
    "familyAgreement" TEXT,
    "appliedAt" TIMESTAMP(3),
    "appliedById" INTEGER,
    CONSTRAINT "LeadContractPriceChange_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "LeadContractPriceChange_amount_check" CHECK ("previousPrice" > 0 AND "newPrice" > 0 AND "previousPrice" <> "newPrice"),
    CONSTRAINT "LeadContractPriceChange_company_approval_check" CHECK (("companyApprovedAt" IS NULL) = ("companyApprovedById" IS NULL)),
    CONSTRAINT "LeadContractPriceChange_approval_check" CHECK (("approvedAt" IS NULL) = ("approvedById" IS NULL) AND ("approvedAt" IS NULL OR "companyApprovedAt" IS NOT NULL)),
    CONSTRAINT "LeadContractPriceChange_application_check" CHECK (
        ("appliedAt" IS NULL AND "appliedById" IS NULL AND "appliedRevision" IS NULL AND "familyAgreement" IS NULL)
        OR ("appliedAt" IS NOT NULL AND "appliedById" IS NOT NULL AND "appliedRevision" IS NOT NULL
            AND "appliedRevision" = "priorRevision" + 1 AND "familyAgreement" IS NOT NULL AND "approvedAt" IS NOT NULL)
    ),
    CONSTRAINT "LeadContractPriceChange_leadId_fkey" FOREIGN KEY ("leadId") REFERENCES "Lead"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "LeadContractPriceChange_offerActivityId_fkey" FOREIGN KEY ("offerActivityId") REFERENCES "LeadActivity"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "LeadContractPriceChange_requestedById_fkey" FOREIGN KEY ("requestedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "LeadContractPriceChange_companyApprovedById_fkey" FOREIGN KEY ("companyApprovedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "LeadContractPriceChange_approvedById_fkey" FOREIGN KEY ("approvedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "LeadContractPriceChange_appliedById_fkey" FOREIGN KEY ("appliedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "LeadContractPriceChange_leadId_appliedRevision_key" ON "LeadContractPriceChange"("leadId", "appliedRevision");
CREATE INDEX "LeadContractPriceChange_leadId_requestedAt_idx" ON "LeadContractPriceChange"("leadId", "requestedAt");

INSERT INTO "Permission" ("name", "code", "description") VALUES
    ('Approve Contract Price for Company', 'SALES_LEADS_APPROVE_COMPANY_PRICE_CHANGE', 'Согласование изменения цены директором компании'),
    ('Approve Sales Contract Price', 'SALES_LEADS_APPROVE_PRICE_CHANGE', 'Утверждение изменения цены директором по продажам')
ON CONFLICT ("code") DO NOTHING;

INSERT INTO "_PermissionToRole" ("A", "B")
SELECT p.id, r.id FROM "Permission" p CROSS JOIN "Role" r
WHERE (p.code = 'SALES_LEADS_APPROVE_COMPANY_PRICE_CHANGE' AND r.code = 'COMPANY_DIRECTOR')
   OR (p.code = 'SALES_LEADS_APPROVE_PRICE_CHANGE' AND r.code = 'SALES_DIRECTOR')
ON CONFLICT DO NOTHING;
