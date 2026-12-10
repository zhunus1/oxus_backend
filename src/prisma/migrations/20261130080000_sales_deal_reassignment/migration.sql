INSERT INTO "Permission" ("name", "code", "description")
VALUES ('Reassign Sales Deals', 'SALES_LEADS_REASSIGN', 'Смена ответственного за сделку с передачей будущих задач')
ON CONFLICT ("code") DO NOTHING;

INSERT INTO "_PermissionToRole" ("A", "B")
SELECT p."id", r."id" FROM "Permission" p CROSS JOIN "Role" r
WHERE p."code" = 'SALES_LEADS_REASSIGN' AND r."code" = 'SALES_DIRECTOR'
ON CONFLICT DO NOTHING;
