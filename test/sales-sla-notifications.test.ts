/** Integration checks require a disposable local PostgreSQL database and a built application. */
import "reflect-metadata";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { after, before, test } from "node:test";
import { Logger, ValidationPipe, type INestApplication } from "@nestjs/common";
import { JwtService } from "@nestjs/jwt";
import { Reflector } from "@nestjs/core";
import { Test } from "@nestjs/testing";
import request from "supertest";
import type { PrismaService as Database } from "../src/database/prisma.service";

const built = createRequire(resolve("package.json"));
const { PrismaService } = built("./dist/src/database/prisma.service.js");
const { LeadNotificationProcessor } = built("./dist/src/modules/lead/service/lead-notification.processor.js");
const { LeadNotificationService } = built("./dist/src/modules/lead/service/lead-notification.service.js");
const { SalesSlaService } = built("./dist/src/modules/lead/service/sales-sla.service.js");
const { SalesSlaController } = built("./dist/src/modules/lead/api/sales-sla.controller.js");
const { NotificationController } = built("./dist/src/modules/lead/api/notification.controller.js");
const { JwtAuthGuard } = built("./dist/src/modules/admin/auth/rbac/auth.guard.js");
const { RolesGuard } = built("./dist/src/modules/admin/auth/rbac/roles.guard.js");
const { SalesLeadRepository } = built("./dist/src/modules/lead/repository/sales-lead.repository.js");
const { ConsultationBriefService } = built("./dist/src/modules/lead/service/consultation-brief.service.js");
const { scheduleConsultationTasks } = built("./dist/src/modules/lead/domain/consultation-tasks.js");
const databaseUrl = new URL(process.env.DATABASE_URL ?? "");
assert(["localhost", "127.0.0.1"].includes(databaseUrl.hostname) && databaseUrl.pathname.endsWith("_test"), "Use a disposable local *_test PostgreSQL database");
const prisma: Database = new PrismaService();
let managerId: number;
let otherManagerId: number;
let expertId: number;
let directorId: number;
let app: INestApplication;
const jwt = new JwtService();
const secret = randomUUID();
const previousSecret = process.env.JWT_SECRET;

async function user(role: string) {
  return (
    await prisma.user.create({
      data: { email: `${randomUUID()}@example.test`, firstname: "SLA", lastname: "Fixture", password: "unused", role: { connect: { code: role } } },
    })
  ).id;
}

before(async () => {
  process.env.JWT_SECRET = secret;
  await prisma.$connect();
  await prisma.role.upsert({ where: { code: "EXPERT" }, create: { code: "EXPERT", name: "Expert" }, update: {} });
  [managerId, otherManagerId, expertId, directorId] = await Promise.all([user("SALES_MANAGER"), user("SALES_MANAGER"), user("EXPERT"), user("SALES_DIRECTOR")]);
  const module = await Test.createTestingModule({
    controllers: [SalesSlaController, NotificationController],
    providers: [
      { provide: SalesSlaService, useValue: new SalesSlaService(prisma) },
      { provide: LeadNotificationService, useValue: new LeadNotificationService(prisma, { add: async () => ({ getState: async () => "waiting" }) }) },
    ],
  })
    .overrideGuard(JwtAuthGuard)
    .useValue(new JwtAuthGuard(new Reflector(), jwt, prisma))
    .overrideGuard(RolesGuard)
    .useValue(new RolesGuard(new Reflector()))
    .compile();
  app = module.createNestApplication();
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true, forbidUnknownValues: false }));
  await app.listen(0, "127.0.0.1");
});

after(async () => {
  await app?.close();
  await prisma.$disconnect();
  if (previousSecret === undefined) delete process.env.JWT_SECRET;
  else process.env.JWT_SECRET = previousSecret;
});

const auth = (id: number) => `Bearer ${jwt.sign({ sub: id }, { secret })}`;
const api = (id: number, path: string, method: "get" | "patch" = "get") => request(app.getHttpServer())[method](path).set("Authorization", auth(id));
const job = (id: number) => ({ data: { notificationId: id } });

