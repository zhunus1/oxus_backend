/** Controlled actual events, real HTTP/RBAC and an owned PostgreSQL database; no external messages. */
import "reflect-metadata";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { before, after, test } from "node:test";
import { ValidationPipe, type INestApplication } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { JwtService } from "@nestjs/jwt";
import { Test } from "@nestjs/testing";
import { Client } from "pg";
import request from "supertest";
import type { PrismaService as Database } from "../src/database/prisma.service";
import { localTestDatabaseUrl } from "./runner-utils.mjs";
localTestDatabaseUrl(process.env.DATABASE_URL);
const built = createRequire(resolve("package.json"));
const load = (path: string, name: string) => built(`./dist/src/${path}.js`)[name];
const PrismaService = load("database/prisma.service", "PrismaService");
const SalesLeadRepository = load("modules/lead/repository/sales-lead.repository", "SalesLeadRepository");
const SalesLeadService = load("modules/lead/service/sales-lead.service", "SalesLeadService");
const SalesLeadController = load("modules/lead/api/sales-lead.controller", "SalesLeadController");
const LeadExpertCallService = load("modules/lead/service/lead-expert-call.service", "LeadExpertCallService");
const SalesCommentController = load("modules/lead/api/sales-comment.controller", "SalesCommentController");
const SalesCommentService = load("modules/lead/service/sales-comment.service", "SalesCommentService");
const JwtAuthGuard = load("modules/admin/auth/rbac/auth.guard", "JwtAuthGuard");
const RolesGuard = load("modules/admin/auth/rbac/roles.guard", "RolesGuard");
const db: Database = new PrismaService();
let revisionReads = 0;
const repo = new SalesLeadRepository(
  db.$extends({
    query: {
      leadActivity: {
        async findMany({ args, query }) {
          if (args.where?.type === "EXPERT_CALL_UPDATED") revisionReads++;
          return query(args);
        },
      },
    },
  }),
);
const secret = randomUUID(),
  jwt = new JwtService(),
  oldSecret = process.env.JWT_SECRET;
const realtime = { emitLeadUpdated() {}, emitExpertLeadUpdated() {} };
let app: INestApplication, manager: number, other: number, director: number, company: number, expert: number, outsider: number;
const at = new Date("2026-01-01T10:00:00.000Z");
const http = (actor: number, method: "get" | "post" | "patch", path: string) =>
  request(app.getHttpServer())
    [method](`/api/v1${path}`)
    .set("Authorization", `Bearer ${jwt.sign({ sub: actor }, { secret })}`);
const feed = (leadId: number, actor = manager, query: object = {}) => http(actor, "get", `/sales/leads/${leadId}/activities`).query(query);
const lead = (phoneNumber = "+77008400001", owner = manager) =>
  db.lead.create({ data: { phoneNumber, assignedSalesManagerId: owner, assignedExpertUserId: expert, acceptedAt: at } });
const activity = (leadId: number, type: string, metadata: any = {}, createdAt = at) =>
  db.leadActivity.create({ data: { leadId, actorUserId: manager, type, metadata, createdAt } });
const message = (phoneNumber: string, direction: "INBOUND" | "OUTBOUND", occurredAt = at) =>
  db.wazzupInboundMessage.create({
    data: {
      messageId: randomUUID(),
      channelId: randomUUID(),
      phoneNumber,
      type: "text",
      text: `Private ${direction}`,
      direction,
      occurredAt,
      senderId: direction === "OUTBOUND" ? "oxus-original-7" : null,
      senderName: direction === "OUTBOUND" ? "Actual sender" : "Parent",
    },
  });
const task = (leadId: number, assigneeId = manager) =>
  db.leadTask.create({ data: { leadId, title: "Call client", dueAt: new Date("2027-01-01T10:00:00.000Z"), reminderOffsets: [0, 15], assigneeId, createdAt: at } });
