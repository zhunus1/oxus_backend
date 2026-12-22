import type { ApiResponseSchemaHost } from "@nestjs/swagger";
import { getSchemaPath } from "@nestjs/swagger";
import { WazzupMessageDto } from "src/modules/wazzup/wazzup-message.dto";

type Schema = ApiResponseSchemaHost["schema"];
const str: Schema = { type: "string" },
  integer: Schema = { type: "integer" },
  date: Schema = { type: "string", format: "date-time" };
const nullable = (s: Schema): Schema => ({ ...s, nullable: true });
const object = (properties: Record<string, Schema>, required = Object.keys(properties)): Schema => ({
  type: "object",
  properties,
  ...(required.length ? { required } : {}),
  additionalProperties: false,
});
const user = object({ id: integer, firstname: str, lastname: str });
const task = object({
  id: integer,
  title: str,
  dueAt: date,
  completedAt: nullable(date),
  cancelledAt: nullable(date),
  assignee: nullable(user),
  reminderOffsets: { type: "array", items: integer },
  manual: { type: "boolean" },
});
const taskSnapshot = object({ title: str, dueAt: date, completedAt: nullable(date), reminderOffsets: { type: "array", items: integer } }, []);
const callback = object({
  id: integer,
  scheduledFor: date,
  status: { type: "string", enum: ["SCHEDULED", "COMPLETED", "CANCELLED"] },
  comment: nullable(str),
  reason: nullable(str),
  completedAt: nullable(date),
  cancelledAt: nullable(date),
  salesManager: nullable(user),
});
const consultation = object({
  id: integer,
  startTime: nullable(date),
  endTime: nullable(date),
  status: str,
  format: str,
  comment: nullable(str),
  outcome: nullable(str),
  heldAt: nullable(date),
  completedAt: nullable(date),
  expert: nullable(user),
  salesManager: nullable(user),
});
const actor: Schema = {
  nullable: true,
  oneOf: [
    object({ kind: { type: "string", enum: ["USER"] }, id: integer, name: str }),
    object({ kind: { type: "string", enum: ["WAZZUP", "KCELL"] }, id: nullable(str), name: nullable(str) }),
  ],
};
const event = (types: string[], data: Schema): Schema =>
  object({
    id: { type: "string", description: "Stable namespaced event ID, e.g. activity:123, task:45:completed, wazzup:<UUID>" },
    type: { type: "string", enum: types },
    occurredAt: date,
    actor,
    activityId: nullable(integer),
    entityId: { oneOf: [nullable(integer), str] },
    pinnedAt: { ...nullable(date), description: "Supported only for existing LeadActivity entries. Use activityId with the existing pin endpoint." },
    data,
  });