function newLead() {
  return prisma.lead.create({ data: { assignedSalesManagerId: managerId, displayName: "Private student", phoneNumber: "+77070070044", salesStage: "ASSIGNED" } });
}

test("Sales SLA: assignment and due notifications persist, obsolete reminders are cancelled, and competing workers deliver once", async () => {
  const lead = await newLead();
  const dueAt = new Date(Date.now() + 86_400_000);
  const task = await prisma.leadTask.create({
    data: { leadId: lead.id, assigneeId: managerId, title: "Private student: contact +77070070044", dueAt },
  });
  const read = (type: string, userId = managerId) => prisma.notificationLog.findFirstOrThrow({ where: { leadId: lead.id, type, userId }, orderBy: { id: "desc" } });
  const assignment = await read("LEAD_TASK_ASSIGNED");
  const deadline = await read("LEAD_TASK_OVERDUE");
  assert.equal(assignment.status, "PENDING");
  assert.equal(deadline.scheduledFor.toISOString(), dueAt.toISOString());
  const published: { userId: number; id: number }[] = [];
  const worker = () =>
    new LeadNotificationProcessor(prisma, {
      emitNotification(userId: number, row: { id: number }) {
        published.push({ userId, id: row.id });
      },
    });
  const job = (id: number) => ({ data: { notificationId: id } });
  await Promise.all([worker().process(job(assignment.id)), worker().process(job(assignment.id))]);
  assert.deepEqual(published, [{ userId: managerId, id: assignment.id }]);
  assert.equal(await worker().process(job(deadline.id)), null);
  assert.ok(!JSON.stringify(assignment).includes("Private student"));
  assert.ok(!JSON.stringify(assignment).includes("77070070044"));
  const movedAt = new Date(Date.now() - 60_000);
  await prisma.leadTask.update({ where: { id: task.id }, data: { dueAt: movedAt } });
  assert.equal((await prisma.notificationLog.findUniqueOrThrow({ where: { id: deadline.id } })).status, "CANCELLED");
  const moved = await read("LEAD_TASK_OVERDUE");
  assert.equal(moved.scheduledFor.toISOString(), movedAt.toISOString());
  await prisma.$transaction(async tx => {
    await tx.lead.update({ where: { id: lead.id }, data: { assignedSalesManagerId: otherManagerId } });
    await tx.leadTask.update({ where: { id: task.id }, data: { assigneeId: otherManagerId } });
  });
  assert.equal((await prisma.notificationLog.findUniqueOrThrow({ where: { id: moved.id } })).status, "CANCELLED");
  await worker().process(job(moved.id));
  const transferred = await read("LEAD_TASK_OVERDUE", otherManagerId);
  await Promise.all([worker().process(job(transferred.id)), worker().process(job(transferred.id))]);
  assert.deepEqual(published.at(-1), { userId: otherManagerId, id: transferred.id });
  await prisma.leadTask.update({ where: { id: task.id }, data: { completedAt: new Date() } });
  assert.equal((await prisma.notificationLog.findUniqueOrThrow({ where: { id: transferred.id } })).status, "SENT");
  assert.equal((await read("LEAD_TASK_ASSIGNED", otherManagerId)).status, "CANCELLED");
  assert.equal((await prisma.notificationLog.findUniqueOrThrow({ where: { id: assignment.id } })).status, "SENT");
  const retired = (await api(managerId, "/notifications").query({ includeCancelled: true }).expect(200)).body.data.find((row: { id: number }) => row.id === moved.id);
  assert.equal(retired.status, "CANCELLED");
  assert.equal(retired.leadId, null);
  assert.equal(retired.metadata, null);
  assert.equal(retired.params, null);
  assert.equal("taskId" in retired, false);
  await api(managerId, `/notifications/${transferred.id}/read`, "patch").expect(404);
  assert.equal((await api(otherManagerId, `/notifications/${transferred.id}/read`, "patch").expect(200)).body.params.taskId, task.id);
});

