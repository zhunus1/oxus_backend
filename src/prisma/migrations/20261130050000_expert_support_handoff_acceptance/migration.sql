CREATE TABLE "LeadSupportHandoff" (
    "leadId" INTEGER NOT NULL,
    "contractId" TEXT NOT NULL,
    "expertUserId" INTEGER,
    "submittedById" INTEGER,
    "revision" INTEGER NOT NULL DEFAULT 1,
    "materials" TEXT NOT NULL,
    "nextSteps" TEXT NOT NULL,
    "submittedAt" TIMESTAMP(3) NOT NULL,
    "approvedAt" TIMESTAMP(3),
    "acceptedAt" TIMESTAMP(3),
    "missingReason" TEXT,
    "changesRequestedAt" TIMESTAMP(3),

    CONSTRAINT "LeadSupportHandoff_pkey" PRIMARY KEY ("leadId"),
    CONSTRAINT "LeadSupportHandoff_leadId_fkey" FOREIGN KEY ("leadId") REFERENCES "Lead" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "LeadSupportHandoff_contractId_fkey" FOREIGN KEY ("contractId") REFERENCES "Contract" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "LeadSupportHandoff_expertUserId_fkey" FOREIGN KEY ("expertUserId") REFERENCES "User" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "LeadSupportHandoff_submittedById_fkey" FOREIGN KEY ("submittedById") REFERENCES "User" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "LeadSupportHandoff_contractId_key" ON "LeadSupportHandoff" ("contractId");
