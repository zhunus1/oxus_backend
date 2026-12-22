/** Real HTTP validation, throttling and PostgreSQL ingestion. Run after nest build on a disposable *_test database. */
import "reflect-metadata";
import assert from "node:assert/strict";
import { randomInt, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { ValidationPipe, type INestApplication } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { APP_GUARD, Reflector } from "@nestjs/core";
import { JwtService } from "@nestjs/jwt";
import { Test } from "@nestjs/testing";
import { ThrottlerModule } from "@nestjs/throttler";
import request from "supertest";
import { Client } from "pg";
import type { PrismaService as PrismaServiceType } from "../src/database/prisma.service";

const built = createRequire(resolve("package.json"));
const klass = (path: string, name: string) => built(`./dist/src/${path}.js`)[name];
const PrismaService = klass("database/prisma.service", "PrismaService");
const LeadIngestionRepository = klass("modules/lead/repository/lead-ingestion.repository", "LeadIngestionRepository");
const LeadIngestionService = klass("modules/lead/service/lead-ingestion.service", "LeadIngestionService");
const PublicLeadController = klass("modules/lead/api/public-lead.controller", "PublicLeadController");
const SalesLeadController = klass("modules/lead/api/sales-lead.controller", "SalesLeadController");
const SalesDealActionsController = klass("modules/lead/api/sales-deal-actions.controller", "SalesDealActionsController");
const SalesContactController = klass("modules/lead/api/sales-contact.controller", "SalesContactController");
const SalesContactService = klass("modules/lead/service/sales-contact.service", "SalesContactService");
const SchoolLeadImportController = klass("modules/lead/api/school-lead-import.controller", "SchoolLeadImportController");
const SchoolLeadImportService = klass("modules/lead/service/school-lead-import.service", "SchoolLeadImportService");
const SchoolLeadAssignmentService = klass("modules/lead/service/school-lead-assignment.service", "SchoolLeadAssignmentService");
const SalesResponsibleController = klass("modules/lead/api/sales-responsible.controller", "SalesResponsibleController");
const SalesResponsibleService = klass("modules/lead/service/sales-responsible.service", "SalesResponsibleService");
const WazzupAccessService = klass("modules/wazzup/wazzup-access.service", "WazzupAccessService");
const SalesLeadService = klass("modules/lead/service/sales-lead.service", "SalesLeadService");
const SalesDealActionsService = klass("modules/lead/service/sales-deal-actions.service", "SalesDealActionsService");
const LeadNotificationService = klass("modules/lead/service/lead-notification.service", "LeadNotificationService");
const LeadNotificationProcessor = klass("modules/lead/service/lead-notification.processor", "LeadNotificationProcessor");
const SalesLeadRepository = klass("modules/lead/repository/sales-lead.repository", "SalesLeadRepository");
const ExpressAdapter = klass("modules/lead/service/express.adapter", "ExpressAdapter");
const LandingCalculatorAdapter = klass("modules/lead/service/landing-calculator.adapter", "LandingCalculatorAdapter");
const LegacyContactFormAdapter = klass("modules/lead/service/legacy-contact-form.adapter", "LegacyContactFormAdapter");
const OfficeManualAdapter = klass("modules/lead/service/office-manual.adapter", "OfficeManualAdapter");
const LeadRealtimeGateway = klass("modules/lead/realtime/lead-realtime.gateway", "LeadRealtimeGateway");
const JwtAuthGuard = klass("modules/admin/auth/rbac/auth.guard", "JwtAuthGuard");
const RolesGuard = klass("modules/admin/auth/rbac/roles.guard", "RolesGuard");
const AuthController = klass("modules/admin/auth/api/auth.controller", "AuthController");
const AuthService = klass("modules/admin/auth/service/auth.service", "AuthService");
const UsersController = klass("modules/admin/users/api/users.controller", "UsersController");
const UsersService = klass("modules/admin/users/service/users.service", "UsersService");
const UsersRepository = klass("modules/admin/users/repository/users.repository", "UsersRepository");
const databaseUrl = new URL(process.env.DATABASE_URL ?? "");
assert(["localhost", "127.0.0.1"].includes(databaseUrl.hostname) && databaseUrl.pathname.endsWith("_test"), "Use a disposable local *_test PostgreSQL database");
const prisma: PrismaServiceType = new PrismaService();
const jwt = new JwtService();
const secret = randomUUID();
const originalSecret = process.env.JWT_SECRET;
const events: number[] = [];
const publishedNotifications: { userId: number; notification: { leadId: number | null; type: string } }[] = [];
const assignmentNoticeType = "LEAD_RESPONSIBLE_ASSIGNED";
const path = "/api/v1/public/lead-sources/express/submissions";
const salesPath = "/api/v1/sales/leads";
const salesTasksPath = "/api/v1/sales/tasks";
let app: INestApplication;
let countryIds: number[];
let testIp = 0;
let managerId: number;
let otherManagerId: number;
const authorization = (userId: number) => `Bearer ${jwt.sign({ sub: userId }, { secret, expiresIn: 60 })}`;
const detail = (leadId: number, userId = managerId) => request(app.getHttpServer()).get(`${salesPath}/${leadId}`).set("Authorization", authorization(userId));
const accept = (leadId: number, userId = managerId) => request(app.getHttpServer()).post(`${salesPath}/${leadId}/accept`).set("Authorization", authorization(userId));
const edit = (leadId: number, body: object, userId = managerId) =>
  request(app.getHttpServer()).patch(`${salesPath}/${leadId}`).set("Authorization", authorization(userId)).send(body);
const stage = (leadId: number, body: object, userId = managerId) =>
  request(app.getHttpServer()).patch(`${salesPath}/${leadId}/stage`).set("Authorization", authorization(userId)).send(body);
const reassign = (leadId: number, body: object, userId: number) =>
  request(app.getHttpServer()).patch(`${salesPath}/${leadId}/responsible`).set("Authorization", authorization(userId)).send(body);
const payload = () => ({
  submissionId: randomUUID(),
  submittedAt: "2026-10-03T09:00:00.000Z",
  locale: "kk",
  firstName: "  Алихан  ",
  lastName: "  Әлиев  ",
  middleName: "  Ерланұлы  ",
  phone: "+7 (777) 482-19-33",
  schoolName: "  Школа № 125  ",
  grade: 10,
  countryIds,
  studyFields: ["IT", "ENGINEERING"],
});
const post = (body: object) => request(app.getHttpServer()).post(path).set("X-Forwarded-For", `192.0.2.${testIp}`).send(body);

// Keep each test's rate-limit budget independent, using the production proxy configuration.
beforeEach(() => {
  testIp++;
});

before(async () => {
  process.env.JWT_SECRET = secret;
  await prisma.$connect();
  await prisma.role.upsert({ where: { code: "EXPERT" }, create: { code: "EXPERT", name: "Expert" }, update: {} });
  const manager = () =>
    prisma.user.create({
      data: { firstname: "Express", lastname: "Fixture", email: `${randomUUID()}@example.test`, password: "unused", role: { connect: { code: "SALES_MANAGER" } } },
    });
  managerId = (await manager()).id;
  otherManagerId = (await manager()).id;
  assert.equal((await prisma.leadSource.findUniqueOrThrow({ where: { code: "express" } })).isActive, true, "Apply the Express source migration first");
  countryIds = await Promise.all(
    ["XT", "XU"].map(async isoCode => (await prisma.country.upsert({ where: { isoCode }, create: { isoCode, nameRu: "Express test country" }, update: {} })).id),
  );
  const module = await Test.createTestingModule({
    imports: [ThrottlerModule.forRoot([{ name: "public-lead-submission", ttl: 60_000, limit: 30 }])],
    controllers: [
      PublicLeadController,
      SalesLeadController,
      SalesContactController,
      SalesDealActionsController,
      SchoolLeadImportController,
      SalesResponsibleController,
      AuthController,
      UsersController,
    ],
    providers: [
      LeadIngestionService,
      LeadIngestionRepository,
      SchoolLeadImportService,
      SchoolLeadAssignmentService,
      SalesResponsibleService,
      SalesContactService,
      SalesDealActionsService,
      SalesLeadService,
      SalesLeadRepository,
      AuthService,
      UsersService,
      UsersRepository,
      ExpressAdapter,
      LandingCalculatorAdapter,
      OfficeManualAdapter,
      LegacyContactFormAdapter,
      { provide: PrismaService, useValue: prisma },
      { provide: WazzupAccessService, useValue: new WazzupAccessService(prisma, { isEnabled: () => false }, new ConfigService()) },
      {
        provide: LeadRealtimeGateway,
        useValue: {
          emitLeadCreated: (lead: { id: number }) => events.push(lead.id),
          emitLeadAccepted: () => {},
          emitLeadUpdated: () => {},
          emitExpertCallRemoved: () => {},
          emitExpertLeadUpdated: () => {},
          emitNotification: (userId: number, notification: { leadId: number | null; type: string }) => publishedNotifications.push({ userId, notification }),
        },
      },
      { provide: LeadNotificationService, useValue: { schedule: async () => {} } },
      { provide: APP_GUARD, useValue: new JwtAuthGuard(new Reflector(), jwt, prisma) },
    ],
  })
    .useMocker(() => ({}))
    .overrideGuard(JwtAuthGuard)
    .useValue(new JwtAuthGuard(new Reflector(), jwt, prisma))
    .overrideGuard(RolesGuard)
    .useValue(new RolesGuard(new Reflector()))
    .compile();
  app = module.createNestApplication();
  app.setGlobalPrefix("api/v1");
  app.getHttpAdapter().getInstance().set("trust proxy", 1);
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true, forbidUnknownValues: false }));
  await app.listen(0, "127.0.0.1");
});

test("HTTP: profile and owned deals share an optional avatar managed by an administrator", async () => {
  await prisma.role.upsert({ where: { code: "ADMIN" }, create: { code: "ADMIN", name: "Administrator" }, update: {} });
  const admin = await prisma.user.create({
    data: { firstname: "Test", lastname: "Administrator", email: `${randomUUID()}@example.test`, password: "unused", role: { connect: { code: "ADMIN" } } },
  });
  const get = (path: string, actorId = managerId) => request(app.getHttpServer()).get(`/api/v1/${path}`).set("Authorization", authorization(actorId));
  const update = (avatarUrl: string | null, actorId = admin.id) =>
    request(app.getHttpServer()).put(`/api/v1/users/${managerId}`).set("Authorization", authorization(actorId)).send({ avatarUrl });
  const lead = await prisma.lead.create({ data: { assignedSalesManagerId: managerId, salesStage: "ASSIGNED" } });
  const avatarUrl = "https://cdn.example.test/avatars/sales.png";
  const before = (await get("auth/me").expect(200)).body;
  assert.equal(before.avatarUrl, null);
  assert(!Object.hasOwn(before, "password"));
  await update(avatarUrl, managerId).expect(403);
  await update("javascript:alert(1)").expect(400);
  await update("https://user:password@cdn.example.test/private.png").expect(400);
  await update(avatarUrl).expect(200);
  try {
    assert.equal((await get("auth/me").expect(200)).body.avatarUrl, avatarUrl);
    const { data } = (await get("sales/leads").query({ search: lead.id }).expect(200)).body;
    assert.equal(data[0].assignedSalesManager.avatarUrl, avatarUrl);
    assert.equal((await detail(lead.id).expect(200)).body.assignedSalesManager.avatarUrl, avatarUrl);
    assert.deepEqual((await get("sales/leads", otherManagerId).query({ search: lead.id }).expect(200)).body.data, []);
  } finally {
    await update(null).expect(200);
  }
  assert.equal((await get("auth/me").expect(200)).body.avatarUrl, null);
});

const contactApi = (leadId: number, suffix: string, method: "get" | "post" | "patch" = "post", actorId = managerId) =>
  request(app.getHttpServer())[method](`${salesPath}/${leadId}/${suffix}`).set("Authorization", authorization(actorId));
const contactTime = (daysAgo: number, hour: number) => {
  const date = new Date(Date.now() - daysAgo * 86_400_000);
  date.setUTCHours(hour, 0, 0, 0);
  return date.toISOString();
};
const nextContact = () => new Date(Math.ceil((Date.now() + 86_400_000) / 900_000) * 900_000).toISOString();

test("HTTP: no-answer closure requires distinct local days and times and a message outcome", async () => {
  const lead = await prisma.lead.create({ data: { assignedSalesManagerId: managerId, salesStage: "ASSIGNED", phoneNumber: "+77073334455" } });
  const close = { reason: "Не удалось связаться", closeReasonCode: "NO_ANSWER" };
  await contactApi(lead.id, "reject").send(close).expect(409);
  await stage(lead.id, { ...close, salesStage: "CLOSED_LOST" }).expect(409);
  const record = (body: object) => contactApi(lead.id, "contact-attempts").send(body);
  const call = (daysAgo: number, hour: number) => ({
    requestId: randomUUID(),
    occurredAt: contactTime(daysAgo, hour),
    channel: "PHONE",
    outcome: "NO_ANSWER",
    nextActionAt: nextContact(),
  });
  const first = call(5, 6);
  const original = (await record(first).expect(201)).body;
  assert.equal(original.attempt.actorUserId, managerId);
  assert.equal(original.attempt.occurredAt, first.occurredAt);
  assert.equal((await record(first).expect(201)).body.attempt.id, original.attempt.id);
  await record({ ...first, occurredAt: contactTime(5, 7) }).expect(409);
  await record(call(5, 7)).expect(201);
  await record(call(4, 6)).expect(201);
  await record(call(3, 6)).expect(201);
  await contactApi(lead.id, "reject").send(close).expect(409);
  await record(call(2, 8)).expect(201);
  await contactApi(lead.id, "reject").send(close).expect(409);
  await record({ requestId: randomUUID(), occurredAt: contactTime(2, 9), outcome: "MESSAGE_SENT", channel: "WHATSAPP", nextActionAt: nextContact() }).expect(201);
  assert.equal((await contactApi(lead.id, "contact-attempts", "get").expect(200)).body.cycle.readyToClose, true);
  const pending = { leadId: lead.id, automationKey: { startsWith: "CONTACT_FOLLOW_UP:" }, completedAt: null, cancelledAt: null };
  assert.equal(await prisma.leadTask.count({ where: pending }), 1);
  await contactApi(lead.id, "reject")
    .send({ ...close, reason: " " })
    .expect(400);
  await contactApi(lead.id, "reject").send(close).expect(201);
  await contactApi(lead.id, "reject").send(close).expect(201);
  const history = (await contactApi(lead.id, "contact-attempts", "get").expect(200)).body;
  assert.equal(history.meta.total, 6);
  assert.equal(await prisma.leadTask.count({ where: pending }), 0);
  assert.equal((await detail(lead.id).expect(200)).body.salesStage, "CLOSED_LOST");
  assert.equal(await prisma.leadActivity.count({ where: { leadId: lead.id, type: "LEAD_REJECTED" } }), 1);
});

test("closing a duplicate by reason preserves both deals without a primary deal reference", async () => {
  const data = { assignedSalesManagerId: managerId, displayName: "Duplicate fixture", phoneNumber: "+77070000919" };
  const first = await prisma.lead.create({ data });
  const duplicate = await prisma.lead.create({ data });
  assert.notEqual(first.id, duplicate.id);
  await contactApi(duplicate.id, "reject", "post", otherManagerId).send({ reason: "Дубль" }).expect(404);
  await contactApi(duplicate.id, "reject").send({ reason: "Дубль" }).expect(201);
  await contactApi(duplicate.id, "reject").send({ reason: "Дубль" }).expect(201);
  const closed = await prisma.lead.findUniqueOrThrow({ where: { id: duplicate.id } });
  assert.equal(closed.salesStage, "CLOSED_LOST");
  assert.equal(closed.rejectionReason, "Дубль");
  assert.equal(closed.deletedAt, null);
  assert.deepEqual(await prisma.lead.findUniqueOrThrow({ where: { id: first.id } }), first);
  assert.equal(await prisma.leadActivity.count({ where: { leadId: closed.id, type: "LEAD_REJECTED" } }), 1);
});