before(async () => {
  process.env.JWT_SECRET = secret;
  await db.$connect();
  await db.role.upsert({ where: { code: "EXPERT" }, create: { code: "EXPERT", name: "Expert" }, update: {} });
  await db.role.update({ where: { code: "EXPERT" }, data: { permissions: { connect: { code: "EXPERT_LEAD_CALLS_RESPOND" } } } });
  const user = async (code: string) =>
    (await db.user.create({ data: { firstname: "Timeline", lastname: "Fixture", email: `${randomUUID()}@example.test`, password: "unused", role: { connect: { code } } } })).id;
  [manager, other, director, company, expert, outsider] = await Promise.all([
    user("SALES_MANAGER"),
    user("SALES_MANAGER"),
    user("SALES_DIRECTOR"),
    user("COMPANY_DIRECTOR"),
    user("EXPERT"),
    user("EXPERT"),
  ]);
  const mod = await Test.createTestingModule({
    controllers: [SalesLeadController, SalesCommentController],
    providers: [
      { provide: SalesLeadService, useValue: new SalesLeadService(repo, {}, realtime, { schedule: async () => {} }) },
      { provide: LeadExpertCallService, useValue: {} },
      { provide: SalesCommentService, useValue: new SalesCommentService(db, repo, {}, realtime) },
    ],
  })
    .overrideGuard(JwtAuthGuard)
    .useValue(new JwtAuthGuard(new Reflector(), jwt, db))
    .overrideGuard(RolesGuard)
    .useValue(new RolesGuard(new Reflector()))
    .compile();
  app = mod.createNestApplication();
  app.setGlobalPrefix("api/v1");
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
  await app.listen(0, "127.0.0.1");
});
after(async () => {
  await app?.close();
  await db.$disconnect();
  if (oldSecret === undefined) delete process.env.JWT_SECRET;
  else process.env.JWT_SECRET = oldSecret;
});

test("mixed timeline projects comments/files, both Wazzup directions and system events without technical/private data or writes", async () => {
  const row = await lead();
  const file = { id: randomUUID(), originalName: "brief.pdf", sizeBytes: 12, mimeType: "application/pdf", fileKey: "private-secret/storage-key" };
  const comment = await activity(row.id, "LEAD_COMMENT_CREATED", { text: "Immutable text", attachments: [file], requestHash: "private-request-hash" });
  await activity(row.id, "LEAD_SALES_STAGE_CHANGED", { from: "UNPROCESSED", to: "ASSIGNED", requestId: randomUUID(), providerToken: "private-provider-token" });
  await activity(row.id, "LEAD_CREATED", { source: "whatsapp", token: "private-provider-token" });
  await activity(row.id, "QUEUE_RECOVERY_FAILED", { secret: "private-retry-data" });
  const incoming = await message(row.phoneNumber!, "INBOUND"),
    outgoing = await message(row.phoneNumber!, "OUTBOUND");
  const before = await db.leadActivity.findMany({ where: { leadId: row.id } });
  const result = (await feed(row.id).expect(200)).body;
  assert(Array.isArray(result.data));
  assert.equal(result.data.length, 5);
  assert.equal(new Set(result.data.map((x: any) => x.id)).size, 5);
  const c = result.data.find((x: any) => x.type === "LEAD_COMMENT_CREATED");
  assert.equal(c.id, `activity:${comment.id}`);
  assert.equal(c.activityId, comment.id);
  assert.equal(c.actor.id, manager);
  assert.equal(c.data.text, "Immutable text");
  assert.equal(c.data.attachments[0].downloadUrl, `/api/v1/sales/leads/${row.id}/comments/${comment.id}/attachments/${file.id}/download`);
  for (const forbidden of ["private-secret", "private-request-hash", "private-provider-token", "private-retry-data", "fileKey", "requestHash"])
    assert(!JSON.stringify(result).includes(forbidden));
  const messages = result.data.filter((x: any) => x.type === "WAZZUP_MESSAGE");
  assert.equal(messages.length, 2);
  assert.deepEqual(new Set(messages.map((x: any) => x.entityId)), new Set([incoming.messageId, outgoing.messageId]));
  assert.equal(messages.find((x: any) => x.data.direction === "OUTBOUND").data.senderId, "oxus-original-7");
  assert.equal(messages[0].occurredAt, at.toISOString());
  assert.deepEqual(await db.leadActivity.findMany({ where: { leadId: row.id } }), before);
});

