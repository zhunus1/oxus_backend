/** Access regressions with real Nest guards and a disposable local PostgreSQL database. */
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
import type { PrismaService as Database } from "../src/database/prisma.service";

const built = createRequire(resolve("package.json"));
const load = (name: string) => built(`./dist/src/${name}.js`);
const { PrismaService } = load("database/prisma.service");
const { JwtAuthGuard } = load("modules/admin/auth/rbac/auth.guard");
const { RolesGuard } = load("modules/admin/auth/rbac/roles.guard");
const { LeadController } = load("modules/lead/api/lead.controller");
const { SalesLeadController } = load("modules/lead/api/sales-lead.controller");
const { LeadService } = load("modules/lead/service/lead.service");
const { SalesLeadService } = load("modules/lead/service/sales-lead.service");
const { LeadRepository } = load("modules/lead/repository/lead.repository");
const { SalesLeadRepository } = load("modules/lead/repository/sales-lead.repository");
const { LeadIngestionRepository } = load("modules/lead/repository/lead-ingestion.repository");
const { LeadIngestionService } = load("modules/lead/service/lead-ingestion.service");
const { LegacyContactFormAdapter } = load("modules/lead/service/legacy-contact-form.adapter");
const { LeadRealtimeGateway } = load("modules/lead/realtime/lead-realtime.gateway");
const { LeadExpertCallService } = load("modules/lead/service/lead-expert-call.service");
const { LEAD_PERMISSION: P } = load("modules/lead/domain/lead.constants");

const url = new URL(process.env.DATABASE_URL ?? "");
assert(["localhost", "127.0.0.1"].includes(url.hostname) && url.pathname.endsWith("_test"), "Use a disposable local *_test database");
const db: Database = new PrismaService();
const jwt = new JwtService();
const secret = randomUUID();
const run = randomUUID();
const previousSecret = process.env.JWT_SECRET;
const realtime = new LeadRealtimeGateway(jwt, db);
let app: INestApplication;
let manager: number, otherManager: number, expert: number, otherExpert: number, director: number, company: number, admin: number;
let ownId: number, otherId: number, poolId: number, expertId: number, deletedId: number;
const token = (id: number) => jwt.sign({ sub: id, roleCode: "ADMIN" }, { secret, expiresIn: "1h" });
const authorization = new Map<number, string>();
const http = (id: number, method: "get" | "patch" | "post", path: string) =>
  request(app.getHttpServer())
    [method](`/api/v1${path}`)
    .set("Authorization", `Bearer ${authorization.get(id)}`);

before(async () => {
  process.env.JWT_SECRET = secret;
  await db.$connect();
  const rolePermissions: Record<string, string[]> = {
    SALES_MANAGER: [P.READ_UNASSIGNED, P.MANAGE_OWN, P.ACCEPT],
    EXPERT: [P.RESPOND_EXPERT_CALL],
    SALES_DIRECTOR: [P.READ_REPORTS, P.READ_SLA],
    COMPANY_DIRECTOR: [P.READ_REPORTS],
    ADMIN: [],
  };
  for (const [code, permissions] of Object.entries(rolePermissions)) {
    for (const permission of permissions) await db.permission.upsert({ where: { code: permission }, update: { deletedAt: null }, create: { code: permission, name: permission } });
    await db.role.upsert({
      where: { code },
      create: { code, name: code, permissions: { connect: permissions.map(code => ({ code })) } },
      update: { deletedAt: null, permissions: { set: permissions.map(code => ({ code })) } },
    });
  }
  const user = async (code: string) => {
    const result = await db.user.create({
      data: { email: `${randomUUID()}@example.test`, firstname: "Access", lastname: code, password: "test-hash", role: { connect: { code } } },
    });
    authorization.set(result.id, token(result.id));
    return result.id;
  };
  manager = await user("SALES_MANAGER");
  otherManager = await user("SALES_MANAGER");
  expert = await user("EXPERT");
  otherExpert = await user("EXPERT");
  director = await user("SALES_DIRECTOR");
  company = await user("COMPANY_DIRECTOR");
  admin = await user("ADMIN");
  const source = await db.leadSource.upsert({ where: { code: "legacy-contact-form" }, update: {}, create: { code: "legacy-contact-form", name: "Legacy" } });
  const lead = (data: object) => db.lead.create({ data: { originSourceId: source.id, phoneNumber: "+77001234567", email: `${run}@example.test`, ...data } });
  ownId = (await lead({ assignedSalesManagerId: manager, acceptedAt: new Date(), salesStage: "ASSIGNED", cityOverride: "Алматы" })).id;
  otherId = (
    await lead({
      assignedSalesManagerId: otherManager,
      acceptedAt: new Date(),
      salesStage: "SCHOOL_BASE",
      inquiryType: "SCHOOL_BASE",
      cityOverride: "Шымкент",
      branchCode: "shymkent",
      displayName: `Other owner ${run}`,
    })
  ).id;
  poolId = (await lead({ salesStage: "UNPROCESSED" })).id;
  expertId = (await lead({ assignedSalesManagerId: otherManager, assignedExpertUserId: expert, acceptedAt: new Date(), salesStage: "CONSULTATION_SCHEDULED" })).id;
  deletedId = (await lead({ assignedSalesManagerId: manager, deletedAt: new Date() })).id;
  await db.leadTask.create({ data: { leadId: otherId, assigneeId: otherManager, title: "Manager next action", dueAt: new Date(Date.now() + 86400000) } });
  await db.leadTask.create({ data: { leadId: otherId, assigneeId: expert, title: "Expert task", dueAt: new Date() } });
  await db.leadTask.create({ data: { leadId: poolId, title: "Historical unassigned task", dueAt: new Date() } });
  const legacyRepo = Object.assign(new LeadRepository(), { prisma: db });
  const ingestionRepo = new LeadIngestionRepository(db);
  const adapter = new LegacyContactFormAdapter();
  const ingestion = new LeadIngestionService(ingestionRepo, { sourceCode: "landing-calculator" }, { sourceCode: "office-manual" }, adapter, { sourceCode: "express" });
  const module = await Test.createTestingModule({
    controllers: [LeadController, SalesLeadController],
    providers: [
      { provide: LeadService, useValue: new LeadService(legacyRepo, ingestion, realtime) },
      { provide: SalesLeadService, useValue: new SalesLeadService(new SalesLeadRepository(db), ingestion, realtime, { schedule: async () => {} }) },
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
  app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true }));
  await app.init();
});
after(async () => {
  realtime.onModuleDestroy();
  await app?.close();
  await db.$disconnect();
  if (previousSecret === undefined) delete process.env.JWT_SECRET;
  else process.env.JWT_SECRET = previousSecret;
});