test("HTTP: unavailable messaging can complete the cycle, but a real response ends it and late calls retain the stage", async () => {
  const lead = await prisma.lead.create({ data: { assignedSalesManagerId: managerId, salesStage: "ASSIGNED", phoneNumber: "+77073334456" } });
  const record = (id: number, outcome: string, daysAgo: number, hour: number, channel?: string) =>
    contactApi(id, "contact-attempts").send({ requestId: randomUUID(), occurredAt: contactTime(daysAgo, hour), outcome, channel, nextActionAt: nextContact() });
  for (const [day, hour] of [
    [5, 6],
    [4, 7],
    [3, 8],
  ])
    await record(lead.id, "NO_ANSWER", day, hour, "PHONE").expect(201);
  await record(lead.id, "MESSAGE_CHANNEL_UNAVAILABLE", 3, 9).expect(400);
  await contactApi(lead.id, "contact-attempts")
    .send({
      requestId: randomUUID(),
      occurredAt: contactTime(3, 9),
      outcome: "MESSAGE_CHANNEL_UNAVAILABLE",
      note: "Согласованного канала сообщений нет",
      nextActionAt: nextContact(),
    })
    .expect(201);
  assert.equal((await contactApi(lead.id, "contact-attempts", "get").expect(200)).body.cycle.readyToClose, true);
  await record(lead.id, "CONTACTED", 2, 9, "PHONE").expect(201);
  assert.equal((await detail(lead.id).expect(200)).body.salesStage, "IN_PROGRESS");
  await contactApi(lead.id, "reject").send({ reason: "Не удалось связаться", closeReasonCode: "NO_ANSWER" }).expect(409);
  assert.equal((await contactApi(lead.id, "contact-attempts", "get").expect(200)).body.meta.total, 5);
  const late = await prisma.lead.create({ data: { assignedSalesManagerId: managerId, salesStage: "CONSULTATION_COMPLETED", phoneNumber: "+77073334457" } });
  await record(late.id, "NO_ANSWER", 2, 8, "PHONE").expect(201);
  assert.equal((await detail(late.id).expect(200)).body.salesStage, "CONSULTATION_COMPLETED");
});

test("HTTP: contact restriction applies to both children, retires outreach and permits internal work", async () => {
  const first = await prisma.lead.create({ data: { assignedSalesManagerId: managerId, phoneNumber: "+77073335566", salesStage: "SCHOOL_BASE", studentName: "Первый" } });
  const sibling = await prisma.lead.create({
    data: { assignedSalesManagerId: otherManagerId, phoneNumber: "8 (707) 333-55-66", salesStage: "POTENTIAL_CLIENT", studentName: "Второй" },
  });
  const callback = (await contactApi(sibling.id, "callbacks", "post", otherManagerId).send({ requestId: randomUUID(), scheduledFor: nextContact() }).expect(201)).body.callback;
  const task = await prisma.leadTask.create({
    data: { leadId: sibling.id, assigneeId: otherManagerId, title: "Первый контакт", dueAt: new Date(nextContact()), automationKey: "FIRST_CONTACT" },
  });
  const completed = await prisma.leadTask.create({
    data: { leadId: sibling.id, assigneeId: otherManagerId, title: "Связаться после встречи", dueAt: new Date(), completedAt: new Date(), automationKey: "CALL:1:1:FOLLOW_UP" },
  });
  await contactApi(first.id, "contact-restriction", "post", otherManagerId).send({ reason: "Просьба родителя" }).expect(404);
  await contactApi(first.id, "contact-restriction").send({ reason: "Родитель попросил прекратить связь" }).expect(200);
  await contactApi(first.id, "contact-restriction").send({ reason: "Родитель попросил прекратить связь" }).expect(200);
  assert.equal((await contactApi(sibling.id, "contact-attempts", "get", otherManagerId).expect(200)).body.contactRestricted, true);
  await contactApi(sibling.id, "callbacks", "post", otherManagerId).send({ requestId: randomUUID(), scheduledFor: nextContact() }).expect(409);
  await contactApi(sibling.id, `callbacks/${callback.id}`, "patch", otherManagerId).send({ requestId: randomUUID(), scheduledFor: nextContact() }).expect(409);
  await contactApi(sibling.id, "tasks", "post", otherManagerId).send({ requestId: randomUUID(), title: "Позвонить", dueAt: nextContact(), purpose: "CONTACT" }).expect(409);
  await contactApi(sibling.id, "tasks", "post", otherManagerId)
    .send({ requestId: randomUUID(), title: "Проверить договор", dueAt: nextContact(), purpose: "INTERNAL" })
    .expect(201);
  await contactApi(sibling.id, `tasks/${completed.id}`, "patch", otherManagerId).send({ completed: false }).expect(409);
  await contactApi(sibling.id, "contact-attempts", "post", otherManagerId)
    .send({ requestId: randomUUID(), occurredAt: new Date().toISOString(), channel: "PHONE", outcome: "NO_ANSWER", nextActionAt: nextContact() })
    .expect(409);
  assert.equal((await prisma.leadCallback.findUniqueOrThrow({ where: { id: callback.id } })).status, "CANCELLED");
  assert.ok((await prisma.leadTask.findUniqueOrThrow({ where: { id: task.id } })).cancelledAt);
  const delayed = await prisma.notificationLog.create({
    data: { leadId: sibling.id, userId: otherManagerId, channel: "IN_APP", type: "LEAD_CALLBACK_REMINDER", status: "PENDING", content: "", scheduledFor: new Date() },
  });
  const processor = new LeadNotificationProcessor(prisma, {
    emitNotification() {
      assert.fail("Restricted outreach reminder was published");
    },
  });
  assert.equal(await processor.process({ data: { notificationId: delayed.id } }), null);
  assert.equal((await prisma.notificationLog.findUniqueOrThrow({ where: { id: delayed.id } })).status, "CANCELLED");
  await contactApi(sibling.id, "contact-attempts", "post", otherManagerId)
    .send({ requestId: randomUUID(), occurredAt: new Date().toISOString(), channel: "PHONE", outcome: "CONTACTED", direction: "INBOUND" })
    .expect(201);
  assert.equal(await prisma.lead.count({ where: { id: { in: [first.id, sibling.id] } } }), 2);
  assert.equal((await detail(sibling.id, otherManagerId).expect(200)).body.salesStage, "POTENTIAL_CLIENT");
});

test("HTTP: a due pause retains its stage, and the worker racing resume creates no duplicate next actions", async t => {
  const lead = await prisma.lead.create({
    data: {
      assignedSalesManagerId: managerId,
      salesStage: "POTENTIAL_CLIENT",
      status: "RECALL",
      phoneNumber: "+77073337788",
    },
  });
  const outreach = (await contactApi(lead.id, "tasks").send({ requestId: randomUUID(), purpose: "CONTACT", title: "Позвонить", dueAt: nextContact() }).expect(201)).body;
  const internal = (await contactApi(lead.id, "tasks").send({ requestId: randomUUID(), purpose: "INTERNAL", title: "Проверить договор", dueAt: nextContact() }).expect(201)).body;
  const returnAt = new Date(Date.now() + 3_600_000).toISOString();
  const dto = { requestId: randomUUID(), reason: "Семья попросила вернуться к обсуждению завтра", returnAt };
  const pause = () => contactApi(lead.id, "pause").send(dto);
  await Promise.all([pause().expect(201), pause().expect(201)]);
  await contactApi(lead.id, "pause", "get", otherManagerId).expect(404);
  assert.ok((await prisma.leadTask.findUniqueOrThrow({ where: { id: outreach.id } })).cancelledAt);
  assert.equal((await prisma.leadTask.findUniqueOrThrow({ where: { id: internal.id } })).cancelledAt, null);
  assert.equal((await detail(lead.id).expect(200)).body.salesStage, "POTENTIAL_CLIENT");
  assert.equal((await contactApi(lead.id, "contact-attempts", "get").expect(200)).body.contactRestricted, false);
  await contactApi(lead.id, "callbacks").send({ requestId: randomUUID(), scheduledFor: nextContact() }).expect(409);
  const denied = await contactApi(lead.id, "contact-attempts")
    .send({ requestId: randomUUID(), occurredAt: new Date().toISOString(), channel: "PHONE", outcome: "CONTACTED" })
    .expect(409);
  assert.equal(denied.body.code, "DEAL_PAUSED");
  const returnTask = await prisma.leadTask.findFirstOrThrow({ where: { leadId: lead.id, automationKey: `PAUSE_RETURN:${dto.requestId}` } });
  assert.equal(returnTask.dueAt.toISOString(), returnAt);
  await contactApi(lead.id, `tasks/${returnTask.id}`, "patch").send({ completed: true }).expect(409);
  const notification = await prisma.notificationLog.findFirstOrThrow({ where: { leadId: lead.id, type: "LEAD_PAUSE_RETURN_DUE" } });
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(returnAt) + 60_000 });
  assert.equal((await contactApi(lead.id, "pause", "get").expect(200)).body.overdue, true);
  const processor = new LeadNotificationProcessor(prisma, { emitNotification() {} });
  const resumeDto = { requestId: randomUUID(), title: "Обсудить следующий шаг", dueAt: nextContact(), purpose: "CONTACT" };
  const resume = () => contactApi(lead.id, `pause/${dto.requestId}/resume`).send(resumeDto);
  await Promise.all([processor.process({ data: { notificationId: notification.id } }), resume().expect(200), resume().expect(200)]);
  assert(["SENT", "CANCELLED"].includes((await prisma.notificationLog.findUniqueOrThrow({ where: { id: notification.id } })).status));
  const ready = (await contactApi(lead.id, "pause", "get").expect(200)).body;
  assert.equal(ready.pause, null);
  const next = await prisma.leadTask.findMany({ where: { leadId: lead.id, automationKey: `PAUSE_NEXT:${dto.requestId}` } });
  assert.equal(next.length, 1);
  assert.equal(next[0].dueAt.toISOString(), resumeDto.dueAt);
  assert.equal((await detail(lead.id).expect(200)).body.salesStage, "POTENTIAL_CLIENT");
});

test("HTTP: reassignment transfers the pause reminder and resuming preserves the contact restriction", async t => {
  const director = await prisma.user.create({
    data: { firstname: "Sales", lastname: "Director", email: `${randomUUID()}@example.test`, password: "unused", role: { connect: { code: "SALES_DIRECTOR" } } },
  });
  const lead = await prisma.lead.create({
    data: { assignedSalesManagerId: managerId, salesStage: "POTENTIAL_CLIENT", status: "RECALL", phoneNumber: "+77073337789" },
  });
  await contactApi(lead.id, "contact-restriction").send({ reason: "Семья просит больше не звонить" }).expect(200);
  const dto = { requestId: randomUUID(), reason: "Согласован срок проверки документов", returnAt: nextContact() };
  await contactApi(lead.id, "pause").send(dto).expect(201);
  await reassign(lead.id, { expectedManagerId: managerId, managerId: otherManagerId, requestId: randomUUID() }, director.id).expect(200);
  await contactApi(lead.id, "pause", "get").expect(404);
  const key = `PAUSE_RETURN:${dto.requestId}`;
  const returnTask = await prisma.leadTask.findFirstOrThrow({ where: { leadId: lead.id, automationKey: key } });
  const reminder = await prisma.notificationLog.findUniqueOrThrow({ where: { deliveryKey: key } });
  assert.equal(returnTask.assigneeId, otherManagerId);
  assert.equal(reminder.userId, otherManagerId);
  assert.equal(reminder.scheduledFor.toISOString(), dto.returnAt);
  const delivered: number[] = [];
  const processor = new LeadNotificationProcessor(prisma, {
    emitNotification(userId: number) {
      delivered.push(userId);
    },
  });
  const job = { data: { notificationId: reminder.id } };
  assert.equal(await processor.process(job), null);
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(dto.returnAt) + 60_000 });
  await Promise.all([processor.process(job), processor.process(job)]);
  assert.deepEqual(delivered, [otherManagerId]);
  assert.equal((await contactApi(lead.id, "pause", "get", otherManagerId).expect(200)).body.overdue, true);
  const resume = (purpose: string) =>
    contactApi(lead.id, `pause/${dto.requestId}/resume`, "post", otherManagerId).send({ requestId: randomUUID(), title: "Проверить документы", dueAt: nextContact(), purpose });
  await resume("CONTACT").expect(409);
  await resume("INTERNAL").expect(200);
  assert.equal((await contactApi(lead.id, "contact-attempts", "get", otherManagerId).expect(200)).body.contactRestricted, true);
});

test("HTTP: school batches deduplicate stable identities without assigning leads or merging siblings", async () => {
  const director = await prisma.user.create({
    data: { firstname: "Sales", lastname: "Director", email: `${randomUUID()}@example.test`, password: "unused", role: { connect: { code: "SALES_DIRECTOR" } } },
  });
  const path = "/api/v1/sales/school-imports";
  const submit = (body: object, userId = director.id) => request(app.getHttpServer()).post(path).set("Authorization", authorization(userId)).send(body);
  const read = (suffix = "", userId = director.id) => request(app.getHttpServer()).get(`${path}${suffix}`).set("Authorization", authorization(userId));
  const schoolCode = `school-${randomUUID()}`;
  const first = {
    externalRowId: "0001",
    externalStudentId: "student-a",
    studentName: "Алия А.",
    phone: "+7 (700) 808-55-11",
    contactRole: "parent",
    admissionYear: 2028,
    serviceCode: "ADMISSION",
  };
  const second = { ...first, externalRowId: "0002", externalStudentId: "student-b", studentName: "Назым А." };
  const batch = { schoolCode, schoolName: "Лицей № 15", externalBatchId: "november-01", rows: [first, second] };
  await submit(batch, managerId).expect(403);
  const [imported, duplicate] = await Promise.all([submit(batch).expect(201), submit(batch).expect(201)]);
  assert.equal(imported.body.id, duplicate.body.id);
  assert.deepEqual(imported.body.totals, { created: 2, linked: 0, reviewRequired: 0 });
  assert.equal((await submit({ ...batch, rows: [second, first] }).expect(201)).body.id, imported.body.id);
  await submit({ ...batch, rows: [first] }).expect(409);
  await read("", managerId).expect(403);
  const { data: batches } = (await read().expect(200)).body;
  assert.ok(batches.some((row: { id: string }) => row.id === imported.body.id));
  const status = (await read(`/${imported.body.id}`).expect(200)).body;
  assert.equal(status.source.code, "school-base");
  assert.deepEqual(
    status.rows.map((row: { externalRowId: string }) => row.externalRowId),
    ["0001", "0002"],
  );
  const [firstLeadId, secondLeadId] = status.rows.map((row: { leadId: number }) => row.leadId);
  assert.notEqual(firstLeadId, secondLeadId);
  for (const id of [firstLeadId, secondLeadId]) {
    const lead = await prisma.lead.findUniqueOrThrow({ where: { id } });
    assert.equal(lead.salesStage, "SCHOOL_BASE");
    assert.equal(lead.inquiryType, "SCHOOL_BASE");
    assert.equal(lead.assignedSalesManagerId, null);
    assert.equal(lead.familyInterestConfirmed, null);
    assert.equal(await prisma.leadTask.count({ where: { leadId: id } }), 0);
    await detail(id).expect(404);
  }

  const advanced = await prisma.lead.update({
    where: { id: firstLeadId },
    data: { assignedSalesManagerId: managerId, salesStage: "POTENTIAL_CLIENT", qualification: "QUALIFIED", cityOverride: "Астана" },
  });
  const followUp = await submit({
    ...batch,
    externalBatchId: "november-02",
    rows: [
      { ...first, externalRowId: "0055", phone: "+77008901212", city: "Алматы" },
      { ...second, city: "Шымкент" },
      { ...first, externalStudentId: "other-student" },
      { ...second, externalRowId: "0066", externalStudentId: undefined },
    ],
  }).expect(201);
  assert.deepEqual(followUp.body.totals, { created: 0, linked: 2, reviewRequired: 2 });
  assert.deepEqual(
    followUp.body.rows.map((row: { reason: string | null }) => row.reason),
    [null, null, "CONFLICTING_IDENTITY", "AMBIGUOUS_IDENTITY"],
  );
  assert.deepEqual(await prisma.lead.findUniqueOrThrow({ where: { id: firstLeadId } }), advanced);
  assert.equal((await prisma.lead.findUniqueOrThrow({ where: { id: secondLeadId } })).cityOverride, "Шымкент");
  const [left, right] = await Promise.all(
    ["one", "two"].map(externalBatchId =>
      submit({
        ...batch,
        externalBatchId,
        rows: [{ externalRowId: `new-${externalBatchId}`, externalStudentId: "student-c", studentName: "Алан А.", admissionYear: 2028, serviceCode: "ADMISSION" }],
      }).expect(201),
    ),
  );
  assert.equal(left.body.rows[0].leadId, right.body.rows[0].leadId);
  assert.deepEqual([left.body.rows[0].outcome, right.body.rows[0].outcome].sort(), ["CREATED", "LINKED"]);
  await submit({ ...batch, externalBatchId: "invalid", rows: [first, { ...first, phone: "no phone" }] }).expect(400);
});

