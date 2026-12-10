/** Real HTTP, PostgreSQL triggers, Redis/BullMQ and notification workers; synthetic contacts only. */
import "reflect-metadata";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { ValidationPipe, type INestApplication } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { JwtService } from "@nestjs/jwt";
import { Test } from "@nestjs/testing";
import { SwaggerModule, DocumentBuilder } from "@nestjs/swagger";
import { Queue, Worker } from "bullmq";
import request from "supertest";
import type { PrismaService as Database } from "../src/database/prisma.service";

const built = createRequire(resolve("package.json"));
const klass = (path: string, name: string) => built(`./dist/src/${path}.js`)[name];
const PrismaService = klass("database/prisma.service", "PrismaService");
const SalesLeadRepository = klass("modules/lead/repository/sales-lead.repository", "SalesLeadRepository");
const SalesLeadService = klass("modules/lead/service/sales-lead.service", "SalesLeadService");
const SalesLeadController = klass("modules/lead/api/sales-lead.controller", "SalesLeadController");
const LeadExpertCallService = klass("modules/lead/service/lead-expert-call.service", "LeadExpertCallService");
const SalesResponsibleService = klass("modules/lead/service/sales-responsible.service", "SalesResponsibleService");
const SalesResponsibleController = klass("modules/lead/api/sales-responsible.controller", "SalesResponsibleController");
const LeadNotificationService = klass("modules/lead/service/lead-notification.service", "LeadNotificationService");
const LeadNotificationProcessor = klass("modules/lead/service/lead-notification.processor", "LeadNotificationProcessor");
const JwtAuthGuard = klass("modules/admin/auth/rbac/auth.guard", "JwtAuthGuard");
const RolesGuard = klass("modules/admin/auth/rbac/roles.guard", "RolesGuard");
const { scheduleConsultationTasks } = built("./dist/src/modules/lead/domain/consultation-tasks.js");
const dbUrl = new URL(process.env.DATABASE_URL ?? "");
const redisUrl = new URL(process.env.SALES_V2_TEST_REDIS_URL ?? "");
assert(["localhost", "127.0.0.1"].includes(dbUrl.hostname) && dbUrl.pathname.endsWith("_test"));
assert(["localhost", "127.0.0.1"].includes(redisUrl.hostname) && redisUrl.protocol === "redis:");
const db: Database = new PrismaService();
const connection = { host: redisUrl.hostname, port: Number(redisUrl.port), maxRetriesPerRequest: null };
const queue = new Queue(`deal-tasks-${randomUUID()}`, { connection });
const notices: { id: number; userId: number; type: string }[] = [];
const realtime = {
  emitLeadUpdated() {},
  emitExpertLeadUpdated() {},
  emitNotification(userId: number, row: { id: number; type: string }) {
    notices.push({ id: row.id, userId, type: row.type });
  },
};
const notifications = new LeadNotificationService(db, queue);
const processor = () => new LeadNotificationProcessor(db, realtime);
const job = (id: number) => ({ data: { notificationId: id } });
const jwt = new JwtService(),
  secret = randomUUID(),
  priorSecret = process.env.JWT_SECRET;
let app: INestApplication;
let manager: number, other: number, director: number, expert: number;
const http = (userId: number, method: "get" | "post" | "patch" | "delete", path: string) =>
  request(app.getHttpServer())
    [method](`/api/v1${path}`)
    .set("Authorization", `Bearer ${jwt.sign({ sub: userId }, { secret })}`);
