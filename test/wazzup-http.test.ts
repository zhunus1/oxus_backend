/** Compiled production module/guards + real disposable PostgreSQL; Wazzup only is stubbed. */
import "reflect-metadata";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { ServiceUnavailableException, ValidationPipe, type INestApplication } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { JwtModule, JwtService } from "@nestjs/jwt";
import { Test } from "@nestjs/testing";
import request from "supertest";
import { useContainer } from "class-validator";
import type { PrismaService as PrismaServiceType } from "../src/database/prisma.service";
import type { WazzupContact, WazzupIframeRequest } from "../src/modules/wazzup/wazzup.client";
import { localTestDatabaseUrl } from "./runner-utils.mjs";

localTestDatabaseUrl(process.env.DATABASE_URL);
const built = createRequire(resolve("package.json"));
const { PrismaService } = built("./dist/src/database/prisma.service.js");
const { WazzupModule } = built("./dist/src/modules/wazzup/wazzup.module.js");
const { WazzupClient } = built("./dist/src/modules/wazzup/wazzup.client.js");
const { WazzupAccessService } = built("./dist/src/modules/wazzup/wazzup-access.service.js");
const { SalesResponsibleController } = built("./dist/src/modules/lead/api/sales-responsible.controller.js");
const { SalesResponsibleService } = built("./dist/src/modules/lead/service/sales-responsible.service.js");
const { SalesContactController } = built("./dist/src/modules/lead/api/sales-contact.controller.js");
const { SalesContactService } = built("./dist/src/modules/lead/service/sales-contact.service.js");
const { LeadRealtimeGateway } = built("./dist/src/modules/lead/realtime/lead-realtime.gateway.js");
const { LeadNotificationProcessor } = built("./dist/src/modules/lead/service/lead-notification.processor.js");
const { SalesLeadRepository } = built("./dist/src/modules/lead/repository/sales-lead.repository.js");
const { AdminController } = built("./dist/src/modules/admin/admin.controller.js");
const { AdminService } = built("./dist/src/modules/admin/admin.service.js");
const { FinanceService } = built("./dist/src/modules/admin/finance.service.js");
const { RoleRepository } = built("./dist/src/modules/admin/role/repository/role.repository.js");
const { ExistsValidator } = built("./dist/src/common/validators/exists.validator.js");
const prisma: PrismaServiceType = new PrismaService();
const jwt = new JwtService();
const secret = randomUUID();
const previousSecret = process.env.JWT_SECRET;
const permission = "SALES_LEADS_MANAGE_OWN";
const webhookKey = randomUUID();
const webhookChannel = randomUUID();
const configuration = new ConfigService({ WAZZUP_CHANNEL_ID: webhookChannel, WAZZUP_WEBHOOK_CRM_KEY: webhookKey });
const calls: { payload: WazzupIframeRequest; contacts: WazzupContact[] }[] = [];
const poolEvents: { id: number }[] = [];
const realtime = { emitLeadCreated: (inquiry: { id: number }) => poolEvents.push(inquiry), emitLeadUpdated() {}, emitNotification() {} };
let beforeSession: (() => Promise<void>) | undefined;
let afterSession: (() => Promise<void>) | undefined;
let app: INestApplication;
let mutationAccess: InstanceType<typeof WazzupAccessService>;
let admin: number, salesA: number, salesB: number, expert: number, student: number;
let leadA: number, leadB: number, unaccepted: number, deleted: number, sourceId: number;
const tokens = new Map<number, string>();
const url = "https://123.wazzup24.com/chat/review?token=fixture-only";
const revocations: string[] = [];
let revokeFailure = false;
let enabled = true;
const provider = {
  isEnabled() {
    return enabled;
  },
  assertConfigured() {
    if (!enabled) throw new ServiceUnavailableException({ code: "WAZZUP_NOT_CONFIGURED" });
  },
  async revokeUser(id: string) {
    revocations.push(id);
    if (revokeFailure) throw new Error("fixture provider failure");
  },
  async channels() {
    return [];
  },
  async iframe(payload: WazzupIframeRequest, contacts: WazzupContact[], revalidate?: () => Promise<void>) {
    await revalidate?.();
    await beforeSession?.();
    await revalidate?.();
    calls.push({ payload, contacts });
    await afterSession?.();
    return { url };
  },
};

const http = (actor: number, path = "iframe") =>
  request(app.getHttpServer())
    .post(`/api/v1/integrations/wazzup/${path}`)
    .set("Authorization", `Bearer ${tokens.get(actor)}`);
async function user(code: string) {
  const row = await prisma.user.create({
    data: { firstname: "Wazzup", lastname: "Fixture", email: `${randomUUID()}@example.test`, password: "unused-test-hash", role: { connect: { code } } },
  });
  // Deliberately forged privileged claim must not replace the current DB role.
  tokens.set(row.id, jwt.sign({ sub: row.id, roleCode: "ADMIN" }, { secret, expiresIn: 600 }));
  return row.id;
}
async function lead(owner: number, phoneNumber: string | null, acceptedAt: Date | null = new Date()) {
  return prisma.lead.create({ data: { originSourceId: sourceId, assignedSalesManagerId: owner, acceptedAt, phoneNumber, displayName: "Review client" } });
}

before(async () => {
  process.env.JWT_SECRET = secret;
  await prisma.$connect();
  await prisma.permission.upsert({ where: { code: permission }, create: { code: permission, name: permission }, update: {} });
  for (const code of ["ADMIN", "SALES_MANAGER", "SALES_DIRECTOR", "EXPERT", "STUDENT"]) {
    const access = code === "SALES_MANAGER" ? { permissions: { connect: { code: permission } } } : {};
    await prisma.role.upsert({ where: { code }, create: { code, name: code, ...access }, update: access });
  }
  [admin, salesA, salesB, expert, student] = await Promise.all([user("ADMIN"), user("SALES_MANAGER"), user("SALES_MANAGER"), user("EXPERT"), user("STUDENT")]);
  sourceId = (await prisma.leadSource.create({ data: { code: `wazzup-${randomUUID()}`, name: "Wazzup review fixture" } })).id;
  leadA = (await lead(salesA, "8 (700) 111-22-33")).id;
  leadB = (await lead(salesB, "+77004445566")).id;
  unaccepted = (await lead(salesA, "+77006667788", null)).id;
  deleted = (await lead(salesA, "+77009990011")).id;
  await prisma.lead.update({ where: { id: deleted }, data: { deletedAt: new Date() } });
  mutationAccess = new WazzupAccessService(prisma, provider, new ConfigService());
  const module = await Test.createTestingModule({
    imports: [WazzupModule, JwtModule],
    controllers: [AdminController, SalesResponsibleController, SalesContactController],
    providers: [
      { provide: ExistsValidator, useValue: new ExistsValidator(prisma) },
      { provide: FinanceService, useValue: {} },
      { provide: AdminService, useFactory: () => new AdminService(prisma, {}, {}, { revokeUser() {} }, mutationAccess) },
      { provide: LeadRealtimeGateway, useValue: realtime },
      SalesResponsibleService,
      SalesContactService,
    ],
  })
    .overrideProvider(PrismaService)
    .useValue(prisma)
    .overrideProvider(ConfigService)
    .useValue(configuration)
    .overrideProvider(WazzupClient)
    .useValue(provider)
    .overrideProvider(LeadRealtimeGateway)
    .useValue(realtime)
    .compile();
  app = module.createNestApplication();
  useContainer(module, { fallbackOnErrors: true });
  app.setGlobalPrefix("api/v1");
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true, forbidUnknownValues: false }));
  await app.listen(0, "127.0.0.1");
});
beforeEach(() => {
  calls.length = 0;
  poolEvents.length = 0;
  revocations.length = 0;
  revokeFailure = false;
  enabled = true;
  beforeSession = undefined;
  afterSession = undefined;
});
after(async () => {
  await app?.close();
  await mutationAccess?.onModuleDestroy();
  await prisma.$disconnect();
  if (previousSecret === undefined) delete process.env.JWT_SECRET;
  else process.env.JWT_SECRET = previousSecret;
});