test("HTTP: a confirmed student sale is linked without changing its inbound type, source or payment stage", async () => {
  const director = await prisma.user.create({
    data: { firstname: "Sales", lastname: "Director", email: `${randomUUID()}@example.test`, password: "unused", role: { connect: { code: "SALES_DIRECTOR" } } },
  });
  await prisma.role.upsert({ where: { code: "STUDENT" }, create: { code: "STUDENT", name: "Student" }, update: {} });
  const student = await prisma.user.create({
    data: { firstname: "Ali", lastname: "Test", email: `${randomUUID()}@example.test`, password: "unused", role: { connect: { code: "STUDENT" } } },
  });
  const source = await prisma.leadSource.findUniqueOrThrow({ where: { code: "express" } });
  const existing = await prisma.lead.create({
    data: {
      studentId: student.id,
      studentName: "Ali Test",
      admissionYear: 2028,
      serviceCode: "ADMISSION",
      inquiryType: "INBOUND",
      salesStage: "PREPAYMENT_RECEIVED",
      originSourceId: source.id,
    },
  });
  const payload = {
    schoolCode: `school-${randomUUID()}`,
    schoolName: "Школа № 2",
    externalBatchId: "spring-01",
    rows: [{ externalRowId: "s1", studentId: student.id, studentName: "Ali Test", admissionYear: 2028, serviceCode: "ADMISSION" }],
  };
  const response = await request(app.getHttpServer()).post("/api/v1/sales/school-imports").set("Authorization", authorization(director.id)).send(payload).expect(201);
  assert.equal(response.body.rows[0].leadId, existing.id);
  assert.equal(response.body.rows[0].outcome, "LINKED");
  assert.deepEqual(await prisma.lead.findUniqueOrThrow({ where: { id: existing.id } }), existing);
});

test("HTTP: the school review queue links a contested row to a paid deal without rewriting the source or the sale", async () => {
  const createUser = (code: string) =>
    prisma.user.create({ data: { firstname: "School", lastname: "Review", email: `${randomUUID()}@example.test`, password: "unused", role: { connect: { code } } } });
  await prisma.role.upsert({ where: { code: "STUDENT" }, create: { code: "STUDENT", name: "Student" }, update: {} });
  const [director, student] = await Promise.all([createUser("SALES_DIRECTOR"), createUser("STUDENT")]);
  const path = "/api/v1/sales/school-imports";
  const get = (suffix: string, actorId = director.id) =>
    request(app.getHttpServer())
      .get(path + suffix)
      .set("Authorization", authorization(actorId));
  const post = (suffix: string, body: object, actorId = director.id) =>
    request(app.getHttpServer())
      .post(path + suffix)
      .set("Authorization", authorization(actorId))
      .send(body);
  const school = { schoolCode: `review-${randomUUID()}`, schoolName: "Лицей № 31" };
  const row = {
    externalRowId: "0001",
    externalStudentId: "a",
    studentName: "Айлин",
    phone: `+7707${randomInt(1_000_000, 10_000_000)}`,
    admissionYear: 2028,
    serviceCode: "ADMISSION",
  };
  const first = (await post("", { ...school, externalBatchId: "first", rows: [row] }).expect(201)).body;
  const firstLead = first.rows[0].leadId;
  const paidAt = new Date("2026-09-01T10:00:00.000Z");
  const contract = await prisma.contract.create({
    data: {
      studentId: student.id,
      contractNumber: randomUUID(),
      price: 150000,
      subscriptionTier: "EXPERT_MENTORSHIP",
      status: "PAID",
      paidAt,
      installments: { create: { number: 1, amount: 150000, dueDate: paidAt, paidAt, confirmedAt: paidAt, confirmedByUserId: director.id } },
    },
    include: { installments: true },
  });
  const paid = await prisma.lead.create({
    data: {
      studentId: student.id,
      studentName: "Дана",
      admissionYear: 2028,
      serviceCode: "ADMISSION",
      assignedSalesManagerId: managerId,
      status: "CONVERTED",
      salesStage: "PREPAYMENT_RECEIVED",
      inquiryType: "INBOUND",
      contractId: contract.id,
      phoneNumber: row.phone,
    },
  });
  const contested = { ...row, externalStudentId: "b", studentId: student.id, studentName: "Дана" };
  const input = { ...school, externalBatchId: "conflict", rows: [contested] };
  const batch = (await post("", input).expect(201)).body;
  const suffix = `/${batch.id}/reviews/${row.externalRowId}`;
  const original = await prisma.schoolLeadImportRow.findUniqueOrThrow({ where: { batchId_externalRowId: { batchId: batch.id, externalRowId: row.externalRowId } } });
  assert.equal(original.reason, "CONFLICTING_IDENTITY");
  await get("/reviews", managerId).expect(403);
  await get(suffix, managerId).expect(403);
  const queue = (await get("/reviews").query({ batchId: batch.id, page: 1, limit: 1 }).expect(200)).body;
  assert.equal(queue.meta.total, 1);
  assert.equal(queue.data[0].reason, "CONFLICTING_IDENTITY");
  const review = (await get(suffix).expect(200)).body;
  assert.deepEqual(review.data, original.data);
  assert.ok(review.candidates.some((candidate: { leadId: number; evidence: string[] }) => candidate.leadId === firstLead && candidate.evidence.includes("EXTERNAL_ROW_ID")));
  assert.ok(review.candidates.some((candidate: { leadId: number; evidence: string[] }) => candidate.leadId === paid.id && candidate.evidence.includes("STUDENT_ACCOUNT")));
  const decision = { action: "LINK_EXISTING", leadId: paid.id, note: "Сверены ученик, год поступления и услуга." };
  await post(`${suffix}/resolve`, decision, managerId).expect(403);
  await post(`${suffix}/resolve`, { ...decision, leadId: firstLead }).expect(409);
  await post(`${suffix}/resolve`, { action: "CREATE_SEPARATE", note: decision.note }).expect(409);
  const [left, right] = await Promise.all([post(`${suffix}/resolve`, decision).expect(200), post(`${suffix}/resolve`, decision).expect(200)]);
  assert.deepEqual(left.body, right.body);
  assert.equal(left.body.leadId, paid.id);
  assert.equal(left.body.resolution.resolvedById, director.id);
  assert.ok(Number.isFinite(Date.parse(left.body.resolution.resolvedAt)));
  await post(`${suffix}/resolve`, { ...decision, note: "Другое решение" }).expect(409);
  assert.equal((await get("/reviews").query({ batchId: batch.id }).expect(200)).body.meta.total, 0);
  const retry = (await post("", input).expect(201)).body;
  assert.equal(retry.id, batch.id);
  assert.deepEqual(retry.totals, { created: 0, linked: 1, reviewRequired: 0 });
  for (let i = 0; i < 2; i++) {
    const again = (await post("", { ...input, externalBatchId: `replay-${i}`, rows: [{ ...contested, phone: "+77076881333" }] }).expect(201)).body;
    assert.equal(again.rows[0].leadId, paid.id);
    assert.equal(again.rows[0].outcome, "LINKED");
  }
  const originalChild = (await post("", { ...school, externalBatchId: "original-again", rows: [row] }).expect(201)).body;
  assert.equal(originalChild.rows[0].leadId, firstLead);
  const receipt = await prisma.schoolLeadImportRow.findUniqueOrThrow({ where: { batchId_externalRowId: { batchId: batch.id, externalRowId: row.externalRowId } } });
  for (const field of ["batchId", "externalRowId", "lineNumber", "data", "externalStudentId", "admissionYear", "serviceCode", "reason"] as const)
    assert.deepEqual(receipt[field], original[field]);
  assert.deepEqual(await prisma.lead.findUniqueOrThrow({ where: { id: paid.id } }), paid);
  assert.deepEqual(await prisma.contract.findUniqueOrThrow({ where: { id: contract.id }, include: { installments: true } }), contract);
  assert.equal((await get(`/${batch.id}/assignments`).expect(200)).body.rows[0].assignable, false);
  assert.equal(await prisma.leadActivity.count({ where: { leadId: paid.id, type: "SCHOOL_IMPORT_REVIEW_RESOLVED" } }), 1);
});

test("HTTP: reviewed sibling stays a separate sale and repeated imports cannot issue the same deal twice", async () => {
  const director = await prisma.user.create({
    data: { firstname: "School", lastname: "Review", email: `${randomUUID()}@example.test`, password: "unused", role: { connect: { code: "SALES_DIRECTOR" } } },
  });
  const api = (method: "get" | "post", suffix: string) =>
    request(app.getHttpServer())
      [method]("/api/v1/sales/school-imports" + suffix)
      .set("Authorization", authorization(director.id));
  const school = { schoolCode: `siblings-${randomUUID()}`, schoolName: "Школа № 32" };
  const first = {
    externalRowId: "10",
    externalStudentId: "a",
    studentName: "Аян",
    phone: `+7707${randomInt(1_000_000, 10_000_000)}`,
    admissionYear: 2028,
    serviceCode: "ADMISSION",
  };
  const second = { ...first, externalStudentId: "b", studentName: "Нурлан" };
  const submit = async (externalBatchId: string, row: typeof first) =>
    (
      await api("post", "")
        .send({ ...school, externalBatchId, rows: [row] })
        .expect(201)
    ).body;
  const leadA = (await submit("a", first)).rows[0].leadId;
  const pending = await submit("b", second);
  const pendingTwin = await submit("c", second);
  assert.equal(pending.rows[0].outcome, "REVIEW_REQUIRED");
  const resolve = (batchId: string, body: object) => api("post", `/${batchId}/reviews/${second.externalRowId}/resolve`).send(body);
  const decision = { action: "CREATE_SEPARATE", note: "Подтверждены разные ученики при одном номере родителя." };
  await resolve(pending.id, { action: "LINK_EXISTING", leadId: leadA, note: decision.note }).expect(409);
  const [one, two] = await Promise.all([resolve(pending.id, decision).expect(200), resolve(pendingTwin.id, decision).expect(200)]);
  const leadB = one.body.leadId;
  assert.equal(two.body.leadId, leadB);
  assert.notEqual(leadA, leadB);
  assert.equal(await prisma.lead.count({ where: { schoolName: school.schoolName, phoneNumber: first.phone, studentName: { in: [first.studentName, second.studentName] } } }), 2);
  assert.equal(await prisma.leadActivity.count({ where: { leadId: leadB, type: "SCHOOL_IMPORT_REVIEW_RESOLVED" } }), 1);
  const later = await submit("d", { ...second, externalRowId: "11" });
  assert.equal(later.rows[0].leadId, leadB);
  const workday = new Date(Date.now() + 23 * 86_400_000);
  workday.setUTCHours(0, 0, 0, 0);
  await prisma.salesWorkdayOverride.upsert({
    where: { managerId_date: { managerId, date: workday } },
    create: { managerId, date: workday, isWorking: true },
    update: { isWorking: true },
  });
  const firstContactAt = new Date(+workday + 6 * 3_600_000).toISOString();
  const assign = (batchId: string, externalRowId: string, target: number) =>
    api("post", `/${batchId}/assignments`).send({ managerId: target, rows: [{ externalRowId, firstContactAt }] });
  await assign(pending.id, second.externalRowId, managerId).expect(201);
  assert.equal((await api("get", `/${later.id}/assignments`).expect(200)).body.rows[0].assignable, false);
  await assign(later.id, "11", otherManagerId).expect(409);
  const assignedLead = await prisma.lead.findUniqueOrThrow({ where: { id: leadB } });
  const importedAfterAssignment = await submit("e", second);
  assert.equal(importedAfterAssignment.rows[0].leadId, leadB);
  assert.equal((await api("get", `/${importedAfterAssignment.id}/assignments`).expect(200)).body.rows[0].assignable, false);
  assert.deepEqual(await prisma.lead.findUniqueOrThrow({ where: { id: leadB } }), assignedLead);
  assert.equal(await prisma.schoolLeadAssignment.count({ where: { leadId: leadB } }), 1);
  assert.equal(await prisma.leadTask.count({ where: { leadId: leadB } }), 1);
});

test("HTTP: a director can supply verified missing sale fields without changing the imported row", async () => {
  const createUser = (code: string) =>
    prisma.user.create({ data: { firstname: "Verify", lastname: "School", email: `${randomUUID()}@example.test`, password: "unused", role: { connect: { code } } } });
  await prisma.role.upsert({ where: { code: "STUDENT" }, create: { code: "STUDENT", name: "Student" }, update: {} });
  const [director, student] = await Promise.all([createUser("SALES_DIRECTOR"), createUser("STUDENT")]);
  const lead = await prisma.lead.create({ data: { studentId: student.id, studentName: "Азамат", admissionYear: 2029, serviceCode: "ADMISSION" } });
  const post = (suffix: string, data: object) =>
    request(app.getHttpServer())
      .post("/api/v1/sales/school-imports" + suffix)
      .set("Authorization", authorization(director.id))
      .send(data);
  const row = { externalRowId: "confirm", studentId: 2_147_483_647, studentName: "Азамат" };
  const batch = { schoolCode: `missing-${randomUUID()}`, schoolName: "Школа № 12", externalBatchId: "first", rows: [row] };
  const imported = (await post("", batch).expect(201)).body;
  assert.equal(imported.rows[0].reason, "UNKNOWN_STUDENT");
  const endpoint = `/${imported.id}/reviews/confirm/resolve`;
  const target = { action: "LINK_EXISTING", leadId: lead.id, studentId: student.id, note: "Сверена учетная запись ученика и период." };
  await post(endpoint, target).expect(409);
  const result = (await post(endpoint, { ...target, admissionYear: 2029, serviceCode: "ADMISSION" }).expect(200)).body;
  assert.equal(result.leadId, lead.id);
  assert.equal(result.data.studentId, row.studentId);
  assert.equal(result.data.admissionYear, null);
  assert.equal(result.resolution.studentId, student.id);
  assert.equal(result.resolution.admissionYear, 2029);
  const replay = (await post("", { ...batch, externalBatchId: "again" }).expect(201)).body;
  assert.equal(replay.rows[0].leadId, lead.id);
  assert.deepEqual(await prisma.lead.findUniqueOrThrow({ where: { id: lead.id } }), lead);
});