const lead = () => db.lead.create({ data: { assignedSalesManagerId: manager, salesStage: "ASSIGNED", phoneNumber: "+77001234567" } });
const input = (data: object = {}) => ({ requestId: randomUUID(), title: "Связаться с клиентом", dueAt: new Date(Date.now() + 3 * 86400_000).toISOString(), ...data });
const create = (id: number, data: object, actor = manager) => http(actor, "post", `/sales/leads/${id}/tasks`).send(data);
const edit = (id: number, taskId: number, data: object, actor = manager) => http(actor, "patch", `/sales/leads/${id}/tasks/${taskId}`).send(data);
const card = async (id: number, actor = manager) => (await http(actor, "get", `/sales/leads/${id}`).expect(200)).body;
const rows = (taskId: number) => db.notificationLog.findMany({ where: { taskId }, orderBy: { id: "asc" } });
const callbackTime = () => new Date(Math.ceil((Date.now() + 3600000) / 900000) * 900000).toISOString();
before(async () => {
  process.env.JWT_SECRET = secret;
  await db.$connect();
  await queue.waitUntilReady();
  await db.role.upsert({ where: { code: "EXPERT" }, create: { code: "EXPERT", name: "Expert" }, update: {} });
  const user = async (code: string) =>
    (await db.user.create({ data: { firstname: "Task", lastname: "Fixture", email: `${randomUUID()}@example.test`, password: "unused", role: { connect: { code } } } })).id;
  [manager, other, director, expert] = await Promise.all([user("SALES_MANAGER"), user("SALES_MANAGER"), user("SALES_DIRECTOR"), user("EXPERT")]);
  const module = await Test.createTestingModule({
    controllers: [SalesLeadController, SalesResponsibleController],
    providers: [
      { provide: SalesLeadService, useValue: new SalesLeadService(new SalesLeadRepository(db), {}, realtime, notifications) },
      { provide: LeadExpertCallService, useValue: {} },
      { provide: SalesResponsibleService, useValue: new SalesResponsibleService(db, realtime, { invalidateUsers: async () => {}, synchronizeUsers: async () => {} }) },
    ],
  })
    .overrideGuard(JwtAuthGuard)
    .useValue(new JwtAuthGuard(new Reflector(), jwt, db))
    .overrideGuard(RolesGuard)
    .useValue(new RolesGuard(new Reflector()))
    .compile();
  app = module.createNestApplication();
  app.setGlobalPrefix("api/v1");
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
  await app.init();
});
after(async () => {
  await notifications.recover();
  await app?.close();
  await queue.obliterate({ force: true });
  await queue.close();
  await db.$disconnect();
  if (priorSecret === undefined) delete process.env.JWT_SECRET;
  else process.env.JWT_SECRET = priorSecret;
});

test("manual task defaults to [0,15], reads back through its deal and schedules the selected offsets", async () => {
  const deal = await lead(),
    data = input();
  const task = (await create(deal.id, data).expect(201)).body;
  assert.deepEqual(task.reminderOffsets, [0, 15]);
  assert.equal(task.requestId, data.requestId);
  assert.deepEqual((await card(deal.id)).tasks.find((item: { id: number }) => item.id === task.id).reminderOffsets, [0, 15]);
  const logs = await rows(task.id);
  assert.equal(logs.filter(row => row.type === "LEAD_TASK_OVERDUE").length, 1);
  const reminders = logs.filter(row => row.type === "LEAD_TASK_REMINDER");
  assert.equal(reminders.length, 1);
  assert.equal(+reminders[0].scheduledFor, Date.parse(task.dueAt) - 15 * 60000);
});

test("all six reminder choices are persisted and each positive interval is scheduled once", async () => {
  const deal = await lead();
  const task = (await create(deal.id, input({ reminderOffsets: [1440, 0, 120, 15, 60, 30] })).expect(201)).body;
  assert.deepEqual(task.reminderOffsets, [0, 15, 30, 60, 120, 1440]);
  const logs = await rows(task.id);
  assert.equal(logs.filter(row => row.type === "LEAD_TASK_REMINDER").length, 5);
  assert.equal(logs.filter(row => row.type === "LEAD_TASK_OVERDUE").length, 1);
});

test("validation rejects missing zero, duplicate/unknown offsets, nulls and malformed request IDs", async () => {
  const deal = await lead();
  const task = (await create(deal.id, input()).expect(201)).body;
  for (const reminderOffsets of [[], [15], [0, 0], [0, 5], [0, -15], [0, 0.5], [0, "15"], null, "0,15"]) {
    await create(deal.id, input({ reminderOffsets })).expect(400);
    await edit(deal.id, task.id, { reminderOffsets }).expect(400);
  }
  for (const requestId of [undefined, null, "bad-id"]) await create(deal.id, { ...input(), requestId }).expect(400);
});

