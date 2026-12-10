INSERT INTO "Permission" ("name", "code", "description")
VALUES ('Correct Sales Consultation Outcome', 'SALES_LEADS_CORRECT_CONSULTATION', 'Исправление факта проведённой консультации с сохранением истории')
ON CONFLICT ("code") DO NOTHING;

INSERT INTO "_PermissionToRole" ("A", "B")
SELECT p.id, r.id FROM "Permission" AS p CROSS JOIN "Role" AS r
WHERE p.code = 'SALES_LEADS_CORRECT_CONSULTATION' AND r.code = 'SALES_DIRECTOR'
ON CONFLICT DO NOTHING;
