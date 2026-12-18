/** Real manual-lead HTTP validation, permissions and metric persistence. Run after nest build on a migrated local *_test database. */
import "reflect-metadata";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { after, before, test } from "node:test";
import { ValidationPipe, type INestApplication } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { JwtService } from "@nestjs/jwt";
import { Test } from "@nestjs/testing";
import request from "supertest";
import type { PrismaService as PrismaServiceType } from "../src/database/prisma.service";

const built = createRequire(resolve("package.json"));
const klass = (path: string, name: string) => built(`./dist/src/${path}.js`)[name];
const PrismaService = klass("database/prisma.service", "PrismaService");
const LeadIngestionRepository = klass("modules/lead/repository/lead-ingestion.repository", "LeadIngestionRepository");
const SalesLeadRepository = klass("modules/lead/repository/sales-lead.repository", "SalesLeadRepository");
const ManualLeadV2Service = klass("modules/lead/service/manual-lead-v2.service", "ManualLeadV2Service");
const CalculatorQuestionnaireService = klass("modules/lead/service/calculator-questionnaire.service", "CalculatorQuestionnaireService");
const SalesV2Controller = klass("modules/lead/api/sales-v2.controller", "SalesV2Controller");
const LeadRealtimeGateway = klass("modules/lead/realtime/lead-realtime.gateway", "LeadRealtimeGateway");
const JwtAuthGuard = klass("modules/admin/auth/rbac/auth.guard", "JwtAuthGuard");
const RolesGuard = klass("modules/admin/auth/rbac/roles.guard", "RolesGuard");
const databaseUrl = new URL(process.env.DATABASE_URL ?? "");
assert(["localhost", "127.0.0.1"].includes(databaseUrl.hostname) && databaseUrl.pathname.endsWith("_test"), "Use a disposable local *_test PostgreSQL database");
const prisma: PrismaServiceType = new PrismaService();
const jwt = new JwtService();
const secret = randomUUID();
const originalSecret = process.env.JWT_SECRET;
const prefix = "/api/v1/sales/v2";
const metrics = { score: 935, percent: 12, universities: 50 };
const answers = [{ questionId: "city", optionId: "almaty" }];
let app: INestApplication;
let managerId: number;
let otherManagerId: number;
let outsiderId: number;
const createdEvents: number[] = [];
const updatedEvents: number[] = [];
const updatedRecipients: { id: number; userId: number }[] = [];
const payload = () => ({ name: "Manual Student", phone: "+77000000001", email: `${randomUUID()}@example.test`, role: "student", locale: "ru", quizVersion: "2026-08-22", answers });
const authorization = (id: number) => `Bearer ${jwt.sign({ sub: id }, { secret, expiresIn: 60 })}`;
const create = (body: object, userId = managerId) => request(app.getHttpServer()).post(`${prefix}/leads`).set("Authorization", authorization(userId)).send(body);
const save = (leadId: number, body: object, userId = managerId) =>
  request(app.getHttpServer()).patch(`${prefix}/leads/${leadId}/questionnaire`).set("Authorization", authorization(userId)).send(body);

before(async () => {
  process.env.JWT_SECRET = secret;
  await prisma.$connect();
  const user = (role: string) =>
    prisma.user.create({ data: { firstname: "Metrics", lastname: "Fixture", email: `${randomUUID()}@example.test`, password: "unused", role: { connect: { code: role } } } });
  await prisma.role.upsert({ where: { code: "STUDENT" }, create: { code: "STUDENT", name: "Student" }, update: {} });
  managerId = (await user("SALES_MANAGER")).id;
  otherManagerId = (await user("SALES_MANAGER")).id;
  outsiderId = (await user("STUDENT")).id;
  const module = await Test.createTestingModule({
    controllers: [SalesV2Controller],
    providers: [
      SalesLeadRepository,
      ManualLeadV2Service,
      CalculatorQuestionnaireService,
      LeadIngestionRepository,
      { provide: PrismaService, useValue: prisma },
      {
        provide: LeadRealtimeGateway,
        useValue: {
          emitLeadCreated: (lead: { id: number }) => createdEvents.push(lead.id),
          emitLeadUpdated: (userId: number, lead: { id: number }) => {
            updatedEvents.push(lead.id);
            updatedRecipients.push({ id: lead.id, userId });
          },
        },
      },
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
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true, forbidUnknownValues: false }));
  await app.listen(0, "127.0.0.1");
});
after(async () => {
  await app?.close();
  await prisma.$disconnect();
  if (originalSecret === undefined) delete process.env.JWT_SECRET;
  else process.env.JWT_SECRET = originalSecret;
});