test("sequential and concurrent retries create one task and one activity; different request data conflicts", async () => {
  const deal = await lead(),
    data = input();
  const replies = await Promise.all([create(deal.id, data), create(deal.id, data)]);
  assert(replies.every(reply => reply.status === 201));
  assert.equal(replies[0].body.id, replies[1].body.id);
  await create(deal.id, data).expect(201);
  assert.equal(await db.leadTask.count({ where: { leadId: deal.id } }), 1);
  assert.equal(await db.leadActivity.count({ where: { leadId: deal.id, type: "LEAD_TASK_CREATED" } }), 1);
  await create(deal.id, { ...data, title: "Changed payload" }).expect(409);
});

test("Repeat creates a new task; retries after edits, completion and removal never recreate the original", async () => {
  const deal = await lead(),
    data = input({ reminderOffsets: [0, 30] });
  const first = (await create(deal.id, data).expect(201)).body;
  await edit(deal.id, first.id, { title: "Completed title", completed: true }).expect(200);
  const completed = await db.leadTask.findUniqueOrThrow({ where: { id: first.id } });
  const repeat = (await create(deal.id, { ...data, requestId: randomUUID() }).expect(201)).body;
  assert.notEqual(repeat.id, first.id);
  assert.deepEqual(await db.leadTask.findUniqueOrThrow({ where: { id: first.id } }), completed);
  assert.equal((await create(deal.id, data).expect(201)).body.id, first.id);
  await http(manager, "delete", `/sales/leads/${deal.id}/tasks/${first.id}`).expect(204);
  assert.equal((await create(deal.id, data).expect(201)).body.id, first.id);
  assert.equal(await db.leadTask.count({ where: { leadId: deal.id } }), 2);
});

test("editing reminders cancels pending deliveries but preserves already sent history and the deadline", async () => {
  const deal = await lead(),
    task = (await create(deal.id, input({ reminderOffsets: [0, 15, 60] })).expect(201)).body;
  const previous = await rows(task.id),
    positive = previous.find(row => row.type === "LEAD_TASK_REMINDER")!;
  assert(positive);
  await db.notificationLog.update({ where: { id: positive.id }, data: { status: "SENT", sentAt: new Date() } });
  const updated = (await edit(deal.id, task.id, { reminderOffsets: [0, 30] }).expect(200)).body;
  assert.equal(updated.dueAt, task.dueAt);
  assert.deepEqual(updated.reminderOffsets, [0, 30]);
  assert.equal((await db.notificationLog.findUniqueOrThrow({ where: { id: positive.id } })).status, "SENT");
  for (const row of previous.filter(row => row.type === "LEAD_TASK_REMINDER" && row.id !== positive.id))
    assert.equal((await db.notificationLog.findUniqueOrThrow({ where: { id: row.id } })).status, "CANCELLED");
  const count = await db.notificationLog.count({ where: { taskId: task.id } });
  await edit(deal.id, task.id, { reminderOffsets: [30, 0] }).expect(200);
  await edit(deal.id, task.id, { title: "Only a title change" }).expect(200);
  assert.equal(await db.notificationLog.count({ where: { taskId: task.id } }), count);
});

test("rescheduling or completing invalidates stale jobs without changing completed notification history", async t => {
  const deal = await lead(),
    task = (await create(deal.id, input()).expect(201)).body;
  const previous = await rows(task.id);
  const movedAt = new Date(Date.parse(task.dueAt) + 86400000).toISOString();
  await edit(deal.id, task.id, { dueAt: movedAt }).expect(200);
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(task.dueAt) });
  for (const row of previous.filter(row => row.type !== "LEAD_TASK_ASSIGNED")) assert.equal(await processor().process(job(row.id)), null);
  await edit(deal.id, task.id, { completed: true }).expect(200);
  const pending = await db.notificationLog.count({ where: { taskId: task.id, status: "PENDING" } });
  assert.equal(pending, 0);
});

test("completing the last manual task allows an idle card without a replacement", async () => {
  const deal = await lead();
  const task = (await create(deal.id, input()).expect(201)).body;
  await edit(deal.id, task.id, { completed: true }).expect(200);
  const detail = await card(deal.id);
  assert.equal(detail.nextTask, null);
  assert.equal(detail.nextAction, null);
  assert.deepEqual(detail.taskProgress, { total: 1, completed: 1 });
  assert.equal(await db.leadTask.count({ where: { leadId: deal.id } }), 1);
});

