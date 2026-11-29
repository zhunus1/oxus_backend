/** Real HTTP validation, throttling and PostgreSQL ingestion. Run after nest build on a disposable *_test database. */
import "reflect-metadata";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { ValidationPipe, type INestApplication } from "@nestjs/common";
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
const SalesLeadService = klass("modules/lead/service/sales-lead.service", "SalesLeadService");
const LeadNotificationService = klass("modules/lead/service/lead-notification.service", "LeadNotificationService");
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
    controllers: [PublicLeadController, SalesLeadController, AuthController, UsersController],
    providers: [
      LeadIngestionService,
      LeadIngestionRepository,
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
      {
        provide: LeadRealtimeGateway,
        useValue: {
          emitLeadCreated: (lead: { id: number }) => events.push(lead.id),
          emitLeadAccepted: () => {},
          emitLeadUpdated: () => {},
          emitExpertCallRemoved: () => {},
          emitExpertLeadUpdated: () => {},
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
    assert.equal((await get("sales/leads", otherManagerId).query({ search: lead.id }).expect(200)).body.meta.total, 0);
  } finally {
    await update(null).expect(200);
  }
  assert.equal((await get("auth/me").expect(200)).body.avatarUrl, null);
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
  const preview = { id: leadId, status: "NEW", salesStage: "UNPROCESSED", title: `Заявка №${leadId}`, createdAt: lead.createdAt.toISOString() };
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
  assert.equal(outcomes[winner].body.tasks.length, 1);
  const owned = await detail(leadId, managers[winner]).expect(200);
  assert.equal(owned.body.phoneNumber, "+77710020130");
  assert.equal(owned.body.email, email);
  assert.deepEqual(owned.body.submissions[0].rawPayload, input);
  assert.deepEqual(owned.body.tasks, outcomes[winner].body.tasks);
  await detail(leadId, managers[1 - winner]).expect(404);
  assert.equal(await prisma.leadActivity.count({ where: { leadId, type: "LEAD_ACCEPTED" } }), 1);
  const tasks = await prisma.leadTask.findMany({ where: { leadId } });
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].assigneeId, managers[winner]);
});

test("claim creates the first contact task in the manager's next scheduled shift", async t => {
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
    assert.equal(claimed.body.tasks[0].dueAt, "2026-11-29T05:15:00.000Z");
    await accept(lead.id).expect(409);
    assert.equal(await prisma.leadTask.count({ where: { leadId: lead.id } }), 1);
  } finally {
    t.mock.timers.reset();
    await prisma.salesWorkdayOverride.deleteMany({ where: { managerId } });
  }
});