test("quick create accepts one contact and assigns the creator even on UNPROCESSED", async () => {
  for (const input of [{ phone: "+7 (771) 002-01-70" }, { email: `test-${randomUUID()}@example.test` }]) {
    const result = await create(input).expect(201);
    const leadId = result.body.lead.id;
    const lead = await prisma.lead.findUniqueOrThrow({ where: { id: leadId }, include: { originSource: true, submissions: true, tasks: true } });
    assert.equal(result.body.created, true);
    assert.equal(result.body.lead.id, leadId);
    assert.equal(result.body.lead.dealName, `Сделка #${leadId}`);
    assert.equal(result.body.lead.salesStage, "UNPROCESSED");
    assert.equal(lead.assignedSalesManagerId, managerId);
    assert.equal(lead.displayName, null);
    assert.equal(lead.role, null);
    assert.equal(lead.preferredLanguage, null);
    assert.equal(lead.originSource.code, "office-manual");
    assert.deepEqual(lead.tasks, []);
    assert.deepEqual(lead.submissions[0].rawPayload, input);
    assert.equal(lead.submissions[0].metrics, null);
    assert.equal(updatedEvents.filter(id => id === leadId).length, 1);
  }
  const count = await prisma.lead.count();
  await create({ name: "No contact" }).expect(400);
  await create({ phone: "not a phone", email: "good@example.test" }).expect(400);
  await create({ phone: "+77710020170", answers }).expect(400);
  assert.equal(await prisma.lead.count(), count);

  const input = { phone: "+77710020170", role: "parent", locale: "ru" };
  const first = await create(input).expect(201);
  const second = await create(input).expect(201);
  assert.notEqual(first.body.lead.id, second.body.lead.id);
  const saved = await prisma.leadSubmission.findFirstOrThrow({ where: { leadId: first.body.lead.id } });
  assert.equal(saved.metrics, null);
});

test("quick create assigns the creator and validates working stage fields", async () => {
  const contact = { phone: "+77710020171" };
  const created = await create({ ...contact, salesStage: "ASSIGNED" }).expect(201);
  const leadId = created.body.lead.id;
  const lead = await prisma.lead.findUniqueOrThrow({ where: { id: leadId }, include: { tasks: true } });
  assert.equal(lead.assignedSalesManagerId, managerId);
  assert.equal(lead.salesStage, "ASSIGNED");
  assert(lead.acceptedAt);
  assert.equal(lead.tasks.length, 0);
  assert(!createdEvents.includes(leadId));
  assert(updatedRecipients.some(event => event.id === leadId && event.userId === managerId));

  await create({ ...contact, salesStage: "SCHOOL_BASE" }).expect(400);
  const country = await prisma.country.findFirstOrThrow();
  const full = {
    ...contact,
    studentName: "Pupil",
    firstName: "Parent",
    lastName: "Test",
    city: "Алматы",
    targetCountryIds: [country.id],
    studyAbroadPlan: "PREPARING",
    originalSourceText: "Office",
  };
  const school = await create({ ...full, salesStage: "SCHOOL_BASE", schoolName: "Fixture school" }).expect(201);
  assert.equal(school.body.lead.salesStage, "SCHOOL_BASE");
  assert.equal(school.body.lead.inquiryType, "SCHOOL_BASE");
  assert.equal(school.body.lead.originSource.code, "school-base");
  assert.equal(school.body.lead.assignedSalesManagerId, managerId);
  assert.match(school.body.lead.title, /^Pupil — Алматы — /);

  await create({ ...contact, salesStage: "IN_PROGRESS" }).expect(409);
  const nextAction = { title: "Обсудить сроки", dueAt: new Date(Date.now() + 3600_000).toISOString() };
  const workingDeal = {
    ...full,
    salesStage: "IN_PROGRESS",
    familyInterestConfirmed: true,
    request: "Уточнить варианты поступления",
    qualification: "NEEDS_CLARIFICATION",
    nextAction,
  };

  await create({ ...workingDeal, nextAction: { ...nextAction, dueAt: nextAction.dueAt.slice(0, -1) } }).expect(400);
  await create({ ...workingDeal, nextAction: { ...nextAction, dueAt: "2000-01-01T00:00:00Z" } }).expect(400);
  const inProgress = await create(workingDeal).expect(201);
  assert.equal(inProgress.body.lead.salesStage, "IN_PROGRESS");
  assert.equal(inProgress.body.lead.assignedSalesManagerId, managerId);
  assert.equal(await prisma.leadContactAttempt.count({ where: { leadId: inProgress.body.lead.id } }), 0);
  assert.equal(await prisma.salesPhoneCall.count({ where: { leadId: inProgress.body.lead.id } }), 0);
  const task = await prisma.leadTask.findFirstOrThrow({ where: { leadId: inProgress.body.lead.id } });
  assert.equal(task.title, nextAction.title);
  assert.equal(task.dueAt.toISOString(), nextAction.dueAt);

  const count = await prisma.lead.count();
  for (const salesStage of ["NO_ANSWER", "CONSULTATION_SCHEDULED", "CONSULTATION_COMPLETED", "POTENTIAL_CLIENT", "PREPAYMENT_RECEIVED"]) {
    await create({ ...contact, salesStage }).expect(409);
  }
  assert.equal(await prisma.lead.count(), count);
  for (const salesStage of ["NO_ANSWER", "CONSULTATION_COMPLETED", "POTENTIAL_CLIENT", "PREPAYMENT_RECEIVED"]) {
    const result = (await create({ ...full, salesStage }).expect(201)).body.lead;
    assert.equal(result.salesStage, salesStage);
    assert.equal(result.assignedSalesManagerId, managerId);
    assert.equal(result.status, "NEW");
  }
  assert.deepEqual((await create({ ...full, salesStage: "CONSULTATION_SCHEDULED" }).expect(409)).body.fields, ["consultationDate"]);
  const consultationDate = new Date(Date.now() + 3600_000).toISOString();
  assert.equal((await create({ ...full, salesStage: "CONSULTATION_SCHEDULED", consultationDate }).expect(201)).body.lead.consultationDate, consultationDate);
  assert.equal((await create({ ...contact, salesStage: "CLOSED_LOST" }).expect(201)).body.lead.status, "REJECTED");
});

