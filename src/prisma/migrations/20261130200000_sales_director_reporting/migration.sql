INSERT INTO "Permission" ("name", "code", "description")
VALUES ('Read Sales reports', 'SALES_REPORTS_READ', 'Отчеты и контрольные списки отдела продаж')
ON CONFLICT ("code") DO NOTHING;

INSERT INTO "_PermissionToRole" ("A", "B")
SELECT p.id, r.id FROM "Permission" p CROSS JOIN "Role" r
WHERE p.code = 'SALES_REPORTS_READ' AND r.code IN ('SALES_DIRECTOR', 'COMPANY_DIRECTOR')
ON CONFLICT DO NOTHING;

CREATE INDEX "LeadActivity_reports_lead_type_date_idx" ON "LeadActivity" ("leadId", "type", "createdAt", id);
CREATE INDEX "LeadActivity_reports_type_date_idx" ON "LeadActivity" ("type", "createdAt");
CREATE INDEX "LeadTask_reports_lead_date_idx" ON "LeadTask" ("leadId", "dueAt");