test("Sales SLA: initial deal assignment persists and a task completed before its deadline is kept in cancelled history", async () => {
  const pool = await prisma.lead.create({ data: { salesStage: "UNPROCESSED" } });
  const repo = new SalesLeadRepository(prisma);
  await repo.accept(pool.id, managerId);
  assert.equal(await repo.accept(pool.id, otherManagerId), null);
  const delivery = await prisma.notificationLog.findFirstOrThrow({ where: { leadId: pool.id, type: "LEAD_RESPONSIBLE_ASSIGNED" } });
  assert.equal(delivery.userId, managerId);
  assert.equal(await prisma.leadTask.count({ where: { leadId: pool.id } }), 0);
  const accepted = await prisma.leadActivity.findFirstOrThrow({ where: { leadId: pool.id, type: "LEAD_ACCEPTED" } });
  const dueAt = new Date((accepted.metadata as { firstContactDueAt: string }).firstContactDueAt);
  assert(dueAt > new Date());
  const task = await prisma.leadTask.create({ data: { leadId: pool.id, assigneeId: managerId, title: "Explicit action", dueAt, automationKey: "FIRST_CONTACT" } });
  const reminders = await prisma.notificationLog.findMany({ where: { taskId: task.id } });
  assert.equal(reminders.length, 2);
  await prisma.leadTask.update({ where: { id: task.id }, data: { completedAt: new Date() } });
  const processor = new LeadNotificationProcessor(prisma, { emitNotification() {} });
  assert.deepEqual(await Promise.all(reminders.map(row => processor.process(job(row.id)))), [null, null]);
  assert.equal(await prisma.notificationLog.count({ where: { taskId: task.id, status: "CANCELLED" } }), 2);
  await processor.process(job(delivery.id));
  assert.equal((await prisma.notificationLog.findUniqueOrThrow({ where: { id: delivery.id } })).status, "SENT");
});