test("quick create can record an inbound source and an independent contact channel", async () => {
  const contact = { phone: "+77710020171", salesStage: "ASSIGNED" };
  const { body } = await create({ ...contact, source: "whatsapp", contactChannel: "PHONE" }).expect(201);
  assert.equal(body.lead.originSource.code, "whatsapp");
  assert.equal(body.lead.contactChannel, "PHONE");
  const lead = await prisma.lead.findUniqueOrThrow({ where: { id: body.lead.id }, include: { submissions: { include: { source: true } } } });
  assert.equal(lead.submissions[0].source.code, "whatsapp");
  const rawPayload = lead.submissions[0].rawPayload;
  assert(rawPayload && typeof rawPayload === "object" && !Array.isArray(rawPayload));
  assert.equal(rawPayload.contactChannel, "PHONE");
  await create({ ...contact, source: "school-base" }).expect(400);
  await create({ ...contact, source: "express" }).expect(400);
  await create({ ...contact, contactChannel: "UNKNOWN" }).expect(400);
});

test("repeat inquiries link to the same sale by student, year and service, including concurrent submissions", async () => {
  const student = await prisma.user.create({
    data: { firstname: "Other", lastname: "Pupil", email: `${randomUUID()}@example.test`, password: "unused", role: { connect: { code: "STUDENT" } } },
  });
  const input = { phone: "+77710020172", studentId: outsiderId, admissionYear: 2028, serviceCode: "ADMISSION", salesStage: "ASSIGNED", role: "student", locale: "ru", answers };
  const replies = await Promise.all([create(input), create(input)]);
  assert(replies.every(reply => reply.status === 201));
  const original = replies.find(reply => reply.body.created === true);
  assert(original);
  assert.equal(replies.filter(reply => reply.body.created === false).length, 1);
  const leadId = original.body.lead.id;
  const repeat = await create(
    { ...input, answers: undefined, salesStage: "UNPROCESSED", email: "updated@example.test", source: "whatsapp", contactChannel: "WHATSAPP" },
    otherManagerId,
  ).expect(201);
  assert.deepEqual(repeat.body, { created: false });
  const persisted = await prisma.lead.findUniqueOrThrow({ where: { id: leadId }, include: { originSource: true, submissions: { include: { source: true } }, tasks: true } });
  assert.equal(persisted.assignedSalesManagerId, managerId);
  assert.equal(persisted.salesStage, "ASSIGNED");
  assert.equal(persisted.email, null);
  assert.equal(persisted.originSource.code, "office-manual");
  assert.equal(persisted.contactChannel, null);
  assert(persisted.submissions.some(submission => submission.source.code === "whatsapp"));
  assert.equal(persisted.submissions.length, 3);
  assert.equal(persisted.tasks.length, 0);
  assert(updatedRecipients.some(event => event.id === leadId && event.userId === managerId));
  assert(!updatedRecipients.some(event => event.id === leadId && event.userId === otherManagerId));
  const sales = new SalesLeadRepository(prisma);
  const detail = await sales.findVisibleDetail(leadId, managerId);
  assert.equal(detail.submissions.length, 1);
  assert.equal(detail.repeatInquiries.length, 2);
  assert(detail.repeatInquiries.some((submission: { rawPayload: { email?: string } }) => submission.rawPayload.email === "updated@example.test"));
  assert.deepEqual(await sales.findVisibleDetail(leadId, otherManagerId), detail);
  const { data } = await sales.list(managerId, { search: `${leadId}`, page: 1, limit: 10 });
  const row = data.find((item: { id: number }) => item.id === leadId);
  assert.equal(row.city, "Алматы");
  assert.deepEqual(row.submissions[0].metrics, { score: 20, percent: 2, universities: 2, provisional: true });

  for (const change of [{ studentId: student.id }, { admissionYear: 2029 }, { serviceCode: "IELTS" }]) {
    const other = await create({ ...input, ...change }).expect(201);
    assert.equal(other.body.created, true);
    assert.notEqual(other.body.lead.id, leadId);
  }
  await create({ ...input, studentId: managerId }).expect(400);
});