test("failure to save the first task rolls back the claim and its activity", async () => {
  const lead = await prisma.lead.create({ data: { displayName: "Rollback fixture" } });
  // Reject new task writes without changing rows from earlier tests in this isolated database.
  await prisma.$executeRaw`ALTER TABLE "LeadTask" ADD CONSTRAINT "test_reject_first_contact" CHECK (false) NOT VALID`;
  try {
    await accept(lead.id).expect(500);
    assert.deepEqual(await prisma.lead.findUniqueOrThrow({ where: { id: lead.id } }), lead);
    assert.equal(await prisma.leadActivity.count({ where: { leadId: lead.id } }), 0);
    assert.equal(await prisma.leadTask.count({ where: { leadId: lead.id } }), 0);
  } finally {
    await prisma.$executeRaw`ALTER TABLE "LeadTask" DROP CONSTRAINT "test_reject_first_contact"`;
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
  await prisma.lead.createMany({
    data: [
      { ...base, salesStage: null },
      { ...base, assignedSalesManagerId: otherManagerId },
      { ...base, deletedAt: new Date() },
      { ...base, originSourceId: otherSource.id },
    ],
  });
  const list = (query: object) => request(app.getHttpServer()).get(salesPath).query(query).set("Authorization", authorization(managerId));
  const params = { salesStage: "ASSIGNED", source: source.code, search: prefix, limit: 1 };
  const page = await list(params).expect(200);
  assert.deepEqual(page.body.meta, { page: 1, limit: 1, total: 2, totalPages: 2 });
  assert.equal(page.body.data[0].id, second.id);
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
    { id: queueLead.id, status: "NEW", salesStage: "UNPROCESSED", title: `Заявка №${queueLead.id}`, createdAt: queueLead.createdAt.toISOString() },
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
  const create = (body: object, userId = managerId) => request(app.getHttpServer()).post(taskPath).set("Authorization", authorization(userId)).send(body);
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
  const activities = (await request(app.getHttpServer()).get(`${salesPath}/${lead.id}/activities`).set("Authorization", authorization(managerId)).expect(200)).body;
  assert.equal(activities.filter((item: { type: string }) => item.type === "LEAD_TASK_UPDATED").length, 3);
  const deleted = activities.filter((item: { type: string }) => item.type === "LEAD_TASK_DELETED");
  assert.equal(deleted.length, 1);
  assert.equal(deleted[0].metadata.title, rescheduled.title);
  assert.equal(deleted[0].metadata.dueAt, rescheduled.dueAt);
});

test("My tasks filters and paginates private tasks with their deals and protects automatic tasks", async () => {
  const queued = await prisma.lead.create({ data: { displayName: "Unassigned" } });
  await request(app.getHttpServer())
    .post(`${salesPath}/${queued.id}/tasks`)
    .set("Authorization", authorization(managerId))
    .send({ title: "Call", dueAt: "2036-12-01T00:00:00Z" })
    .expect(404);
  const claimed = (await accept(queued.id).expect(200)).body;
  const automatic = claimed.tasks.find((task: { automationKey: string }) => task.automationKey === "FIRST_CONTACT");
  assert(automatic);
  const autoPath = `${salesPath}/${queued.id}/tasks/${automatic.id}`;
  const token = authorization(managerId);
  await request(app.getHttpServer()).delete(autoPath).set("Authorization", token).expect(409);
  await request(app.getHttpServer()).patch(autoPath).set("Authorization", token).send({ title: "Move", dueAt: "2036-12-01T00:00:00Z" }).expect(409);
  const done = (await request(app.getHttpServer()).patch(autoPath).set("Authorization", token).send({ completed: true }).expect(200)).body;
  assert(done.completedAt);
  assert.equal(done.dueAt, automatic.dueAt);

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
  assert.equal(page.data[0].lead.title, "Тест — Шымкент");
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

test("Sales lists project city from latest questionnaires without exposing payloads or other managers' leads", async () => {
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
  await prisma.lead.create({ data: { displayName: `${prefix} hidden`, assignedSalesManagerId: otherManagerId, originSourceId: source.id } });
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
  assert.deepEqual(original.targetCountryIds, countryIds);
  const changes = { studentName: "Алихан", city: "  Костанай ", grade: "1 курс", branchCode: "almaty", inquiryType: "SCHOOL_BASE", targetCountryIds: [countryIds[0]] };
  await edit(leadId, changes, otherManagerId).expect(404);
  await edit(leadId, { city: "  " }).expect(400);
  await edit(leadId, { branchCode: "astana" }).expect(400);
  await edit(leadId, { targetCountryIds: [2147483647] }).expect(400);
  const updated = (await edit(leadId, changes).expect(200)).body;
  assert.equal(updated.title, "Алихан — Костанай");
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
  const edits = history.body.filter((event: { type: string }) => event.type === "LEAD_DETAILS_UPDATED");
  assert.equal(edits.length, 1);
  assert.equal(edits[0].actorUserId, managerId);
  assert.deepEqual(edits[0].metadata.changes.grade, { from: "10-сынып", to: "1 курс" });
  assert.deepEqual(edits[0].metadata.changes.inquiryType, { from: "INBOUND", to: "SCHOOL_BASE" });
  const reset = (await edit(leadId, { grade: null, targetCountryIds: [] }).expect(200)).body;
  assert.equal(reset.grade, "10-сынып");
  assert.deepEqual(reset.targetCountryIds, []);

  await Promise.all([edit(leadId, { city: "Астана" }).expect(200), edit(leadId, { city: "Семей" }).expect(200)]);
  const timeline = (await request(app.getHttpServer()).get(`${salesPath}/${leadId}/activities`).set("Authorization", authorization(managerId)).expect(200)).body;
  const cityEdits = timeline.filter((event: { type: string; metadata: { changes?: { city?: object } } }) => event.type === "LEAD_DETAILS_UPDATED" && event.metadata.changes?.city);
  assert.equal(cityEdits.length, 3);
  assert.equal(cityEdits[1].metadata.changes.city.from, "Костанай");
  assert.equal(cityEdits[0].metadata.changes.city.from, cityEdits[1].metadata.changes.city.to);
  assert.equal((await detail(leadId).expect(200)).body.city, cityEdits[0].metadata.changes.city.to);
});

test("Sales moves an owned deal into work with qualification and a next step and records the transition once", async () => {
  const lead = await prisma.lead.create({ data: { assignedSalesManagerId: managerId, salesStage: "ASSIGNED", acceptedAt: new Date("2025-01-01"), phoneNumber: "+77770010020" } });
  const queued = await prisma.lead.create({ data: { salesStage: "UNPROCESSED" } });
  const move = { salesStage: "IN_PROGRESS", expectedStage: "ASSIGNED" };
  await stage(lead.id, move, otherManagerId).expect(404);
  await stage(queued.id, { salesStage: "ASSIGNED" }).expect(404);
  await stage(lead.id, { salesStage: "UNKNOWN" }).expect(400);
  await stage(lead.id, { salesStage: "UNPROCESSED" }).expect(409);
  await stage(lead.id, move).expect(409);
  await edit(lead.id, { familyInterestConfirmed: true, inquiryRequest: "Подобрать варианты поступления", qualification: "NEEDS_CLARIFICATION" }).expect(200);
  await stage(lead.id, move).expect(409);
  const task = await prisma.leadTask.create({ data: { leadId: lead.id, assigneeId: managerId, title: "Уточнить бюджет", dueAt: new Date(Date.now() + 3600_000) } });
  const first = (await stage(lead.id, move).expect(200)).body;
  assert.equal(first.salesStage, "IN_PROGRESS");
  assert.equal(first.statusChangedAt, lead.statusChangedAt.toISOString());
  assert.equal(first.acceptedAt, lead.acceptedAt!.toISOString());
  assert.equal(first.nextTask.id, task.id);
  await stage(lead.id, move).expect(200);
  await stage(lead.id, { salesStage: "CLOSED_LOST", expectedStage: "ASSIGNED", reason: "Семья отказалась" }).expect(409);
  const transitions = await prisma.leadActivity.findMany({ where: { leadId: lead.id, type: "LEAD_SALES_STAGE_CHANGED" } });
  assert.equal(transitions.length, 1);
  assert.equal(transitions[0].actorUserId, managerId);
  assert.equal((transitions[0].metadata as { from: string; to: string }).from, "ASSIGNED");
  assert.equal((transitions[0].metadata as { from: string; to: string }).to, "IN_PROGRESS");
  assert.equal(await prisma.leadTask.count({ where: { leadId: lead.id } }), 1);

  await prisma.lead.update({ where: { id: lead.id }, data: { salesStage: null } });
  const legacy = await stage(lead.id, { salesStage: "IN_PROGRESS", expectedStage: null }).expect(200);
  assert.equal(legacy.body.salesStage, "IN_PROGRESS");
  assert.deepEqual(await prisma.leadActivity.findUnique({ where: { id: transitions[0].id } }), transitions[0]);
});

test("Sales requires a recorded missed call and a next step, preserves history on return and closes with a reason", async () => {
  const lead = await prisma.lead.create({
    data: { assignedSalesManagerId: managerId, salesStage: "SCHOOL_BASE", inquiryType: "SCHOOL_BASE", studentName: "Ученик", schoolName: "Школа №1", phoneNumber: "+77770010021" },
  });
  const missed = { salesStage: "NO_ANSWER" };
  const token = authorization(managerId);
  const callbacks = `${salesPath}/${lead.id}/callbacks`;
  const planned = new Date(Math.ceil((Date.now() + 3600_000) / 900_000) * 900_000).toISOString();
  const { callback } = (await request(app.getHttpServer()).post(callbacks).set("Authorization", token).send({ reason: "NO_ANSWER", scheduledFor: planned }).expect(201)).body;
  await stage(lead.id, missed).expect(409);
  await request(app.getHttpServer()).patch(`${callbacks}/${callback.id}`).set("Authorization", token).send({ status: "COMPLETED" }).expect(200);
  await stage(lead.id, missed).expect(409);
  const next = await prisma.leadTask.create({ data: { leadId: lead.id, assigneeId: managerId, title: "Повторить звонок", dueAt: new Date(Date.now() + 3600_000) } });
  assert.equal((await stage(lead.id, missed).expect(200)).body.salesStage, "NO_ANSWER");
  await stage(lead.id, { salesStage: "SCHOOL_BASE" }).expect(409);
  const back = (await stage(lead.id, { salesStage: "SCHOOL_BASE", reason: "Связались с учеником, интерес семьи ещё уточняется" }).expect(200)).body;
  assert.equal(back.inquiryType, "SCHOOL_BASE");
  assert.equal(back.schoolName, "Школа №1");
  assert.equal(back.nextTask.id, next.id);
  await stage(lead.id, { salesStage: "CLOSED_LOST" }).expect(409);
  const close = { salesStage: "CLOSED_LOST", reason: "  Семья попросила прекратить общение  " };
  const replies = await Promise.all([stage(lead.id, close).expect(200), stage(lead.id, close).expect(200)]);
  assert.equal(replies[0].body.status, "REJECTED");
  assert.equal(replies[0].body.rejectionReason, "Семья попросила прекратить общение");
  assert.equal(replies[0].body.rejectedAt, replies[1].body.rejectedAt);
  assert.equal(await prisma.leadActivity.count({ where: { leadId: lead.id, type: "LEAD_REJECTED" } }), 1);
  assert.equal(await prisma.leadActivity.count({ where: { leadId: lead.id, type: "LEAD_SALES_STAGE_CHANGED" } }), 3);
  assert(await prisma.leadCallback.findUnique({ where: { id: callback.id } }));
  assert(await prisma.leadTask.findUnique({ where: { id: next.id } }));
  const reopened = (await stage(lead.id, { salesStage: "SCHOOL_BASE", reason: "Семья снова обратилась" }).expect(200)).body;
  assert.equal(reopened.status, "NEW");
  assert.equal(reopened.rejectionReason, null);
  assert.equal(await prisma.leadActivity.count({ where: { leadId: lead.id, type: "LEAD_REJECTED" } }), 1);
});

test("Sales requires saved meeting evidence and blocks a late return to missed calls", async () => {
  const expertRole = await prisma.role.findUniqueOrThrow({ where: { code: "EXPERT" } });
  const expert = await prisma.user.create({ data: { firstname: "Expert", lastname: "Kanban", email: `${randomUUID()}@example.test`, password: "unused", roleId: expertRole.id } });
  const lead = await prisma.lead.create({ data: { assignedSalesManagerId: managerId, salesStage: "IN_PROGRESS", phoneNumber: "+77770010022" } });
  const now = Date.now();
  await stage(lead.id, { salesStage: "CONSULTATION_SCHEDULED" }).expect(409);
  await stage(lead.id, { salesStage: "PREPAYMENT_RECEIVED" }).expect(409);
  await prisma.leadCallback.create({
    data: { leadId: lead.id, salesManagerId: managerId, reason: "NO_ANSWER", status: "COMPLETED", scheduledFor: new Date(now - 3600_000), completedAt: new Date(now - 3600_000) },
  });
  await prisma.leadTask.create({ data: { leadId: lead.id, assigneeId: managerId, title: "Договориться о следующем контакте", dueAt: new Date(now + 3600_000) } });
  const call = await prisma.leadExpertCall.create({
    data: { leadId: lead.id, salesManagerId: managerId, expertUserId: expert.id, startTime: new Date(now + 3600_000), endTime: new Date(now + 7200_000), status: "REQUESTED" },
  });
  await stage(lead.id, { salesStage: "CONSULTATION_SCHEDULED" }).expect(200);
  await stage(lead.id, { salesStage: "NO_ANSWER", reason: "Не ответили на звонок" }).expect(409);
  await stage(lead.id, { salesStage: "CONSULTATION_COMPLETED" }).expect(409);
  const completion = { status: "COMPLETED" as const, startTime: new Date(now - 7200_000), endTime: new Date(now - 3600_000), completedAt: new Date(now) };
  await prisma.leadExpertCall.update({ where: { id: call.id }, data: { ...completion, outcome: "NO_SHOW" } });
  await stage(lead.id, { salesStage: "CONSULTATION_COMPLETED" }).expect(409);
  await prisma.leadExpertCall.update({ where: { id: call.id }, data: { outcome: "CONTRACT" } });
  await stage(lead.id, { salesStage: "CONSULTATION_COMPLETED" }).expect(409);
  await prisma.leadExpertCall.update({ where: { id: call.id }, data: { outcome: "FOLLOW_UP" } });
  await stage(lead.id, { salesStage: "CONSULTATION_COMPLETED" }).expect(200);
  await prisma.lead.update({ where: { id: lead.id }, data: { salesStage: "POTENTIAL_CLIENT" } });
  await stage(lead.id, { salesStage: "CONSULTATION_COMPLETED" }).expect(409);
  await stage(lead.id, { salesStage: "CONSULTATION_COMPLETED", reason: "Семья пока не готова выбрать пакет" }).expect(200);
  await stage(lead.id, { salesStage: "NO_ANSWER", reason: "Не ответили после встречи" }).expect(409);
  assert.equal(await prisma.leadExpertCall.count({ where: { leadId: lead.id } }), 1);

  const booked = await prisma.lead.create({
    data: { assignedSalesManagerId: managerId, assignedExpertUserId: expert.id, status: "CALL_SCHEDULED", salesStage: "CONSULTATION_SCHEDULED" },
  });
  const planned = await prisma.leadExpertCall.create({
    data: { leadId: booked.id, salesManagerId: managerId, expertUserId: expert.id, startTime: new Date(now + 3600_000), endTime: new Date(now + 7200_000), status: "CONFIRMED" },
  });
  await stage(booked.id, { salesStage: "CLOSED_LOST", reason: "Семья отменила консультацию и отказалась от сопровождения" }).expect(200);
  const cancelled = await prisma.leadExpertCall.findUniqueOrThrow({ where: { id: planned.id } });
  assert.equal(cancelled.status, "CANCELLED");
  assert.equal(cancelled.startTime.getTime(), planned.startTime.getTime());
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
      assert.equal(tasks[0].values.length - 3, limit);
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
