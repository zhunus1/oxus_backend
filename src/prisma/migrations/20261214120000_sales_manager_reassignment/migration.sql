INSERT INTO "_PermissionToRole" ("A", "B")
SELECT p."id", r."id" FROM "Permission" p CROSS JOIN "Role" r
WHERE p."code" = 'SALES_LEADS_REASSIGN' AND r."code" = 'SALES_MANAGER'
ON CONFLICT DO NOTHING;