test("HTTP: selected school rows are assigned once at agreed working times and only the owner sees the contacts", async t => {
  const director = await prisma.user.create({
    data: { firstname: "Sales", lastname: "Director", email: `${randomUUID()}@example.test`, password: "unused", role: { connect: { code: "SALES_DIRECTOR" } } },
  });
  const api = (method: "post" | "get", endpoint: string, actor = director.id) =>
    request(app.getHttpServer())
      [method]("/api/v1/sales/school-imports" + endpoint)
      .set("Authorization", authorization(actor));
  const phone = `+7707${randomInt(1_000_000, 10_000_000)}`;
  const first = { externalRowId: "row-a", externalStudentId: "student-a", studentName: "Айлин П.", phone, admissionYear: 2028, serviceCode: "ADMISSION" };
  const { id, rows } = (
    await api("post", "")
      .send({
        schoolCode: `assignment-${randomUUID()}`,
        schoolName: "Школа № 15",
        externalBatchId: "for-assignment",
        rows: [first, { ...first, externalRowId: "row-a-alias" }, { externalRowId: "row-b", studentName: "Али Н." }, { externalRowId: "row-c", studentName: "Нурай Д." }],
      })
      .expect(201)
  ).body;
  const endpoint = `/${id}/assignments`;
  const issue = (body: object, actor?: number) => api("post", endpoint, actor).send(body);
  const leadA = rows.find((row: { externalRowId: string }) => row.externalRowId === "row-a").leadId;
  const leadB = rows.find((row: { externalRowId: string }) => row.externalRowId === "row-b").leadId;
  const leadC = rows.find((row: { externalRowId: string }) => row.externalRowId === "row-c").leadId;
  assert.ok([leadA, leadB, leadC].every(leadId => Number.isInteger(leadId)));
  await detail(leadA).expect(404);

  const workDate = new Date(Date.now() + 3 * 86_400_000);
  workDate.setUTCHours(0, 0, 0, 0);
  const firstContactAt = new Date(+workDate + 6 * 3600_000).toISOString();
  const row = (externalRowId: string, at = firstContactAt) => ({ externalRowId, firstContactAt: at });
  const selection = { managerId, rows: [row("row-a"), row("row-a-alias")] };
  await issue(selection, managerId).expect(403);
  const managers = (await api("get", "/assignment-managers").expect(200)).body;
  assert.ok(managers.data.some((user: { id: number }) => user.id === managerId));
  await api("get", "/assignment-managers", managerId).expect(403);
  await prisma.salesWorkdayOverride.create({ data: { managerId, date: workDate, isWorking: false } });
  await issue(selection).expect(400);
  assert.equal(await prisma.leadTask.count({ where: { leadId: leadA } }), 0);
  await prisma.salesWorkdayOverride.update({ where: { managerId_date: { managerId, date: workDate } }, data: { isWorking: true } });

  const [assigned, retried] = await Promise.all([issue(selection).expect(201), issue(selection).expect(201)]);
  assert.deepEqual(assigned.body, retried.body);
  assert.equal(assigned.body.assignedCount, 1);
  assert.equal(assigned.body.rows[0].taskId, assigned.body.rows[1].taskId);
  const task = await prisma.leadTask.findFirstOrThrow({ where: { leadId: leadA } });
  assert.equal(task.assigneeId, managerId);
  assert.equal(task.dueAt.toISOString(), firstContactAt);
  assert.equal(await prisma.leadTask.count({ where: { leadId: leadA } }), 1);
  assert.equal(await prisma.leadActivity.count({ where: { leadId: leadA, type: "SCHOOL_BATCH_ASSIGNED" } }), 1);
  const notification = await prisma.notificationLog.findMany({ where: { userId: managerId, type: "LEAD_SCHOOL_BATCH_ASSIGNED", metadata: { path: ["batchId"], equals: id } } });
  assert.equal(notification.length, 1);
  const lead = (await detail(leadA).expect(200)).body;
  assert.equal(lead.phoneNumber, phone);
  assert.equal(lead.salesStage, "SCHOOL_BASE");
  assert.equal(lead.acceptedAt, assigned.body.rows[0].assignedAt);
  await detail(leadA, otherManagerId).expect(404);
  await detail(leadB).expect(404);

  const status = (await api("get", endpoint).expect(200)).body;
  assert.deepEqual(
    status.rows.map((item: { assignable: boolean }) => item.assignable),
    [false, false, true, true],
  );
  await prisma.lead.update({ where: { id: leadC }, data: { salesStage: "PREPAYMENT_RECEIVED" } });
  await issue({ managerId, rows: [row("row-b"), row("row-c")] }).expect(409);
  assert.equal((await prisma.lead.findUniqueOrThrow({ where: { id: leadB } })).assignedSalesManagerId, null);
  assert.equal(await prisma.leadTask.count({ where: { leadId: leadB } }), 0);
  await issue({ ...selection, managerId: otherManagerId }).expect(409);
  await issue({ managerId, rows: [row("row-b")] }).expect(201);
  assert.match((await prisma.leadTask.findFirstOrThrow({ where: { leadId: leadB } })).title, /контакт семьи/);
  assert.equal((await prisma.lead.findUniqueOrThrow({ where: { id: leadC } })).assignedSalesManagerId, null);

  const schoolRows = () => prisma.schoolLeadImportRow.findMany({ where: { batchId: id }, orderBy: { lineNumber: "asc" } });
  const originalRows = await schoolRows();
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(firstContactAt) + 60_000 });
  const transfer = { expectedManagerId: managerId, managerId: otherManagerId, requestId: randomUUID() };
  const moved = await reassign(leadA, transfer, director.id).expect(200);
  assert.equal(moved.body.transferredTaskCount, 1);
  assert.equal(moved.body.managerId, otherManagerId);
  assert.equal((await detail(leadA, otherManagerId).expect(200)).body.salesStage, "SCHOOL_BASE");
  await detail(leadA).expect(404);
  const transferredTask = await prisma.leadTask.findUniqueOrThrow({ where: { id: task.id } });
  assert.equal(transferredTask.assigneeId, otherManagerId);
  assert.deepEqual(transferredTask.dueAt, task.dueAt);
  const transferredStatus = (await api("get", endpoint).expect(200)).body.rows[0];
  assert.equal(transferredStatus.currentManagerId, otherManagerId);
  assert.equal(transferredStatus.assignment.managerId, managerId);
  assert.equal(transferredStatus.assignment.firstContactDueAt, firstContactAt);
  assert.equal(transferredStatus.assignable, false);
  assert.deepEqual(await schoolRows(), originalRows);
  await issue(selection).expect(201);
  assert.equal((await prisma.lead.findUniqueOrThrow({ where: { id: leadA } })).assignedSalesManagerId, otherManagerId);
});

test("HTTP: managers may transfer a colleague’s open Sales work, keeping history and notifying the new owner once", async () => {
  const createUser = (code: string) =>
    prisma.user.create({
      data: { firstname: "Sales", lastname: "Transfer", email: `${randomUUID()}@example.test`, password: "unused", role: { connect: { code } } },
    });
  const [director, expert, thirdManager] = await Promise.all([createUser("SALES_DIRECTOR"), createUser("EXPERT"), createUser("SALES_MANAGER")]);
  const past = new Date(Date.now() - 86_400_000);
  const future = new Date(Date.now() + 86_400_000);
  const lead = await prisma.lead.create({
    data: { assignedSalesManagerId: managerId, assignedExpertUserId: expert.id, acceptedAt: past, phoneNumber: "+77075551234", status: "RECALL", salesStage: "POTENTIAL_CLIENT" },
  });
  const invitation = await prisma.leadMeetingInvitation.create({
    data: { leadId: lead.id, salesManagerId: managerId, expiresAt: future, booking: {}, roomName: randomUUID() },
  });
  const callData = { leadId: lead.id, salesManagerId: managerId, expertUserId: expert.id };
  const call = await prisma.leadExpertCall.create({
    data: { ...callData, status: "CONFIRMED", startTime: future, endTime: new Date(+future + 3_600_000), invitationId: invitation.id },
  });
  const previousCall = await prisma.leadExpertCall.create({ data: { ...callData, status: "COMPLETED", startTime: past, endTime: past, completedAt: past } });
  const task = { leadId: lead.id, assigneeId: managerId, title: "Связаться с семьёй", dueAt: future };
  const key = `CALL:${call.id}:1:CONFIRM_TWO_HOURS_BEFORE`;
  const tasks = await Promise.all(
    [
      task,
      { ...task, automationKey: key, expertCallId: call.id },
      { ...task, dueAt: past },
      { ...task, completedAt: past },
      { ...task, cancelledAt: past },
      { ...task, assigneeId: expert.id, expertCallId: call.id },
      { ...task, automationKey: `CALL:${call.id}:1:MEETING`, expertCallId: call.id },
      { ...task, automationKey: "SUPPORT_HANDOFF:EXPERT:1" },
      { ...task, automationKey: "SUPPORT_HANDOFF:MATERIALS:1" },
    ].map(data => prisma.leadTask.create({ data })),
  );
  const callback = await prisma.leadCallback.create({ data: { leadId: lead.id, salesManagerId: managerId, scheduledFor: past } });
  const overdueCallback = await prisma.leadCallback.create({
    data: { leadId: lead.id, salesManagerId: managerId, scheduledFor: past, status: "CANCELLED", cancelledAt: past },
  });
  const notice = { leadId: lead.id, userId: managerId, channel: "IN_APP", status: "PENDING", content: "", scheduledFor: future };
  const reminders = await Promise.all(
    [
      { ...notice, type: "LEAD_CALLBACK_REMINDER", metadata: { callbackId: callback.id }, scheduledFor: past },
      { ...notice, type: "LEAD_CONSULTATION_CONFIRMATION_REMINDER", deliveryKey: key + ":REMINDER" },
      { ...notice, type: "LEAD_CALLBACK_REMINDER", metadata: { callbackId: callback.id }, status: "SENT", sentAt: past },
      { ...notice, type: "LEAD_CALLBACK_REMINDER", metadata: { callbackId: overdueCallback.id }, scheduledFor: past },
    ].map(data => prisma.notificationLog.create({ data })),
  );
  const transfer = { expectedManagerId: managerId, managerId: otherManagerId, requestId: randomUUID() };
  await reassign(lead.id, transfer, expert.id).expect(403);
  await reassign(lead.id, { ...transfer, managerId: expert.id }, director.id).expect(400);
  await reassign(lead.id, { managerId: otherManagerId }, director.id).expect(400);
  await reassign(lead.id, { expectedManagerId: managerId, managerId: otherManagerId }, director.id).expect(400);
  await reassign(2_147_483_648, transfer, director.id).expect(400);
  const [first, second] = await Promise.all([reassign(lead.id, transfer, thirdManager.id).expect(200), reassign(lead.id, transfer, thirdManager.id).expect(200)]);
  assert.deepEqual([first.body.transferredTaskCount, second.body.transferredTaskCount].sort(), [0, 4]);
  await reassign(lead.id, { ...transfer, managerId: thirdManager.id, requestId: randomUUID() }, director.id).expect(409);
  await reassign(lead.id, { ...transfer, managerId: thirdManager.id }, thirdManager.id).expect(409);
  const current = await prisma.lead.findUniqueOrThrow({ where: { id: lead.id } });
  assert.equal(current.assignedSalesManagerId, otherManagerId);
  assert.equal(current.assignedExpertUserId, expert.id);
  assert.equal(current.status, lead.status);
  assert.equal(current.salesStage, lead.salesStage);
  assert.deepEqual(current.acceptedAt, lead.acceptedAt);
  for (const [index, expected] of [otherManagerId, otherManagerId, otherManagerId, managerId, managerId, expert.id, managerId, managerId, otherManagerId].entries()) {
    const task = tasks[index];
    const persisted = await prisma.leadTask.findUniqueOrThrow({ where: { id: task.id } });
    assert.deepEqual(persisted, expected === task.assigneeId ? task : { ...task, assigneeId: expected, updatedAt: persisted.updatedAt });
  }
  assert.equal(await prisma.leadTask.count({ where: { leadId: lead.id } }), tasks.length);
  const movedCallback = await prisma.leadCallback.findUniqueOrThrow({ where: { id: callback.id } });
  assert.deepEqual(movedCallback, { ...callback, salesManagerId: otherManagerId, updatedAt: movedCallback.updatedAt });
  assert.deepEqual(await prisma.leadCallback.findUniqueOrThrow({ where: { id: overdueCallback.id } }), overdueCallback);
  assert.equal((await prisma.leadExpertCall.findUniqueOrThrow({ where: { id: call.id } })).salesManagerId, otherManagerId);
  assert.equal((await prisma.leadMeetingInvitation.findUniqueOrThrow({ where: { id: invitation.id } })).salesManagerId, otherManagerId);
  assert.deepEqual(await prisma.leadExpertCall.findUniqueOrThrow({ where: { id: previousCall.id } }), previousCall);
  for (const [index, expected] of [otherManagerId, otherManagerId, managerId].entries()) {
    const persisted = await prisma.notificationLog.findUniqueOrThrow({ where: { id: reminders[index].id } });
    assert.deepEqual(persisted, { ...reminders[index], userId: expected });
  }
  assert.deepEqual(await prisma.notificationLog.findUniqueOrThrow({ where: { id: reminders[3].id } }), { ...reminders[3], status: "CANCELLED" });
  const activity = await prisma.leadActivity.findMany({ where: { leadId: lead.id, type: "LEAD_RESPONSIBLE_CHANGED" } });
  assert.equal(activity.length, 1);
  assert.equal(activity[0].actorUserId, thirdManager.id);
  assert.deepEqual(activity[0].metadata, {
    previousManagerId: managerId,
    managerId: otherManagerId,
    requestId: transfer.requestId,
    transferredTaskCount: 4,
    transferredCallbackCount: 1,
    transferredConsultationCount: 1,
  });
  const notices = await prisma.notificationLog.findMany({ where: { leadId: lead.id, type: assignmentNoticeType } });
  assert.equal(notices.length, 1);
  assert.equal(notices[0].userId, otherManagerId);
  assert.equal(notices[0].status, "SENT");
  assert.deepEqual(notices[0].metadata, { params: { leadId: lead.id, transferredTaskCount: 4, overdueTaskCount: 1 } });
  assert.deepEqual(
    publishedNotifications.filter(event => event.notification.leadId === lead.id && event.notification.type === assignmentNoticeType).map(event => event.userId),
    [otherManagerId],
  );
  assert.equal((await prisma.wazzupAccess.findUniqueOrThrow({ where: { userId: managerId } })).revocationPending, true);
});

test("a manager can choose an eligible colleague or take a deal and edit it as its new owner", async () => {
  const lead = await prisma.lead.create({ data: { assignedSalesManagerId: otherManagerId, salesStage: "ASSIGNED" } });
  const candidates = (await request(app.getHttpServer()).get("/api/v1/sales/responsible-managers").set("Authorization", authorization(managerId)).query({ limit: 100 }).expect(200))
    .body.data;
  for (const id of [managerId, otherManagerId]) assert(candidates.some((user: { id: number }) => user.id === id));
  await edit(lead.id, { dealName: "Team deal" }).expect(404);
  const change = { expectedManagerId: otherManagerId, managerId, requestId: randomUUID() };
  assert.equal((await reassign(lead.id, change, managerId).expect(200)).body.changed, true);
  assert.equal((await reassign(lead.id, change, managerId).expect(200)).body.changed, false);
  await edit(lead.id, { dealName: "Team deal" }).expect(200);
  await edit(lead.id, { dealName: "Old owner" }, otherManagerId).expect(404);
  await detail(lead.id, otherManagerId).expect(404);
});

test("revoking reassignment permission preserves owner-only reads and blocks manager selection and transfers", async () => {
  const lead = await prisma.lead.create({ data: { assignedSalesManagerId: otherManagerId } });
  const permission = { code: "SALES_LEADS_REASSIGN" };
  const role = { code: "SALES_MANAGER" };
  await prisma.role.update({ where: role, data: { permissions: { disconnect: permission } } });
  try {
    await detail(lead.id).expect(404);
    await request(app.getHttpServer()).get("/api/v1/sales/responsible-managers").set("Authorization", authorization(managerId)).expect(403);
    await reassign(lead.id, { expectedManagerId: otherManagerId, managerId, requestId: randomUUID() }, managerId).expect(403);
    await detail(lead.id).expect(404);
  } finally {
    await prisma.role.update({ where: role, data: { permissions: { connect: permission } } });
  }
});