test("past offsets are skipped at creation/rescheduling, preserving a single ordinary overdue notification", async () => {
  const deal = await lead();
  const task = (await create(deal.id, input({ dueAt: new Date(Date.now() + 5 * 60000).toISOString(), reminderOffsets: [0, 15, 60, 1440] })).expect(201)).body;
  assert.equal((await rows(task.id)).filter(row => row.type === "LEAD_TASK_REMINDER").length, 0);
  await edit(deal.id, task.id, { dueAt: new Date(Date.now() - 60000).toISOString() }).expect(200);
  const pending = (await rows(task.id)).filter(row => row.status === "PENDING" && row.type !== "LEAD_TASK_ASSIGNED");
  assert.equal(pending.length, 1);
  assert.equal(pending[0].type, "LEAD_TASK_OVERDUE");
});

test("competing workers deliver a positive reminder once and discard stale pre-deadline messages after the due date", async t => {
  const deal = await lead(),
    task = (await create(deal.id, input({ reminderOffsets: [0, 15, 60] })).expect(201)).body;
  const positive = (await rows(task.id)).filter(row => row.type === "LEAD_TASK_REMINDER");
  assert.equal(positive.length, 2);
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(task.dueAt) - 59 * 60000 });
  const row = positive.find(row => +row.scheduledFor === Date.parse(task.dueAt) - 60 * 60000)!;
  await Promise.all([processor().process(job(row.id)), processor().process(job(row.id))]);
  assert.equal(notices.filter(notice => notice.id === row.id).length, 1);
  t.mock.timers.setTime(Date.parse(task.dueAt) + 60000);
  const expired = positive.find(item => item.id !== row.id)!;
  assert.equal(await processor().process(job(expired.id)), null);
  assert.equal((await db.notificationLog.findUniqueOrThrow({ where: { id: expired.id } })).status, "CANCELLED");
});

test("reassignment retires old recipients' reminders, preserves sent rows and notifies the current manager", async t => {
  const deal = await lead(),
    task = (await create(deal.id, input()).expect(201)).body;
  const original = await rows(task.id),
    assigned = original.find(row => row.type === "LEAD_TASK_ASSIGNED")!;
  await processor().process(job(assigned.id));
  await http(director, "patch", `/sales/leads/${deal.id}/responsible`).send({ expectedManagerId: manager, managerId: other, requestId: randomUUID() }).expect(200);
  for (const row of original.filter(row => row.status === "PENDING" && row.id !== assigned.id))
    assert.equal((await db.notificationLog.findUniqueOrThrow({ where: { id: row.id } })).status, "CANCELLED");
  assert.equal((await db.notificationLog.findUniqueOrThrow({ where: { id: assigned.id } })).status, "SENT");
  const newReminders = (await rows(task.id)).filter(row => row.userId === other && row.type === "LEAD_TASK_REMINDER");
  assert.equal(newReminders.length, 1);
  t.mock.timers.enable({ apis: ["Date"], now: +newReminders[0].scheduledFor + 1 });
  await processor().process(job(newReminders[0].id));
  assert.equal(notices.find(notice => notice.id === newReminders[0].id)?.userId, other);
  await edit(deal.id, task.id, { completed: true }).expect(404);
  const hidden = await new LeadNotificationService(db, queue).list(manager, { page: 1, limit: 100, includeCancelled: true }, "SALES_MANAGER");
  const old = hidden.data.find((row: { id: number }) => row.id === original.find(row => row.type === "LEAD_TASK_REMINDER")!.id);
  assert.equal(old.leadId, null);
  assert.equal(old.params, null);
});

test("callback request replay does not cancel or replace active callbacks, including concurrent deliveries and old retries", async () => {
  const deal = await lead();
  const data = { requestId: randomUUID(), scheduledFor: callbackTime(), reason: "FOLLOW_UP" };
  const post = (body: object) => http(manager, "post", `/sales/leads/${deal.id}/callbacks`).send(body);
  const replies = await Promise.all([post(data), post(data)]);
  assert(replies.every(reply => reply.status === 201));
  assert.equal(replies[0].body.callback.id, replies[1].body.callback.id);
  const first = replies[0].body.callback;
  await post(data).expect(201);
  assert.equal(await db.leadCallback.count({ where: { leadId: deal.id } }), 1);
  await post({ ...data, comment: "Another payload" }).expect(409);
  const second = (await post({ ...data, requestId: randomUUID() }).expect(201)).body.callback;
  assert.notEqual(second.id, first.id);
  await post(data).expect(201);
  assert.equal((await db.leadCallback.findUniqueOrThrow({ where: { id: second.id } })).status, "SCHEDULED");
  assert.equal((await db.leadCallback.findUniqueOrThrow({ where: { id: first.id } })).status, "CANCELLED");
});