test("authentication and role boundaries reject privileged JWT claims from other roles", async () => {
  await request(app.getHttpServer()).post("/api/v1/integrations/wazzup/iframe").expect(401);
  for (const actor of [expert, student]) for (const path of ["iframe", `leads/${leadA}/iframe`]) await http(actor, path).expect(403);
  assert.equal(calls.length, 0);
});

test("Sales A/B are isolated in both directions; ADMIN opens both without changing contact owners", async () => {
  await http(salesA, `leads/${leadA}/iframe`).expect(200);
  await http(salesB, `leads/${leadB}/iframe`).expect(200);
  await http(salesA, `leads/${leadB}/iframe`).expect(404);
  await http(salesB, `leads/${leadA}/iframe`).expect(404);
  for (const id of [leadA, leadB]) {
    await http(admin, `leads/${id}/iframe`).expect(200);
    assert.deepEqual(calls.at(-1)!.contacts, []);
  }
  assert.equal((await prisma.lead.findUniqueOrThrow({ where: { id: leadA } })).assignedSalesManagerId, salesA);
});

test("assigned but unaccepted and deleted leads are excluded from Sales card and general window", async () => {
  for (const id of [unaccepted, deleted]) await http(salesA, `leads/${id}/iframe`).expect(404);
  await http(salesA).expect(200);
  assert.deepEqual(
    calls.at(-1)!.contacts.map(contact => contact.contactData[0].chatId),
    ["77001112233"],
  );
  await http(salesB).expect(200);
  assert.deepEqual(
    calls.at(-1)!.contacts.map(contact => contact.contactData[0].chatId),
    ["77004445566"],
  );
  await http(admin, `leads/${unaccepted}/iframe`).expect(200);
  await http(admin, `leads/${deleted}/iframe`).expect(404);
});

test("ADMIN alone can list channels and receive a global provider window", async () => {
  for (const actor of [salesA, salesB, expert, student])
    await request(app.getHttpServer())
      .get("/api/v1/integrations/wazzup/channels")
      .set("Authorization", `Bearer ${tokens.get(actor)}`)
      .expect(403);
  await request(app.getHttpServer())
    .get("/api/v1/integrations/wazzup/channels")
    .set("Authorization", `Bearer ${tokens.get(admin)}`)
    .expect(200);
  await http(admin).expect(200);
  assert.equal(calls.at(-1)!.payload.scope, "global");
});

test("HTTP reassignment revokes the former Wazzup grant and a replay retries a failed provider revoke", async () => {
  const [director, from, to] = await Promise.all([user("SALES_DIRECTOR"), user("SALES_MANAGER"), user("SALES_MANAGER")]);
  const row = await lead(from, "+77005554433");
  const retained = await lead(from, "+77005554422");
  await http(from, `leads/${row.id}/iframe`).expect(200);
  const oldProviderId = calls.at(-1)!.contacts[0].responsibleUserId;
  const body = { expectedManagerId: from, managerId: to, requestId: randomUUID() };
  const reassign = () =>
    request(app.getHttpServer())
      .patch(`/api/v1/sales/leads/${row.id}/responsible`)
      .set("Authorization", `Bearer ${tokens.get(director)}`)
      .send(body)
      .expect(200);
  revocations.length = 0;
  revokeFailure = true;
  assert.equal((await reassign()).body.changed, true);
  assert.deepEqual(revocations, [oldProviderId]);
  assert.equal((await prisma.wazzupAccess.findUniqueOrThrow({ where: { userId: from } })).revocationPending, true);
  await http(from, `leads/${row.id}/iframe`).expect(404);

  revokeFailure = false;
  assert.equal((await reassign()).body.changed, false);
  assert.deepEqual(revocations, [oldProviderId, oldProviderId]);
  assert.equal((await prisma.wazzupAccess.findUniqueOrThrow({ where: { userId: from } })).revocationPending, false);
  assert.equal((await reassign()).body.changed, false);
  assert.deepEqual(revocations, [oldProviderId, oldProviderId]);
  await http(from).expect(200);
  assert.deepEqual(
    calls.at(-1)!.contacts.map(contact => contact.id),
    [`lead-${retained.id}`],
  );
  assert.notEqual(calls.at(-1)!.contacts[0].responsibleUserId, oldProviderId);
  await http(to, `leads/${row.id}/iframe`).expect(200);
  assert.equal(calls.at(-1)!.contacts[0].responsibleUserId, `oxus-${to}-1`);
  await http(admin, `leads/${row.id}/iframe`).expect(200);
});

test("permission removal and soft deletion invalidate the same previously valid JWT", async () => {
  await http(salesA, `leads/${leadA}/iframe`).expect(200);
  try {
    await prisma.permission.update({ where: { code: permission }, data: { deletedAt: new Date() } });
    await http(salesA, `leads/${leadA}/iframe`).expect(403);
    await http(salesA).expect(403);
    await http(admin).expect(200);
  } finally {
    await prisma.permission.update({ where: { code: permission }, data: { deletedAt: null } });
  }
  try {
    await prisma.role.update({ where: { code: "SALES_MANAGER" }, data: { permissions: { disconnect: { code: permission } } } });
    await http(salesA, `leads/${leadA}/iframe`).expect(403);
  } finally {
    await prisma.role.update({ where: { code: "SALES_MANAGER" }, data: { permissions: { connect: { code: permission } } } });
  }
});

test("null, empty, malformed and invalid country-prefix phones fail before external calls", async () => {
  for (const phone of [null, "", "invalid", "+01234567890", "00000000000"]) {
    const row = await lead(salesA, phone);
    await http(salesA, `leads/${row.id}/iframe`).expect(400);
  }
  assert.equal(calls.length, 0);
});