test("legacy routes require authentication and grant read-only administrator access", async () => {
  await request(app.getHttpServer()).get("/api/v1/leads").expect(401);
  await request(app.getHttpServer()).patch(`/api/v1/leads/${ownId}/contact`).expect(401);
  await http(admin, "get", "/leads").expect(200);
  await http(admin, "patch", `/leads/${ownId}/contact`).expect(403);
});

test("legacy expert list contains only assigned leads and contact toggle enforces ownership", async () => {
  const rows = (await http(expert, "get", "/leads").expect(200)).body;
  assert.deepEqual(
    rows.map((row: { id: number }) => row.id),
    [expertId],
  );
  for (const id of [poolId, ownId, otherId, deletedId, 2147483647]) await http(expert, "patch", `/leads/${id}/contact`).expect(404);
  await http(otherExpert, "patch", `/leads/${expertId}/contact`).expect(404);
  await http(expert, "patch", `/leads/${expertId}/contact`)
    .expect(200)
    .expect(({ body }) => assert.equal(body.isContacted, true));
});

test("legacy manager reads assigned leads and updates owned leads while retaining the phone response field", async () => {
  const rows = (await http(manager, "get", "/leads").expect(200)).body;
  assert.deepEqual(new Set(rows.map((row: { id: number }) => row.id)), new Set([ownId]));
  assert.equal(rows[0].phone, "+77001234567");
  await http(manager, "patch", `/leads/${ownId}/contact`)
    .expect(200)
    .expect(({ body }) => assert.equal(body.isContacted, true));
  await http(manager, "patch", `/leads/${ownId}/contact`)
    .expect(200)
    .expect(({ body }) => assert.equal(body.isContacted, false));
  await http(manager, "patch", `/leads/${otherId}/contact`).expect(404);
});

test("public legacy submission still persists the inquiry and its original payload", async () => {
  const input = {
    firstName: "Public",
    lastName: "Inquiry",
    phone: "+77007654321",
    email: `${randomUUID()}@example.test`,
    topic: "Study",
    interests: "Germany",
    role: "student",
    preferredLanguage: "ru",
  };
  const response = (await request(app.getHttpServer()).post("/api/v1/leads").send(input).expect(201)).body;
  const lead = await db.lead.findUniqueOrThrow({ where: { id: response.id }, include: { submissions: true } });
  assert.equal(lead.phoneNumber, input.phone);
  assert.equal(lead.submissions[0].rawPayload && (lead.submissions[0].rawPayload as { email: string }).email, input.email);
});

