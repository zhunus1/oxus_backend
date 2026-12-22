import { phoneCallPayload } from "../telephony/kcell.payload";
import { BadRequestException, ConflictException } from "@nestjs/common";
import { createHash } from "node:crypto";
import { Prisma } from "generated/prisma/client";
import { visibleDealHistoryPhones, wazzupMessagePayload } from "../../wazzup/wazzup-inbox.service";
import { SALES_COMMENT_CREATED, salesActivityPayload } from "../domain/sales-comment";
import { CONSULTATION_CONFIRMATION_REMINDER } from "../domain/consultation-tasks";
import { PAUSE_RETURN_NOTIFICATION } from "../domain/deal-pause";
import type { SalesTimelineQueryDto } from "../api/dto/sales/sales-timeline.dto";

const taskTypes = ["LEAD_TASK_CREATED", "LEAD_TASK_UPDATED", "LEAD_TASK_DELETED"];
const callbackTypes = ["CALLBACK_SCHEDULED", "CALLBACK_UPDATED"];
const consultationTypes = [
  "EXPERT_CALL_REQUESTED",
  "EXPERT_CALL_UPDATED",
  "EXPERT_CALL_CONFIRMED",
  "EXPERT_CALL_DECLINED",
  "EXPERT_CALL_CANCELLED",
  "EXPERT_FOLLOW_UP",
  "LEAD_CONSULTATION_OUTCOME",
  "LEAD_CONSULTATION_OUTCOME_CORRECTED",
  "CONSULTATION_BRIEF_SAVED",
];
const systemFields: Record<string, string[]> = {
  LEAD_CREATED: ["source"],
  LEAD_ACCEPTED: ["managerId", "salesStage"],
  LEAD_SALES_STAGE_CHANGED: ["from", "to", "reason"],
  LEAD_RESPONSIBLE_CHANGED: ["previousManagerId", "managerId", "transferredTaskCount", "transferredCallbackCount", "transferredConsultationCount"],
  LEAD_DETAILS_UPDATED: ["changes"],
  LEAD_REPEAT_INQUIRY: ["submissionId"],
  LEAD_REJECTED: ["reason", "closeReasonCode"],
  LEAD_PAUSED: ["reason", "salesStage", "returnAt"],
  LEAD_RESUMED: ["taskId"],
  LEAD_CONTACT_RESTRICTED: ["reason", "originLeadId"],
};
const activityTypes = [SALES_COMMENT_CREATED, ...taskTypes, ...callbackTypes, ...consultationTypes, ...Object.keys(systemFields)];
const reminderTypes = [
  "LEAD_TASK_REMINDER",
  "LEAD_TASK_OVERDUE",
  "LEAD_CALLBACK_REMINDER",
  CONSULTATION_CONFIRMATION_REMINDER,
  "LEAD_EXPERT_CALL_REMINDER",
  PAUSE_RETURN_NOTIFICATION,
];

type EventRow = { id: string; source: string; sourceId: string; phase: string; occurredAt: Date; pinnedAt: Date | null; rank: number; sortAt: Date; revision: string };
type Cursor = { leadId: number; actorId: number; rank: number; at: string; id: string; revision: string; scope: string };
const object = (value: unknown): Record<string, any> => (value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, any>) : {});
const pick = (value: unknown, fields: readonly string[]) => Object.fromEntries(fields.filter(key => Object.hasOwn(object(value), key)).map(key => [key, object(value)[key]]));
const numericId = (value: unknown): number | null => (/^\d+$/.test(String(value)) && Number.isSafeInteger(Number(value)) && Number(value) > 0 ? Number(value) : null);
const snapshot = (value: unknown) => pick(value, ["title", "dueAt", "completedAt", "reminderOffsets"]);