test("a replacement phone is synchronized under the same lead contact ID", async () => {
  await http(salesA, `leads/${leadA}/iframe`).expect(200);
  const first = calls.at(-1)!.contacts[0];
  try {
    await prisma.lead.update({ where: { id: leadA }, data: { phoneNumber: "+7 700 555 66 77" } });
    await http(salesA, `leads/${leadA}/iframe`).expect(200);
    assert.equal(calls.at(-1)!.contacts[0].id, first.id);
    assert.equal(calls.at(-1)!.contacts[0].contactData[0].chatId, "77005556677");
  } finally {
    await prisma.lead.update({ where: { id: leadA }, data: { phoneNumber: "8 (700) 111-22-33" } });
  }
});

test("reassignment during sync is detected before a session is issued", async () => {
  beforeSession = async () => {
    await prisma.lead.update({ where: { id: leadA }, data: { assignedSalesManagerId: salesB } });
  };
  try {
    const result = await http(salesA, `leads/${leadA}/iframe`).expect(409);
    assert.equal(result.body.code, "WAZZUP_ACCESS_CHANGED");
    assert.equal(calls.length, 0);
  } finally {
    await prisma.lead.update({ where: { id: leadA }, data: { assignedSalesManagerId: salesA } });
  }
});

test("permission removal while a link is being issued suppresses that link in the response", async () => {
  afterSession = async () => {
    await prisma.permission.update({ where: { code: permission }, data: { deletedAt: new Date() } });
  };
  try {
    const result = await http(salesA, `leads/${leadA}/iframe`).expect(403);
    assert.equal(result.body.url, undefined);
    assert.equal(calls.length, 1); // Provider issued a link; revocation is NOT proven by this test.
  } finally {
    await prisma.permission.update({ where: { code: permission }, data: { deletedAt: null } });
  }
});

test("concurrent repeated opens retain stable contact IDs and never modify CRM lead rows", async () => {
  const before = await prisma.lead.findUniqueOrThrow({ where: { id: leadA } });
  await Promise.all(Array.from({ length: 5 }, () => http(salesA, `leads/${leadA}/iframe`).expect(200)));
  assert.equal(new Set(calls.map(call => call.contacts[0].id)).size, 1);
  assert.deepEqual(await prisma.lead.findUniqueOrThrow({ where: { id: leadA } }), before);
});

async function lifecycleFixture() {
  const actor = await user("SALES_MANAGER");
  const own = await lead(actor, "+77003334455");
  await http(actor, `leads/${own.id}/iframe`).expect(200);
  assert.deepEqual(revocations, [String(actor)]);
  revocations.length = 0;
  return { actor, leadId: own.id };
}
const adminRequest = (path: string) =>
  request(app.getHttpServer())
    .patch(`/api/v1/admin/${path}`)
    .set("Authorization", `Bearer ${tokens.get(admin)}`);

test("CRM block revokes the old provider ID; unblock issues a different ID and leaves CRM identity/contracts intact", async () => {
  const { actor, leadId } = await lifecycleFixture();
  assert.equal(calls.at(-1)!.payload.user.id, `oxus-${actor}-1`);
  const blocked = await adminRequest(`users/${actor}/block`).expect(200);
  assert.equal(blocked.body.id, actor);
  assert.equal("wazzupAccess" in blocked.body, false);
  assert.deepEqual(revocations, [`oxus-${actor}-1`]);
  assert.deepEqual(await prisma.wazzupAccess.findUnique({ where: { userId: actor } }), { userId: actor, generation: 2, revocationPending: false });
  await http(actor).expect(401);
  await adminRequest(`users/${actor}/unblock`).expect(200);
  const opened = await http(actor, `leads/${leadId}/iframe`).expect(200);
  assert.deepEqual(Object.keys(opened.body), ["url"]);
  assert.equal(calls.at(-1)!.payload.user.id, `oxus-${actor}-2`);
  assert.equal(calls.at(-1)!.contacts[0].responsibleUserId, `oxus-${actor}-2`);
  assert.equal(calls.at(-1)!.payload.scope, "global");
  assert.equal("filter" in calls.at(-1)!.payload, false);
  assert.equal((await prisma.lead.findUniqueOrThrow({ where: { id: leadId } })).assignedSalesManagerId, actor);
});

test("provider failures persist a pending revoke, deny restored grants, and survive a new coordinator instance", async () => {
  const { actor, leadId } = await lifecycleFixture();
  revokeFailure = true;
  await adminRequest(`users/${actor}/block`).expect(200);
  await adminRequest(`users/${actor}/block`).expect(200);
  assert.equal((await prisma.wazzupAccess.findUniqueOrThrow({ where: { userId: actor } })).generation, 2);
  await adminRequest(`users/${actor}/unblock`).expect(200);
  const count = calls.length;
  const denied = await http(actor, `leads/${leadId}/iframe`).expect(409);
  assert.equal(denied.body.code, "WAZZUP_REVOKE_PENDING");
  assert.equal(calls.length, count);
  assert.equal((await prisma.wazzupAccess.findUniqueOrThrow({ where: { userId: actor } })).revocationPending, true);
  revokeFailure = false;
  const restarted = new WazzupAccessService(prisma, provider, new ConfigService());
  try {
    assert.equal(await restarted.withGrant(actor, async (id: string) => id), `oxus-${actor}-2`);
  } finally {
    await restarted.onModuleDestroy();
  }
  assert.equal((await prisma.wazzupAccess.findUniqueOrThrow({ where: { userId: actor } })).revocationPending, false);
  await http(actor, `leads/${leadId}/iframe`).expect(200);
  assert.equal(calls.at(-1)!.payload.user.id, `oxus-${actor}-2`);
});