for (const role of ["SALES_DIRECTOR", "COMPANY_DIRECTOR", "ADMIN"] as const) {
  test(`${role} reads all owners and pool with valid pagination, filters and full card`, async () => {
    const actor = role === "SALES_DIRECTOR" ? director : role === "ADMIN" ? admin : company;
    const legacy = (await http(actor, "get", "/leads").expect(200)).body;
    assert(legacy.some((row: { id: number }) => row.id === otherId));
    assert(!legacy.some((row: { id: number }) => row.id === deletedId));
    const filtered = (
      await http(actor, "get", "/sales/leads")
        .query({ salesStage: "SCHOOL_BASE", branchCode: "shymkent", city: "Шымкент", search: `Other owner ${run}`, limit: 1 })
        .expect(200)
    ).body;
    assert.equal(filtered.meta.total, 1);
    assert.equal(filtered.data[0].id, otherId);
    assert.equal(filtered.data[0].nextTask.title, "Manager next action");
    assert.deepEqual(filtered.data[0].taskProgress, { completed: 0, total: 1 });
    const page = (await http(actor, "get", "/sales/leads").query({ limit: 1, page: 2 }).expect(200)).body;
    assert.equal(page.data.length, 1);
    assert(page.meta.total >= 4);
    const card = (await http(actor, "get", `/sales/leads/${otherId}`).expect(200)).body;
    assert.equal(card.phoneNumber, "+77001234567");
    const totals = (await http(actor, "get", "/sales/leads/summary").expect(200)).body;
    assert.equal(totals.NEW, await db.lead.count({ where: { deletedAt: null, status: "NEW" } }));
    await http(actor, "get", `/sales/leads/${otherId}/activities`).expect(200);
    assert.equal(card.nextTask.title, "Manager next action");
    const pool = (await http(actor, "get", `/sales/leads/${poolId}`).expect(200)).body;
    assert.equal(pool.phoneNumber, "+77001234567");
    assert.equal(pool.nextTask, null);
    assert.equal(pool.taskProgress.total, 0);
    await http(actor, "get", `/sales/leads/${deletedId}`).expect(404);
    await http(actor, "get", "/sales/leads/2147483647").expect(404);
    for (const path of ["/contact", ""]) {
      await http(actor, "patch", path ? `/leads/${otherId}${path}` : `/sales/leads/${otherId}`)
        .send({ displayName: "Unauthorized" })
        .expect(403);
    }
    await http(actor, "post", `/sales/leads/${otherId}/accept`).expect(403);
    await http(actor, "post", `/sales/leads/${otherId}/tasks`).send({ title: "Unauthorized", dueAt: new Date().toISOString() }).expect(403);
  });
}
test("manager lists and opens owned deals and sees anonymized pool previews", async () => {
  const page = (await http(manager, "get", "/sales/leads").expect(200)).body;
  assert(page.data.some((row: { id: number }) => row.id === ownId));
  assert(!page.data.some((row: { id: number }) => row.id === otherId || row.id === expertId));
  const preview = page.data.find((row: { id: number }) => row.id === poolId);
  assert(preview);
  assert.equal(preview.phoneNumber, undefined);
  await http(manager, "get", `/sales/leads/${ownId}`).expect(200);
  await http(manager, "get", `/sales/leads/${otherId}`).expect(404);
  for (const search of [otherId, `Other owner ${run}`]) {
    const matches = (await http(manager, "get", "/sales/leads").query({ search }).expect(200)).body;
    assert(!matches.data.some((row: { id: number }) => row.id === otherId));
    if (typeof search === "string") assert.equal(matches.meta.total, 0);
  }
  const queue = await db.lead.create({ data: { salesStage: "UNPROCESSED", assignedSalesManagerId: otherManager, displayName: run } });
  const assignedPreview = (await http(manager, "get", `/sales/leads/${queue.id}`).expect(200)).body;
  assert.deepEqual(Object.keys(assignedPreview).sort(), Object.keys(preview).sort());
  await http(manager, "get", `/sales/leads/${queue.id}/activities`).expect(404);
  await http(expert, "get", "/sales/leads").expect(403);
  await http(admin, "get", "/sales/leads").expect(200);
});

