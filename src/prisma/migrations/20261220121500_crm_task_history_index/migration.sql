-- Keep this concurrent build in its own single-statement migration.
CREATE INDEX CONCURRENTLY "AuditLog_crm_task_history_idx"
ON "AuditLog" ("entityId", "createdAt" DESC, id DESC)
WHERE "entityType" = 'CrmTask';