test("HTTP: competing reassignments preserve the paid contract, and a retry after a return cannot reapply the old change", async () => {
  const makeUser = (code: "SALES_DIRECTOR" | "SALES_MANAGER" | "STUDENT") =>
    prisma.user.create({
      data: { firstname: "Sales", lastname: "Transfer", email: `${randomUUID()}@example.test`, password: "unused", role: { connect: { code } } },
    });
  await prisma.role.upsert({ where: { code: "STUDENT" }, create: { code: "STUDENT", name: "Student" }, update: {} });
  const [director, anotherManager, student] = await Promise.all([makeUser("SALES_DIRECTOR"), makeUser("SALES_MANAGER"), makeUser("STUDENT")]);
  const paidAt = new Date(Date.now() - 86_400_000);
  const contract = await prisma.contract.create({
    data: {
      studentId: student.id,
      contractNumber: randomUUID(),
      subscriptionTier: "EXPERT_MENTORSHIP",
      status: "PAID",
      price: 150000,
      paidAt,
      studentSignedAt: paidAt,
      installments: { create: { number: 1, amount: 150000, dueDate: paidAt, paidAt, confirmedAt: paidAt, confirmedByUserId: director.id } },
    },
    include: { installments: true },
  });
  const lead = await prisma.lead.create({
    data: { assignedSalesManagerId: managerId, studentId: student.id, contractId: contract.id, status: "CONVERTED", salesStage: "PREPAYMENT_RECEIVED" },
  });
  const targets = [otherManagerId, anotherManager.id].map(id => ({ expectedManagerId: managerId, managerId: id, requestId: randomUUID() }));
  const responses = await Promise.all(targets.map(dto => reassign(lead.id, dto, director.id)));
  assert.deepEqual(responses.map(r => r.status).sort(), [200, 409]);
  const winner = targets[responses.findIndex(response => response.status === 200)];
  const declarations = { leadId: lead.id, type: "LEAD_RESPONSIBLE_CHANGED" };
  const notices = { leadId: lead.id, type: assignmentNoticeType };
  assert.equal(await prisma.leadActivity.count({ where: declarations }), 1);
  assert.equal(await prisma.notificationLog.count({ where: notices }), 1);
  assert.equal((await prisma.lead.findUniqueOrThrow({ where: { id: lead.id } })).assignedSalesManagerId, winner.managerId);
  await reassign(lead.id, { expectedManagerId: winner.managerId, managerId, requestId: randomUUID() }, director.id).expect(200);
  await reassign(lead.id, winner, director.id).expect(409);
  const final = await prisma.lead.findUniqueOrThrow({ where: { id: lead.id } });
  const { updatedAt, ...snapshot } = lead;
  assert.deepEqual({ ...final, updatedAt }, { ...snapshot, updatedAt });
  assert.deepEqual(await prisma.contract.findUniqueOrThrow({ where: { id: contract.id }, include: { installments: true } }), contract);
  assert.equal(await prisma.leadActivity.count({ where: declarations }), 2);
  assert.equal(await prisma.notificationLog.count({ where: notices }), 2);
});

test("HTTP: a database failure recording the assignment notification rolls the entire reassignment back", async () => {
  const director = await prisma.user.create({
    data: { firstname: "Sales", lastname: "Director", email: `${randomUUID()}@example.test`, password: "unused", role: { connect: { code: "SALES_DIRECTOR" } } },
  });
  const source = await prisma.user.create({
    data: { firstname: "Sales", lastname: "Rollback", email: `${randomUUID()}@example.test`, password: "unused", role: { connect: { code: "SALES_MANAGER" } } },
  });
  const past = new Date(Date.now() - 86_400_000);
  const future = new Date(Date.now() + 86_400_000);
  const lead = await prisma.lead.create({ data: { assignedSalesManagerId: source.id, salesStage: "ASSIGNED", acceptedAt: past, phoneNumber: "+77075551235" } });
  const task = await prisma.leadTask.create({ data: { leadId: lead.id, assigneeId: source.id, title: "Первый контакт", dueAt: past, automationKey: "FIRST_CONTACT" } });
  const callback = await prisma.leadCallback.create({ data: { leadId: lead.id, salesManagerId: source.id, scheduledFor: future } });
  const notice = await prisma.notificationLog.create({
    data: {
      leadId: lead.id,
      userId: source.id,
      channel: "IN_APP",
      type: "LEAD_CALLBACK_REMINDER",
      status: "PENDING",
      content: "",
      scheduledFor: future,
      metadata: { callbackId: callback.id },
    },
  });
  const access = () => prisma.wazzupAccess.findUnique({ where: { userId: source.id } });
  assert.equal(await access(), null);
  const dto = { expectedManagerId: source.id, managerId: otherManagerId, requestId: randomUUID() };
  await prisma.$executeRaw`CREATE FUNCTION "testRejectAssignmentNotice"() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'injected assignment notification failure'; END;
  $$`;
  try {
    await prisma.$executeRaw`CREATE TRIGGER "testRejectAssignmentNotice" BEFORE INSERT ON "NotificationLog"
      FOR EACH ROW WHEN (NEW."type" = 'LEAD_RESPONSIBLE_ASSIGNED') EXECUTE FUNCTION "testRejectAssignmentNotice"()`;
    await reassign(lead.id, dto, director.id).expect(500);
    assert.deepEqual(await prisma.lead.findUniqueOrThrow({ where: { id: lead.id } }), lead);
    assert.deepEqual(await prisma.leadTask.findUniqueOrThrow({ where: { id: task.id } }), task);
    assert.deepEqual(await prisma.leadCallback.findUniqueOrThrow({ where: { id: callback.id } }), callback);
    assert.deepEqual(await prisma.notificationLog.findUniqueOrThrow({ where: { id: notice.id } }), notice);
    assert.equal(await access(), null);
    assert.equal(await prisma.leadActivity.count({ where: { leadId: lead.id } }), 0);
    assert.equal(publishedNotifications.filter(event => event.notification.leadId === lead.id).length, 0);
  } finally {
    await prisma.$executeRaw`DROP TRIGGER IF EXISTS "testRejectAssignmentNotice" ON "NotificationLog"`;
    await prisma.$executeRaw`DROP FUNCTION "testRejectAssignmentNotice"()`;
  }
  await reassign(lead.id, dto, director.id).expect(200);
  assert.equal((await access())?.revocationPending, true);
  assert.equal(await prisma.notificationLog.count({ where: { leadId: lead.id, type: assignmentNoticeType } }), 1);
});

test("HTTP: Sales catalogs and filters keep the original source separate from the current contact channel", async () => {
  const api = (path: string, actorId = managerId) => request(app.getHttpServer()).get(`/api/v1/sales/${path}`).set("Authorization", authorization(actorId));
  const sources = (await api("lead-sources").expect(200)).body;
  for (const [code, name] of [
    ["whatsapp", "WhatsApp"],
    ["phone-call", "Звонок"],
    ["school-base", "Школьная база"],
  ])
    assert.equal(sources.find(source => source.code === code)?.name, name);
  const channels = (await api("lead-channels").expect(200)).body;
  assert(channels.some(channel => channel.code === "WHATSAPP" && channel.name === "WhatsApp"));
  assert(channels.some(channel => channel.code === "PHONE" && channel.name === "Звонок"));
  const origin = await prisma.leadSource.findUniqueOrThrow({ where: { code: "whatsapp" } });
  const lead = await prisma.lead.create({ data: { assignedSalesManagerId: managerId, salesStage: "ASSIGNED", originSourceId: origin.id } });
  const unassigned = await prisma.lead.create({ data: { salesStage: "UNPROCESSED", originSourceId: origin.id, contactChannel: "PHONE" } });
  await edit(lead.id, { contactChannel: "PHONE" }, otherManagerId).expect(404);
  const edited = (await edit(lead.id, { contactChannel: "PHONE" }).expect(200)).body;
  assert.equal(edited.originSource.code, "whatsapp");
  assert.equal(edited.contactChannel, "PHONE");
  const list = (id: number, query: object) => api("leads").query({ search: id, ...query });
  assert.equal((await list(lead.id, { source: "whatsapp", contactChannel: "PHONE" }).expect(200)).body.meta.total, 1);
  assert.equal((await list(lead.id, { source: "phone-call", contactChannel: "PHONE" }).expect(200)).body.meta.total, 0);
  assert.equal((await list(unassigned.id, { contactChannel: "PHONE" }).expect(200)).body.meta.total, 0);
  await list(lead.id, { contactChannel: "INVALID" }).expect(400);
  await edit(lead.id, { contactChannel: "INVALID" }).expect(400);
  const cleared = (await edit(lead.id, { contactChannel: null }).expect(200)).body;
  assert.equal(cleared.contactChannel, null);
  assert.equal(cleared.originSource.code, "whatsapp");
});

after(async () => {
  await app?.close();
  await prisma.$disconnect();
  if (originalSecret === undefined) delete process.env.JWT_SECRET;
  else process.env.JWT_SECRET = originalSecret;
});

test("the Sales queue hides contact data until exactly one manager claims the lead", async () => {
  const input = { ...payload(), firstName: `Private-${randomUUID()}`, phone: "+7 (771) 002-01-30" };
  const created = await post(input).expect(201);
  const leadId = created.body.leadId;
  const email = `${randomUUID()}@example.test`;
  const lead = await prisma.lead.update({ where: { id: leadId }, data: { email } });
  const list = (search: string) => request(app.getHttpServer()).get(salesPath).query({ search }).set("Authorization", authorization(managerId));
  const preview = { id: leadId, status: "NEW", salesStage: "UNPROCESSED", title: `Сделка #${leadId}`, dealName: `Сделка #${leadId}`, createdAt: lead.createdAt.toISOString() };
  const byId = await list(String(leadId)).expect(200);
  assert.deepEqual(
    byId.body.data.find((row: { id: number }) => row.id === leadId),
    preview,
  );
  await detail(leadId).expect(200, preview);
  await request(app.getHttpServer()).get(`${salesPath}/${leadId}/activities`).set("Authorization", authorization(managerId)).expect(404);
  for (const search of [input.firstName, input.phone, email]) {
    const found = await list(search).expect(200);
    assert.equal(found.body.meta.total, 0);
  }

  const ownDeal = await prisma.lead.create({ data: { status: "RECALL", assignedSalesManagerId: managerId } });
  const otherDeal = await prisma.lead.create({ data: { status: "RECALL", assignedSalesManagerId: otherManagerId } });
  const unassignedDeal = await prisma.lead.create({ data: { status: "RECALL" } });
  const all = await request(app.getHttpServer()).get(salesPath).query({ limit: 100 }).set("Authorization", authorization(managerId)).expect(200);
  const ids = all.body.data.map((row: { id: number }) => row.id);
  assert(ids.includes(ownDeal.id));
  assert(!ids.includes(otherDeal.id));
  assert(!ids.includes(unassignedDeal.id));

  const managers = [managerId, otherManagerId];
  const outcomes = await Promise.all(managers.map(id => accept(leadId, id)));
  assert.deepEqual(outcomes.map(result => result.status).sort(), [200, 409]);
  const winner = outcomes.findIndex(result => result.status === 200);
  assert.equal(outcomes[winner].body.salesStage, "ASSIGNED");
  assert.equal(outcomes[winner].body.tasks.length, 0);
  const owned = await detail(leadId, managers[winner]).expect(200);
  assert.equal(owned.body.phoneNumber, "+77710020130");
  assert.equal(owned.body.email, email);
  assert.deepEqual(owned.body.submissions[0].rawPayload, input);
  assert.deepEqual(owned.body.tasks, outcomes[winner].body.tasks);
  await detail(leadId, managers[1 - winner]).expect(404);
  assert.equal(await prisma.leadActivity.count({ where: { leadId, type: "LEAD_ACCEPTED" } }), 1);
  const tasks = await prisma.leadTask.findMany({ where: { leadId } });
  assert.equal(tasks.length, 0);
  const history = (await request(app.getHttpServer()).get(`${salesPath}/${leadId}/activities`).set("Authorization", authorization(managers[winner])).expect(200)).body.data;
  assert.equal(history.find((event: { type: string }) => event.type === "LEAD_ACCEPTED").data.managerId, managers[winner]);
  assert.deepEqual(history.find((event: { type: string }) => event.type === "LEAD_SALES_STAGE_CHANGED").data, { from: "UNPROCESSED", to: "ASSIGNED", reason: null });
});

test("claim records the first-contact deadline without creating a task", async t => {
  const lead = await prisma.lead.create({ data: { displayName: "Existing queue lead", phoneNumber: "+77710020131" } });
  await prisma.salesWorkdayOverride.createMany({
    data: [
      { managerId, date: new Date("2026-11-28"), isWorking: false },
      { managerId, date: new Date("2026-11-29"), isWorking: true },
    ],
  });
  try {
    t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-11-28T04:00:00Z") });
    const claimed = await accept(lead.id).expect(200);
    assert.equal(claimed.body.salesStage, "ASSIGNED");
    assert.equal(claimed.body.status, "NEW");
    assert.equal(claimed.body.acceptedAt, "2026-11-28T04:00:00.000Z");
    assert.deepEqual(claimed.body.tasks, []);
    const activity = await prisma.leadActivity.findFirstOrThrow({ where: { leadId: lead.id, type: "LEAD_ACCEPTED" } });
    assert.equal((activity.metadata as { firstContactDueAt: string }).firstContactDueAt, "2026-11-29T05:15:00.000Z");
    await accept(lead.id).expect(409);
    assert.equal(await prisma.leadTask.count({ where: { leadId: lead.id } }), 0);
  } finally {
    t.mock.timers.reset();
    await prisma.salesWorkdayOverride.deleteMany({ where: { managerId } });
  }
});

test("failure to record the assignment rolls back the claim", async () => {
  const lead = await prisma.lead.create({ data: { displayName: "Rollback fixture" } });
  // Reject new activity writes without changing existing rows.
  await prisma.$executeRaw`ALTER TABLE "LeadActivity" ADD CONSTRAINT "test_reject_first_contact" CHECK (false) NOT VALID`;
  try {
    await accept(lead.id).expect(500);
    assert.deepEqual(await prisma.lead.findUniqueOrThrow({ where: { id: lead.id } }), lead);
    assert.equal(await prisma.leadActivity.count({ where: { leadId: lead.id } }), 0);
    assert.equal(await prisma.leadTask.count({ where: { leadId: lead.id } }), 0);
  } finally {
    await prisma.$executeRaw`ALTER TABLE "LeadActivity" DROP CONSTRAINT "test_reject_first_contact"`;
  }
  await accept(lead.id).expect(200);
});

test("Sales paginates a commercial stage using the same scope for rows and total", async () => {
  const prefix = `stage-${randomUUID()}`;
  const source = await prisma.leadSource.findUniqueOrThrow({ where: { code: "express" } });
  const otherSource = await prisma.leadSource.findUniqueOrThrow({ where: { code: "office-manual" } });
  const base = { displayName: prefix, originSourceId: source.id, assignedSalesManagerId: managerId, salesStage: "ASSIGNED" as const };
  const first = await prisma.lead.create({ data: { ...base, status: "RECALL" } });
  const second = await prisma.lead.create({ data: base });
  const colleague = await prisma.lead.create({ data: { ...base, assignedSalesManagerId: otherManagerId } });
  await prisma.lead.createMany({
    data: [
      { ...base, salesStage: null },
      { ...base, deletedAt: new Date() },
      { ...base, originSourceId: otherSource.id },
    ],
  });
  const list = (query: object) => request(app.getHttpServer()).get(salesPath).query(query).set("Authorization", authorization(managerId));
  const params = { salesStage: "ASSIGNED", source: source.code, search: prefix, limit: 1 };
  const page = await list(params).expect(200);
  assert.deepEqual(page.body.meta, { page: 1, limit: 1, total: 2, totalPages: 2 });
  assert.equal(page.body.data[0].id, second.id);
  assert.notEqual(page.body.data[0].id, colleague.id);
  assert.equal(page.body.data[0].salesStage, "ASSIGNED");
  const otherPage = await list({ ...params, page: 2 }).expect(200);
  assert.equal(otherPage.body.data[0].id, first.id);
  const withLeadStatus = await list({ ...params, status: "RECALL" }).expect(200);
  assert.equal(withLeadStatus.body.meta.total, 1);
  assert.equal(withLeadStatus.body.data[0].id, first.id);
  await list({ salesStage: "unknown" }).expect(400);

  const queueSource = await prisma.leadSource.create({ data: { code: prefix, name: "Queue fixture" } });
  const queueLead = await prisma.lead.create({ data: { salesStage: null, displayName: "Hidden contact", originSourceId: queueSource.id } });
  const queueQuery = { source: queueSource.code, search: String(queueLead.id) };
  const queue = await list({ ...queueQuery, salesStage: "UNPROCESSED" }).expect(200);
  assert.equal(queue.body.meta.total, 1);
  assert.deepEqual(queue.body.data, [
    {
      id: queueLead.id,
      status: "NEW",
      salesStage: "UNPROCESSED",
      title: `Сделка #${queueLead.id}`,
      dealName: `Сделка #${queueLead.id}`,
      createdAt: queueLead.createdAt.toISOString(),
    },
  ]);
  const wrongColumn = await list({ ...queueQuery, salesStage: "ASSIGNED" }).expect(200);
  assert.equal(wrongColumn.body.meta.total, 0);

  const paid = await prisma.lead.create({ data: { ...base, status: "CONVERTED", salesStage: "PREPAYMENT_RECEIVED" } });
  const paidColumn = await list({ ...params, salesStage: "PREPAYMENT_RECEIVED" }).expect(200);
  assert.equal(paidColumn.body.meta.total, 1);
  assert.equal(paidColumn.body.data[0].id, paid.id);
});