test("Sales SLA: missed briefs escalate once, corrected meetings do not, and director reports have scoped access", async () => {
  const lead = await newLead();
  const missing = await newLead();
  const callbackLead = await newLead();
  const callback = await prisma.leadCallback.create({
    data: { leadId: callbackLead.id, salesManagerId: managerId, scheduledFor: new Date(Date.now() - 120_000) },
  });
  const unassigned = await prisma.lead.create({ data: { salesStage: "SCHOOL_BASE" } });
  await prisma.lead.update({ where: { id: lead.id }, data: { assignedExpertUserId: expertId } });
  const heldAt = new Date(Date.now() - 3_600_000);
  const overdue = await prisma.leadExpertCall.create({
    data: {
      leadId: lead.id,
      salesManagerId: managerId,
      expertUserId: expertId,
      startTime: new Date(+heldAt - 3_600_000),
      endTime: heldAt,
      completedAt: heldAt,
      heldAt,
      status: "COMPLETED",
      outcome: "FOLLOW_UP",
    },
  });
  const createBriefTask = (callId: number) =>
    prisma.leadTask.create({
      data: {
        leadId: lead.id,
        assigneeId: expertId,
        title: "Private student",
        automationKey: `CALL:${callId}:1:BRIEF`,
        expertCallId: callId,
        dueAt: new Date(+heldAt + 900_000),
      },
    });
  const task = await createBriefTask(overdue.id);
  const original = await prisma.notificationLog.findFirstOrThrow({ where: { taskId: task.id, type: "LEAD_TASK_OVERDUE" } });
  const invalid = await prisma.leadExpertCall.create({
    data: {
      leadId: lead.id,
      salesManagerId: managerId,
      expertUserId: expertId,
      startTime: new Date(+heldAt - 3_600_000),
      endTime: heldAt,
      completedAt: heldAt,
      heldAt,
      status: "COMPLETED",
      outcome: "FOLLOW_UP",
    },
  });
  const correctedTask = await createBriefTask(invalid.id);
  const corrected = await prisma.notificationLog.findFirstOrThrow({ where: { taskId: correctedTask.id, type: "LEAD_TASK_OVERDUE" } });
  await prisma.leadExpertCall.update({ where: { id: invalid.id }, data: { outcome: "NO_SHOW" } });
  const notices: { userId: number; type: string }[] = [];
  const worker = () =>
    new LeadNotificationProcessor(prisma, {
      emitNotification(userId: number, row: { type: string }) {
        notices.push({ userId, type: row.type });
      },
    });
  await Promise.all([worker().process(job(original.id)), worker().process(job(original.id)), worker().process(job(corrected.id))]);
  assert.equal(notices.filter(row => row.userId === expertId && row.type === "LEAD_TASK_OVERDUE").length, 1);
  assert.equal(notices.filter(row => row.userId === directorId && row.type === "LEAD_BRIEF_OVERDUE").length, 1);
  assert.equal((await prisma.notificationLog.findUniqueOrThrow({ where: { id: corrected.id } })).status, "CANCELLED");
  const escalation = await prisma.notificationLog.findFirstOrThrow({ where: { userId: directorId, taskId: task.id, type: "LEAD_BRIEF_OVERDUE" } });
  assert.equal(escalation.status, "SENT");
  assert.ok(!JSON.stringify(escalation).includes("Private student"));
  const controls = async (name: string) => (await api(directorId, `/sales/sla/${name}`).expect(200)).body;
  await api(otherManagerId, "/sales/sla/overdue-briefs").expect(403);
  await api(expertId, `/notifications/${escalation.id}/read`, "patch").expect(404);
  assert.equal((await api(directorId, `/notifications/${escalation.id}/read`, "patch").expect(200)).body.params.callId, overdue.id);
  const [missed, unplanned, outstanding] = await Promise.all([controls("overdue-briefs"), controls("missing-next-actions"), controls("overdue-tasks")]);
  assert.ok(missed.data.some((item: { id: number }) => item.id === overdue.id));
  assert.ok(!missed.data.some((item: { id: number }) => item.id === invalid.id));
  assert.ok(unplanned.data.some((item: { leadId: number }) => item.leadId === missing.id));
  assert.ok(!unplanned.data.some((item: { leadId: number }) => item.leadId === unassigned.id));
  assert.ok(!unplanned.data.some((item: { leadId: number }) => item.leadId === callbackLead.id));
  assert.ok(outstanding.data.some((item: { id: number; kind: string }) => item.kind === "TASK" && item.id === task.id));
  assert.ok(outstanding.data.some((item: { id: number; kind: string }) => item.kind === "CALLBACK" && item.id === callback.id));
  const briefs = new ConsultationBriefService(prisma, { emitNotification() {}, emitLeadUpdated() {}, emitExpertLeadUpdated() {} });
  const brief = {
    requestId: randomUUID(),
    expectedRevision: 0,
    offer: { calculationOwner: "Менеджер", calculationDueAt: new Date(Date.now() + 86_400_000).toISOString() },
    nextStep: "Подготовить расчёт",
  };
  await briefs.save(expertId, lead.id, overdue.id, brief);
  assert.equal(await prisma.notificationLog.count({ where: { userId: directorId, taskId: task.id, type: "LEAD_BRIEF_OVERDUE" } }), 1);
  const deliveredLate = await prisma.leadExpertCall.create({
    data: {
      leadId: lead.id,
      salesManagerId: managerId,
      expertUserId: expertId,
      startTime: new Date(+heldAt - 3_600_000),
      endTime: heldAt,
      completedAt: heldAt,
      heldAt,
      status: "COMPLETED",
      outcome: "FOLLOW_UP",
    },
  });
  const lateTask = await createBriefTask(deliveredLate.id);
  await briefs.save(expertId, lead.id, deliveredLate.id, { ...brief, requestId: randomUUID() });
  assert.equal(await prisma.notificationLog.count({ where: { userId: directorId, taskId: lateTask.id, type: "LEAD_BRIEF_OVERDUE", status: "SENT" } }), 1);
  assert.equal(await prisma.notificationLog.count({ where: { taskId: lateTask.id, type: "LEAD_TASK_OVERDUE", status: "CANCELLED" } }), 1);
});