test("active and overdue callbacks participate in nextAction consistently without inflating taskProgress", async () => {
  const deal = await lead(),
    dueAt = new Date(Date.now() - 60000);
  const callback = await db.leadCallback.create({ data: { leadId: deal.id, salesManagerId: manager, scheduledFor: dueAt } });
  const task = (await create(deal.id, input()).expect(201)).body;
  const detail = await card(deal.id);
  assert.equal(detail.callbacks.find((row: { id: number }) => row.id === callback.id).status, "SCHEDULED");
  assert.deepEqual(detail.nextAction, { kind: "CALLBACK", id: callback.id, title: "Перезвон", dueAt: dueAt.toISOString() });
  assert.equal(detail.nextTask.id, task.id);
  assert.deepEqual(detail.taskProgress, { total: 1, completed: 0 });
  const list = (
    await http(manager, "get", "/sales/leads")
      .query({ search: String(deal.id) })
      .expect(200)
  ).body.data.find((row: { id: number }) => row.id === deal.id);
  assert.deepEqual(list.nextAction, detail.nextAction);
  assert.deepEqual(list.taskProgress, detail.taskProgress);
});

test("consultations and their automatic meeting tasks represent one next action and keep their regulatory deadlines", async () => {
  const deal = await lead(),
    startTime = new Date(Date.now() + 2 * 86400000);
  await db.lead.update({ where: { id: deal.id }, data: { assignedExpertUserId: expert } });
  const call = await db.leadExpertCall.create({
    data: {
      leadId: deal.id,
      salesManagerId: manager,
      expertUserId: expert,
      startTime,
      endTime: new Date(+startTime + 3600000),
      reservedUntil: new Date(+startTime + 4500000),
      status: "CONFIRMED",
    },
  });
  await db.$transaction(tx => scheduleConsultationTasks(tx, call));
  const before = await db.leadTask.findMany({ where: { leadId: deal.id }, orderBy: { id: "asc" } });
  const auto = before.find(row => row.assigneeId === manager)!;
  await edit(deal.id, auto.id, { reminderOffsets: [0, 15] }).expect(409);
  assert.deepEqual(await db.leadTask.findMany({ where: { leadId: deal.id }, orderBy: { id: "asc" } }), before);
  await db.leadTask.updateMany({ where: { leadId: deal.id, assigneeId: manager }, data: { completedAt: new Date() } });
  const detail = await card(deal.id);
  assert.deepEqual(detail.nextAction, { kind: "CONSULTATION", id: call.id, title: "Консультация", dueAt: startTime.toISOString() });
  assert.equal(detail.nextTask, null);
});

test("task and reminder APIs preserve Task 01 ownership and director read-only boundaries", async () => {
  const deal = await lead(),
    task = (await create(deal.id, input()).expect(201)).body;
  await create(deal.id, input(), other).expect(404);
  await edit(deal.id, task.id, { reminderOffsets: [0] }, other).expect(404);
  await create(deal.id, input(), director).expect(403);
  assert.deepEqual((await card(deal.id, director)).tasks.find((row: { id: number }) => row.id === task.id).reminderOffsets, [0, 15]);
});