test("Sales rows show the earliest open task and each manager's task progress", async () => {
  const lead = await prisma.lead.create({ data: { assignedSalesManagerId: managerId, salesStage: "ASSIGNED" } });
  const overdue = new Date("2000-01-02T09:30:00Z");
  const next = await prisma.leadTask.create({ data: { leadId: lead.id, assigneeId: managerId, title: "First overdue task", dueAt: overdue } });
  await prisma.leadTask.createMany({
    data: [
      { leadId: lead.id, assigneeId: managerId, title: "Same deadline", dueAt: overdue },
      { leadId: lead.id, assigneeId: managerId, title: "Done", dueAt: new Date("2000-01-01"), completedAt: overdue },
      { leadId: lead.id, assigneeId: otherManagerId, title: "Other assignee", dueAt: new Date("2000-01-01") },
    ],
  });
  const getRow = async (leadId: number) =>
    (
      await request(app.getHttpServer())
        .get(salesPath)
        .query({ search: String(leadId) })
        .set("Authorization", authorization(managerId))
        .expect(200)
    ).body.data[0];
  const row = await getRow(lead.id);
  assert.deepEqual(row.nextTask, { id: next.id, title: next.title, dueAt: overdue.toISOString() });
  assert.deepEqual(row.taskProgress, { completed: 1, total: 3 });

  await prisma.leadTask.updateMany({ where: { leadId: lead.id, assigneeId: managerId }, data: { completedAt: overdue } });
  const completed = await getRow(lead.id);
  assert.equal(completed.nextTask, null);
  assert.deepEqual(completed.taskProgress, { completed: 3, total: 3 });

  const emptyLead = await prisma.lead.create({ data: { assignedSalesManagerId: managerId } });
  const empty = await getRow(emptyLead.id);
  assert.equal(empty.nextTask, null);
  assert.deepEqual(empty.taskProgress, { completed: 0, total: 0 });
});

test("Sales manages its manual tasks and sees the next task and progress in the deal", async () => {
  const lead = await prisma.lead.create({ data: { assignedSalesManagerId: managerId, salesStage: "ASSIGNED" } });
  const another = await prisma.lead.create({ data: { assignedSalesManagerId: managerId, salesStage: "ASSIGNED" } });
  const taskPath = `${salesPath}/${lead.id}/tasks`;
  const create = (body: object, userId = managerId) =>
    request(app.getHttpServer())
      .post(taskPath)
      .set("Authorization", authorization(userId))
      .send({ requestId: randomUUID(), ...body });
  const patch = (id: number, body: object, userId = managerId) => request(app.getHttpServer()).patch(`${taskPath}/${id}`).set("Authorization", authorization(userId)).send(body);
  const remove = (id: number, userId = managerId) => request(app.getHttpServer()).delete(`${taskPath}/${id}`).set("Authorization", authorization(userId));
  const dueAt = "2037-04-12T10:30:00+05:00";

  await create({ title: "Call", dueAt }, otherManagerId).expect(404);
  for (const body of [
    { title: "  ", dueAt },
    { title: "Call", dueAt: "2037-04-12" },
    { title: "Call", dueAt: "2037-04-12T10:30:00" },
  ])
    await create(body).expect(400);
  const first = (await create({ title: "  Позвонить семье  ", dueAt }).expect(201)).body;
  const second = (await create({ title: "Уточнить запрос", dueAt: "2037-04-13T05:30:00Z" }).expect(201)).body;
  assert.equal(first.title, "Позвонить семье");
  assert.equal(first.dueAt, "2037-04-12T05:30:00.000Z");
  assert.equal(first.assigneeId, managerId);
  assert.equal(first.leadId, lead.id);
  assert.equal(first.completedAt, null);

  await patch(first.id, { completed: true }, otherManagerId).expect(404);
  await remove(first.id, otherManagerId).expect(404);
  await request(app.getHttpServer()).patch(`${salesPath}/${another.id}/tasks/${first.id}`).set("Authorization", authorization(managerId)).send({ completed: true }).expect(404);
  await patch(first.id, {}).expect(400);
  await patch(first.id, { completed: "true" }).expect(400);
  await patch(first.id, { completed: null }).expect(400);
  await patch(first.id, { title: null }).expect(400);
  const initial = (await detail(lead.id).expect(200)).body;
  assert.deepEqual(
    initial.tasks.map((task: { id: number }) => task.id),
    [first.id, second.id],
  );
  assert.deepEqual(initial.nextTask, { id: first.id, title: first.title, dueAt: first.dueAt });
  assert.deepEqual(initial.taskProgress, { completed: 0, total: 2 });

  const rescheduled = (await patch(first.id, { title: "Позвонить родителю", dueAt: "2037-04-14T05:30:00Z" }).expect(200)).body;
  assert.equal(rescheduled.title, "Позвонить родителю");
  assert.equal((await detail(lead.id).expect(200)).body.nextTask.id, second.id);
  const completions = await Promise.all([patch(second.id, { completed: true }).expect(200), patch(second.id, { completed: true }).expect(200)]);
  assert(completions[0].body.completedAt);
  assert.equal(completions[0].body.completedAt, completions[1].body.completedAt);
  const progress = (await detail(lead.id).expect(200)).body;
  assert.equal(progress.nextTask.id, first.id);
  assert.deepEqual(progress.taskProgress, { completed: 1, total: 2 });
  assert.equal(progress.salesStage, "ASSIGNED");
  const list = (
    await request(app.getHttpServer())
      .get(salesPath)
      .query({ search: String(lead.id) })
      .set("Authorization", authorization(managerId))
      .expect(200)
  ).body;
  const row = list.data.find((deal: { id: number }) => deal.id === lead.id);
  assert.deepEqual(row.nextTask, progress.nextTask);
  assert.deepEqual(row.taskProgress, progress.taskProgress);
  assert.equal((await patch(second.id, { completed: false }).expect(200)).body.completedAt, null);
  await remove(first.id).expect(204);
  await remove(first.id).expect(404);
  assert.deepEqual((await detail(lead.id).expect(200)).body.taskProgress, { completed: 0, total: 1 });
  const activities = (await request(app.getHttpServer()).get(`${salesPath}/${lead.id}/activities`).set("Authorization", authorization(managerId)).expect(200)).body.data;
  assert.equal(activities.filter((item: { type: string }) => ["LEAD_TASK_UPDATED", "LEAD_TASK_COMPLETED", "LEAD_TASK_REOPENED"].includes(item.type)).length, 3);
  const deleted = activities.filter((item: { type: string }) => item.type === "LEAD_TASK_CANCELLED");
  assert.equal(deleted.length, 1);
  assert.equal(deleted[0].data.after.title, rescheduled.title);
  assert.equal(deleted[0].data.after.dueAt, rescheduled.dueAt);
});

test("My tasks filters and paginates private tasks with their deals and protects automatic tasks", async () => {
  const queued = await prisma.lead.create({ data: { displayName: "Unassigned" } });
  await request(app.getHttpServer())
    .post(`${salesPath}/${queued.id}/tasks`)
    .set("Authorization", authorization(managerId))
    .send({ requestId: randomUUID(), title: "Call", dueAt: "2036-12-01T00:00:00Z" })
    .expect(404);
  await accept(queued.id).expect(200);
  const automatic = await prisma.leadTask.create({
    data: { leadId: queued.id, assigneeId: managerId, title: "Первый контакт", dueAt: new Date("2036-12-01T00:00:00Z"), automationKey: "FIRST_CONTACT" },
  });
  const autoPath = `${salesPath}/${queued.id}/tasks/${automatic.id}`;
  const token = authorization(managerId);
  await request(app.getHttpServer()).patch(autoPath).set("Authorization", token).send({ title: "Move", dueAt: "2036-12-01T00:00:00Z" }).expect(409);
  const done = (await request(app.getHttpServer()).patch(autoPath).set("Authorization", token).send({ completed: true }).expect(200)).body;
  assert(done.completedAt);
  assert.equal(done.dueAt, automatic.dueAt.toISOString());
  await request(app.getHttpServer()).delete(autoPath).set("Authorization", authorization(otherManagerId)).expect(404);
  await request(app.getHttpServer()).delete(autoPath).set("Authorization", token).expect(204);
  assert((await prisma.leadTask.findUniqueOrThrow({ where: { id: automatic.id } })).cancelledAt);

  const lead = await prisma.lead.create({ data: { assignedSalesManagerId: managerId, salesStage: "ASSIGNED", studentName: "Тест", cityOverride: "Шымкент" } });
  const foreign = await prisma.lead.create({ data: { assignedSalesManagerId: otherManagerId } });
  const archived = await prisma.lead.create({ data: { assignedSalesManagerId: managerId, deletedAt: new Date() } });
  const from = "2038-07-02T00:00:00+05:00";
  const end = "2038-07-03T00:00:00+05:00";
  const startTime = new Date(from);
  const data = { leadId: lead.id, assigneeId: managerId, title: "00:00", dueAt: startTime };
  const first = await prisma.leadTask.create({ data });
  const second = await prisma.leadTask.create({ data: { ...data, title: "Done", completedAt: startTime } });
  await prisma.leadTask.createMany({
    data: [
      { ...data, dueAt: new Date(end) },
      { ...data, dueAt: new Date(startTime.getTime() - 1) },
      { ...data, assigneeId: otherManagerId },
      { ...data, leadId: foreign.id },
      { ...data, leadId: archived.id },
    ],
  });
  const get = (query: object) => request(app.getHttpServer()).get(salesTasksPath).set("Authorization", token).query(query);
  const query = { dueFrom: from, dueTo: end, limit: 1 };
  const page = (await get(query).expect(200)).body;
  assert.deepEqual(page.meta, { page: 1, limit: 1, total: 2, totalPages: 2 });
  assert.equal(page.data[0].id, first.id);
  assert.equal(page.data[0].lead.id, lead.id);
  assert.equal(page.data[0].lead.title, `Сделка #${lead.id}`);
  assert.deepEqual(page.data[0].lead.taskProgress, { completed: 1, total: 4 });
  assert.equal((await get({ ...query, page: 2 }).expect(200)).body.data[0].id, second.id);
  assert.deepEqual(
    (await get({ ...query, completed: false }).expect(200)).body.data.map((task: { id: number }) => task.id),
    [first.id],
  );
  assert.deepEqual(
    (await get({ ...query, completed: true }).expect(200)).body.data.map((task: { id: number }) => task.id),
    [second.id],
  );
  await get({ dueFrom: end, dueTo: from }).expect(400);
  await get({ completed: "yes" }).expect(400);
  await request(app.getHttpServer()).get(salesTasksPath).expect(401);
});

test("Sales lists project city from latest questionnaires for owned deals without exposing raw payloads", async () => {
  const prefix = `city-${randomUUID()}`;
  const source = await prisma.leadSource.findUniqueOrThrow({ where: { code: "office-manual" } });
  const snapshots = [
    { raw: { locale: "ru" }, normalized: { questionnaire: { answers: [{ questionId: "city", answerText: "Алматы", optionIds: ["almaty"] }] } }, city: "Алматы" },
    { raw: { locale: "kk", answers: [{ questionId: "city", optionIds: ["astana"] }] }, city: "Астана" },
    { raw: { answers: [{ question: "Из какого вы города?", answer: "  Шымкент  " }] }, city: "Шымкент" },
    { raw: { answers: [{ questionText: "Сен қай қаладансың?", answerText: "Ақтау" }] }, city: "Ақтау" },
    { raw: { answers: [{ questionId: "city", optionIds: ["other"], freeText: "  Қарағанды  " }] }, city: "Қарағанды" },
    { raw: { answers: [{ questionId: "grade", optionIds: ["10"] }] }, city: null },
    { raw: { answers: "malformed" }, city: null },
    { raw: { answers: [{ questionId: "city", answerText: "   " }] }, city: null },
    { raw: { answers: [{ questionId: "city", optionIds: ["other"], freeText: "   " }] }, city: null },
    { raw: { answers: [{ questionId: null, question: "Из какого вы города?", answer: "Актау" }] }, city: "Актау" },
    { raw: {}, city: null },
  ];
  const expected = new Map<number, string | null>();
  for (const [index, snapshot] of snapshots.entries()) {
    const lead = await prisma.lead.create({
      data: {
        displayName: `${prefix} ${index}`,
        assignedSalesManagerId: managerId,
        originSourceId: source.id,
        submissions: {
          create: { sourceId: source.id, rawPayload: snapshot.raw, ...("normalized" in snapshot ? { normalizedPayload: snapshot.normalized } : {}), metrics: { score: 20 } },
        },
      },
    });
    expected.set(lead.id, snapshot.city);
  }
  const noCityId = [...expected.keys()].at(-1)!;
  const noSubmission = await prisma.lead.create({ data: { displayName: `${prefix} no questionnaire`, assignedSalesManagerId: managerId, originSourceId: source.id } });
  expected.set(noSubmission.id, null);
  await prisma.leadSubmission.create({
    data: { leadId: noCityId, sourceId: source.id, rawPayload: { answers: [{ questionId: "city", optionIds: ["almaty"] }] }, receivedAt: new Date("2000-01-01") },
  });
  const colleague = await prisma.lead.create({ data: { displayName: `${prefix} colleague`, assignedSalesManagerId: otherManagerId, originSourceId: source.id } });

  const url = `/api/v1/sales/leads?status=NEW&search=${prefix}&limit=100`;
  await request(app.getHttpServer()).get(url).expect(401);
  const studentRole = await prisma.role.upsert({ where: { code: "STUDENT" }, create: { code: "STUDENT", name: "Student" }, update: {} });
  const outsider = await prisma.user.create({ data: { firstname: "City", lastname: "Denied", email: `${randomUUID()}@example.test`, password: "unused", roleId: studentRole.id } });
  await request(app.getHttpServer())
    .get(url)
    .set("Authorization", `Bearer ${jwt.sign({ sub: outsider.id }, { secret, expiresIn: 60 })}`)
    .expect(403);
  const response = await request(app.getHttpServer())
    .get(url)
    .set("Authorization", `Bearer ${jwt.sign({ sub: managerId }, { secret, expiresIn: 60 })}`)
    .expect(200);
  assert.equal(response.body.meta.total, expected.size);
  assert.equal(response.body.data.length, expected.size);
  for (const lead of response.body.data) {
    assert.equal(lead.city, expected.get(lead.id));
    assert.notEqual(lead.id, colleague.id);
    if (lead.id === noSubmission.id) assert.deepEqual(lead.submissions, []);
    else {
      assert.deepEqual(Object.keys(lead.submissions[0]).sort(), ["id", "metrics", "receivedAt"]);
      assert.deepEqual(lead.submissions[0].metrics, { score: 20 });
    }
  }
});