function decodeCursor(value: string | undefined, leadId: number, actorId: number): Cursor | null {
  if (value === undefined) return null;
  try {
    if (!value || value.length > 4096 || !/^[\w-]+$/.test(value)) throw new Error();
    const c = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as Cursor;
    if (
      c.leadId !== leadId ||
      c.actorId !== actorId ||
      ![0, 1].includes(c.rank) ||
      typeof c.at !== "string" ||
      new Date(c.at).toISOString() !== c.at ||
      typeof c.id !== "string" ||
      c.id.length > 100 ||
      !/^[a-z]+:[a-zA-Z0-9:-]+$/.test(c.id) ||
      typeof c.revision !== "string" ||
      !/^[a-f0-9]{32}$/.test(c.revision) ||
      typeof c.scope !== "string"
    )
      throw new Error();
    return c;
  } catch {
    throw new BadRequestException("Invalid timeline cursor");
  }
}

/** A bounded UNION of event references, followed by batched page hydration. Nothing is persisted. */
export async function salesTimeline(tx: Prisma.TransactionClient, actorId: number, leadId: number, { expert }: { expert: boolean }, query: SalesTimelineQueryDto) {
  const limit = query.limit ?? 20;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new BadRequestException("limit must be from 1 to 100");
  const cursor = decodeCursor(query.cursor, leadId, actorId);
  const phones = expert ? [] : await visibleDealHistoryPhones(tx, actorId, leadId);
  const scope = createHash("sha256")
    .update(JSON.stringify([expert, ...phones.sort()]))
    .digest("hex");
  if (cursor && cursor.scope !== scope) throw new ConflictException("Timeline access scope changed; reload the timeline");
  const taskAccess = expert ? Prisma.sql`AND t."assigneeId"=${actorId}` : Prisma.empty;
  const callAccess = expert ? Prisma.sql`AND c."expertUserId"=${actorId}` : Prisma.empty;
  const activityAccess = expert
    ? Prisma.sql`
    AND (a.type NOT IN (${Prisma.join(taskTypes)}) OR EXISTS (SELECT 1 FROM "LeadTask" t WHERE t."leadId"=${leadId} AND t.id::text=a.metadata->>'taskId' ${taskAccess}))
    AND (a.type NOT IN (${Prisma.join(consultationTypes)}) OR EXISTS (SELECT 1 FROM "LeadExpertCall" c WHERE c."leadId"=${leadId} AND c.id::text=a.metadata->>'callId' ${callAccess}))`
    : Prisma.empty;
  const activityBranch = Prisma.sql`SELECT 'activity:'||a.id AS id,'activity' AS source,a.id::text AS "sourceId",'' AS phase,a."createdAt" AS "occurredAt",a."pinnedAt"
      FROM "LeadActivity" a WHERE a."leadId"=${leadId} AND a.type IN (${Prisma.join(activityTypes)}) ${activityAccess}`;
  const branches = [
    activityBranch,
    ...["created", "completed", "cancelled"].map(
      phase => Prisma.sql`
      SELECT 'task:'||t.id||${":" + phase},'task',t.id::text,${phase},${phase === "created" ? Prisma.sql`t."createdAt"` : phase === "completed" ? Prisma.sql`t."completedAt"` : Prisma.sql`t."cancelledAt"`},NULL::timestamp
      FROM "LeadTask" t WHERE t."leadId"=${leadId} ${taskAccess}
      AND ${
        phase === "created"
          ? Prisma.sql`NOT EXISTS (SELECT 1 FROM "LeadActivity" a WHERE a."leadId"=t."leadId" AND a.type='LEAD_TASK_CREATED' AND a.metadata->>'taskId'=t.id::text)`
          : phase === "completed"
            ? Prisma.sql`t."completedAt" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "LeadActivity" a WHERE a."leadId"=t."leadId" AND a.type='LEAD_TASK_UPDATED' AND a.metadata->>'taskId'=t.id::text AND a.metadata->'after'->>'completedAt'=to_char(t."completedAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))`
            : Prisma.sql`t."cancelledAt" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "LeadActivity" a WHERE a."leadId"=t."leadId" AND a.type='LEAD_TASK_DELETED' AND a.metadata->>'taskId'=t.id::text)`
      }`,
    ),
    ...["created", "completed", "cancelled"].map(
      phase => Prisma.sql`
      SELECT 'callback:'||b.id||${":" + phase},'callback',b.id::text,${phase},${phase === "created" ? Prisma.sql`b."createdAt"` : phase === "completed" ? Prisma.sql`b."completedAt"` : Prisma.sql`b."cancelledAt"`},NULL::timestamp
      FROM "LeadCallback" b WHERE b."leadId"=${leadId}
      AND ${
        phase === "created"
          ? Prisma.sql`NOT EXISTS (SELECT 1 FROM "LeadActivity" a WHERE a."leadId"=b."leadId" AND a.type='CALLBACK_SCHEDULED' AND a.metadata->>'callbackId'=b.id::text)`
          : phase === "completed"
            ? Prisma.sql`b."completedAt" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "LeadActivity" a WHERE a."leadId"=b."leadId" AND a.type='CALLBACK_UPDATED' AND a.metadata->>'callbackId'=b.id::text AND a.metadata->>'status'='COMPLETED')`
            : Prisma.sql`b."cancelledAt" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "LeadActivity" a WHERE a."leadId"=b."leadId" AND a.type='CALLBACK_UPDATED' AND a.metadata->>'callbackId'=b.id::text AND a.metadata->>'status'='CANCELLED')`
      }`,
    ),
    ...["created", "completed"].map(
      phase => Prisma.sql`
      SELECT 'consultation:'||c.id||${":" + phase},'consultation',c.id::text,${phase},${phase === "created" ? Prisma.sql`c."createdAt"` : Prisma.sql`c."completedAt"`},NULL::timestamp
      FROM "LeadExpertCall" c WHERE c."leadId"=${leadId} ${callAccess}
      AND ${
        phase === "created"
          ? Prisma.sql`NOT EXISTS (SELECT 1 FROM "LeadActivity" a WHERE a."leadId"=c."leadId" AND a.type='EXPERT_CALL_REQUESTED' AND a.metadata->>'callId'=c.id::text)`
          : Prisma.sql`c."completedAt" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "LeadActivity" a WHERE a."leadId"=c."leadId" AND a.type IN ('EXPERT_FOLLOW_UP','LEAD_CONSULTATION_OUTCOME') AND a.metadata->>'callId'=c.id::text)`
      }`,
    ),
    Prisma.sql`SELECT 'notification:'||n.id,'notification',n.id::text,'',n."sentAt",NULL::timestamp FROM "NotificationLog" n
      WHERE n."leadId"=${leadId} AND n."userId"=${actorId} AND n.status='SENT' AND n."sentAt" IS NOT NULL AND n.type IN (${Prisma.join(reminderTypes)})`,
  ];
  if (!expert)
    branches.push(
      Prisma.sql`SELECT 'contact:'||c.id,'contact',c.id::text,'',c."occurredAt",NULL::timestamp FROM "LeadContactAttempt" c WHERE c."leadId"=${leadId} AND NOT EXISTS (SELECT 1 FROM "SalesPhoneCall" k WHERE k."contactAttemptId"=c.id)`,
    );
  if (phones.length)
    branches.push(
      Prisma.sql`SELECT 'wazzup:'||m."messageId",'wazzup',m."messageId"::text,'',m."occurredAt",NULL::timestamp FROM "WazzupInboundMessage" m WHERE m."phoneNumber" IN (${Prisma.join(phones)})`,
    );
  if (!expert)
    branches.push(Prisma.sql`SELECT 'phone:'||k.id,'phone',k.id::text,'',k."startedAt",p."pinnedAt" FROM "SalesPhoneCall" k
    LEFT JOIN "LeadActivity" p ON p."leadId"=${leadId} AND p.type='PHONE_CALL_PIN' AND p.metadata->>'phoneCallId'=k.id::text
    WHERE k."startedAt" IS NOT NULL AND (k."leadId"=${leadId} ${phones.length ? Prisma.sql`OR (k."leadId" IS NULL AND k."phoneNumber" IN (${Prisma.join(phones)}))` : Prisma.empty})`);
  const rows = await tx.$queryRaw<EventRow[]>`
    WITH events AS (${Prisma.join(branches, " UNION ALL ")}),
    ordered AS (SELECT e.*,CASE WHEN "pinnedAt" IS NULL THEN 1 ELSE 0 END AS rank,coalesce("pinnedAt","occurredAt") AS "sortAt" FROM events e),
    pins AS (SELECT md5(coalesce(string_agg(id||':'||"pinnedAt"::text,',' ORDER BY id),'') || coalesce((SELECT string_agg(k.id::text||':'||k."contactAttemptId"::text,',' ORDER BY k.id) FROM "SalesPhoneCall" k WHERE k."leadId"=${leadId} AND k."contactAttemptId" IS NOT NULL),'')) AS revision FROM events WHERE "pinnedAt" IS NOT NULL)
    SELECT page.*,pins.revision FROM pins LEFT JOIN LATERAL (
      SELECT * FROM ordered ${cursor ? Prisma.sql`WHERE rank>${cursor.rank} OR (rank=${cursor.rank} AND ("sortAt",id)<(${new Date(cursor.at)},${cursor.id}))` : Prisma.empty}
      ORDER BY rank,"sortAt" DESC,id DESC LIMIT ${limit + 1}
    ) page ON true`;
  const revision = rows[0].revision;
  if (cursor && cursor.revision !== revision) throw new ConflictException("Timeline ordering or linked records changed; reload the timeline");
  const references = rows.filter(row => row.id);
  const events = references.slice(0, limit);
  const data = await hydrate(tx, leadId, events, expert ? actorId : null);
  const last = events.at(-1);
  const nextCursor =
    references.length > limit && last
      ? Buffer.from(JSON.stringify({ leadId, actorId, rank: last.rank, at: last.sortAt.toISOString(), id: last.id, revision, scope } satisfies Cursor)).toString("base64url")
      : null;
  return { data, meta: { limit, nextCursor, hasMore: nextCursor !== null } };
}

async function hydrate(tx: Prisma.TransactionClient, leadId: number, events: EventRow[], expertId: number | null) {
  const ids = (source: string) => events.filter(e => e.source === source).map(e => e.sourceId);
  const [activities, notices, callPins] = await Promise.all([
    tx.leadActivity.findMany({ where: { leadId, id: { in: ids("activity").map(Number) } } }),
    tx.notificationLog.findMany({ where: { leadId, id: { in: ids("notification").map(Number) } } }),
    ids("phone").length
      ? tx.leadActivity.findMany({
          where: { leadId, type: "PHONE_CALL_PIN", OR: ids("phone").map(id => ({ metadata: { path: ["phoneCallId"], equals: Number(id) } })) },
          select: { id: true, metadata: true },
        })
      : Promise.resolve<{ id: number; metadata: Prisma.JsonValue }[]>([]),
  ]);
  const taskIds = ids("task").map(Number),
    callbackIds = ids("callback").map(Number),
    callIds = ids("consultation").map(Number);
  const needsInterval = new Set(callIds);
  for (const a of activities) {
    const m = object(a.metadata),
      id = numericId(m.taskId);
    if (taskTypes.includes(a.type) && id) taskIds.push(id);
    const cb = numericId(m.callbackId);
    if (callbackTypes.includes(a.type) && cb) callbackIds.push(cb);
    const c = numericId(m.callId);
    if (consultationTypes.includes(a.type) && c) {
      callIds.push(c);
      if (!m.startTime || !m.endTime) needsInterval.add(c);
      const previous = numericId(m.replacesCallId);
      if (previous) callIds.push(previous);
    }
  }
  for (const n of notices) {
    if (n.taskId) taskIds.push(n.taskId);
    const m = object(n.metadata);
    const callbackId = numericId(m.callbackId),
      callId = numericId(m.callId);
    if (callbackId) callbackIds.push(callbackId);
    if (callId) {
      callIds.push(callId);
      if (!m.startTime || !m.endTime) needsInterval.add(callId);
    }
  }
  const [tasks, callbacks, calls, attempts, messages, phoneCalls] = await Promise.all([
    tx.leadTask.findMany({ where: { leadId, id: { in: taskIds }, ...(expertId !== null && { assigneeId: expertId }) } }),
    tx.leadCallback.findMany({ where: { leadId, id: { in: callbackIds } } }),
    tx.leadExpertCall.findMany({
      where: { leadId, id: { in: callIds }, ...(expertId !== null && { expertUserId: expertId }) },
      select: {
        id: true,
        startTime: true,
        endTime: true,
        status: true,
        format: true,
        comment: true,
        outcome: true,
        heldAt: true,
        completedAt: true,
        expertUserId: true,
        salesManagerId: true,
        bookedByManagerId: true,
        scheduleVersion: true,
      },
    }),
    tx.leadContactAttempt.findMany({ where: { leadId, id: { in: ids("contact").map(Number) } } }),
    tx.wazzupInboundMessage.findMany({ where: { messageId: { in: ids("wazzup") } } }),
    tx.salesPhoneCall.findMany({
      where: { id: { in: ids("phone").map(Number) } },
      include: { contactAttempt: { select: { id: true, occurredAt: true, outcome: true, note: true, nextActionAt: true } } },
    }),
  ]);
  const userIds = [
    ...activities.map(a => a.actorUserId),
    ...activities
      .filter(a => ["LEAD_RESPONSIBLE_CHANGED", "LEAD_ACCEPTED"].includes(a.type))
      .flatMap(a => [numericId(object(a.metadata).managerId), numericId(object(a.metadata).previousManagerId)]),
    ...tasks.map(t => t.assigneeId),
    ...callbacks.map(b => b.salesManagerId),
    ...calls.flatMap(c => [c.salesManagerId, c.expertUserId, c.bookedByManagerId]),
    ...attempts.map(c => c.actorUserId),
    ...notices.map(n => n.userId),
  ].filter((id): id is number => id !== null);
  const users = await tx.user.findMany({ where: { id: { in: [...new Set(userIds)] } }, select: { id: true, firstname: true, lastname: true } });
  const user = (id: number | null) => users.find(u => u.id === id) ?? null;
  const actor = (id: number | null) => {
    const u = user(id);
    return u ? { kind: "USER" as const, id: u.id, name: `${u.firstname} ${u.lastname}`.trim() } : null;
  };
  const taskView = (id: number | null) => {
    const t = tasks.find(t => t.id === id);
    return t
      ? {
          id: t.id,
          title: t.title,
          dueAt: t.dueAt,
          completedAt: t.completedAt,
          cancelledAt: t.cancelledAt,
          reminderOffsets: t.reminderOffsets,
          assignee: user(t.assigneeId),
          manual: t.automationKey === null,
        }
      : null;
  };
  const callbackView = (id: number | null) => {
    const b = callbacks.find(b => b.id === id);
    return b
      ? {
          id: b.id,
          scheduledFor: b.scheduledFor,
          status: b.status,
          comment: b.comment,
          reason: b.reason,
          completedAt: b.completedAt,
          cancelledAt: b.cancelledAt,
          salesManager: user(b.salesManagerId),
        }
      : null;
  };
  // A reminder or legacy event can predate a reschedule without carrying its own interval.
  const revised = calls.filter(call => needsInterval.has(call.id) && call.scheduleVersion > 1).map(call => call.id);
  const revisions = revised.length
    ? await tx.leadActivity.findMany({
        where: {
          leadId,
          type: "EXPERT_CALL_UPDATED",
          createdAt: { gte: new Date(Math.min(...events.map(e => +e.occurredAt))) },
          OR: revised.map(callId => ({ metadata: { path: ["callId"], equals: callId } })),
        },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        select: { id: true, createdAt: true, metadata: true },
      })
    : [];
  const callView = (id: number | null, event: EventRow, times?: Record<string, unknown>) => {
    const c = calls.find(c => c.id === id);
    const next =
      times?.startTime && times?.endTime
        ? undefined
        : revisions.find(
            r =>
              numericId(object(r.metadata).callId) === id &&
              (+r.createdAt > +event.occurredAt || (+r.createdAt === +event.occurredAt && (event.source !== "activity" || r.id > Number(event.sourceId)))),
          );
    const prior = next ? object(next.metadata) : undefined;
    return c
      ? {
          id: c.id,
          startTime: times?.startTime ?? (prior ? (prior.previousStartTime ?? null) : c.startTime),
          endTime: times?.endTime ?? (prior ? (prior.previousEndTime ?? null) : c.endTime),
          status: c.status,
          format: c.format,
          comment: c.comment,
          outcome: c.outcome,
          heldAt: c.heldAt,
          completedAt: c.completedAt,
          expert: user(c.expertUserId),
          salesManager: user(c.salesManagerId),
        }
      : null;
  };
  return events.map(e => {
    let type = e.source.toUpperCase(),
      data: Record<string, unknown> = {},
      by: ReturnType<typeof actor> | { kind: "WAZZUP" | "KCELL"; id: string | null; name: string | null } = null,
      entityId: string | number | null = null;
    let activityId: number | null = null;
    if (e.source === "activity") {
      const a = activities.find(a => a.id === Number(e.sourceId))!;
      const m = object(a.metadata);
      activityId = a.id;
      type = a.type;
      by = actor(a.actorUserId);
      if (type === SALES_COMMENT_CREATED) data = object(salesActivityPayload(a).metadata);
      else if (taskTypes.includes(type)) {
        entityId = numericId(m.taskId);
        const before = snapshot(m.before),
          after = snapshot(m.after ?? m);
        if (type === "LEAD_TASK_UPDATED" && after.completedAt && !before.completedAt) type = "LEAD_TASK_COMPLETED";
        else if (type === "LEAD_TASK_UPDATED" && before.completedAt && !after.completedAt) type = "LEAD_TASK_REOPENED";
        else if (type === "LEAD_TASK_DELETED") type = "LEAD_TASK_CANCELLED";
        data = { task: taskView(entityId), before, after };
      } else if (callbackTypes.includes(type)) {
        entityId = numericId(m.callbackId);
        data = { callback: callbackView(entityId), ...pick(m, ["status", "scheduledFor", "reason"]) };
      } else if (consultationTypes.includes(type)) {
        entityId = numericId(m.callId);
        data = {
          consultation: callView(entityId, e, m),
          ...pick(m, ["startTime", "endTime", "previousStartTime", "previousEndTime", "replacesCallId", "reason", "comment", "revision", "outcome", "nextActionAt", "heldAt"]),
        };
        // Older replacement bookings link to the closed call without copying its interval.
        if (m.replacesCallId && !m.previousStartTime) {
          const previous = calls.find(c => c.id === numericId(m.replacesCallId) && c.status === "COMPLETED");
          if (previous) Object.assign(data, { previousStartTime: previous.startTime, previousEndTime: previous.endTime });
        }
        for (const key of ["from", "to"]) if (m[key]) data[key] = pick(m[key], ["outcome", "status", "responseComment", "completedAt", "heldAt", "meetingStatus", "salesStage"]);
      } else {
        data = pick(m, systemFields[type] ?? []);
        if (type === "LEAD_SALES_STAGE_CHANGED" && m.to === "CONSULTATION_SCHEDULED") Object.assign(data, pick(m.evidence, ["callId", "consultationDate"]));
        if (type === "LEAD_ACCEPTED" && !numericId(data.managerId) && a.actorUserId !== null) data.managerId = a.actorUserId;
        if (type === "LEAD_RESPONSIBLE_CHANGED" || type === "LEAD_ACCEPTED") {
          if (numericId(data.managerId)) data.manager = user(numericId(data.managerId));
          if (numericId(m.previousManagerId)) data.previousManager = user(numericId(m.previousManagerId));
        }
        if (type === "LEAD_DETAILS_UPDATED") {
          const fields = [
            "dealName",
            "firstName",
            "lastName",
            "phone",
            "email",
            "role",
            "studyAbroadPlan",
            "source",
            "originalSourceText",
            "sourceDetails",
            "utmTags",
            "displayName",
            "studentName",
            "city",
            "grade",
            "targetCountryIds",
            "consultationDate",
            "branchCode",
            "inquiryType",
            "contactChannel",
            "schoolName",
            "admissionYear",
            "decisionParticipants",
            "familyInterestConfirmed",
            "inquiryRequest",
            "qualification",
          ];
          data.changes = Object.fromEntries(Object.entries(pick(m.changes, fields)).map(([key, value]) => [key, pick(value, ["from", "to"])]));
        }
      }
    } else if (e.source === "task") {
      entityId = Number(e.sourceId);
      type = e.phase === "created" ? "LEAD_TASK_CREATED" : e.phase === "completed" ? "LEAD_TASK_COMPLETED" : "LEAD_TASK_CANCELLED";
      data = { task: taskView(entityId) };
    } else if (e.source === "callback") {
      entityId = Number(e.sourceId);
      type = e.phase === "created" ? "CALLBACK_SCHEDULED" : e.phase === "completed" ? "CALLBACK_COMPLETED" : "CALLBACK_CANCELLED";
      data = { callback: callbackView(entityId) };
    } else if (e.source === "consultation") {
      entityId = Number(e.sourceId);
      type = e.phase === "created" ? "EXPERT_CALL_REQUESTED" : "CONSULTATION_OUTCOME";
      data = { consultation: callView(entityId, e) };
      if (e.phase === "created") by = actor(calls.find(c => c.id === entityId)?.bookedByManagerId ?? null);
    } else if (e.source === "contact") {
      const c = attempts.find(c => c.id === Number(e.sourceId))!;
      entityId = c.id;
      type = "CONTACT_ATTEMPT";
      by = actor(c.actorUserId);
      data = pick(c, ["channel", "direction", "outcome", "note", "nextActionAt"]);
    } else if (e.source === "wazzup") {
      const m = wazzupMessagePayload(messages.find(m => m.messageId === e.sourceId)!);
      entityId = m.messageId;
      type = "WAZZUP_MESSAGE";
      data = m;
      by = { kind: "WAZZUP", id: m.senderId, name: m.senderName };
    } else if (e.source === "phone") {
      const call = phoneCalls.find(c => c.id === Number(e.sourceId))!;
      entityId = call.id;
      type = "PHONE_CALL";
      activityId = callPins.find(pin => object(pin.metadata).phoneCallId === call.id)?.id ?? null;
      data = { ...phoneCallPayload(call, leadId), contactAttempt: call.contactAttempt };
      by = { kind: "KCELL", id: call.pbxUser, name: call.employeeName };
    } else if (e.source === "notification") {
      const n = notices.find(n => n.id === Number(e.sourceId))!,
        m = object(n.metadata),
        params = object(m.params);
      entityId = n.id;
      type = "REMINDER_SENT";
      data = {
        type: n.type,
        channel: n.channel,
        scheduledFor: n.scheduledFor,
        sentAt: n.sentAt,
        recipient: user(n.userId),
        taskId: n.taskId,
        ...(n.taskId ? { task: taskView(n.taskId) } : {}),
        ...(numericId(m.callbackId) ? { callback: callbackView(numericId(m.callbackId)) } : {}),
        ...(numericId(m.callId) ? { consultation: callView(numericId(m.callId), e, m) } : {}),
        ...pick(m, ["callbackId", "callId"]),
        ...pick(params, ["offset", "dueAt"]),
      };
    }
    return { id: e.id, type, occurredAt: e.occurredAt, actor: by, activityId, entityId, pinnedAt: e.pinnedAt, data };
  });
}