test("task creation, editing and completion remain distinct events without duplicate model fallbacks and provide repeat/edit inputs", async () => {
  const row = await lead("+77008400002");
  const first = await repo.createTask(
    row.id,
    manager,
    { title: "Original", dueAt: new Date("2027-01-01T10:00:00.000Z"), reminderOffsets: [0, 15], requestId: randomUUID() },
    "INTERNAL",
  );
  await repo.updateTask(row.id, manager, first.id, { title: "Changed", reminderOffsets: [0, 30] });
  await repo.updateTask(row.id, manager, first.id, { completed: true });
  const result = (await feed(row.id).expect(200)).body.data;
  const events = result.filter((x: any) => x.entityId === first.id && x.type.startsWith("LEAD_TASK_"));
  assert.equal(events.length, 3);
  assert.deepEqual(new Set(events.map((x: any) => x.type)), new Set(["LEAD_TASK_CREATED", "LEAD_TASK_UPDATED", "LEAD_TASK_COMPLETED"]));
  for (const e of events) {
    assert.equal(e.data.task.title, "Changed");
    assert.deepEqual(e.data.task.reminderOffsets, [0, 30]);
    assert.equal(e.data.task.assignee.id, manager);
    assert(e.data.task.completedAt);
  }
  assert.equal(events.find((e: any) => e.type === "LEAD_TASK_CREATED").data.after.title, "Original");
});

test("legacy and automatic tasks with no activity retain actual creation and completion without invented actors", async () => {
  const row = await lead("+77008400003"),
    t = await task(row.id);
  await db.leadTask.update({ where: { id: t.id }, data: { completedAt: new Date(+at + 60000) } });
  const result = (await feed(row.id).expect(200)).body.data;
  assert.equal(result.length, 2);
  assert.deepEqual(new Set(result.map((e: any) => e.id)), new Set([`task:${t.id}:created`, `task:${t.id}:completed`]));
  assert(result.every((e: any) => e.actor === null && e.activityId === null && e.pinnedAt === null));
});

test("only sent reminders are factual events; delivery internals and another user's notifications stay private", async () => {
  const row = await lead("+77008400004"),
    t = await task(row.id);
  for (const status of ["PENDING", "FAILED", "CANCELLED", "SENDING", "SENT"]) {
    await db.notificationLog.create({
      data: {
        leadId: row.id,
        taskId: t.id,
        userId: manager,
        channel: "IN_APP",
        type: "LEAD_TASK_REMINDER",
        status,
        content: "private-notification-content",
        scheduledFor: at,
        sentAt: status === "SENT" ? new Date(+at + 1000) : null,
        metadata: { params: { offset: 15, dueAt: t.dueAt.toISOString() }, deliverySecret: "private-provider-token" },
      },
    });
  }
  await db.notificationLog.create({
    data: { leadId: row.id, userId: other, channel: "IN_APP", type: "LEAD_TASK_REMINDER", status: "SENT", content: "Other user private", scheduledFor: at, sentAt: at },
  });
  const result = (await feed(row.id).expect(200)).body;
  const sent = result.data.filter((e: any) => e.type === "REMINDER_SENT");
  assert.equal(sent.length, 1);
  assert.equal(sent[0].occurredAt, new Date(+at + 1000).toISOString());
  assert.equal(sent[0].data.offset, 15);
  assert.equal(sent[0].data.task.title, t.title);
  assert(!JSON.stringify(result).includes("private-notification-content"));
  assert(!JSON.stringify(result).includes("deliverySecret"));
});

