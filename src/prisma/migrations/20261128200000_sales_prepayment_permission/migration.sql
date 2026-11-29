INSERT INTO "Permission" ("name", "code", "description")
VALUES ('Confirm Sales Prepayment', 'SALES_LEADS_CONFIRM_PREPAYMENT', 'Подтверждение зарегистрированной предоплаты в воронке продаж')
ON CONFLICT ("code") DO NOTHING;

INSERT INTO "Role" ("name", "code", "description")
VALUES ('Sales Director', 'SALES_DIRECTOR', 'Руководитель отдела продаж')
ON CONFLICT ("code") DO NOTHING;

INSERT INTO "_PermissionToRole" ("A", "B")
SELECT permission."id", role."id"
FROM "Permission" AS permission CROSS JOIN "Role" AS role
WHERE permission."code" = 'SALES_LEADS_CONFIRM_PREPAYMENT' AND role."code" = 'SALES_DIRECTOR'
ON CONFLICT DO NOTHING;
