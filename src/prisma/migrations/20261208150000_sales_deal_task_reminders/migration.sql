BEGIN;
ALTER TABLE "LeadTask" ADD COLUMN "requestId" UUID, ADD COLUMN "reminderOffsets" INTEGER[] NOT NULL DEFAULT ARRAY[]::INTEGER[];
ALTER TABLE "LeadCallback" ADD COLUMN "requestId" UUID;
CREATE UNIQUE INDEX "LeadTask_leadId_requestId_key" ON "LeadTask"("leadId", "requestId");
CREATE UNIQUE INDEX "LeadCallback_leadId_requestId_key" ON "LeadCallback"("leadId", "requestId");

-- Empty intervals preserve legacy/system tasks. Only explicit manual settings schedule additional alerts.
CREATE OR REPLACE FUNCTION sales_sync_task_alerts() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
DECLARE
    deadline TIMESTAMP(3);
    reminder_time TIMESTAMP(3);
    reminder_offset INTEGER;
    assigned BOOLEAN := FALSE;
    cancel_assignment BOOLEAN := FALSE;
    core_changed BOOLEAN := TRUE;
    event_time TIMESTAMP(3) := (statement_timestamp() AT TIME ZONE 'UTC');
BEGIN
    IF TG_OP = 'DELETE' THEN
        UPDATE "NotificationLog" SET "status" = 'CANCELLED' WHERE "taskId" = OLD."id" AND "status" = 'PENDING';
        RETURN OLD;
    END IF;
    IF TG_OP = 'UPDATE' THEN
        core_changed := ROW(NEW."assigneeId", NEW."dueAt", NEW."completedAt", NEW."cancelledAt", NEW."automationKey", NEW."expertCallId")
            IS DISTINCT FROM ROW(OLD."assigneeId", OLD."dueAt", OLD."completedAt", OLD."cancelledAt", OLD."automationKey", OLD."expertCallId");
        IF NOT core_changed AND NEW."reminderOffsets" IS NOT DISTINCT FROM OLD."reminderOffsets" THEN RETURN NEW; END IF;
        assigned := NEW."assigneeId" IS DISTINCT FROM OLD."assigneeId";
        cancel_assignment := assigned OR NEW."cancelledAt" IS NOT NULL OR NEW."completedAt" IS NOT NULL;
        UPDATE "NotificationLog" SET "status" = 'CANCELLED'
        WHERE "taskId" = OLD."id" AND "status" = 'PENDING'
          AND ((core_changed AND "type" = 'LEAD_TASK_OVERDUE') OR "type" = 'LEAD_TASK_REMINDER' OR cancel_assignment);
    ELSE
        assigned := TRUE;
    END IF;
    IF NEW."assigneeId" IS NULL OR NEW."completedAt" IS NOT NULL OR NEW."cancelledAt" IS NOT NULL OR NOT EXISTS (
        SELECT 1 FROM "Lead" l WHERE l."id" = NEW."leadId" AND l."deletedAt" IS NULL AND l."status" <> 'REJECTED'
    ) THEN RETURN NEW; END IF;
    deadline := sales_task_alert_due(NEW);
    IF deadline IS NULL THEN RETURN NEW; END IF;
    IF assigned AND COALESCE(NEW."automationKey", '') NOT LIKE 'CALL:%:MEETING' THEN
        INSERT INTO "NotificationLog" ("userId", "leadId", "taskId", "channel", "type", "status", "content", "scheduledFor", "metadata")
        VALUES (NEW."assigneeId", NEW."leadId", NEW."id", 'IN_APP', 'LEAD_TASK_ASSIGNED', 'PENDING', '', event_time,
                jsonb_build_object('params', jsonb_build_object('leadId', NEW."leadId", 'taskId', NEW."id")));
    END IF;
    -- At-time delivery reuses the existing overdue alert; never send both for the same deadline.
    IF core_changed THEN
        INSERT INTO "NotificationLog" ("userId", "leadId", "taskId", "channel", "type", "status", "content", "scheduledFor", "metadata")
        VALUES (NEW."assigneeId", NEW."leadId", NEW."id", 'IN_APP', 'LEAD_TASK_OVERDUE', 'PENDING', '', deadline,
                jsonb_build_object('params', jsonb_build_object('leadId', NEW."leadId", 'taskId', NEW."id")));
    END IF;
    IF NEW."automationKey" IS NULL THEN
        FOREACH reminder_offset IN ARRAY NEW."reminderOffsets" LOOP
            IF reminder_offset NOT IN (15, 30, 60, 120, 1440) THEN CONTINUE; END IF;
            reminder_time := deadline - reminder_offset * INTERVAL '1 minute';
            IF reminder_time <= event_time THEN CONTINUE; END IF;
            IF EXISTS (
                SELECT 1 FROM "NotificationLog" n WHERE n."taskId" = NEW."id" AND n."userId" = NEW."assigneeId"
                  AND n."type" = 'LEAD_TASK_REMINDER' AND n."status" = 'SENT' AND n."scheduledFor" = reminder_time
            ) THEN CONTINUE; END IF;
            INSERT INTO "NotificationLog" ("userId", "leadId", "taskId", "channel", "type", "status", "content", "scheduledFor", "metadata")
            VALUES (NEW."assigneeId", NEW."leadId", NEW."id", 'IN_APP', 'LEAD_TASK_REMINDER', 'PENDING', '', reminder_time,
                jsonb_build_object('params', jsonb_build_object('leadId', NEW."leadId", 'taskId', NEW."id", 'offset', reminder_offset,
                    'dueAt', to_char(deadline, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))));
        END LOOP;
    END IF;
    RETURN NEW;
END;
$$;
DROP TRIGGER sales_task_alerts ON "LeadTask";
CREATE TRIGGER sales_task_alerts
AFTER INSERT OR UPDATE OF "assigneeId", "dueAt", "completedAt", "cancelledAt", "automationKey", "expertCallId", "reminderOffsets" OR DELETE ON "LeadTask"
FOR EACH ROW EXECUTE FUNCTION sales_sync_task_alerts();
-- No task, deadline, historical notification, consultation or callback is rewritten/backfilled.
COMMIT;