test("scheduled callbacks and consultations are not completed calls, while actual contact attempts include both contacted and no-answer", async () => {
  const row = await lead("+77008400005");
  const callback = await repo.createCallback(row.id, manager, new Date("2027-01-01T10:00:00.000Z"), "Callback note");
  const call = await db.leadExpertCall.create({
    data: {
      leadId: row.id,
      salesManagerId: manager,
      expertUserId: expert,
      startTime: new Date("2027-01-02T10:00:00.000Z"),
      endTime: new Date("2027-01-02T11:00:00.000Z"),
      createdAt: at,
      status: "CONFIRMED",
      questionnaire: { private: "not-a-timeline-field" },
    },
  });
  const original = { startTime: call.startTime.toISOString(), endTime: call.endTime.toISOString() };
  const moved = { startTime: "2027-01-03T10:00:00.000Z", endTime: "2027-01-03T11:00:00.000Z" };
  await activity(row.id, "EXPERT_CALL_REQUESTED", { callId: call.id, expertUserId: expert, ...original });
  const brief = await activity(row.id, "CONSULTATION_BRIEF_SAVED", { callId: call.id });
  const rescheduled = await activity(row.id, "EXPERT_CALL_UPDATED", { callId: call.id, previousStartTime: original.startTime, previousEndTime: original.endTime, ...moved });
  await db.leadExpertCall.update({ where: { id: call.id }, data: { scheduleVersion: 3, startTime: new Date("2027-02-01T10:00:00Z"), endTime: new Date("2027-02-01T11:00:00Z") } });
  for (const outcome of ["CONTACTED", "NO_ANSWER"] as const)
    await db.leadContactAttempt.create({
      data: { leadId: row.id, actorUserId: manager, requestId: randomUUID(), occurredAt: at, channel: "PHONE", outcome, note: "Recorded call" },
    });
  const result = (await feed(row.id).expect(200)).body.data;
  assert.equal(result.filter((e: any) => e.type === "CALLBACK_SCHEDULED").length, 1);
  assert.equal(result.find((e: any) => e.type === "CALLBACK_SCHEDULED").entityId, callback.callback.id);
  assert.equal(result.filter((e: any) => e.type === "EXPERT_CALL_REQUESTED").length, 1);
  const booked = result.find((e: any) => e.type === "EXPERT_CALL_REQUESTED");
  assert.equal(booked.data.consultation.status, "CONFIRMED");
  assert.equal(booked.data.consultation.startTime, original.startTime);
  assert.equal(booked.data.startTime, original.startTime);
  assert.equal(result.find((e: any) => e.activityId === brief.id).data.consultation.startTime, original.startTime);
  await http(manager, "patch", `/sales/leads/${row.id}/activities/${rescheduled.id}/pin`).send({ pinned: true }).expect(200);
  const readsBefore = revisionReads;
  const one = (await feed(row.id, manager, { limit: 1 }).expect(200)).body.data;
  assert.equal(one[0].activityId, rescheduled.id);
  assert.equal(one[0].data.consultation.startTime, moved.startTime);
  assert.equal(revisionReads, readsBefore);
  const movedEvent = result.find((e: any) => e.activityId === rescheduled.id);
  assert.deepEqual([movedEvent.data.previousStartTime, movedEvent.data.startTime, movedEvent.data.consultation.endTime], [original.startTime, moved.startTime, moved.endTime]);
  assert.deepEqual(new Set(result.filter((e: any) => e.type === "CONTACT_ATTEMPT").map((e: any) => e.data.outcome)), new Set(["CONTACTED", "NO_ANSWER"]));
  assert(!JSON.stringify(result).includes("not-a-timeline-field"));
});

test("shared pins are first, independently unpinned, paginated once and invalidate a cursor after the pin order changes", async () => {
  const row = await lead("+77008400006");
  const a = await activity(row.id, "LEAD_COMMENT_CREATED", { text: "First", attachments: [] });
  const b = await activity(row.id, "LEAD_COMMENT_CREATED", { text: "Second", attachments: [] }, new Date(+at + 1000));
  await activity(row.id, "LEAD_CREATED");
  const pin = (id: number, pinned: boolean) => http(manager, "patch", `/sales/leads/${row.id}/activities/${id}/pin`).send({ pinned });
  await pin(a.id, true).expect(200);
  await pin(b.id, true).expect(200);
  const first = (await feed(row.id, manager, { limit: 1 }).expect(200)).body;
  assert(first.data[0].pinnedAt);
  assert(first.meta.nextCursor);
  const second = (await feed(row.id, manager, { limit: 1, cursor: first.meta.nextCursor }).expect(200)).body;
  assert(second.data[0].pinnedAt);
  assert.notEqual(first.data[0].id, second.data[0].id);
  await pin(a.id, false).expect(200);
  await feed(row.id, manager, { limit: 1, cursor: second.meta.nextCursor }).expect(409);
  const fresh = (await feed(row.id).expect(200)).body.data;
  assert.equal(fresh[0].activityId, b.id);
  assert.equal(fresh.filter((e: any) => e.pinnedAt).length, 1);
  assert.equal(fresh.length, 3);
});