test("independent coordinators serialize DELETE after in-flight issuance and withhold its URL", async () => {
  const { actor, leadId } = await lifecycleFixture();
  let release!: () => void;
  let entered!: () => void;
  const waiting = new Promise<void>(resolve => {
    release = resolve;
  });
  const started = new Promise<void>(resolve => {
    entered = resolve;
  });
  beforeSession = async () => {
    entered();
    await waiting;
  };
  const opening = http(actor, `leads/${leadId}/iframe`).then(response => response);
  await started;
  const blocking = adminRequest(`users/${actor}/block`).then(response => response);
  try {
    const deadline = Date.now() + 5000;
    while (!(await prisma.user.findUniqueOrThrow({ where: { id: actor } })).deletedAt && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal((await prisma.wazzupAccess.findUniqueOrThrow({ where: { userId: actor } })).revocationPending, true);
    assert.deepEqual(revocations, []);
  } finally {
    release();
  }
  const denied = await opening;
  assert.ok([403, 409].includes(denied.status));
  assert.equal("url" in denied.body, false);
  assert.equal((await blocking).status, 200);
  assert.deepEqual(revocations, [`oxus-${actor}-1`]);
});

test("OFF preserves pending revocation without provider calls; a later explicit open reconciles before granting", async () => {
  const { actor, leadId } = await lifecycleFixture();
  enabled = false;
  await adminRequest(`users/${actor}/block`).expect(200);
  assert.deepEqual(revocations, []);
  assert.equal((await prisma.wazzupAccess.findUniqueOrThrow({ where: { userId: actor } })).revocationPending, true);
  await adminRequest(`users/${actor}/unblock`).expect(200);
  await http(actor, `leads/${leadId}/iframe`).expect(503);
  enabled = true;
  await http(actor, `leads/${leadId}/iframe`).expect(200);
  assert.deepEqual(revocations, [`oxus-${actor}-1`]);
  assert.equal(calls.at(-1)!.payload.user.id, `oxus-${actor}-2`);
});

test("changing a user's role retires Wazzup access; editing a name does not rotate it", async () => {
  const { actor } = await lifecycleFixture();
  await adminRequest(`users/${actor}`).send({ firstname: "Renamed" }).expect(200);
  assert.deepEqual(revocations, []);
  const expertRole = await prisma.role.findUniqueOrThrow({ where: { code: "EXPERT" } });
  await adminRequest(`users/${actor}`).send({ roleId: expertRole.id }).expect(200);
  assert.deepEqual(revocations, [`oxus-${actor}-1`]);
  await http(actor).expect(403);
  assert.equal((await prisma.wazzupAccess.findUniqueOrThrow({ where: { userId: actor } })).generation, 2);
});

test("removing a role's Wazzup permission retires member sessions atomically and retrying does not lose pending IDs", async () => {
  const { actor } = await lifecycleFixture();
  const role = await prisma.role.findUniqueOrThrow({ where: { code: "SALES_MANAGER" }, include: { permissions: true } });
  const repository = new RoleRepository(prisma, app.get(WazzupAccessService));
  try {
    revokeFailure = true;
    await repository.update(role.id, { permissionIds: [] });
    await http(actor).expect(403);
    assert.equal((await prisma.wazzupAccess.findUniqueOrThrow({ where: { userId: actor } })).generation, 2);
    assert.equal((await prisma.wazzupAccess.findUniqueOrThrow({ where: { userId: actor } })).revocationPending, true);
    revokeFailure = false;
    await repository.update(role.id, { permissionIds: [] });
    assert.equal((await prisma.wazzupAccess.findUniqueOrThrow({ where: { userId: actor } })).generation, 2);
    assert.equal((await prisma.wazzupAccess.findUniqueOrThrow({ where: { userId: actor } })).revocationPending, false);
  } finally {
    await repository.update(role.id, { permissionIds: role.permissions.map(p => p.id) });
  }
});

test("soft deleting a role retires access of its members", async () => {
  const { actor } = await lifecycleFixture();
  const role = await prisma.role.findUniqueOrThrow({ where: { code: "SALES_MANAGER" } });
  try {
    await new RoleRepository(prisma, app.get(WazzupAccessService)).softDeleteMany([role.id]);
    await http(actor).expect(403);
    assert.equal((await prisma.wazzupAccess.findUniqueOrThrow({ where: { userId: actor } })).revocationPending, false);
    assert.ok(revocations.includes(`oxus-${actor}-1`));
  } finally {
    await prisma.role.update({ where: { id: role.id }, data: { deletedAt: null } });
  }
});

test("technical admin cannot grant itself company signing or replace the director's credentials", async () => {
  const director = await user("COMPANY_DIRECTOR");
  const companyRole = await prisma.role.findUniqueOrThrow({ where: { code: "COMPANY_DIRECTOR" } });
  const before = await prisma.user.findUniqueOrThrow({ where: { id: director } });
  await adminRequest(`users/${admin}`).send({ roleId: companyRole.id }).expect(400);
  await adminRequest(`users/${director}`).send({ password: "changed-password-08" }).expect(403);
  await request(app.getHttpServer())
    .post("/api/v1/admin/users")
    .set("Authorization", `Bearer ${tokens.get(admin)}`)
    .send({
      firstname: "Company",
      lastname: "Director",
      email: `${randomUUID()}@example.test`,
      phoneNumber: "+77013330208",
      roleId: companyRole.id,
      password: "created-password-08",
    })
    .expect(403);
  assert.equal((await prisma.user.findUniqueOrThrow({ where: { id: director } })).password, before.password);
});

test("a stale same-role request still retires access when a concurrent writer changed the actual role", async () => {
  const { actor } = await lifecycleFixture();
  const adminRole = await prisma.role.findUniqueOrThrow({ where: { code: "ADMIN" } });
  await prisma.user.update({ where: { id: actor }, data: { roleId: adminRole.id } });
  const expertRole = await prisma.role.findUniqueOrThrow({ where: { code: "EXPERT" } });
  let entered!: () => void;
  let release!: () => void;
  const started = new Promise<void>(resolve => {
    entered = resolve;
  });
  const barrier = new Promise<void>(resolve => {
    release = resolve;
  });
  const concurrent = prisma.$transaction(async tx => {
    await tx.user.update({ where: { id: actor }, data: { roleId: expertRole.id } });
    entered();
    await barrier;
  });
  await started;
  const update = adminRequest(`users/${actor}`)
    .send({ roleId: adminRole.id })
    .then(response => response);
  try {
    const deadline = Date.now() + 3000;
    let waiting = false;
    while (Date.now() < deadline) {
      const rows = await prisma.$queryRaw<
        { waiting: boolean }[]
      >`SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%User%') AS waiting`;
      waiting = rows[0].waiting;
      if (waiting) break;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(waiting, true, "request must reach the contended user row before the competing transaction commits");
  } finally {
    release();
  }
  await concurrent;
  assert.equal((await update).status, 200);
  assert.deepEqual(revocations, [`oxus-${actor}-1`]);
  assert.equal((await prisma.wazzupAccess.findUniqueOrThrow({ where: { userId: actor } })).generation, 2);
  assert.equal((await prisma.user.findUniqueOrThrow({ where: { id: actor } })).roleId, adminRole.id);
});

test("a contact restriction revokes existing provider grants and removes the linked phone from new sessions", async () => {
  const [from, siblingOwner] = await Promise.all([user("SALES_MANAGER"), user("SALES_MANAGER")]);
  const first = await lead(from, "+77076601234");
  const sibling = await lead(siblingOwner, "8 (707) 660-12-34");
  const unrelated = await lead(siblingOwner, "+77076609999");
  await http(from).expect(200);
  await http(siblingOwner).expect(200);
  await http(admin).expect(200);
  revocations.length = 0;
  await request(app.getHttpServer())
    .post(`/api/v1/sales/leads/${first.id}/contact-restriction`)
    .set("Authorization", `Bearer ${tokens.get(from)}`)
    .send({ reason: "Просьба родителя" })
    .expect(200);
  assert.ok(revocations.includes(`oxus-${from}-1`));
  assert.ok(revocations.includes(`oxus-${siblingOwner}-1`));
  assert.ok(revocations.some(id => id.startsWith(`oxus-${admin}-`)));
  await http(from, `leads/${first.id}/iframe`).expect(409);
  await http(siblingOwner, `leads/${sibling.id}/iframe`).expect(409);
  await http(siblingOwner).expect(200);
  assert.deepEqual(
    calls.at(-1)!.contacts.map(contact => contact.id),
    [`lead-${unrelated.id}`],
  );
  await http(admin).expect(409);
  await http(admin, `leads/${unrelated.id}/iframe`).expect(409);
});

const webhook = (body: object, key: string | undefined = webhookKey) =>
  request(app.getHttpServer()).post("/api/v1/integrations/wazzup/webhook").set("Authorization", `Bearer ${key}`).send(body);
const incoming = (chatId: string) => ({
  messageId: randomUUID(),
  channelId: webhookChannel,
  chatType: "whatsapp",
  chatId,
  dateTime: "2026-11-30T09:30:00.000Z",
  type: "text",
  text: "Fixture message with private family details",
  contact: { name: "Private contact number " + chatId },
  status: "inbound",
  isEcho: false,
});
const messageHistory = (actor: number, leadId?: number) =>
  request(app.getHttpServer())
    .get(leadId === undefined ? "/api/v1/sales/wazzup/messages" : `/api/v1/sales/leads/${leadId}/wazzup-messages`)
    .set("Authorization", `Bearer ${tokens.get(actor)}`);

test("incoming webhook authenticates the Wazzup handshake, rejects wrong credentials and validates the whole batch", async () => {
  await webhook({ test: true }, tokens.get(admin)).expect(401);
  await request(app.getHttpServer()).post("/api/v1/integrations/wazzup/webhook").send({ test: true }).expect(401);
  await webhook({ test: true }).expect(200);
  enabled = false;
  await webhook({ test: true }).expect(503);
  enabled = true;

  const valid = incoming("77008200001");
  const invalid = { ...incoming("77008200002"), messageId: "invalid" };
  const response = await webhook({ messages: [valid, invalid] }).expect(400);
  assert.ok(!JSON.stringify(response.body).includes(valid.chatId));
  assert.equal(await prisma.lead.count({ where: { phoneNumber: "+77008200001" } }), 0);
  await webhook({
    messages: [
      { ...valid, isEcho: true },
      { ...valid, channelId: randomUUID() },
    ],
    statuses: [{ messageId: valid.messageId }],
  }).expect(200);
  assert.equal(await prisma.lead.count({ where: { phoneNumber: "+77008200001" } }), 0);
});

test("incoming webhook creates one masked WhatsApp pool inquiry despite simultaneous delivery and replay", async () => {
  const formatted = incoming("8 (700) 820-00-03");
  const samePhone = incoming("77008200003");
  await Promise.all([webhook({ messages: [formatted] }).expect(200), webhook({ messages: [samePhone] }).expect(200), webhook({ messages: [formatted] }).expect(200)]);
  await webhook({ messages: [samePhone, formatted] }).expect(200);
  const rows = await prisma.lead.findMany({ where: { phoneNumber: "+77008200003" }, include: { originSource: true, submissions: true } });
  assert.equal(rows.length, 1);
  const [row] = rows;
  assert.equal(row.originSource.code, "whatsapp");
  assert.equal(row.inquiryType, "INBOUND");
  assert.equal(row.salesStage, "UNPROCESSED");
  assert.equal(row.contactChannel, "WHATSAPP");
  assert.equal(row.assignedSalesManagerId, null);
  assert.equal(row.displayName, null);
  assert.equal(row.submissions.length, 0);
  assert.deepEqual(poolEvents, [{ id: row.id }]);
  const repository = new SalesLeadRepository(prisma);
  const preview = await repository.findUnassignedPreview(row.id);
  assert.deepEqual(Object.keys(preview).sort(), ["createdAt", "dealName", "id", "salesStage", "status", "title"]);
  const results = await repository.list(salesA, { page: 1, limit: 20, search: row.phoneNumber });
  assert.ok(!results.data.some((result: { id: number }) => result.id === row.id));
  await messageHistory(salesA, row.id).expect(404);

  await prisma.lead.update({ where: { id: row.id }, data: { assignedSalesManagerId: salesA, acceptedAt: new Date() } });
  const history = (await messageHistory(salesA, row.id).expect(200)).body;
  assert.deepEqual(history.data.map((message: { messageId: string }) => message.messageId).sort(), [formatted.messageId, samePhone.messageId].sort());
  await messageHistory(salesB, row.id).expect(404);
});

test("incoming webhook keeps the source, stage and restrictions of a known closed deal and alerts only its manager", async () => {
  const known = await lead(salesA, "8 (700) 820-00-04");
  await prisma.lead.update({ where: { id: known.id }, data: { salesStage: "ASSIGNED", contactChannel: "PHONE" } });
  await prisma.salesContactRestriction.create({ data: { contactKey: "PHONE:+77008200004", originLeadId: known.id, createdById: salesA, reason: "Fixture" } });
  const message = incoming("77008200004");
  await webhook({ messages: [message, message] }).expect(200);
  await new SalesLeadRepository(prisma).reject(known.id, salesA, "Fixture rejection");
  const afterClosure = incoming("77008200004");
  await webhook({ messages: [afterClosure] }).expect(200);
  const preserved = await prisma.lead.findUniqueOrThrow({ where: { id: known.id } });
  assert.equal(preserved.originSourceId, sourceId);
  assert.equal(preserved.assignedSalesManagerId, salesA);
  assert.equal(preserved.salesStage, "CLOSED_LOST");
  assert.equal(preserved.contactChannel, "PHONE");
  assert.equal(await prisma.lead.count({ where: { phoneNumber: "+77008200004" } }), 0);
  assert.equal(await prisma.leadTask.count({ where: { leadId: known.id } }), 0);
  assert.equal(await prisma.salesContactRestriction.count({ where: { originLeadId: known.id } }), 1);
  const history = (await messageHistory(salesA, known.id).expect(200)).body;
  assert.equal(history.data.length, 2);
  assert.equal(history.data[0].text, message.text);
  const pending = await prisma.notificationLog.findMany({ where: { type: "LEAD_WAZZUP_INBOUND", leadId: known.id } });
  assert.equal(pending.length, 2);
  assert.ok(pending.every(row => row.userId === salesA && row.channel === "IN_APP" && row.status === "PENDING"));
  assert.ok(!JSON.stringify(pending).includes(message.chatId) && !JSON.stringify(pending).includes(message.text));
});

test("incoming webhook keeps sibling deals separate and routes ambiguous or unassigned contact history to Sales directors", async () => {
  const [first, second] = await Promise.all([lead(salesA, "8 (700) 820-00-05"), lead(salesB, "+77008200005")]);
  const director = await user("SALES_DIRECTOR");
  const family = incoming("77008200005");
  const accountOnly = incoming("77008200006");
  await prisma.user.update({ where: { id: student }, data: { phoneNumber: "8 (700) 820-00-06" } });
  await webhook({ messages: [family, accountOnly] }).expect(200);
  assert.equal(await prisma.lead.count({ where: { phoneNumber: { in: ["8 (700) 820-00-05", "+77008200005", "+77008200006"] } } }), 2);
  await messageHistory(salesA, first.id).expect(404);
  await messageHistory(salesB, second.id).expect(404);
  for (const actor of [salesA, expert, admin, student]) await messageHistory(actor).expect(403);
  const history = (await messageHistory(director).expect(200)).body.data;
  assert.ok(history.some((row: { messageId: string }) => row.messageId === family.messageId));
  assert.ok(history.some((row: { messageId: string }) => row.messageId === accountOnly.messageId));
  const alerts = await prisma.notificationLog.findMany({ where: { userId: director, type: "LEAD_WAZZUP_INBOUND" } });
  assert.equal(alerts.length, 2);
  assert.ok(alerts.every(row => row.leadId === null));
});

test("incoming webhook supports an explicitly configured private callback for an API-key connection without crmKey", async () => {
  const callbackToken = randomUUID();
  configuration.set("WAZZUP_WEBHOOK_CRM_KEY", "");
  configuration.set("WAZZUP_WEBHOOK_URL_TOKEN", callbackToken);
  const callback = () => request(app.getHttpServer()).post("/api/v1/integrations/wazzup/webhook");
  try {
    await webhook({ test: true }).expect(401);
    await callback().query({ token: "wrong" }).send({ test: true }).expect(401);
    await callback()
      .query({ token: [callbackToken, callbackToken] })
      .send({ test: true })
      .expect(401);
    await callback().query({ token: callbackToken }).send({ test: true }).expect(200);
  } finally {
    configuration.set("WAZZUP_WEBHOOK_CRM_KEY", webhookKey);
    configuration.set("WAZZUP_WEBHOOK_URL_TOKEN", "");
  }
});

test("incoming webhook rolls back a transient write failure and a provider retry applies the batch once", async () => {
  const created = incoming("77008200007");
  const known = incoming("77008200008");
  const owned = await lead(salesA, "+77008200008");
  await prisma.$executeRawUnsafe(`
    CREATE FUNCTION wazzup_fixture_failure() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW."type" = 'LEAD_WAZZUP_INBOUND' THEN
        RAISE EXCEPTION 'Fixture private data that must stay out of the HTTP response';
      END IF;
      RETURN NEW;
    END;
    $$
  `);
  await prisma.$executeRawUnsafe('CREATE TRIGGER wazzup_fixture_failure BEFORE INSERT ON "NotificationLog" FOR EACH ROW EXECUTE FUNCTION wazzup_fixture_failure()');
  try {
    const result = await webhook({ messages: [created, known] }).expect(503);
    assert.ok(!JSON.stringify(result.body).includes("Fixture private data"));
    assert.equal(await prisma.lead.count({ where: { phoneNumber: "+77008200007" } }), 0);
    assert.deepEqual(poolEvents, []);
    assert.deepEqual((await messageHistory(salesA, owned.id).expect(200)).body.data, []);
  } finally {
    await prisma.$executeRawUnsafe('DROP TRIGGER wazzup_fixture_failure ON "NotificationLog"');
    await prisma.$executeRawUnsafe("DROP FUNCTION wazzup_fixture_failure()");
  }
  await webhook({ messages: [created, known] }).expect(200);
  await webhook({ messages: [created, known] }).expect(200);
  assert.equal(await prisma.lead.count({ where: { phoneNumber: "+77008200007" } }), 1);
  assert.equal((await messageHistory(salesA, owned.id).expect(200)).body.data.length, 1);
  assert.equal(await prisma.notificationLog.count({ where: { type: "LEAD_WAZZUP_INBOUND", leadId: owned.id } }), 1);
});

test("incoming webhook resolves a student account linked to AKB and rechecks the recipient at notification delivery", async () => {
  const studentAccount = await user("STUDENT");
  await prisma.user.update({ where: { id: studentAccount }, data: { phoneNumber: "8 (700) 820-00-09" } });
  const schoolDeal = await lead(salesA, "+77008200109");
  await prisma.lead.update({
    where: { id: schoolDeal.id },
    data: { studentId: studentAccount, salesStage: "SCHOOL_BASE", inquiryType: "SCHOOL_BASE", schoolName: "Fixture school" },
  });
  const message = incoming("77008200009");
  await webhook({ messages: [message] }).expect(200);
  assert.equal(await prisma.lead.count({ where: { phoneNumber: "+77008200009" } }), 0);
  assert.equal((await messageHistory(salesA, schoolDeal.id).expect(200)).body.data[0].messageId, message.messageId);
  const alerts = { leadId: schoolDeal.id, type: "LEAD_WAZZUP_INBOUND" };
  const stale = await prisma.notificationLog.findFirstOrThrow({ where: { ...alerts, userId: salesA } });
  const sent: number[] = [];
  const worker = new LeadNotificationProcessor(prisma, { emitNotification: (recipient: number) => sent.push(recipient) });

  await prisma.lead.update({ where: { id: schoolDeal.id }, data: { assignedSalesManagerId: salesB } });
  await worker.process({ data: { notificationId: stale.id } });
  assert.equal((await prisma.notificationLog.findUniqueOrThrow({ where: { id: stale.id } })).status, "CANCELLED");
  const current = await prisma.notificationLog.findFirstOrThrow({ where: { ...alerts, userId: salesB, status: "PENDING" } });
  await Promise.all([worker.process({ data: { notificationId: current.id } }), worker.process({ data: { notificationId: current.id } })]);
  assert.deepEqual(sent, [salesB]);
  await messageHistory(salesA, schoolDeal.id).expect(404);
  assert.equal((await messageHistory(salesB, schoolDeal.id).expect(200)).body.data[0].messageId, message.messageId);
  assert.equal((await prisma.lead.findUniqueOrThrow({ where: { id: schoolDeal.id } })).schoolName, "Fixture school");

  const secondMessage = incoming("77008200009");
  await webhook({ messages: [secondMessage] }).expect(200);
  const initial = await prisma.notificationLog.findFirstOrThrow({ where: { ...alerts, userId: salesB, status: "PENDING" } });
  await prisma.lead.update({ where: { id: schoolDeal.id }, data: { assignedSalesManagerId: salesA } });
  await worker.process({ data: { notificationId: initial.id } });
  const intervening = await prisma.notificationLog.findFirstOrThrow({ where: { ...alerts, userId: salesA, status: "PENDING" } });
  await prisma.lead.update({ where: { id: schoolDeal.id }, data: { assignedSalesManagerId: salesB } });
  await worker.process({ data: { notificationId: intervening.id } });
  assert.equal((await prisma.notificationLog.findUniqueOrThrow({ where: { id: initial.id } })).status, "PENDING");
  await worker.process({ data: { notificationId: initial.id } });
  assert.deepEqual(sent, [salesB, salesB]);
});

const outgoing = (chatId: string, senderId?: string) => ({
  ...incoming(chatId),
  status: "sent",
  isEcho: true,
  ...(senderId ? { authorId: senderId, authorName: "Provider sender" } : {}),
});

test("Task05 mixed history preserves factual direction, sender, ordering, pagination and duplicate delivery", async () => {
  const row = await lead(salesA, "+77008300001");
  const inbound = { ...incoming("77008300001"), dateTime: "2026-12-08T09:00:00.000Z" };
  const outbound = { ...outgoing("77008300001", `oxus-${salesB}-7`), dateTime: "2026-12-08T10:00:00.000Z" };
  await Promise.all([webhook({ messages: [outbound, inbound] }).expect(200), webhook({ messages: [outbound, inbound] }).expect(200)]);
  await webhook({ messages: [{ ...outbound, status: "read" }], statuses: [{ messageId: outbound.messageId, status: "delivered" }] }).expect(200);
  const result = (await messageHistory(salesA, row.id).expect(200)).body;
  assert.equal(result.meta.total, 2);
  assert.deepEqual(
    result.data.map((m: any) => [m.messageId, m.direction]),
    [
      [outbound.messageId, "OUTBOUND"],
      [inbound.messageId, "INBOUND"],
    ],
  );
  assert.equal(result.data[0].senderName, "Provider sender");
  assert.equal(result.data[0].senderId, `oxus-${salesB}-7`); // Never infer the deal owner.
  assert.equal(result.data[1].senderName, inbound.contact.name);
  assert.equal(result.data[1].senderId, null);
  assert.equal(result.data[0].chatType, "whatsapp");
  assert.equal(result.data[0].attachment, null);
  const page = (await messageHistory(salesA, row.id).query({ page: 2, limit: 1 }).expect(200)).body;
  assert.equal(page.meta.total, 2);
  assert.equal(page.data[0].messageId, inbound.messageId);
  assert.equal(await prisma.notificationLog.count({ where: { leadId: row.id, type: "LEAD_WAZZUP_INBOUND" } }), 1);
  assert.equal((await prisma.lead.findUniqueOrThrow({ where: { id: row.id } })).originSourceId, sourceId);
  assert.deepEqual(poolEvents, []);
});

test("Task05 outbound to an unknown contact creates no inquiry or inbound alert, and does not swallow a later incoming inquiry", async () => {
  const echo = outgoing("77008300002");
  await Promise.all([webhook({ messages: [echo] }).expect(200), webhook({ messages: [echo] }).expect(200)]);
  assert.equal(await prisma.wazzupInboundMessage.count({ where: { messageId: echo.messageId } }), 1);
  assert.equal(await prisma.lead.count({ where: { phoneNumber: "+77008300002" } }), 0);
  assert.equal(await prisma.notificationLog.count({ where: { deliveryKey: { startsWith: `WAZZUP_INBOUND:${echo.messageId}:` } } }), 0);
  assert.deepEqual(poolEvents, []);
  await webhook({ messages: [incoming("77008300002")] }).expect(200);
  assert.equal(await prisma.lead.count({ where: { phoneNumber: "+77008300002" } }), 1);
});

test("Task05 a native outbound message has no invented employee and failed sends/statuses add no history", async () => {
  const row = await lead(salesA, "+77008300003");
  const native = { ...outgoing("77008300003"), sentFromApp: true };
  await webhook({ messages: [native, { ...outgoing("77008300003"), status: "error" }], statuses: [{ messageId: randomUUID(), status: "read" }] }).expect(200);
  const result = (await messageHistory(salesA, row.id).expect(200)).body;
  assert.equal(result.meta.total, 1);
  assert.equal(result.data[0].senderName, null);
  assert.equal(result.data[0].senderId, null);
  assert.equal(result.data[0].sentFromApp, true);
});

test("Task05 attachment projection allows documented Wazzup content URLs and withholds unknown hosts and secret query strings", async () => {
  const row = await lead(salesA, "+77008300004");
  const content = "https://store.wazzup24.com/e51159999e0046d628b3924161d411e5812d2546/?filename=brief.pdf";
  const valid = { ...outgoing("77008300004"), type: "document", text: null, contentUri: content };
  const secret = { ...incoming("77008300004"), type: "image", contentUri: "https://store.wazzup24.com/e51159999e0046d628b3924161d411e5812d2546/?token=provider-secret" };
  const foreign = { ...incoming("77008300004"), type: "document", contentUri: "https://private.example.test/file?key=private-key" };
  await webhook({ messages: [valid, secret, foreign] }).expect(200);
  const result = (await messageHistory(salesA, row.id).expect(200)).body;
  const file = result.data.find((m: any) => m.messageId === valid.messageId);
  assert.deepEqual(file.attachment, { type: "document", url: content, fileName: "brief.pdf" });
  assert.equal(file.contentUri, content);
  assert(!JSON.stringify(result).includes("provider-secret"));
  assert(!JSON.stringify(result).includes("private-key"));
  for (const id of [secret.messageId, foreign.messageId]) {
    const m = result.data.find((m: any) => m.messageId === id);
    assert.equal(m.contentUri, null);
    assert.equal(m.attachment.url, null);
  }
});

test("Task05 primary contact editing uses the new number for both iframe scenarios without rewriting old messages or a sibling deal", async () => {
  const row = await lead(salesA, "+77008300005");
  const sibling = await lead(salesA, "+77008300005");
  const old = incoming("77008300005");
  await webhook({ messages: [old] }).expect(200);
  const before = await prisma.wazzupInboundMessage.findUniqueOrThrow({ where: { messageId: old.messageId } });
  await new SalesLeadRepository(prisma).updateDetails(row.id, salesA, { phone: "+77008300006" });
  await http(salesA, `leads/${row.id}/iframe`).expect(200);
  assert.equal(calls.at(-1)!.payload.activeChat!.chatId, "77008300006");
  await http(salesA, `leads/${row.id}/iframe`).expect(200);
  assert.equal(calls.length, 2); // A fresh provider session request on each open.
  await http(salesA).expect(200);
  assert.equal(calls.at(-1)!.contacts.find(c => c.id === `lead-${row.id}`)!.contactData[0].chatId, "77008300006");
  assert.equal((await prisma.lead.findUniqueOrThrow({ where: { id: sibling.id } })).phoneNumber, "+77008300005");
  const recent = outgoing("77008300006");
  await webhook({ messages: [recent] }).expect(200);
  const current = (await messageHistory(salesA, row.id).expect(200)).body;
  assert.deepEqual(
    current.data.map((m: any) => m.messageId),
    [recent.messageId],
  );
  assert.deepEqual(await prisma.wazzupInboundMessage.findUniqueOrThrow({ where: { messageId: old.messageId } }), before);
  assert.equal((await messageHistory(salesA, sibling.id).expect(200)).body.data[0].messageId, old.messageId);
});

test("Task05 outbound history follows reassignment rights and is readable by the Sales director without granting iframe rights", async () => {
  const row = await lead(salesA, "+77008300007");
  const director = await user("SALES_DIRECTOR");
  const echo = outgoing("77008300007", `oxus-${salesA}-1`);
  await webhook({ messages: [echo] }).expect(200);
  await messageHistory(salesA, row.id).expect(200);
  await messageHistory(salesB, row.id).expect(404);
  await request(app.getHttpServer())
    .patch(`/api/v1/sales/leads/${row.id}/responsible`)
    .set("Authorization", `Bearer ${tokens.get(director)}`)
    .send({ expectedManagerId: salesA, managerId: salesB, requestId: randomUUID() })
    .expect(200);
  await messageHistory(salesA, row.id).expect(404);
  assert.equal((await messageHistory(salesB, row.id).expect(200)).body.data[0].senderId, `oxus-${salesA}-1`);
  assert.equal((await messageHistory(director, row.id).expect(200)).body.data[0].messageId, echo.messageId);
  assert((await messageHistory(director).expect(200)).body.data.some((m: any) => m.messageId === echo.messageId));
  await http(director, `leads/${row.id}/iframe`).expect(403);
});

test("Task05 company director reads deal history with the existing read grant, but has no all-contact inbox or sending grant", async () => {
  const director = await user("COMPANY_DIRECTOR");
  const row = await lead(salesA, "+77008300008");
  await webhook({ messages: [outgoing("77008300008")] }).expect(200);
  assert.equal((await messageHistory(director, row.id).expect(200)).body.data[0].direction, "OUTBOUND");
  await messageHistory(director).expect(403);
  await http(director, `leads/${row.id}/iframe`).expect(403);
  await prisma.permission.update({ where: { code: "SALES_REPORTS_READ" }, data: { deletedAt: new Date() } });
  try {
    await messageHistory(director, row.id).expect(403);
  } finally {
    await prisma.permission.update({ where: { code: "SALES_REPORTS_READ" }, data: { deletedAt: null } });
  }
});

test("Task05 shared-family restrictions apply equally to outbound history while inbound restrictions preserve storage", async () => {
  const [first, second] = await Promise.all([lead(salesA, "+77008300009"), lead(salesB, "+77008300009")]);
  const director = await user("SALES_DIRECTOR");
  const echo = outgoing("77008300009");
  await webhook({ messages: [echo] }).expect(200);
  await messageHistory(salesA, first.id).expect(404);
  await messageHistory(salesB, second.id).expect(404);
  assert.equal(await prisma.lead.count({ where: { phoneNumber: "+77008300009" } }), 2);
  await messageHistory(director, first.id).expect(200);
  await prisma.salesContactRestriction.create({ data: { contactKey: "PHONE:+77008300009", originLeadId: first.id, createdById: salesA, reason: "Fixture no outreach" } });
  await http(salesA, `leads/${first.id}/iframe`).expect(409);
  await webhook({ messages: [incoming("77008300009")] }).expect(200);
  assert.equal((await messageHistory(director, second.id).expect(200)).body.meta.total, 2);
});

test("Task05 mixed batch rolls outbound back on PostgreSQL failure and preserves actual dates after delayed retry", async () => {
  const row = await lead(salesA, "+77008300010");
  const echo = { ...outgoing("77008300010"), dateTime: "2026-01-01T00:00:00.000Z" };
  const inbound = incoming("77008300010");
  await prisma.$executeRawUnsafe(
    `CREATE FUNCTION wazzup_task05_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Fixture provider-secret'; RETURN NEW; END; $$`,
  );
  await prisma.$executeRawUnsafe('CREATE TRIGGER wazzup_task05_failure BEFORE INSERT ON "NotificationLog" FOR EACH ROW EXECUTE FUNCTION wazzup_task05_failure()');
  try {
    const failure = await webhook({ messages: [echo, inbound] }).expect(503);
    assert(!JSON.stringify(failure.body).includes("provider-secret"));
    assert.equal(await prisma.wazzupInboundMessage.count({ where: { phoneNumber: "+77008300010" } }), 0);
  } finally {
    await prisma.$executeRawUnsafe('DROP TRIGGER wazzup_task05_failure ON "NotificationLog"');
    await prisma.$executeRawUnsafe("DROP FUNCTION wazzup_task05_failure()");
  }
  await webhook({ messages: [echo, inbound] }).expect(200);
  await webhook({ messages: [inbound, echo] }).expect(200);
  const result = (await messageHistory(salesA, row.id).expect(200)).body;
  assert.equal(result.meta.total, 2);
  assert.equal(result.data[1].messageId, echo.messageId);
  assert.equal(result.data[1].occurredAt, echo.dateTime);
});

test("Task05 a mixed unknown-contact batch creates only the actual incoming inquiry regardless of event order", async () => {
  const first = "77008300011",
    second = "77008300012";
  await webhook({ messages: [outgoing(first), incoming(first), incoming(second), outgoing(second)] }).expect(200);
  assert.equal(await prisma.lead.count({ where: { phoneNumber: { in: ["+" + first, "+" + second] } } }), 2);
  assert.equal(await prisma.wazzupInboundMessage.count({ where: { phoneNumber: { in: ["+" + first, "+" + second] } } }), 4);
  assert.equal(poolEvents.length, 2);
});

test("Task05 legacy links cannot leak credentials through either public history API", async () => {
  const row = await lead(salesA, "+77008300013");
  const director = await user("SALES_DIRECTOR");
  const urls = [
    "https://store.wazzup24.com.evil.test/e51159999e0046d628b3924161d411e5812d2546",
    "https://store.wazzup24.com:444/e51159999e0046d628b3924161d411e5812d2546",
    "https://user:provider-secret@store.wazzup24.com/e51159999e0046d628b3924161d411e5812d2546",
    "https://store.wazzup24.com/e51159999e0046d628b3924161d411e5812d2546#provider-secret",
    "https://store.wazzup24.com/provider-secret",
    "https://store.wazzup24.com/e51159999e0046d628b3924161d411e5812d2546?filename=one.pdf&filename=two.pdf",
    "https://store.wazzup24.com/e51159999e0046d628b3924161d411e5812d2546?filename=..%2Fprivate.pdf",
    "http://store.wazzup24.com/e51159999e0046d628b3924161d411e5812d2546",
  ];
  await prisma.wazzupInboundMessage.createMany({
    data: urls.map(contentUri => ({ messageId: randomUUID(), channelId: webhookChannel, phoneNumber: "+77008300013", occurredAt: new Date(), type: "document", contentUri })),
  });
  for (const result of [(await messageHistory(salesA, row.id).expect(200)).body, (await messageHistory(director).expect(200)).body]) {
    const legacy = result.data.filter((m: any) => m.phoneNumber === "+77008300013");
    assert.equal(legacy.length, urls.length);
    for (const m of legacy) {
      assert.equal(m.direction, "INBOUND");
      assert.equal(m.senderId, null);
      assert.equal(m.senderName, null);
      assert.equal(m.contentUri, null);
      assert.equal(m.attachment.url, null);
      assert.equal(m.attachment.fileName, null);
    }
    assert(!JSON.stringify(result).includes("provider-secret"));
  }
});