const phoneCall: Schema = object({
  id: integer,
  providerCallId: str,
  direction: { type: "string", enum: ["INBOUND", "OUTBOUND"] },
  phoneNumber: str,
  startedAt: nullable(date),
  lastEvent: nullable(str),
  result: nullable(str),
  durationSeconds: nullable(integer),
  totalDurationSeconds: nullable(integer),
  waitSeconds: nullable(integer),
  employee: object({ userId: nullable(integer), pbxUser: nullable(str), extension: nullable(str), name: nullable(str) }),
  recording: object({ available: { type: "boolean" }, playbackUrl: nullable(str), downloadUrl: nullable(str) }),
  contactAttempt: { nullable: true, type: "object", properties: { id: integer, occurredAt: date, outcome: str, note: nullable(str), nextActionAt: nullable(date) } },
});
const variants: Schema[] = [
  event(["PHONE_CALL"], phoneCall),
  event(
    ["LEAD_COMMENT_CREATED"],
    object({
      text: nullable(str),
      attachments: { type: "array", items: object({ id: { type: "string", format: "uuid" }, originalName: str, sizeBytes: integer, mimeType: str, downloadUrl: str }) },
    }),
  ),
  event(
    ["LEAD_TASK_CREATED", "LEAD_TASK_UPDATED", "LEAD_TASK_COMPLETED", "LEAD_TASK_REOPENED", "LEAD_TASK_CANCELLED"],
    object({ task: nullable(task), before: taskSnapshot, after: taskSnapshot }, ["task"]),
  ),
  event(
    ["CALLBACK_SCHEDULED", "CALLBACK_UPDATED", "CALLBACK_COMPLETED", "CALLBACK_CANCELLED"],
    object({ callback: nullable(callback), status: str, scheduledFor: date, reason: nullable(str) }, ["callback"]),
  ),
  event(
    [
      "EXPERT_CALL_REQUESTED",
      "EXPERT_CALL_UPDATED",
      "EXPERT_CALL_CONFIRMED",
      "EXPERT_CALL_DECLINED",
      "EXPERT_CALL_CANCELLED",
      "EXPERT_FOLLOW_UP",
      "LEAD_CONSULTATION_OUTCOME",
      "LEAD_CONSULTATION_OUTCOME_CORRECTED",
      "CONSULTATION_BRIEF_SAVED",
      "CONSULTATION_OUTCOME",
    ],
    object(
      {
        consultation: nullable(consultation),
        startTime: date,
        endTime: date,
        previousStartTime: date,
        previousEndTime: date,
        replacesCallId: nullable(integer),
        reason: str,
        comment: nullable(str),
        revision: integer,
        outcome: str,
        nextActionAt: nullable(date),
        heldAt: nullable(date),
        from: { type: "object", additionalProperties: true },
        to: { type: "object", additionalProperties: true },
      },
      ["consultation"],
    ),
  ),
  event(
    ["CONTACT_ATTEMPT"],
    object({ channel: nullable(str), direction: { type: "string", enum: ["INBOUND", "OUTBOUND"] }, outcome: str, note: nullable(str), nextActionAt: nullable(date) }),
  ),
  event(["WAZZUP_MESSAGE"], { $ref: getSchemaPath(WazzupMessageDto) }),
  event(
    ["REMINDER_SENT"],
    object(
      {
        type: str,
        channel: str,
        scheduledFor: date,
        sentAt: date,
        recipient: nullable(user),
        taskId: nullable(integer),
        task: nullable(task),
        callback: nullable(callback),
        consultation: nullable(consultation),
        callbackId: integer,
        callId: integer,
        offset: integer,
        dueAt: date,
      },
      ["type", "channel", "scheduledFor", "sentAt", "recipient", "taskId"],
    ),
  ),
  ...Object.entries({
    LEAD_CREATED: object({ source: str }, []),
    LEAD_ACCEPTED: object({ managerId: integer, manager: nullable(user), salesStage: str }, []),
    LEAD_SALES_STAGE_CHANGED: object({ from: nullable(str), to: str, reason: nullable(str), callId: integer, consultationDate: date }, []),
    LEAD_RESPONSIBLE_CHANGED: object(
      {
        previousManagerId: integer,
        managerId: integer,
        previousManager: nullable(user),
        manager: nullable(user),
        transferredTaskCount: integer,
        transferredCallbackCount: integer,
        transferredConsultationCount: integer,
      },
      [],
    ),
    LEAD_DETAILS_UPDATED: object({ changes: { type: "object", description: "Only deal form fields, with historical from/to values", additionalProperties: true } }, []),
    LEAD_REPEAT_INQUIRY: object({ submissionId: integer }, []),
    LEAD_REJECTED: object({ reason: str, closeReasonCode: str }, []),
    LEAD_PAUSED: object({ reason: str, salesStage: nullable(str), returnAt: date }, []),
    LEAD_RESUMED: object({ taskId: integer }, []),
    LEAD_CONTACT_RESTRICTED: object({ reason: str, originLeadId: integer }, []),
  }).map(([type, data]) => event([type], data)),
];
export const salesTimelineResponse: Schema = object({
  data: { type: "array", items: { oneOf: variants } },
  meta: object({ limit: integer, nextCursor: nullable(str), hasMore: { type: "boolean" } }),
});