test("keyset pages do not repeat equal-date events after a newer event and a delayed Wazzup message arrive", async () => {
  const row = await lead("+77008400007");
  for (let i = 0; i < 6; i++) await activity(row.id, "LEAD_CREATED", {}, new Date(+at + i * 1000));
  await message(row.phoneNumber!, "INBOUND", new Date(+at + 3000));
  const first = (await feed(row.id, manager, { limit: 3 }).expect(200)).body;
  await activity(row.id, "LEAD_CREATED", {}, new Date(+at + 20000));
  const delayed = await message(row.phoneNumber!, "OUTBOUND", new Date(+at + 1500));
  const ids = first.data.map((e: any) => e.id);
  let cursor = first.meta.nextCursor;
  while (cursor) {
    const page = (await feed(row.id, manager, { limit: 2, cursor }).expect(200)).body;
    ids.push(...page.data.map((e: any) => e.id));
    cursor = page.meta.nextCursor;
    assert(ids.length < 20);
  }
  assert.equal(new Set(ids).size, ids.length);
  assert.equal(ids.length, 8);
  assert(ids.includes(`wazzup:${delayed.messageId}`));
  assert.equal((await feed(row.id).expect(200)).body.data.length, 9);
  await feed(row.id, manager, { cursor: "not-a-cursor" }).expect(400);
  await feed(row.id, manager, { limit: 101 }).expect(400);
});

test("current ownership, permissions and per-type restrictions apply to managers, directors, experts and the pool", async () => {
  const row = await lead("+77008400008");
  const c = await activity(row.id, "LEAD_COMMENT_CREATED", { text: "Shared", attachments: [] });
  await message(row.phoneNumber!, "OUTBOUND");
  await task(row.id);
  await task(row.id, expert);
  await activity(row.id, "LEAD_ACCEPTED", { managerId: manager, salesStage: "ASSIGNED" });
  await activity(row.id, "LEAD_SALES_STAGE_CHANGED", { from: "UNPROCESSED", to: "ASSIGNED" });
  await db.notificationLog.create({
    data: { leadId: row.id, userId: other, channel: "IN_APP", type: "LEAD_TASK_REMINDER", status: "SENT", content: "private", scheduledFor: at, sentAt: at },
  });
  await feed(row.id, other).expect(404);
  const priorCursor = (await feed(row.id, manager, { limit: 1 }).expect(200)).body.meta.nextCursor;
  await feed(row.id, outsider).expect(404);
  await request(app.getHttpServer()).get(`/api/v1/sales/leads/${row.id}/activities`).expect(401);
  for (const actor of [director, company]) assert((await feed(row.id, actor).expect(200)).body.data.some((e: any) => e.type === "WAZZUP_MESSAGE"));
  const expertFeed = (await feed(row.id, expert).expect(200)).body.data;
  assert(expertFeed.some((e: any) => e.activityId === c.id));
  assert(!expertFeed.some((e: any) => e.type === "WAZZUP_MESSAGE"));
  assert(expertFeed.filter((e: any) => e.type.startsWith("LEAD_TASK_")).every((e: any) => e.data.task.assignee.id === expert));
  const pool = await db.lead.create({ data: { salesStage: "UNPROCESSED" } });
  await feed(pool.id).expect(404);
  const sibling = await lead(row.phoneNumber!, other);
  assert(!(await feed(row.id).expect(200)).body.data.some((e: any) => e.type === "WAZZUP_MESSAGE"));
  assert((await feed(row.id, director).expect(200)).body.data.some((e: any) => e.type === "WAZZUP_MESSAGE"));
  await db.lead.update({ where: { id: row.id }, data: { assignedSalesManagerId: other } });
  await feed(row.id, manager, { cursor: priorCursor }).expect(404);
  await feed(row.id).expect(404);
  assert((await feed(row.id, other).expect(200)).body.data.some((e: any) => e.type === "WAZZUP_MESSAGE"));
  await db.permission.update({ where: { code: "SALES_LEADS_READ_UNASSIGNED" }, data: { deletedAt: new Date() } });
  try {
    await feed(sibling.id, other).expect(403);
  } finally {
    await db.permission.update({ where: { code: "SALES_LEADS_READ_UNASSIGNED" }, data: { deletedAt: null } });
  }
});

