ALTER TABLE "Lead" ADD COLUMN "contractPreparerId" INTEGER;
ALTER TABLE "Lead" ADD CONSTRAINT "Lead_contractPreparerId_fkey"
    FOREIGN KEY ("contractPreparerId") REFERENCES "User" ("id") ON DELETE SET NULL ON UPDATE CASCADE;
CREATE INDEX "Lead_contractPreparerId_id_idx" ON "Lead" ("contractPreparerId", "id");

INSERT INTO "Permission" ("name", "code", "description") VALUES
    ('Assign Sales Contract Preparer', 'SALES_LEADS_ASSIGN_CONTRACT_PREPARER', 'Назначение составителя договора'),
    ('Prepare Assigned Sales Contracts', 'SALES_LEADS_PREPARE_ASSIGNED_CONTRACT', 'Подготовка договоров только по назначенным сделкам')
ON CONFLICT ("code") DO NOTHING;

INSERT INTO "Role" ("name", "code", "description")
VALUES ('Contract Preparer', 'CONTRACT_PREPARER', 'Составитель договора по назначенным сделкам')
ON CONFLICT ("code") DO NOTHING;

INSERT INTO "_PermissionToRole" ("A", "B")
SELECT p.id, r.id FROM "Permission" AS p CROSS JOIN "Role" AS r
WHERE (p.code = 'SALES_LEADS_ASSIGN_CONTRACT_PREPARER' AND r.code = 'SALES_DIRECTOR')
   OR (p.code = 'SALES_LEADS_PREPARE_ASSIGNED_CONTRACT' AND r.code = 'CONTRACT_PREPARER')
ON CONFLICT DO NOTHING;
