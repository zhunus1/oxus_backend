/** Deal form regressions on real Nest guards, validation and a disposable PostgreSQL database. */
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
import { SwaggerModule, DocumentBuilder } from "@nestjs/swagger";
import request from "supertest";
import type { PrismaService as Database } from "../src/database/prisma.service";

const built = createRequire(resolve("package.json"));
const klass = (path: string, name: string) => built(`./dist/src/${path}.js`)[name];
const PrismaService = klass("database/prisma.service", "PrismaService");
const ManualLeadV2Service = klass("modules/lead/service/manual-lead-v2.service", "ManualLeadV2Service");
const CalculatorQuestionnaireService = klass("modules/lead/service/calculator-questionnaire.service", "CalculatorQuestionnaireService");
const LeadIngestionRepository = klass("modules/lead/repository/lead-ingestion.repository", "LeadIngestionRepository");
const SalesLeadRepository = klass("modules/lead/repository/sales-lead.repository", "SalesLeadRepository");
const SalesLeadService = klass("modules/lead/service/sales-lead.service", "SalesLeadService");
const SalesV2Controller = klass("modules/lead/api/sales-v2.controller", "SalesV2Controller");
const SalesLeadController = klass("modules/lead/api/sales-lead.controller", "SalesLeadController");
const LeadAvailabilityService = klass("modules/lead/service/lead-availability.service", "LeadAvailabilityService");
const LeadExpertCallService = klass("modules/lead/service/lead-expert-call.service", "LeadExpertCallService");
const JwtAuthGuard = klass("modules/admin/auth/rbac/auth.guard", "JwtAuthGuard");
const RolesGuard = klass("modules/admin/auth/rbac/roles.guard", "RolesGuard");