test("contact editing preserves old message numbers and stops returning them as the new contact's history", async () => {
  const row = await lead("+77008400009");
  const old = await message(row.phoneNumber!, "INBOUND");
  await repo.updateDetails(row.id, manager, { phone: "+77008400010" });
  const recent = await message("+77008400010", "OUTBOUND");
  const result = (await feed(row.id).expect(200)).body.data.filter((e: any) => e.type === "WAZZUP_MESSAGE");
  assert.deepEqual(
    result.map((e: any) => e.entityId),
    [recent.messageId],
  );
  assert.equal((await db.wazzupInboundMessage.findUniqueOrThrow({ where: { messageId: old.messageId } })).phoneNumber, "+77008400009");
});

test("callback creation returns the same computed deal name as the card", async () => {
  const row = await lead("+77008400011");
  const response = (
    await http(manager, "post", `/sales/leads/${row.id}/callbacks`).send({ requestId: randomUUID(), scheduledFor: "2027-01-01T10:00:00.000Z", comment: "Follow up" }).expect(201)
  ).body;
  assert.equal(response.lead.dealName, `Сделка #${row.id}`);
  const card = (await http(manager, "get", `/sales/leads/${row.id}`).expect(200)).body;
  assert.equal(response.lead.title, card.title);
});

test("a larger history keeps SQL query count bounded instead of one query per record", async () => {
  const row = await lead("+77008400012");
  // Preserve the prototype method: it is invoked with the original Client as this below.
  // eslint-disable-next-line @typescript-eslint/unbound-method
  const original = Client.prototype.query;
  let queries = 0;
  const measure = async (limit: number) => {
    queries = 0;
    Client.prototype.query = function (...args: any[]) {
      queries++;
      return original.apply(this, args as any);
    } as typeof original;
    try {
      const start = performance.now();
      const result = (await feed(row.id, manager, { limit }).expect(200)).body;
      return { queries, ms: performance.now() - start, count: result.data.length };
    } finally {
      Client.prototype.query = original;
    }
  };
  await db.leadActivity.createMany({ data: Array.from({ length: 1000 }, (_, i) => ({ leadId: row.id, type: "LEAD_CREATED", createdAt: new Date(+at + i) })) });
  const small = await measure(5),
    large = await measure(100);
  assert.equal(large.count, 100);
  assert(large.queries <= small.queries + 3);
  assert(large.queries <= 30);
  console.log(JSON.stringify({ timelineQueryCheck: { small, large } }));
});

test("historical stage and responsible changes retain their recorded values and only public detail changes reach the client", async () => {
  const row = await lead("+77008400013");
  await activity(row.id, "LEAD_SALES_STAGE_CHANGED", { from: "ASSIGNED", to: "IN_PROGRESS", reason: "Qualified" });
  const change = await activity(row.id, "LEAD_RESPONSIBLE_CHANGED", { previousManagerId: other, managerId: manager, transferredTaskCount: 2, requestId: randomUUID() });
  await db.leadActivity.update({ where: { id: change.id }, data: { actorUserId: director } });
  await activity(row.id, "LEAD_DETAILS_UPDATED", {
    changes: { grade: { from: "10", to: "11", requestHash: "private-hash" }, internalFileKey: { from: null, to: "private-key" } },
    requestHash: "private-hash",
  });
  const result = (await feed(row.id).expect(200)).body;
  const stage = result.data.find((e: any) => e.type === "LEAD_SALES_STAGE_CHANGED");
  assert.equal(stage.data.from, "ASSIGNED");
  assert.equal(stage.data.to, "IN_PROGRESS");
  const responsible = result.data.find((e: any) => e.type === "LEAD_RESPONSIBLE_CHANGED");
  assert.equal(responsible.actor.id, director);
  assert.equal(responsible.data.previousManagerId, other);
  assert.equal(responsible.data.managerId, manager);
  assert.equal(responsible.data.manager.id, manager);
  assert.equal(responsible.data.previousManager.id, other);
  const edit = result.data.find((e: any) => e.type === "LEAD_DETAILS_UPDATED");
  assert.deepEqual(edit.data.changes, { grade: { from: "10", to: "11" } });
  assert(!JSON.stringify(result).includes("private-hash"));
  assert(!JSON.stringify(result).includes("private-key"));
});