test("manual creation saves exact frontend results and keeps original contacts, source and notifications", async () => {
  const body = { ...payload(), ...metrics };
  const response = await create(body).expect(201);
  const leadId = response.body.lead.id;
  assert.equal(response.body.created, true);
  const lead = await prisma.lead.findUniqueOrThrow({ where: { id: leadId }, include: { originSource: true, submissions: true } });
  assert.equal(lead.originSource.code, "office-manual");
  assert.equal(lead.assignedSalesManagerId, managerId);
  assert.equal(lead.createdByUserId, managerId);
  assert.equal(lead.status, "NEW");
  const submission = lead.submissions[0];
  assert.deepEqual(submission.rawPayload, body);
  assert.deepEqual(submission.metrics, { ...metrics, provisional: true });
  assert.deepEqual((submission.normalizedPayload as any).questionnaire.metrics, submission.metrics);
  assert.equal(updatedEvents.filter(id => id === leadId).length, 1);
});

test("submitted questionnaires and quiz versions retain server-calculated results", async () => {
  for (const [input, expected] of [
    [payload(), { score: 20, percent: 2, universities: 2, provisional: true }],
    [
      { ...payload(), answers: undefined },
      { score: 0, percent: 0, universities: 0, provisional: true },
    ],
  ] as const) {
    const response = await create(input).expect(201);
    const submission = await prisma.leadSubmission.findFirstOrThrow({ where: { leadId: response.body.lead.id } });
    assert.deepEqual(submission.metrics, expected);
  }
  const zero = await create({ ...payload(), score: 0, percent: 0, universities: 0 }).expect(201);
  const submission = await prisma.leadSubmission.findFirstOrThrow({ where: { leadId: zero.body.lead.id } });
  assert.deepEqual(submission.metrics, { score: 0, percent: 0, universities: 0, provisional: true });
});

test("a deal without a role can save its first questionnaire", async () => {
  const { body } = await create({ phone: "+77710020173", salesStage: "ASSIGNED" }).expect(201);
  await save(body.lead.id, { role: "parent", locale: "ru", answers: [] }).expect(200);
  const lead = await prisma.lead.findUniqueOrThrow({ where: { id: body.lead.id } });
  assert.equal(lead.role, "parent");
  await save(lead.id, { role: "student", locale: "ru", answers: [] }).expect(400);
});