test("Sales can edit the owned deal, audit corrections and preserve its source questionnaire", async () => {
  const {
    body: { leadId },
  } = await post(payload()).expect(201);
  await edit(leadId, { city: "Костанай" }).expect(404);
  await accept(leadId).expect(200);
  const snapshot = await prisma.leadSubmission.findFirstOrThrow({ where: { leadId } });
  const original = (await detail(leadId).expect(200)).body;
  assert.equal(original.grade, "10-сынып");
  assert.deepEqual(original.targetCountryIds, []);
  assert.equal(original.targetCountry, null);
  const changes = { studentName: "Алихан", city: "  Костанай ", grade: "1 курс", branchCode: "almaty", inquiryType: "SCHOOL_BASE", targetCountryIds: [countryIds[0]] };
  await edit(leadId, changes, otherManagerId).expect(404);
  await edit(leadId, { city: "  " }).expect(400);
  await edit(leadId, { branchCode: "astana" }).expect(400);
  await edit(leadId, { targetCountryIds: [2147483647] }).expect(400);
  const updated = (await edit(leadId, changes).expect(200)).body;
  const country = await prisma.country.findUniqueOrThrow({ where: { id: countryIds[0] } });
  assert.equal(updated.title, `Алихан — Костанай — ${country.nameRu || country.nameEn || country.nameKk || country.isoCode}`);
  assert.equal(updated.dealName, updated.title);
  assert.equal(updated.city, "Костанай");
  assert.equal(updated.branchCode, "almaty");
  assert.equal(updated.inquiryType, "SCHOOL_BASE");
  assert.equal(updated.originSourceId, original.originSourceId);
  assert.equal(updated.salesStage, "ASSIGNED");
  assert.equal(updated.grade, "1 курс");
  assert.deepEqual(updated.targetCountryIds, [countryIds[0]]);
  assert.deepEqual(await prisma.leadSubmission.findUniqueOrThrow({ where: { id: snapshot.id } }), snapshot);
  await edit(leadId, changes).expect(200);
  const history = await request(app.getHttpServer()).get(`${salesPath}/${leadId}/activities`).set("Authorization", authorization(managerId)).expect(200);
  const edits = history.body.data.filter((event: { type: string }) => event.type === "LEAD_DETAILS_UPDATED");
  assert.equal(edits.length, 1);
  assert.equal(edits[0].actor.id, managerId);
  assert.deepEqual(edits[0].data.changes.grade, { from: "10-сынып", to: "1 курс" });
  assert.deepEqual(edits[0].data.changes.inquiryType, { from: "INBOUND", to: "SCHOOL_BASE" });
  const reset = (await edit(leadId, { grade: null, targetCountryIds: [] }).expect(200)).body;
  assert.equal(reset.grade, "10-сынып");
  assert.deepEqual(reset.targetCountryIds, []);

  await Promise.all([edit(leadId, { city: "Астана" }).expect(200), edit(leadId, { city: "Семей" }).expect(200)]);
  const timeline = (await request(app.getHttpServer()).get(`${salesPath}/${leadId}/activities`).set("Authorization", authorization(managerId)).expect(200)).body.data;
  const cityEdits = timeline.filter((event: { type: string; data: { changes?: { city?: object } } }) => event.type === "LEAD_DETAILS_UPDATED" && event.data.changes?.city);
  assert.equal(cityEdits.length, 3);
  assert.equal(cityEdits[1].data.changes.city.from, "Костанай");
  assert.equal(cityEdits[0].data.changes.city.from, cityEdits[1].data.changes.city.to);
  assert.equal((await detail(leadId).expect(200)).body.city, cityEdits[0].data.changes.city.to);
});

const completeStageFields = () => ({
  studentName: "Ученик",
  city: "Алматы",
  targetCountryIds: [countryIds[0]],
  studyAbroadPlan: "PREPARING",
  firstName: "Имя",
  lastName: "Фамилия",
  phone: "+77770010020",
  inquiryType: "INBOUND",
  source: "phone-call",
});

test("Sales requires saved card fields, and expert booking for consultation placement without fictitious business facts", async () => {
  const lead = await prisma.lead.create({ data: { assignedSalesManagerId: managerId, salesStage: "ASSIGNED" } });
  const queued = await prisma.lead.create({ data: { salesStage: "UNPROCESSED" } });
  await stage(lead.id, { salesStage: "IN_PROGRESS" }, otherManagerId).expect(404);
  await stage(queued.id, { salesStage: "ASSIGNED" }).expect(404);
  await stage(lead.id, { salesStage: "UNKNOWN" }).expect(400);
  const missing = (await stage(lead.id, { salesStage: "IN_PROGRESS" }).expect(409)).body;
  assert.equal(missing.code, "LEAD_STAGE_FIELDS_REQUIRED");
  assert.equal(missing.targetStage, "IN_PROGRESS");
  for (const field of ["studentName", "city", "targetCountryIds", "studyAbroadPlan", "firstName", "lastName", "phone"]) assert(missing.fields.includes(field), field);
  assert(!missing.fields.includes("originalSourceText"));
  await edit(lead.id, completeStageFields()).expect(200);
  for (const consultationDate of [undefined, new Date(Date.now() + 3600_000).toISOString()]) {
    assert.equal((await stage(lead.id, { salesStage: "CONSULTATION_SCHEDULED", consultationDate }).expect(409)).body.code, "CONSULTATION_BOOKING_REQUIRED");
  }
  const moved = (await stage(lead.id, { salesStage: "IN_PROGRESS", expectedStage: "ASSIGNED" }).expect(200)).body;
  assert.equal(moved.originalSourceText, null);
  assert.equal(moved.source.code, "phone-call");
  await stage(lead.id, { salesStage: "NO_ANSWER", expectedStage: "ASSIGNED" }).expect(409);
  for (const salesStage of ["PREPAYMENT_RECEIVED", "POTENTIAL_CLIENT", "CONSULTATION_COMPLETED", "NO_ANSWER", "SCHOOL_BASE", "IN_PROGRESS", "ASSIGNED", "UNPROCESSED"]) {
    const moved = (await stage(lead.id, { salesStage }).expect(200)).body;
    assert.equal(moved.salesStage, salesStage);
    assert.equal(moved.status, "NEW");
    assert.equal(moved.assignedSalesManagerId, managerId);
  }
  await stage(lead.id, { salesStage: "UNPROCESSED" }).expect(200);
  assert.equal(await prisma.leadExpertCall.count({ where: { leadId: lead.id } }), 0);
  assert.equal(await prisma.leadContactAttempt.count({ where: { leadId: lead.id } }), 0);
  assert.equal(await prisma.leadPaymentReceipt.count({ where: { leadId: lead.id } }), 0);
  assert.equal(await prisma.leadTask.count({ where: { leadId: lead.id } }), 0);
  const events = await prisma.leadActivity.findMany({ where: { leadId: lead.id, type: "LEAD_SALES_STAGE_CHANGED" } });
  assert.equal(events.length, 9);
});

test("ordinary archive accepts a no-answer explanation on an incomplete deal", async () => {
  for (const route of ["stage", "reject"]) {
    const lead = await prisma.lead.create({ data: { assignedSalesManagerId: managerId, salesStage: "ASSIGNED" } });
    const reason = "Не удалось связаться";
    const res = route === "stage" ? await stage(lead.id, { salesStage: "CLOSED_LOST", reason }).expect(200) : await contactApi(lead.id, "reject").send({ reason }).expect(201);
    assert.equal(res.body.salesStage, "CLOSED_LOST");
    assert.equal(res.body.rejectionReason, reason);
  }
});

test("Incomplete deals may be archived and restoration requires the missing fields and reason", async () => {
  const lead = await prisma.lead.create({ data: { assignedSalesManagerId: managerId, salesStage: "ASSIGNED" } });
  const task = await prisma.leadTask.create({ data: { leadId: lead.id, assigneeId: managerId, title: "Internal", dueAt: new Date(Date.now() + 3600_000) } });
  const replies = await Promise.all([stage(lead.id, { salesStage: "CLOSED_LOST" }).expect(200), stage(lead.id, { salesStage: "CLOSED_LOST" }).expect(200)]);
  assert.equal(replies[0].body.status, "REJECTED");
  assert.equal(replies[0].body.rejectionReason, null);
  assert.equal(replies[0].body.rejectedAt, replies[1].body.rejectedAt);
  assert((await prisma.leadTask.findUniqueOrThrow({ where: { id: task.id } })).cancelledAt);
  assert.equal(await prisma.leadActivity.count({ where: { leadId: lead.id, type: "LEAD_REJECTED" } }), 1);
  const missing = (await stage(lead.id, { salesStage: "ASSIGNED" }).expect(409)).body.fields;
  assert(missing.includes("reason"));
  assert(missing.includes("studentName"));
  await edit(lead.id, completeStageFields()).expect(200);
  assert.deepEqual((await stage(lead.id, { salesStage: "ASSIGNED" }).expect(409)).body.fields, ["reason"]);
  const reopened = (await stage(lead.id, { salesStage: "ASSIGNED", reason: "Семья снова обратилась" }).expect(200)).body;
  assert.equal(reopened.status, "NEW");
  assert.equal(reopened.rejectedAt, null);
  assert.equal(reopened.assignedSalesManagerId, managerId);
  const event = await prisma.leadActivity.findFirstOrThrow({ where: { leadId: lead.id, type: "LEAD_SALES_STAGE_CHANGED" }, orderBy: { id: "desc" } });
  assert.equal((event.metadata as { reason: string }).reason, "Семья снова обратилась");
});

test("Changing a working stage preserves a real booking; archiving cancels it", async () => {
  const expert = await prisma.user.create({
    data: { firstname: "Expert", lastname: "Kanban", email: `${randomUUID()}@example.test`, password: "unused", role: { connect: { code: "EXPERT" } } },
  });
  const lead = await prisma.lead.create({
    data: { assignedSalesManagerId: managerId, assignedExpertUserId: expert.id, status: "CALL_SCHEDULED", salesStage: "CONSULTATION_SCHEDULED" },
  });
  await edit(lead.id, completeStageFields()).expect(200);
  const now = Date.now();
  const call = await prisma.leadExpertCall.create({
    data: { leadId: lead.id, salesManagerId: managerId, expertUserId: expert.id, startTime: new Date(now + 3600_000), endTime: new Date(now + 7200_000), status: "CONFIRMED" },
  });
  await stage(lead.id, { salesStage: "IN_PROGRESS" }).expect(200);
  assert.deepEqual(await prisma.leadExpertCall.findUniqueOrThrow({ where: { id: call.id } }), call);
  assert.equal((await detail(lead.id).expect(200)).body.status, "CALL_SCHEDULED");
  await prisma.leadExpertCall.update({ where: { id: call.id }, data: { status: "REQUESTED", shortNotice: true } });
  assert.equal(
    (await stage(lead.id, { salesStage: "CONSULTATION_SCHEDULED", consultationDate: call.startTime.toISOString() }).expect(409)).body.code,
    "CONSULTATION_BOOKING_REQUIRED",
  );
  await prisma.leadExpertCall.update({ where: { id: call.id }, data: { status: "CONFIRMED" } });
  assert.equal((await stage(lead.id, { salesStage: "CONSULTATION_SCHEDULED" }).expect(200)).body.consultationDate, call.startTime.toISOString());
  assert.equal(
    (await stage(lead.id, { salesStage: "CONSULTATION_SCHEDULED", consultationDate: call.endTime.toISOString() }).expect(409)).body.code,
    "CONSULTATION_BOOKING_REQUIRED",
  );
  await stage(lead.id, { salesStage: "CLOSED_LOST" }).expect(200);
  const cancelled = await prisma.leadExpertCall.findUniqueOrThrow({ where: { id: call.id } });
  assert.equal(cancelled.status, "CANCELLED");
  assert.equal(cancelled.startTime.getTime(), call.startTime.getTime());
});

test("Sales records an agreed offer after a held consultation and retries without duplication", async () => {
  const expert = await prisma.user.create({
    data: { firstname: "Fixture", lastname: "Expert", email: `${randomUUID()}@example.test`, password: "unused", role: { connect: { code: "EXPERT" } } },
  });
  const lead = await prisma.lead.create({ data: { assignedSalesManagerId: managerId, salesStage: "CONSULTATION_COMPLETED" } });
  const offer = { packageName: "Сопровождение", amount: 1500000, currency: "KZT", nextStep: "Отправить договор", nextActionAt: new Date(Date.now() + 3600_000).toISOString() };
  const submit = (body: object, userId = managerId) =>
    request(app.getHttpServer()).post(`${salesPath}/${lead.id}/offer/accept`).set("Authorization", authorization(userId)).send(body);
  await submit(offer, otherManagerId).expect(404);
  await submit(offer).expect(409);
  const now = Date.now();
  await prisma.leadExpertCall.create({
    data: {
      leadId: lead.id,
      salesManagerId: managerId,
      expertUserId: expert.id,
      startTime: new Date(now - 7200_000),
      endTime: new Date(now - 3600_000),
      status: "COMPLETED",
      outcome: "FOLLOW_UP",
      completedAt: new Date(now - 3600_000),
    },
  });
  await submit({ ...offer, amount: 0 }).expect(400);
  const [first, retry] = await Promise.all([submit(offer).expect(201), submit(offer).expect(201)]);
  assert.equal(first.body.salesStage, "POTENTIAL_CLIENT");
  assert.equal(retry.body.salesStage, "POTENTIAL_CLIENT");
  await submit({ ...offer, amount: 1700000 }).expect(409);
  const history = await prisma.leadActivity.findMany({ where: { leadId: lead.id, type: "LEAD_SALES_STAGE_CHANGED" } });
  assert.equal(history.length, 1);
  assert.equal((history[0].metadata as { evidence: { offer: { amount: number } } }).evidence.offer.amount, offer.amount);
  assert.equal(await prisma.leadTask.count({ where: { leadId: lead.id, title: offer.nextStep } }), 1);
  const revised = { ...offer, packageName: "Новый пакет", nextStep: "Согласовать встречу" };
  await submit(revised).expect(409);
  await edit(lead.id, completeStageFields()).expect(200);
  await stage(lead.id, { salesStage: "CONSULTATION_COMPLETED" }).expect(200);
  await submit({ ...revised, currency: "USD" }).expect(409);
  const accepted = await Promise.all([submit(revised).expect(201), submit(revised).expect(201)]);
  assert(accepted.every(r => r.body.salesStage === "POTENTIAL_CLIENT"));
  assert.equal(await prisma.leadTask.count({ where: { leadId: lead.id, title: revised.nextStep } }), 1);
  assert.equal(await prisma.leadActivity.count({ where: { leadId: lead.id, type: "LEAD_SALES_STAGE_CHANGED", metadata: { path: ["reason"], equals: "OFFER_ACCEPTED" } } }), 2);
  await stage(lead.id, { salesStage: "CONSULTATION_COMPLETED" }).expect(200);
  await prisma.leadContractDraft.create({ data: { leadId: lead.id, data: {}, signedAt: new Date() } });
  await submit(offer).expect(409);
  await prisma.leadContractDraft.delete({ where: { leadId: lead.id } });
  await prisma.leadPaymentReceipt.create({
    data: {
      leadId: lead.id,
      reference: randomUUID(),
      amount: 1,
      currency: "KZT",
      registeredById: managerId,
      confirmedById: managerId,
      confirmedAt: new Date(),
      paidAt: new Date(),
    },
  });
  await submit(offer).expect(409);
});

test("Sales combines city, branch, stage and search with pagination and matching city counts", async () => {
  const token = `sales-cities-${randomUUID().replace(/\d/g, "")}`;
  const source = await prisma.leadSource.findUniqueOrThrow({ where: { code: "office-manual" } });
  const create = (assignedSalesManagerId: number | null, displayName: string, city: string) =>
    prisma.lead.create({
      data: {
        assignedSalesManagerId,
        displayName,
        originSourceId: source.id,
        salesStage: assignedSalesManagerId ? "ASSIGNED" : "UNPROCESSED",
        submissions: { create: { sourceId: source.id, rawPayload: { answers: [{ questionId: "city", optionId: city }] } } },
      },
    });
  const first = await create(managerId, token, "shymkent");
  await edit(first.id, { branchCode: "almaty" }).expect(200);
  const second = await create(managerId, token, "astana");
  await edit(second.id, { branchCode: "almaty", city: "шымкент" }).expect(200);
  const third = await create(managerId, token, "shymkent");
  await edit(third.id, { branchCode: "shymkent" }).expect(200);
  const unknown = await create(managerId, token, "other");
  await edit(unknown.id, { branchCode: "almaty" }).expect(200);
  await create(otherManagerId, token, "shymkent");
  await create(null, token, "shymkent");
  const get = (endpoint: string, query: object) => request(app.getHttpServer()).get(endpoint).set("Authorization", authorization(managerId)).query(query);
  const filters = { branchCode: "almaty", search: token, status: "NEW", salesStage: "ASSIGNED" };
  const matching = (await get(salesPath, { ...filters, city: " ШЫМКЕНТ ", limit: 1 }).expect(200)).body;
  assert.equal(matching.meta.total, 2);
  assert.deepEqual(
    matching.data.map((row: { id: number }) => row.id),
    [second.id],
  );
  const page2 = (await get(salesPath, { ...filters, city: "Шымкент", limit: 1, page: 2 }).expect(200)).body;
  assert.deepEqual(
    page2.data.map((row: { id: number }) => row.id),
    [first.id],
  );
  assert.equal(page2.data[0].city, "Шымкент");
  assert.equal(page2.data[0].branchCode, "almaty");
  const { body: cities } = await get(`${salesPath}/cities`, { ...filters, limit: 1, page: 10 }).expect(200);
  assert.equal(cities.data.length, 1);
  assert.equal(cities.data[0].city.toLowerCase(), "шымкент");
  assert.equal(cities.data[0].count, 2);
  assert.deepEqual((await get(`${salesPath}/cities`, { ...filters, city: "Алматы" }).expect(200)).body.data, []);
  await get(salesPath, { branchCode: "invalid" }).expect(400);
  const cityQuery = { source: source.code, city: "Шымкент", search: token };
  const allBranches = (await get(salesPath, cityQuery).expect(200)).body;
  assert.equal(allBranches.meta.total, 3);
  assert.deepEqual(new Set(allBranches.data.map((row: { id: number }) => row.id)), new Set([first.id, second.id, third.id]));
  const cityBuckets = (await get(`${salesPath}/cities`, cityQuery).expect(200)).body.data;
  assert.equal(cityBuckets.length, 1);
  assert.equal(cityBuckets[0].count, 3);
  const sameBranch = (await get(salesPath, { branchCode: "almaty", search: token }).expect(200)).body.data;
  assert.equal(sameBranch.find((row: { id: number }) => row.id === unknown.id)?.city, null);
});