const url = new URL(process.env.DATABASE_URL ?? "");
assert(["localhost", "127.0.0.1"].includes(url.hostname) && url.pathname.endsWith("_test"), "Use a disposable local *_test database");
const db: Database = new PrismaService();
const jwt = new JwtService();
const secret = randomUUID();
const oldSecret = process.env.JWT_SECRET;
const realtime = { emitLeadCreated() {}, emitLeadUpdated() {}, emitExpertLeadUpdated() {} };
let app: INestApplication;
let manager: number, otherManager: number, director: number;
let germany: number, canada: number;
const auth = (id: number) => `Bearer ${jwt.sign({ sub: id }, { secret })}`;
const http = (id: number, method: "get" | "post" | "patch", path: string) => request(app.getHttpServer())[method](`/api/v1${path}`).set("Authorization", auth(id));
const create = (data: object) => http(manager, "post", "/sales/v2/leads").send(data);
const card = async (id: number) => (await http(manager, "get", `/sales/leads/${id}`).expect(200)).body;
const patch = (id: number, data: object) => http(manager, "patch", `/sales/leads/${id}`).send(data);
const quick = <T extends object = Record<string, never>>(data: T = {} as T) => ({ phone: "+77001234567", salesStage: "ASSIGNED", ...data });
before(async () => {
  process.env.JWT_SECRET = secret;
  await db.$connect();
  const user = async (code: string) =>
    (await db.user.create({ data: { firstname: "Form", lastname: "Fixture", email: `${randomUUID()}@example.test`, password: "test", role: { connect: { code } } } })).id;
  manager = await user("SALES_MANAGER");
  otherManager = await user("SALES_MANAGER");
  director = await user("SALES_DIRECTOR");
  germany = (await db.country.upsert({ where: { isoCode: "DE" }, update: {}, create: { isoCode: "DE", nameRu: "Германия" } })).id;
  canada = (await db.country.upsert({ where: { isoCode: "CA" }, update: {}, create: { isoCode: "CA", nameRu: "Канада" } })).id;
  const sales = new SalesLeadService(new SalesLeadRepository(db), {}, realtime, {});
  const module = await Test.createTestingModule({
    controllers: [SalesV2Controller, SalesLeadController],
    providers: [
      {
        provide: ManualLeadV2Service,
        useValue: new ManualLeadV2Service(db, new LeadIngestionRepository(db), new CalculatorQuestionnaireService(), realtime, new SalesLeadRepository(db)),
      },
      { provide: CalculatorQuestionnaireService, useValue: new CalculatorQuestionnaireService() },
      { provide: SalesLeadService, useValue: sales },
      { provide: LeadAvailabilityService, useValue: {} },
      { provide: LeadExpertCallService, useValue: {} },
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
  await app?.close();
  await db.$disconnect();
  if (oldSecret === undefined) delete process.env.JWT_SECRET;
  else process.env.JWT_SECRET = oldSecret;
});

test("quick create needs only a contact and generates a separate default deal name", async () => {
  const response = (await create(quick()).expect(201)).body;
  const detail = await card(response.lead.id);
  assert.equal(response.lead.dealName, `Сделка #${detail.id}`);
  assert.equal(detail.dealName, response.lead.dealName);
  assert.equal(detail.title, `Сделка #${detail.id}`);
  assert.equal(detail.targetCountry, null);
  assert.equal(detail.role, null);
  assert.equal(detail.submissions.length, 1);
});

test("the deal name follows the saved ID until all three title fields exist, and an explicit name survives later edits", async () => {
  const initial = (await create(quick({ role: "parent", firstName: "Айгуль", city: "Алматы", targetCountryIds: [germany] })).expect(201)).body.lead;
  const id = initial.id;
  const fallback = `Сделка #${id}`;
  assert.equal(initial.dealName, fallback);
  assert.equal((await patch(id, { studentName: "Алия" }).expect(200)).body.dealName, "Алия — Алматы — Германия");
  assert.equal((await patch(id, { city: null }).expect(200)).body.dealName, fallback);
  assert.equal((await patch(id, { dealName: "Семья Алиевой" }).expect(200)).body.dealName, "Семья Алиевой");
  assert.equal((await patch(id, { city: "Астана" }).expect(200)).body.dealName, "Семья Алиевой");
  assert.equal((await patch(id, { dealName: null }).expect(200)).body.dealName, "Алия — Астана — Германия");
  assert.equal((await patch(id, { targetCountryIds: [] }).expect(200)).body.dealName, fallback);
  assert.equal((await card(id)).title, fallback);
});

test("a null reservation creates an ordinary deal and invalid numbers are rejected", async () => {
  const { lead } = (await create(quick({ reservedLeadId: null })).expect(201)).body;
  assert.equal(lead.dealName, `Сделка #${lead.id}`);
  for (const reservedLeadId of [0, -1, "2"]) await create(quick({ reservedLeadId })).expect(400);
});

test("reservations are unique across simultaneous forms, owner-bound and retry safe", async () => {
  const requestId = randomUUID();
  const reserve = (actor: number, id = randomUUID()) => http(actor, "post", "/sales/v2/leads/reserve-number").send({ requestId: id });
  const [first, same, second] = await Promise.all([reserve(manager, requestId).expect(201), reserve(manager, requestId).expect(201), reserve(otherManager).expect(201)]);
  assert.deepEqual(first.body, same.body);
  assert.notEqual(first.body.id, second.body.id);
  assert.equal(first.body.dealName, `Сделка #${first.body.id}`);
  const incoming = await db.lead.create({ data: { phoneNumber: "+77000000001" } });
  assert(![first.body.id, second.body.id].includes(incoming.id));
  await http(otherManager, "post", "/sales/v2/leads")
    .send(quick({ reservedLeadId: first.body.id }))
    .expect(409);
  await create({ reservedLeadId: first.body.id }).expect(400);
  const input = quick({ salesStage: "UNPROCESSED", reservedLeadId: first.body.id, dealName: first.body.dealName });
  const replies = await Promise.all([create(input).expect(201), create(input).expect(201)]);
  assert.equal(replies.filter(reply => reply.body.created === true).length, 1);
  for (const reply of replies) assert.equal(reply.body.lead.id, first.body.id);
  const stored = await db.lead.findUniqueOrThrow({ where: { id: first.body.id }, include: { submissions: true } });
  assert.equal(stored.assignedSalesManagerId, manager);
  assert.equal(stored.dealName, null);
  assert.equal(stored.submissions.length, 1);
  const created = (
    await http(otherManager, "post", "/sales/v2/leads")
      .send(quick({ reservedLeadId: second.body.id, dealName: "Своё название" }))
      .expect(201)
  ).body;
  assert.equal(created.lead.id, second.body.id);
  assert.equal(created.lead.dealName, "Своё название");
});

test("full form round-trips through creation, card, table and Kanban with independent contact and pupil names", async () => {
  const input = quick({
    dealName: "  Семья Курмашевых  ",
    firstName: "  Айгуль ",
    lastName: "Курмашева",
    role: "parent",
    email: " PARENT@example.test ",
    studentName: "Алмат",
    city: "Алматы",
    grade: "10 класс",
    targetCountryIds: [germany],
    studyAbroadPlan: "NEEDS_GUIDANCE",
    inquiryType: "INBOUND",
    source: "phone-call",
    originalSourceText: "Увидел рекламу в Инстаграм",
    sourceDetails: "Спросить о гранте",
    utmTags: "utm_source=instagram&utm_campaign=admission",
  });
  const created = (await create(input).expect(201)).body.lead;
  const expected = {
    dealName: "Семья Курмашевых",
    title: "Алмат — Алматы — Германия",
    firstName: "Айгуль",
    lastName: "Курмашева",
    displayName: "Айгуль Курмашева",
    studentName: "Алмат",
    phoneNumber: input.phone,
    email: "parent@example.test",
    city: "Алматы",
    grade: "10 класс",
    targetCountryIds: [germany],
    studyAbroadPlan: "NEEDS_GUIDANCE",
    originalSourceText: input.originalSourceText,
    sourceDetails: input.sourceDetails,
    utmTags: input.utmTags,
  };
  const check = (value: any) => {
    for (const [key, expectedValue] of Object.entries(expected)) assert.deepEqual(value[key], expectedValue, key);
    assert.equal(value.targetCountry.id, germany);
    assert.equal(value.source.code, "phone-call");
    assert.equal(value.originSource.code, "phone-call");
  };
  check(created);
  check(await card(created.id));
  for (const query of [{ search: String(created.id) }, { search: String(created.id), salesStage: "ASSIGNED", city: "Алматы" }]) {
    const page = (await http(manager, "get", "/sales/leads").query(query).expect(200)).body;
    check(page.data.find((lead: { id: number }) => lead.id === created.id));
  }
  const stored = await db.lead.findUniqueOrThrow({ where: { id: created.id }, include: { submissions: true } });
  assert.equal((stored.submissions[0].rawPayload as { originalSourceText: string }).originalSourceText, input.originalSourceText);
});

test("editing title inputs preserves custom deal name, original source and immutable inquiry", async () => {
  const id = (await create(quick({ studentName: "Алмат", city: "Алматы", targetCountryIds: [germany], source: "phone-call", dealName: "Моя заявка" })).expect(201)).body.lead.id;
  const before = await db.lead.findUniqueOrThrow({ where: { id }, include: { submissions: true } });
  const result = (
    await patch(id, {
      studentName: "Алия",
      city: "Астана",
      targetCountryIds: [canada],
      source: "instagram",
      contactChannel: "WHATSAPP",
      originalSourceText: "Рекомендация знакомых",
    }).expect(200)
  ).body;
  assert.equal(result.title, "Алия — Астана — Канада");
  assert.equal(result.dealName, "Моя заявка");
  assert.equal(result.source.code, "instagram");
  assert.equal(result.originSource.code, "phone-call");
  const after = await db.lead.findUniqueOrThrow({ where: { id }, include: { submissions: true } });
  assert.equal(after.originSourceId, before.originSourceId);
  assert.deepEqual(after.submissions, before.submissions);
  const activityCount = await db.leadActivity.count({ where: { leadId: id } });
  await patch(id, {
    studentName: "Алия",
    city: "Астана",
    targetCountryIds: [canada],
    source: "instagram",
    contactChannel: "WHATSAPP",
    originalSourceText: "Рекомендация знакомых",
  }).expect(200);
  assert.equal(await db.leadActivity.count({ where: { leadId: id } }), activityCount);
  assert.equal((await card(id)).dealName, "Моя заявка");
});

test("same parent phone creates separate children; a contact correction affects only the selected deal", async () => {
  const parent = { firstName: "Айгуль", lastName: "Курмашева", role: "parent" };
  const a = (await create(quick({ ...parent, studentName: "Алмат" })).expect(201)).body.lead.id;
  const b = (await create(quick({ ...parent, studentName: "Алия" })).expect(201)).body.lead.id;
  assert.notEqual(a, b);
  const other = await db.lead.findUniqueOrThrow({ where: { id: b } });
  await patch(a, { firstName: "Азамат", lastName: "Курмашев", phone: "+77007654321" }).expect(200);
  assert.equal((await card(a)).phoneNumber, "+77007654321");
  assert.equal((await card(a)).displayName, "Азамат Курмашев");
  assert.equal((await card(a)).studentName, "Алмат");
  assert.deepEqual(await db.lead.findUniqueOrThrow({ where: { id: b } }), other);
  const aBefore = await db.lead.findUniqueOrThrow({ where: { id: a } });
  await patch(a, { phone: null, email: null }).expect(400);
  assert.deepEqual(await db.lead.findUniqueOrThrow({ where: { id: a } }), aBefore);
});

test("one working country is enforced and invalid references roll back the whole change", async () => {
  const id = (await create(quick({ targetCountryIds: [germany] })).expect(201)).body.lead.id;
  for (const data of [{ targetCountryIds: [germany, canada] }, { targetCountryIds: [2147483647] }, { source: "unknown-source" }, { studyAbroadPlan: "UNKNOWN" }]) {
    const before = await db.lead.findUniqueOrThrow({ where: { id } });
    await patch(id, { ...data, studentName: "Should not persist" }).expect(400);
    assert.deepEqual(await db.lead.findUniqueOrThrow({ where: { id } }), before);
    await create(quick(data)).expect(400);
  }
  await patch(id, { targetCountryIds: [] }).expect(200);
  assert.equal((await card(id)).targetCountry, null);
});

for (const plan of ["PREPARING", "NEEDS_GUIDANCE", "CONSIDERING", "NOT_PLANNING"]) {
  test(`the ${plan} study-abroad choice is saved and editable`, async () => {
    const id = (await create(quick({ studyAbroadPlan: plan })).expect(201)).body.lead.id;
    assert.equal((await card(id)).studyAbroadPlan, plan);
    await patch(id, { studyAbroadPlan: null }).expect(200);
    assert.equal((await card(id)).studyAbroadPlan, null);
  });
}

test("legacy multiple countries remain intact and do not become an arbitrary single selection", async () => {
  const source = await db.leadSource.findUniqueOrThrow({ where: { code: "office-manual" } });
  const rawPayload = { countryIds: [germany, canada], oldAnswer: "Keep me" };
  const lead = await db.lead.create({
    data: { assignedSalesManagerId: manager, originSourceId: source.id, studentName: "История", submissions: { create: { sourceId: source.id, rawPayload } } },
  });
  const before = await db.leadSubmission.findFirstOrThrow({ where: { leadId: lead.id } });
  const detail = await card(lead.id);
  assert.equal(detail.targetCountry, null);
  assert.deepEqual(detail.targetCountryIds, []);
  await patch(lead.id, { targetCountryIds: [canada] }).expect(200);
  assert.equal((await card(lead.id)).targetCountry.id, canada);
  assert.deepEqual(await db.leadSubmission.findUniqueOrThrow({ where: { id: before.id } }), before);
});

test("source catalogue includes all design choices; inactive choices are rejected", async () => {
  const rows = (await http(manager, "get", "/sales/lead-sources").expect(200)).body;
  for (const name of [
    "Школьная база",
    "Instagram",
    "Звонок",
    "Заявки с формы",
    "Электронная почта",
    "Веб-сайт",
    "Реклама",
    "Существующий клиент",
    "По рекомендации",
    "Выставка",
    "CRM-форма",
    "Обратный звонок",
    "Генератор продаж",
    "Интернет-магазин",
    "Другое",
    "Онлайн-запись",
  ]) {
    assert(
      rows.some((source: { name: string }) => source.name === name),
      name,
    );
  }
  const source = await db.leadSource.findUniqueOrThrow({ where: { code: "instagram" } });
  try {
    await db.leadSource.update({ where: { id: source.id }, data: { isActive: false } });
    await create(quick({ source: "instagram" })).expect(400);
  } finally {
    await db.leadSource.update({ where: { id: source.id }, data: { isActive: true } });
  }
});

test("Task 01 ownership and director read-only access apply to the new form fields", async () => {
  const id = (await create(quick({ studentName: "Алмат" })).expect(201)).body.lead.id;
  await http(otherManager, "get", `/sales/leads/${id}`).expect(404);
  await http(otherManager, "patch", `/sales/leads/${id}`).send({ phone: "+77007654321" }).expect(404);
  await http(director, "get", `/sales/leads/${id}`).expect(200);
  await http(director, "patch", `/sales/leads/${id}`).send({ dealName: "Unauthorized" }).expect(403);
  const owner = (await card(id)).assignedSalesManagerId;
  await patch(id, { assignedSalesManagerId: otherManager }).expect(200);
  assert.equal((await card(id)).assignedSalesManagerId, owner);
});

test("Swagger documents the affected request fields and automatic/display names", () => {
  const spec = SwaggerModule.createDocument(app, new DocumentBuilder().addBearerAuth().build());
  const schemas: any = spec.components?.schemas;
  for (const field of ["dealName", "firstName", "lastName", "city", "grade", "targetCountryIds", "studyAbroadPlan", "source", "originalSourceText", "sourceDetails", "utmTags"]) {
    assert(schemas.CreateManualLeadV2Dto.properties[field], `create ${field}`);
    assert(schemas.UpdateSalesLeadDto.properties[field], `edit ${field}`);
  }
  const response = spec.paths["/api/v1/sales/leads/{id}"].get?.responses["200"];
  assert(response && "content" in response && response.content);
});