test("a held consultation or no-show is represented once, preserves its actual outcome and does not expose private questionnaire data", async () => {
  const row = await lead("+77008400014");
  const held = await db.leadExpertCall.create({
    data: {
      leadId: row.id,
      salesManagerId: manager,
      expertUserId: expert,
      status: "COMPLETED",
      startTime: new Date(+at - 3600000),
      endTime: at,
      completedAt: at,
      heldAt: at,
      outcome: "FOLLOW_UP",
      bookedByManagerId: other,
    },
  });
  const noShow = await db.leadExpertCall.create({
    data: {
      leadId: row.id,
      salesManagerId: manager,
      expertUserId: expert,
      status: "COMPLETED",
      startTime: at,
      endTime: new Date(+at + 3600000),
      completedAt: at,
      outcome: "NO_SHOW",
    },
  });
  await activity(row.id, "EXPERT_FOLLOW_UP", { callId: held.id, reason: "FOLLOW_UP", heldAt: at.toISOString() });
  await activity(row.id, "LEAD_CONSULTATION_OUTCOME_CORRECTED", {
    callId: held.id,
    reason: "Correction",
    from: { outcome: "FOLLOW_UP", internalFileKey: "private-key" },
    to: { outcome: "NO_SHOW", providerToken: "private-token" },
  });
  const result = (await feed(row.id).expect(200)).body;
  assert.equal(result.data.filter((e: any) => e.entityId === held.id && ["EXPERT_FOLLOW_UP", "CONSULTATION_OUTCOME"].includes(e.type)).length, 1);
  assert.equal(result.data.find((e: any) => e.entityId === held.id && e.type === "EXPERT_CALL_REQUESTED").actor.id, other);
  const factual = result.data.find((e: any) => e.entityId === noShow.id && e.type === "CONSULTATION_OUTCOME");
  assert.equal(factual.data.consultation.outcome, "NO_SHOW");
  assert.equal(factual.data.consultation.heldAt, null);
  assert(!JSON.stringify(result).includes("private-key"));
  assert(!JSON.stringify(result).includes("private-token"));
});

test("Wazzup attachments use Task05 safe projection in the timeline and an empty history has a valid final cursor page", async () => {
  const row = await lead("+77008400015");
  const empty = (await feed(row.id).expect(200)).body;
  assert.deepEqual(empty, { data: [], meta: { limit: 20, nextCursor: null, hasMore: false } });
  const m = await message(row.phoneNumber!, "OUTBOUND");
  await db.wazzupInboundMessage.update({
    where: { messageId: m.messageId },
    data: { type: "document", text: null, contentUri: "https://store.wazzup24.com/e51159999e0046d628b3924161d411e5812d2546/?filename=brief.pdf" },
  });
  const result = (await feed(row.id).expect(200)).body.data[0];
  assert.equal(result.data.attachment.fileName, "brief.pdf");
  assert.equal(result.activityId, null);
  assert.equal(result.pinnedAt, null);
  await db.wazzupInboundMessage.update({ where: { messageId: m.messageId }, data: { contentUri: "https://example.test/private?token=provider-secret" } });
  const safe = (await feed(row.id).expect(200)).body;
  assert.equal(safe.data[0].data.attachment.url, null);
  assert(!JSON.stringify(safe).includes("provider-secret"));
});