test("Sales city pagination uses one bounded SQL projection and deterministic receivedAt/id questionnaire ordering", async () => {
  const prefix = `city-page-${randomUUID()}`;
  const source = await prisma.leadSource.findUniqueOrThrow({ where: { code: "office-manual" } });
  const timestamp = new Date("2026-01-01T00:00:00Z");
  const leadIds: number[] = [];
  for (let index = 0; index < 120; index++) {
    const lead = await prisma.lead.create({
      data: { displayName: `${prefix} ${index}`, assignedSalesManagerId: managerId, originSourceId: source.id, createdAt: timestamp },
    });
    leadIds.push(lead.id);
    for (const city of ["almaty", "astana", "shymkent"])
      await prisma.leadSubmission.create({
        data: { leadId: lead.id, sourceId: source.id, rawPayload: { locale: "ru", answers: [{ questionId: "city", optionIds: [city] }] }, receivedAt: timestamp },
      });
  }
  const original = Reflect.get(Client.prototype, "query");
  let measured = false;
  let queries: { text: string; values: any[] }[] = [];
  Client.prototype.query = function (this: Client, ...args: any[]) {
    if (measured) queries.push({ text: typeof args[0] === "string" ? args[0] : args[0].text, values: typeof args[0] === "string" ? (args[1] ?? []) : (args[0].values ?? []) });
    return original.apply(this, args as any);
  } as any;
  const diagnostic = new Client({ connectionString: databaseUrl.toString() });
  const results: { limit: number; queries: number; cityQueries: number; cityIds: number; durationMs: number; planMs: number; planNodes: string[] }[] = [];
  const list = (limit: number, page = 1) =>
    request(app.getHttpServer())
      .get("/api/v1/sales/leads")
      .query({ status: "NEW", search: prefix, limit, page })
      .set("Authorization", `Bearer ${jwt.sign({ sub: managerId }, { secret, expiresIn: 60 })}`);
  try {
    await diagnostic.connect();
    for (const limit of [10, 50, 100]) {
      queries = [];
      const started = performance.now();
      measured = true;
      const response = await list(limit).expect(200);
      measured = false;
      assert.equal(response.body.meta.total, 120);
      assert.equal(response.body.meta.totalPages, Math.ceil(120 / limit));
      assert.deepEqual(
        response.body.data.map((lead: any) => lead.id),
        leadIds.slice().reverse().slice(0, limit),
      );
      assert(response.body.data.every((lead: any) => lead.city === "Шымкент"));
      const batch = queries.filter(query => query.text.includes('FROM public."LeadSubmission"') && query.text.includes("jsonb_path_query_first"));
      assert.equal(batch.length, 1);
      assert.equal(batch[0].values.filter(value => Number.isInteger(value)).length, limit);
      const tasks = queries.filter(query => query.text.includes('FROM public."LeadTask"'));
      assert.equal(tasks.length, 1);
      assert.deepEqual(
        tasks[0].values.filter(value => value !== managerId),
        leadIds.slice().reverse().slice(0, limit),
      );
      const plan = (await diagnostic.query("EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) " + batch[0].text, batch[0].values)).rows[0]["QUERY PLAN"][0];
      const nodeTypes = (node: any): string[] => [node["Node Type"], ...(node.Plans ?? []).flatMap(nodeTypes)];
      results.push({
        limit,
        queries: queries.filter(query => /^\s*(SELECT|WITH)/i.test(query.text)).length,
        cityQueries: batch.length,
        cityIds: limit,
        durationMs: performance.now() - started,
        planMs: plan["Execution Time"],
        planNodes: nodeTypes(plan.Plan),
      });
    }
    assert.equal(new Set(results.map(result => result.queries)).size, 1, "SQL count must not grow with the page size");
    const page2 = await list(100, 2).expect(200);
    assert.deepEqual(
      page2.body.data.map((lead: any) => lead.id),
      leadIds.slice().reverse().slice(100),
    );
    assert(page2.body.data.every((lead: any) => lead.city === "Шымкент"));
    const empty = await list(100, 3).expect(200);
    assert.deepEqual(empty.body.data, []);
    console.log("SALES_CITY_SQL_BENCHMARK " + JSON.stringify(results));
  } finally {
    measured = false;
    Client.prototype.query = original;
    await diagnostic.end();
  }
});

test("Express OTHER text survives ingestion and is returned in the authorized Sales card without being overwritten by retries", async () => {
  const body = { ...payload(), studyFields: ["IT", "OTHER"], studyFieldsOther: "  Архитектура  " };
  const created = await post(body).expect(201);
  const leadId = created.body.leadId;
  await accept(leadId).expect(200);
  const response = await detail(leadId).expect(200);
  const submission = response.body.submissions.find((s: any) => s.source.code === "express");
  assert.deepEqual(submission.rawPayload, body);
  assert.deepEqual(submission.normalizedPayload.studyFields, ["IT", "OTHER"]);
  assert.equal(submission.normalizedPayload.studyFieldsOther, "Архитектура");

  const retry = await post({ ...body, studyFieldsOther: "Дизайн" }).expect(201);
  assert.deepEqual(retry.body, { leadId, created: false });
  const repeated = await detail(leadId).expect(200);
  assert.equal(repeated.body.submissions.length, 1);
  assert.deepEqual(repeated.body.submissions[0], submission);
  assert.equal(events.filter(id => id === leadId).length, 1);

  await request(app.getHttpServer()).get(`/api/v1/sales/leads/${leadId}`).expect(401);
  await prisma.lead.update({ where: { id: leadId }, data: { assignedSalesManagerId: otherManagerId } });
  await detail(leadId).expect(404);
  const owned = await detail(leadId, otherManagerId).expect(200);
  assert.equal(owned.body.submissions[0].normalizedPayload.studyFieldsOther, "Архитектура");
});

test("Express keeps old OTHER requests valid and normalizes optional empty text", async () => {
  for (const studyFieldsOther of [undefined, null, "", "   "]) {
    const created = await post({ ...payload(), studyFields: ["OTHER"], studyFieldsOther }).expect(201);
    await accept(created.body.leadId).expect(200);
    const card = await detail(created.body.leadId).expect(200);
    const submission = card.body.submissions[0];
    if (studyFieldsOther === undefined) {
      assert.equal(Object.hasOwn(submission.rawPayload, "studyFieldsOther"), false);
      assert.equal(Object.hasOwn(submission.normalizedPayload, "studyFieldsOther"), false);
    } else {
      assert.equal(submission.rawPayload.studyFieldsOther, studyFieldsOther);
      assert.equal(submission.normalizedPayload.studyFieldsOther, null);
    }
  }
});

test("Express rejects malformed OTHER text without creating leads or emitting events", async () => {
  const before = [await prisma.lead.count(), await prisma.leadSubmission.count(), events.length];
  for (const studyFieldsOther of [123, true, [], {}, "a".repeat(4001)]) {
    await post({ ...payload(), studyFields: ["OTHER"], studyFieldsOther }).expect(400);
  }
  assert.deepEqual([await prisma.lead.count(), await prisma.leadSubmission.count(), events.length], before);
});

test("public Express submission saves an unassigned student lead, complete questionnaire and one event", async () => {
  const body = payload();
  const response = await post({ ...body, role: "parent", originSourceId: 1, assignedSalesManagerId: 1, status: "CONVERTED" }).expect(201);
  assert.equal(response.body.created, true);
  assert.deepEqual(Object.keys(response.body).sort(), ["created", "leadId"]);
  const lead = await prisma.lead.findUniqueOrThrow({ where: { id: response.body.leadId }, include: { originSource: true, submissions: true, activities: true } });
  assert.equal(lead.originSource.code, "express");
  assert.equal(lead.status, "NEW");
  assert.equal(lead.role, "student");
  assert.equal(lead.preferredLanguage, "kk");
  assert.equal(lead.displayName, "Әлиев Алихан Ерланұлы");
  assert.equal(lead.firstName, "Алихан");
  assert.equal(lead.lastName, "Әлиев");
  assert.equal(lead.phoneNumber, "+77774821933");
  assert.equal(lead.email, null);
  assert.equal(lead.assignedSalesManagerId, null);
  assert.equal(lead.createdByUserId, null);
  assert.equal(lead.submissions.length, 1);
  assert.deepEqual(lead.submissions[0].rawPayload, body);
  assert.equal(lead.submissions[0].schemaVersion, "express-v1");
  assert.equal(lead.submissions[0].externalSubmissionId, body.submissionId);
  assert.equal(lead.submissions[0].submittedAt?.toISOString(), body.submittedAt);
  assert.deepEqual(lead.submissions[0].normalizedPayload, {
    displayName: "Әлиев Алихан Ерланұлы",
    firstName: "Алихан",
    lastName: "Әлиев",
    middleName: "Ерланұлы",
    phoneNumber: "+77774821933",
    role: "student",
    preferredLanguage: "kk",
    schoolName: "Школа № 125",
    grade: 10,
    countryIds,
    studyFields: ["IT", "ENGINEERING"],
  });
  assert.equal(lead.submissions[0].metrics, null);
  assert.equal(lead.activities.length, 1);
  assert.deepEqual(lead.activities[0].metadata, { source: "express" });
  assert.equal(events.filter(id => id === lead.id).length, 1);

  const retry = await post(body).expect(201);
  assert.deepEqual(retry.body, { leadId: lead.id, created: false });
  assert.equal(await prisma.leadSubmission.count({ where: { leadId: lead.id } }), 1);
  assert.equal(events.filter(id => id === lead.id).length, 1);
});

test("concurrent Express retries create exactly one lead and one event", async () => {
  const body = { ...payload(), score: 935, percent: 12, universities: 50 };
  const responses = await Promise.all(Array.from({ length: 5 }, () => post(body).expect(201)));
  assert.equal(responses.filter(response => response.body.created).length, 1);
  const leadId = responses[0].body.leadId;
  assert(responses.every(response => response.body.leadId === leadId));
  assert.equal(await prisma.leadSubmission.count({ where: { source: { code: "express" }, externalSubmissionId: body.submissionId } }), 1);
  assert.equal(await prisma.leadActivity.count({ where: { leadId } }), 1);
  assert.equal(events.filter(id => id === leadId).length, 1);
  const submission = await prisma.leadSubmission.findFirstOrThrow({ where: { leadId } });
  assert.deepEqual(submission.metrics, { score: 935, percent: 12, universities: 50 });
  assert.deepEqual(submission.rawPayload, body);
});

test("Express stores frontend metrics without recalculation and retries cannot overwrite them", async () => {
  const body = { ...payload(), score: 935, percent: 12, universities: 50 };
  const created = await post(body).expect(201);
  const retry = await post({ ...body, score: 100, percent: 10, universities: 2 }).expect(201);
  assert.deepEqual(retry.body, { leadId: created.body.leadId, created: false });
  const submissions = await prisma.leadSubmission.findMany({ where: { leadId: created.body.leadId } });
  assert.equal(submissions.length, 1);
  assert.deepEqual(submissions[0].metrics, { score: 935, percent: 12, universities: 50 });
  assert.deepEqual(submissions[0].rawPayload, body);
  assert.equal(events.filter(id => id === created.body.leadId).length, 1);
  const zero = await post({ ...payload(), score: 0, percent: 0, universities: 0 }).expect(201);
  assert.deepEqual((await prisma.leadSubmission.findFirstOrThrow({ where: { leadId: zero.body.leadId } })).metrics, { score: 0, percent: 0, universities: 0 });
});

test("Express rejects incomplete, null and out-of-range metrics without creating leads", async () => {
  const before = [await prisma.lead.count(), await prisma.leadSubmission.count()];
  for (const metrics of [
    { score: 935 },
    { percent: 0 },
    { universities: 0 },
    { score: 0, percent: 0 },
    { score: 0, universities: 0 },
    { percent: 0, universities: 0 },
    { score: null, percent: null, universities: null },
    { score: -1, percent: 0, universities: 0 },
    { score: 1001, percent: 93, universities: 50 },
    { score: 935, percent: 101, universities: 50 },
    { score: 935, percent: 93, universities: 10001 },
  ])
    await post({ ...payload(), ...metrics }).expect(400);
  assert.deepEqual([await prisma.lead.count(), await prisma.leadSubmission.count()], before);
});

for (const field of ["score", "percent", "universities"]) {
  test(`Express rejects coerced ${field} values without persisting or notifying`, async () => {
    const before = [await prisma.lead.count(), await prisma.leadSubmission.count(), events.length];
    for (const value of [true, false, "", " ", "1", null, [], [1], {}]) {
      await post({ ...payload(), score: 1, percent: 1, universities: 1, [field]: value }).expect(400);
    }
    assert.deepEqual([await prisma.lead.count(), await prisma.leadSubmission.count(), events.length], before);
  });
}

test("Express accepts omitted optional fields and validates phones, grades, identities, countries and study fields", async () => {
  const body = payload();
  const accepted = await post({ ...body, middleName: undefined, submittedAt: undefined }).expect(201);
  const lead = await prisma.lead.findUniqueOrThrow({ where: { id: accepted.body.leadId }, include: { submissions: true } });
  assert.equal(lead.displayName, "Әлиев Алихан");
  const before = await prisma.lead.count();
  for (const change of [
    { submissionId: undefined },
    { schoolName: "   " },
    { firstName: "   " },
    { phone: "@telegram" },
    { grade: 8 },
    { grade: "10" },
    { countryIds: [] },
    { countryIds: [countryIds[0], countryIds[0]] },
    { countryIds: [2_147_483_647] },
    { studyFields: ["UNKNOWN"] },
  ])
    await post({ ...payload(), ...change }).expect(400);
  assert.equal(await prisma.lead.count(), before);
});

test("disabled Express source rejects submissions without creating leads", async () => {
  await prisma.leadSource.update({ where: { code: "express" }, data: { isActive: false } });
  const before = await prisma.lead.count();
  try {
    await post(payload()).expect(404);
    assert.equal(await prisma.lead.count(), before);
  } finally {
    await prisma.leadSource.update({ where: { code: "express" }, data: { isActive: true } });
  }
});

test("landing calculator endpoint retains its existing payload and response", async () => {
  const response = await request(app.getHttpServer())
    .post("/api/v1/public/lead-sources/landing-calculator/submissions")
    .send({
      submissionId: randomUUID(),
      submittedAt: "2026-10-03T09:00:00.000Z",
      role: "parent",
      locale: "ru",
      name: "Parent Name",
      phone: "+77774821933",
      score: "935",
      percent: "93",
      universities: "50",
      answers: [{ question: "Город?", answer: "Алматы" }],
    })
    .expect(201);
  assert.equal(response.body.created, true);
  const lead = await prisma.lead.findUniqueOrThrow({ where: { id: response.body.leadId }, include: { originSource: true } });
  assert.equal(lead.originSource.code, "landing-calculator");
  assert.equal(lead.role, "parent");
  assert.deepEqual((await prisma.leadSubmission.findFirstOrThrow({ where: { leadId: lead.id } })).metrics, { score: 935, percent: 93, universities: 50 });
});

test("Express throttles repeated submissions without creating extra leads", async () => {
  const body = payload();
  for (let i = 0; i < 30; i++) await post(body).expect(201);
  await post(body).expect(429);
  assert.equal(await prisma.leadSubmission.count({ where: { source: { code: "express" }, externalSubmissionId: body.submissionId } }), 1);
});
