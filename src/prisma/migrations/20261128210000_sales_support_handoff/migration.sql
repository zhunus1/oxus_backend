ALTER TABLE "Contract"
    ADD COLUMN "supportStartedAt" TIMESTAMP(3),
    ADD COLUMN "supportApprovedByUserId" INTEGER,
    ADD CONSTRAINT "Contract_supportApprovedByUserId_fkey"
        FOREIGN KEY ("supportApprovedByUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Previous CRM conversion granted the package and recorded convertedAt in the same transaction.
UPDATE "Contract" AS c
SET "supportStartedAt" = l."convertedAt"
FROM "Lead" AS l
WHERE l."contractId" = c.id AND l.status = 'CONVERTED' AND l."convertedAt" IS NOT NULL;

INSERT INTO "Permission" ("name", "code", "description")
VALUES ('Approve Sales Support Handoff', 'SALES_LEADS_APPROVE_SUPPORT_HANDOFF', 'Согласование запуска сопровождения после проверки договора и оплат')
ON CONFLICT ("code") DO NOTHING;

INSERT INTO "_PermissionToRole" ("A", "B")
SELECT p.id, r.id FROM "Permission" AS p CROSS JOIN "Role" AS r
WHERE p.code = 'SALES_LEADS_APPROVE_SUPPORT_HANDOFF' AND r.code = 'SALES_DIRECTOR'
ON CONFLICT DO NOTHING;