test("real Redis queue recovers persisted reminders after an unavailable queue and duplicate recovery passes deliver once", async () => {
  const deal = await lead();
  const task = (await create(deal.id, input({ dueAt: new Date(Date.now() - 60000).toISOString(), reminderOffsets: [0] })).expect(201)).body;
  await notifications.recover();
  const pending = (await rows(task.id)).find(row => row.type === "LEAD_TASK_OVERDUE")!;
  await queue.drain(true);
  const unavailable = new Queue(`unavailable-${randomUUID()}`, {
    connection: { host: "127.0.0.1", port: 56392, maxRetriesPerRequest: 0, retryStrategy: () => null, connectTimeout: 200 },
  });
  unavailable.on("error", () => {});
  try {
    await new LeadNotificationService(db, unavailable).recover();
  } finally {
    await unavailable.close();
  }
  assert.equal((await db.notificationLog.findUniqueOrThrow({ where: { id: pending.id } })).status, "PENDING");
  const restarted = new LeadNotificationService(db, queue);
  await Promise.all([restarted.recover(), new LeadNotificationService(db, queue).recover()]);
  assert(await queue.getJob(`lead-notification-${pending.id}`));
  const worker = new Worker(queue.name, job => processor().process(job), { connection, concurrency: 2 });
  try {
    const limit = Date.now() + 5000;
    while ((await db.notificationLog.findUniqueOrThrow({ where: { id: pending.id } })).status !== "SENT" && Date.now() < limit) await delay(20);
    assert.equal((await db.notificationLog.findUniqueOrThrow({ where: { id: pending.id } })).status, "SENT");
    await restarted.recover();
    await delay(40);
    assert.equal(notices.filter(notice => notice.id === pending.id).length, 1);
  } finally {
    await worker.close();
  }
});

test("Swagger describes reminders, required idempotency IDs and the unified nearest action", () => {
  const spec = SwaggerModule.createDocument(app, new DocumentBuilder().addBearerAuth().build());
  const schemas: any = spec.components?.schemas;
  assert(schemas.CreateSalesTaskDto.properties.reminderOffsets);
  assert(schemas.UpdateSalesTaskDto.properties.reminderOffsets);
  assert(schemas.CreateSalesTaskDto.required.includes("requestId"));
  assert(schemas.CreateLeadCallbackDto.required.includes("requestId"));
});

test("a callback retry after its scheduled time returns its original result; a new past callback is rejected", async t => {
  const deal = await lead();
  const data = { requestId: randomUUID(), scheduledFor: callbackTime() };
  const post = (body: object) => http(manager, "post", `/sales/leads/${deal.id}/callbacks`).send(body);
  const first = (await post(data).expect(201)).body.callback;
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(data.scheduledFor) + 60000 });
  assert.equal((await post(data).expect(201)).body.callback.id, first.id);
  await post({ ...data, requestId: randomUUID() }).expect(400);
  assert.equal(await db.leadCallback.count({ where: { leadId: deal.id } }), 1);
});

test("an unassigned deal has no current manager action even if a historical task has no assignee", async () => {
  const deal = await db.lead.create({ data: { salesStage: "UNPROCESSED" } });
  await db.leadTask.create({ data: { leadId: deal.id, title: "Historical unassigned task", dueAt: new Date() } });
  const detail = await card(deal.id, director);
  assert.equal(detail.nextAction, null);
  assert.deepEqual(detail.taskProgress, { total: 0, completed: 0 });
  const listed = (
    await http(director, "get", "/sales/leads")
      .query({ search: String(deal.id) })
      .expect(200)
  ).body.data.find((row: { id: number }) => row.id === deal.id);
  assert.equal(listed.nextAction, null);
});

test("a failure writing task history rolls back the task, reminders and request identity together", async () => {
  const deal = await lead(),
    data = input();
  await db.$executeRawUnsafe(
    `CREATE FUNCTION test_reject_task_history() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.type='LEAD_TASK_CREATED' THEN RAISE EXCEPTION 'Synthetic history failure'; END IF; RETURN NEW; END; $$`,
  );
  await db.$executeRawUnsafe(`CREATE TRIGGER test_task_history_failure BEFORE INSERT ON "LeadActivity" FOR EACH ROW EXECUTE FUNCTION test_reject_task_history()`);
  try {
    await create(deal.id, data).expect(500);
    assert.equal(await db.leadTask.count({ where: { leadId: deal.id } }), 0);
    assert.equal(await db.notificationLog.count({ where: { leadId: deal.id } }), 0);
    assert.equal(await db.leadActivity.count({ where: { leadId: deal.id } }), 0);
  } finally {
    await db.$executeRawUnsafe(`DROP TRIGGER test_task_history_failure ON "LeadActivity"`);
    await db.$executeRawUnsafe(`DROP FUNCTION test_reject_task_history()`);
  }
  await create(deal.id, data).expect(201);
  assert.equal(await db.leadTask.count({ where: { leadId: deal.id } }), 1);
});