test("Sales SLA: recovery retries durable task alerts after a temporary queue outage or restart", async t => {
  t.mock.method(Logger.prototype, "warn", () => {});
  const lead = await newLead();
  const task = await prisma.leadTask.create({ data: { leadId: lead.id, assigneeId: managerId, title: "Follow-up", dueAt: new Date(Date.now() - 30_000) } });
  const pending = await prisma.notificationLog.findFirstOrThrow({ where: { taskId: task.id, type: "LEAD_TASK_OVERDUE" } });
  const scheduled = new Set<number>();
  let offline = true;
  const queue = {
    async add(_name: string, data: { notificationId: number }) {
      if (offline) throw new Error("Queue temporarily unavailable");
      scheduled.add(data.notificationId);
      return { getState: async () => "waiting" };
    },
  };
  const first = new LeadNotificationService(prisma, queue);
  await first.recover();
  assert.equal((await prisma.notificationLog.findUniqueOrThrow({ where: { id: pending.id } })).status, "PENDING");
  offline = false;
  const restarted = new LeadNotificationService(prisma, queue);
  await Promise.all([restarted.recover(), restarted.recover()]);
  assert.ok(scheduled.has(pending.id));
  const published: number[] = [];
  const worker = new LeadNotificationProcessor(prisma, {
    emitNotification(_userId: number, row: { id: number }) {
      published.push(row.id);
    },
  });
  await worker.process(job(pending.id));
  await worker.process(job(pending.id));
  assert.deepEqual(published, [pending.id]);
});

test("Sales SLA: completing a confirmation cancels its original reminder and a role change hides personal snapshots", async () => {
  const privateExpert = await user("EXPERT");
  const lead = await newLead();
  await prisma.lead.update({ where: { id: lead.id }, data: { assignedExpertUserId: privateExpert } });
  const startTime = new Date(Date.now() + 2 * 86_400_000);
  const call = await prisma.$transaction(async tx => {
    const booked = await tx.leadExpertCall.create({
      data: {
        leadId: lead.id,
        expertUserId: privateExpert,
        salesManagerId: managerId,
        status: "CONFIRMED",
        startTime,
        endTime: new Date(+startTime + 3_600_000),
      },
    });
    await scheduleConsultationTasks(tx, booked);
    return booked;
  });
  const task = await prisma.leadTask.findFirstOrThrow({
    where: { expertCallId: call.id, automationKey: { endsWith: ":CONFIRM_DAY_BEFORE" } },
  });
  const confirmation = await prisma.notificationLog.findFirstOrThrow({ where: { deliveryKey: `${task.automationKey}:REMINDER` } });
  assert.equal(confirmation.status, "PENDING");
  assert.equal(await prisma.notificationLog.count({ where: { taskId: task.id } }), 0);
  await new SalesLeadRepository(prisma).updateTask(lead.id, managerId, task.id, { completed: true });
  assert.equal((await prisma.notificationLog.findUniqueOrThrow({ where: { id: confirmation.id } })).status, "CANCELLED");

  const notice = await prisma.notificationLog.create({
    data: {
      leadId: lead.id,
      userId: privateExpert,
      type: "LEAD_EXPERT_CALL_REQUEST",
      channel: "IN_APP",
      status: "SENT",
      content: "Private student +77070070044",
      scheduledFor: new Date(),
      sentAt: new Date(),
      metadata: { params: { leadName: "Private student", phone: "+77070070044" } },
    },
  });
  const entitled = (await api(privateExpert, `/notifications/${notice.id}/read`, "patch").expect(200)).body;
  assert.equal(entitled.params.leadName, "Private student");
  const role = await prisma.role.upsert({ where: { code: "STUDENT" }, create: { code: "STUDENT", name: "Student" }, update: {} });
  await prisma.user.update({ where: { id: privateExpert }, data: { roleId: role.id } });
  const redacted = (await api(privateExpert, `/notifications/${notice.id}/read`, "patch").expect(200)).body;
  assert.equal(redacted.metadata, null);
  assert.ok(!JSON.stringify(redacted).includes("Private student"));
  assert.ok(!JSON.stringify(redacted).includes("77070070044"));
});