test("soft-deleted read permission revokes REST access with the same JWT", async () => {
  try {
    await http(manager, "get", "/sales/leads").expect(200);
    await db.permission.update({ where: { code: P.READ_UNASSIGNED }, data: { deletedAt: new Date() } });
    await http(manager, "get", "/sales/leads").expect(403);
    await http(manager, "get", `/sales/leads/${ownId}`).expect(403);
    await http(manager, "get", "/leads").expect(403);
  } finally {
    await db.permission.update({ where: { code: P.READ_UNASSIGNED }, data: { deletedAt: null } });
  }
});
test("permission matching is role-specific even with an unrelated active permission", async () => {
  await db.role.update({ where: { code: "COMPANY_DIRECTOR" }, data: { permissions: { connect: { code: P.READ_UNASSIGNED } } } });
  try {
    await db.permission.update({ where: { code: P.READ_REPORTS }, data: { deletedAt: new Date() } });
    await http(company, "get", "/sales/leads").expect(403);
    await http(company, "get", `/sales/leads/${otherId}`).expect(403);
    await http(company, "get", "/leads").expect(403);
  } finally {
    await db.permission.update({ where: { code: P.READ_REPORTS }, data: { deletedAt: null } });
    await db.role.update({ where: { code: "COMPANY_DIRECTOR" }, data: { permissions: { disconnect: { code: P.READ_UNASSIGNED } } } });
  }
});
test("soft-deleted mutation permission revokes the legacy toggle without changing data", async () => {
  const before = await db.lead.findUniqueOrThrow({ where: { id: ownId } });
  try {
    await db.permission.update({ where: { code: P.MANAGE_OWN }, data: { deletedAt: new Date() } });
    await http(manager, "get", "/sales/leads").expect(200);
    await http(manager, "patch", `/leads/${ownId}/contact`).expect(403);
    assert.deepEqual(await db.lead.findUniqueOrThrow({ where: { id: ownId } }), before);
  } finally {
    await db.permission.update({ where: { code: P.MANAGE_OWN }, data: { deletedAt: null } });
  }
});

for (const role of ["SALES_MANAGER", "EXPERT", "SALES_DIRECTOR"] as const) {
  test(`WebSocket ${role} rejects new connections and revokes existing rooms after permission deletion`, async () => {
    const actor = role === "SALES_MANAGER" ? manager : role === "EXPERT" ? expert : director;
    const permission = role === "SALES_MANAGER" ? P.READ_UNASSIGNED : role === "EXPERT" ? P.RESPOND_EXPERT_CALL : P.READ_SLA;
    const client = () => {
      const rooms: string[] = [];
      const socket = {
        id: randomUUID(),
        connected: true,
        handshake: { auth: { token: authorization.get(actor) }, headers: {} },
        data: {},
        join: async (room: string) => {
          rooms.push(room);
        },
        disconnect: () => {
          socket.connected = false;
        },
      };
      return { socket, rooms };
    };
    const first = client();
    try {
      await realtime.handleConnection(first.socket);
      assert.equal(first.socket.connected, true);
      await db.permission.update({ where: { code: permission }, data: { deletedAt: new Date() } });
      const denied = client();
      await realtime.handleConnection(denied.socket);
      if (role === "SALES_DIRECTOR") {
        assert.equal(denied.socket.connected, true);
        assert(denied.rooms.includes("sales:all-deals"));
        assert(!denied.rooms.some(room => room.startsWith("sales:director:")));
        realtime.handleDisconnect(denied.socket);
      } else {
        assert.equal(denied.socket.connected, false);
        assert.equal(denied.rooms.length, 1);
      }
      await realtime.revalidateSessions();
      assert.equal(first.socket.connected, false);
      await db.permission.update({ where: { code: permission }, data: { deletedAt: null } });
      const restored = client();
      await realtime.handleConnection(restored.socket);
      assert.equal(restored.socket.connected, true);
      realtime.handleDisconnect(restored.socket);
    } finally {
      await db.permission.update({ where: { code: permission }, data: { deletedAt: null } });
      realtime.handleDisconnect(first.socket);
    }
  });
}

test("reassignment transfers full read and edit access to the new owner", async () => {
  try {
    await db.lead.update({ where: { id: ownId }, data: { assignedSalesManagerId: otherManager } });
    const rows = (await http(manager, "get", "/leads").expect(200)).body;
    assert(!rows.some((row: { id: number }) => row.id === ownId));
    await http(manager, "patch", `/leads/${ownId}/contact`).expect(404);
    await http(manager, "get", `/sales/leads/${ownId}`).expect(404);
    await http(otherManager, "get", `/sales/leads/${ownId}`).expect(200);
    const current = (await http(otherManager, "get", "/leads").expect(200)).body;
    assert(current.some((row: { id: number }) => row.id === ownId));
  } finally {
    await db.lead.update({ where: { id: ownId }, data: { assignedSalesManagerId: manager } });
  }
});

test("administrator read access does not confer commercial mutation rights", async () => {
  await db.role.update({
    where: { code: "ADMIN" },
    data: { permissions: { connect: [P.READ_REPORTS, P.READ_UNASSIGNED, P.MANAGE_OWN, P.RESPOND_EXPERT_CALL].map(code => ({ code })) } },
  });
  try {
    await http(admin, "get", "/leads").expect(200);
    await http(admin, "get", "/sales/leads").expect(200);
    await http(admin, "get", `/sales/leads/${ownId}`).expect(200);
    await http(admin, "patch", `/leads/${ownId}/contact`).expect(403);
  } finally {
    await db.role.update({ where: { code: "ADMIN" }, data: { permissions: { set: [] } } });
  }
});