test("saving answers appends frontend metrics without changing the old snapshot; legacy saves still calculate", async () => {
  const response = await create(payload()).expect(201);
  const leadId = response.body.lead.id;
  await prisma.lead.update({ where: { id: leadId }, data: { assignedSalesManagerId: managerId } });
  const original = await prisma.leadSubmission.findFirstOrThrow({ where: { leadId } });
  const saved = await save(leadId, { role: "student", locale: "kk", answers, ...metrics }).expect(200);
  assert.deepEqual(saved.body.metrics, { ...metrics, provisional: true });
  assert.deepEqual(saved.body.normalizedPayload.questionnaire.metrics, saved.body.metrics);
  assert.equal((await prisma.lead.findUniqueOrThrow({ where: { id: leadId } })).preferredLanguage, "kk");
  assert.deepEqual(await prisma.leadSubmission.findUniqueOrThrow({ where: { id: original.id } }), original);
  assert.equal(updatedEvents.filter(id => id === leadId).length, 2);
  const legacy = await save(leadId, { role: "student", locale: "ru", answers }).expect(200);
  assert.deepEqual(legacy.body.metrics, { score: 20, percent: 2, universities: 2, provisional: true });
  await save(leadId, { role: "student", locale: "ru", answers, ...metrics }, otherManagerId).expect(404);
  await prisma.lead.update({ where: { id: leadId }, data: { status: "CONTRACT_PENDING" } });
  await save(leadId, { role: "student", locale: "ru", answers, ...metrics }).expect(409);
});

test("partial, null and invalid metrics or invalid answers are rejected on both writes without persistence", async () => {
  const response = await create(payload()).expect(201);
  const leadId = response.body.lead.id;
  await prisma.lead.update({ where: { id: leadId }, data: { assignedSalesManagerId: managerId } });
  const before = [await prisma.lead.count(), await prisma.leadSubmission.count()];
  const invalid = [
    { score: 935 },
    { percent: 0 },
    { universities: 0 },
    { score: 0, universities: 0 },
    { score: 935, percent: 93 },
    { percent: 93, universities: 50 },
    { ...metrics, score: null },
    { score: null, percent: null, universities: null },
    { ...metrics, score: -1 },
    { ...metrics, score: 1001 },
    { ...metrics, percent: 101 },
    { ...metrics, universities: 10001 },
    { ...metrics, score: 1.5 },
    { ...metrics, answers: [{ questionId: "city", optionId: "unknown" }] },
    { ...metrics, answers: [answers[0], answers[0]] },
    { ...metrics, quizVersion: "future" },
  ];
  for (const change of invalid) {
    await create({ ...payload(), ...change }).expect(400);
    await save(leadId, { role: "student", locale: "ru", answers, ...change }).expect(400);
  }
  assert.deepEqual([await prisma.lead.count(), await prisma.leadSubmission.count()], before);
});

test("manual creation and saving reject coerced metrics without writes, language changes or notifications", async () => {
  const response = await create(payload()).expect(201);
  const leadId = response.body.lead.id;
  await prisma.lead.update({ where: { id: leadId }, data: { assignedSalesManagerId: managerId } });
  const before = [await prisma.lead.count(), await prisma.leadSubmission.count(), await prisma.leadActivity.count(), createdEvents.length, updatedEvents.length];
  for (const field of ["score", "percent", "universities"]) {
    for (const value of [true, false, "", " ", "1", null, [], [1], {}]) {
      const invalid = { ...metrics, [field]: value };
      await create({ ...payload(), ...invalid }).expect(400);
      await save(leadId, { role: "student", locale: "kk", answers, ...invalid }).expect(400);
    }
  }
  assert.deepEqual([await prisma.lead.count(), await prisma.leadSubmission.count(), await prisma.leadActivity.count(), createdEvents.length, updatedEvents.length], before);
  assert.equal((await prisma.lead.findUniqueOrThrow({ where: { id: leadId } })).preferredLanguage, "ru");
});

test("preview still calculates on the server and writes still require Sales authorization", async () => {
  const response = await request(app.getHttpServer())
    .post(`${prefix}/questionnaires/calculator/preview`)
    .set("Authorization", authorization(managerId))
    .send({ role: "student", locale: "ru", answers, ...metrics })
    .expect(201);
  assert.deepEqual(response.body.metrics, { score: 20, percent: 2, universities: 2, provisional: true });
  await request(app.getHttpServer())
    .post(`${prefix}/leads`)
    .send({ ...payload(), ...metrics })
    .expect(401);
  await request(app.getHttpServer())
    .post(`${prefix}/leads`)
    .set("Authorization", authorization(outsiderId))
    .send({ ...payload(), ...metrics })
    .expect(403);
});
