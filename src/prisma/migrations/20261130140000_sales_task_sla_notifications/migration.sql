ALTER TABLE "NotificationLog" ADD COLUMN "taskId" INTEGER;
CREATE INDEX "NotificationLog_taskId_status_idx" ON "NotificationLog"("taskId", "status");
CREATE INDEX "LeadTask_dueAt_id_idx" ON "LeadTask"("dueAt", "id");

INSERT INTO "Permission" ("name", "code", "description")
VALUES ('Review Sales SLA', 'SALES_SLA_REVIEW', 'Контроль просроченных дел, брифов и следующих действий отдела продаж')
ON CONFLICT ("code") DO NOTHING;
INSERT INTO "_PermissionToRole" ("A", "B")
SELECT p."id", r."id" FROM "Permission" p CROSS JOIN "Role" r
WHERE p."code" = 'SALES_SLA_REVIEW' AND r."code" = 'SALES_DIRECTOR'
ON CONFLICT DO NOTHING;

-- Appointment reminders and pause returns already own their scheduled deliveries.
-- A meeting requires an outcome after its end, while its calendar task starts at the appointment.
CREATE FUNCTION sales_task_alert_due(task "LeadTask") RETURNS TIMESTAMP WITHOUT TIME ZONE
LANGUAGE sql STABLE AS $$
    SELECT CASE
        WHEN task."automationKey" LIKE 'CALL:%:CONFIRM#_%' ESCAPE '#' OR task."automationKey" LIKE 'PAUSE#_RETURN:%' ESCAPE '#' THEN NULL
        WHEN task."automationKey" LIKE 'CALL:%:MEETING' THEN (
            SELECT c."endTime" FROM "LeadExpertCall" c
            WHERE c."id" = task."expertCallId" AND c."leadId" = task."leadId" AND c."status" IN ('REQUESTED', 'CONFIRMED')
        )
        ELSE task."dueAt"
    END;
$$;

CREATE FUNCTION sales_sync_task_alerts() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
DECLARE
    deadline TIMESTAMP(3);
    assigned BOOLEAN := FALSE;
    cancel_assignment BOOLEAN := FALSE;
    event_time TIMESTAMP(3) := (statement_timestamp() AT TIME ZONE 'UTC');
BEGIN
    IF TG_OP = 'DELETE' THEN
        UPDATE "NotificationLog" SET "status" = 'CANCELLED'
        WHERE "taskId" = OLD."id" AND "status" = 'PENDING';
        RETURN OLD;
    END IF;

    IF TG_OP = 'UPDATE' THEN
        IF ROW(NEW."assigneeId", NEW."dueAt", NEW."completedAt", NEW."cancelledAt", NEW."automationKey", NEW."expertCallId")
           IS NOT DISTINCT FROM ROW(OLD."assigneeId", OLD."dueAt", OLD."completedAt", OLD."cancelledAt", OLD."automationKey", OLD."expertCallId") THEN
            RETURN NEW;
        END IF;
        assigned := NEW."assigneeId" IS DISTINCT FROM OLD."assigneeId";
        cancel_assignment := assigned OR NEW."cancelledAt" IS NOT NULL OR NEW."completedAt" IS NOT NULL;
        UPDATE "NotificationLog" SET "status" = 'CANCELLED'
        WHERE "taskId" = OLD."id" AND "status" = 'PENDING' AND ("type" = 'LEAD_TASK_OVERDUE' OR cancel_assignment);
    ELSE
        assigned := TRUE;
    END IF;

    IF NEW."assigneeId" IS NULL OR NEW."completedAt" IS NOT NULL OR NEW."cancelledAt" IS NOT NULL OR NOT EXISTS (
        SELECT 1 FROM "Lead" l WHERE l."id" = NEW."leadId" AND l."deletedAt" IS NULL AND l."status" <> 'REJECTED'
    ) THEN
        RETURN NEW;
    END IF;

    deadline := sales_task_alert_due(NEW);
    IF deadline IS NULL THEN RETURN NEW; END IF;

    IF assigned AND COALESCE(NEW."automationKey", '') NOT LIKE 'CALL:%:MEETING' THEN
        INSERT INTO "NotificationLog" ("userId", "leadId", "taskId", "channel", "type", "status", "content", "scheduledFor", "metadata")
        VALUES (NEW."assigneeId", NEW."leadId", NEW."id", 'IN_APP', 'LEAD_TASK_ASSIGNED', 'PENDING', '', event_time,
                jsonb_build_object('params', jsonb_build_object('leadId', NEW."leadId", 'taskId', NEW."id")));
    END IF;

    INSERT INTO "NotificationLog" ("userId", "leadId", "taskId", "channel", "type", "status", "content", "scheduledFor", "metadata")
    VALUES (NEW."assigneeId", NEW."leadId", NEW."id", 'IN_APP', 'LEAD_TASK_OVERDUE', 'PENDING', '', deadline,
            jsonb_build_object('params', jsonb_build_object('leadId', NEW."leadId", 'taskId', NEW."id")));
    RETURN NEW;
END;
$$;

CREATE TRIGGER sales_task_alerts
AFTER INSERT OR UPDATE OF "assigneeId", "dueAt", "completedAt", "cancelledAt", "automationKey", "expertCallId" OR DELETE ON "LeadTask"
FOR EACH ROW EXECUTE FUNCTION sales_sync_task_alerts();

-- Preserve historical assignment notifications. Only monitor the existing open deadlines.
INSERT INTO "NotificationLog" ("userId", "leadId", "taskId", "channel", "type", "status", "content", "scheduledFor", "metadata")
SELECT t."assigneeId", t."leadId", t."id", 'IN_APP', 'LEAD_TASK_OVERDUE', 'PENDING', '', alert.due_at,
       jsonb_build_object('params', jsonb_build_object('leadId', t."leadId", 'taskId', t."id"))
FROM "LeadTask" t
JOIN "Lead" l ON l."id" = t."leadId"
CROSS JOIN LATERAL (SELECT sales_task_alert_due(t) AS due_at) alert
WHERE t."completedAt" IS NULL AND t."cancelledAt" IS NULL AND l."deletedAt" IS NULL AND l."status" <> 'REJECTED'
  AND t."assigneeId" IN (l."assignedSalesManagerId", l."assignedExpertUserId") AND alert.due_at IS NOT NULL;
