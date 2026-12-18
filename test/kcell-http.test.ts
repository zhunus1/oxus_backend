/** Real Nest/PG and real local HTTP provider double; absolutely no live PBX calls. */
import "reflect-metadata";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { before, after, test } from "node:test";
import { ConfigService } from "@nestjs/config";
import { ValidationPipe, type INestApplication } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { JwtService } from "@nestjs/jwt";
import { Test } from "@nestjs/testing";
import request from "supertest";
import type { PrismaService as Database } from "../src/database/prisma.service";
import { localTestDatabaseUrl } from "./runner-utils.mjs";
localTestDatabaseUrl(process.env.DATABASE_URL);
const built = createRequire(resolve("package.json"));
const klass = (path: string, name: string) => built(`./dist/src/${path}.js`)[name];
const PrismaService = klass("database/prisma.service", "PrismaService"),
  KcellClient = klass("modules/lead/telephony/kcell.client", "KcellClient"),
  KcellService = klass("modules/lead/telephony/kcell.service", "KcellService");
const KcellController = klass("modules/lead/telephony/kcell.controller", "KcellController"),
  KcellCallbackController = klass("modules/lead/telephony/kcell.controller", "KcellCallbackController");
const SalesLeadRepository = klass("modules/lead/repository/sales-lead.repository", "SalesLeadRepository"),
  SalesLeadService = klass("modules/lead/service/sales-lead.service", "SalesLeadService"),
  SalesLeadController = klass("modules/lead/api/sales-lead.controller", "SalesLeadController");
const SalesContactController = klass("modules/lead/api/sales-contact.controller", "SalesContactController"),
  SalesContactService = klass("modules/lead/service/sales-contact.service", "SalesContactService");
const SalesCommentController = klass("modules/lead/api/sales-comment.controller", "SalesCommentController"),
  SalesCommentService = klass("modules/lead/service/sales-comment.service", "SalesCommentService");
const LeadExpertCallService = klass("modules/lead/service/lead-expert-call.service", "LeadExpertCallService"),
  JwtAuthGuard = klass("modules/admin/auth/rbac/auth.guard", "JwtAuthGuard"),
  RolesGuard = klass("modules/admin/auth/rbac/roles.guard", "RolesGuard");
const axios = built("axios") as import("axios").AxiosStatic;
const originalAdapter = axios.defaults.adapter,
  adapter = axios.getAdapter("http");
const db: Database = new PrismaService(),
  repo = new SalesLeadRepository(db),
  jwt = new JwtService(),
  secret = randomUUID(),
  previousSecret = process.env.JWT_SECRET;
const apiKey = "fixture-" + randomUUID(),
  crmToken = "fixture-" + randomUUID();
const config = new ConfigService({
  KCELL_ENABLED: "true",
  KCELL_BASE_URL: "https://pbx.example.test",
  KCELL_API_KEY: apiKey,
  KCELL_CRM_TOKEN: crmToken,
  KCELL_RECORDING_ORIGINS: "https://records.example.test",
  KCELL_USER_MAP: "{}",
});
let app: INestApplication, manager: number, other: number, director: number, company: number, expert: number;
let providerRequests = 0,
  dropMake = false,
  failHistory = false,
  nextCallId = 0;
let beforeMakeResponse: ((uid: string, phone: string, user: string) => Promise<void>) | undefined;
const history = new Map<string, any>();
const makePayloads: any[] = [];
const audioRequests: any[] = [];
let beforeAudioResponse: (() => Promise<void>) | undefined;
const audio = Buffer.from("ID3\x04\x00\x00test-mp3-fixture");
// The fixture owns the async request lifecycle and turns rejections into a failed test.
// eslint-disable-next-line @typescript-eslint/no-misused-promises
const httpServer = createServer(async (req, res) => {
  const url = new URL(req.url!, "http://fixture");
  let body = "";
  for await (const chunk of req) body += chunk;
  if (url.pathname === "/crmapi/v1/makecall") {
    providerRequests++;
    assert.equal(req.headers["x-api-key"], apiKey);
    const input = JSON.parse(body);
    makePayloads.push(input);
    const uid = "call-" + ++nextCallId;
    if (beforeMakeResponse) await beforeMakeResponse(uid, input.phone, input.user);
    if (dropMake) {
      req.socket.destroy();
      return;
    }
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ callid: uid }));
    return;
  }
  if (url.pathname === "/crmapi/v1/history/json") {
    assert.equal(req.headers["x-api-key"], apiKey);
    res.setHeader("Content-Type", "application/json");
    res.statusCode = failHistory ? 503 : 200;
    res.end(JSON.stringify(history.has(url.searchParams.get("uid")!) ? [history.get(url.searchParams.get("uid")!)] : []));
    return;
  }
  audioRequests.push(req.headers);
  if (beforeAudioResponse) await beforeAudioResponse();
  assert.equal(req.headers["x-api-key"], undefined);
  assert.equal(req.headers.authorization, undefined);
  if (url.pathname === "/missing.mp3") {
    res.statusCode = 404;
    res.end();
    return;
  }
  if (url.pathname === "/redirect.mp3") {
    res.statusCode = 302;
    res.setHeader("Location", "http://169.254.169.254/private");
    res.end();
    return;
  }
  res.setHeader("Content-Type", "audio/mpeg");
  if (req.headers.range) {
    res.statusCode = 206;
    res.setHeader("Content-Range", `bytes 0-2/${audio.length}`);
    res.setHeader("Content-Length", "3");
    res.end(audio.subarray(0, 3));
  } else {
    res.setHeader("Content-Length", audio.length);
    res.end(audio);
  }
});
const realtime = { emitLeadUpdated() {}, emitExpertLeadUpdated() {} };
const http = (actor: number, method: "get" | "post", path: string) =>
  request(app.getHttpServer())
    [method]("/api/v1" + path)
    .set("Authorization", "Bearer " + jwt.sign({ sub: actor }, { secret }));
const call = (id: number, requestId = randomUUID(), actor = manager) => http(actor, "post", `/sales/leads/${id}/calls`).send({ requestId, phone: "not-accepted-by-server" });
const callback = (body: object, token = crmToken) =>
  request(app.getHttpServer())
    .post("/api/v1/integrations/kcell/callback")
    .type("form")
    .send({ ...body, crm_token: token });
const lead = (phoneNumber = "+77008500001", owner = manager) =>
  db.lead.create({ data: { phoneNumber, assignedSalesManagerId: owner, acceptedAt: new Date(), salesStage: "POTENTIAL_CLIENT" } });
const factual = (uid: string, phone: string, user = "alice", status = "success", record = "") => ({
  uid,
  type: "out",
  status,
  client: phone,
  user,
  user_name: "Actual PBX employee",
  start: "2026-12-08T09:00:00Z",
  wait: 7,
  duration: 117,
  record,
});
const completed = (uid: string, phone: string, status = "Success", link = "") => ({
  cmd: "history",
  callid: uid,
  type: "out",
  user: "alice",
  phone,
  start: "20261208T090000Z",
  duration: 124,
  wait: 7,
  status,
  link,
});
const feed = (id: number, actor = manager) => http(actor, "get", `/sales/leads/${id}/activities`);
before(async () => {
  process.env.JWT_SECRET = secret;
  await db.$connect();
  const user = async (code: string) =>
    (await db.user.create({ data: { firstname: "Kcell", lastname: "Fixture", email: randomUUID() + "@example.test", password: "unused", role: { connect: { code } } } })).id;
  await db.role.upsert({ where: { code: "EXPERT" }, create: { code: "EXPERT", name: "Expert" }, update: {} });
  [manager, other, director, company, expert] = await Promise.all([user("SALES_MANAGER"), user("SALES_MANAGER"), user("SALES_DIRECTOR"), user("COMPANY_DIRECTOR"), user("EXPERT")]);
  config.set("KCELL_USER_MAP", JSON.stringify({ [manager]: "alice", [other]: "bob" }));
  await new Promise<void>(resolve => httpServer.listen(0, "127.0.0.1", resolve));
  const port = (httpServer.address() as { port: number }).port;
  axios.defaults.adapter = async c => {
    const u = new URL(c.url ?? "");
    assert(["pbx.example.test", "records.example.test"].includes(u.hostname), "Never access a real provider");
    return adapter({ ...c, url: `http://127.0.0.1:${port}${u.pathname}${u.search}`, httpsAgent: undefined, proxy: false });
  };
  const client = new KcellClient(config),
    service = new KcellService(db, config, client, repo, realtime);
  const mod = await Test.createTestingModule({
    controllers: [KcellController, KcellCallbackController, SalesLeadController, SalesContactController, SalesCommentController],
    providers: [
      { provide: KcellService, useValue: service },
      { provide: SalesCommentService, useValue: new SalesCommentService(db, repo, {}, realtime) },
      { provide: SalesLeadService, useValue: new SalesLeadService(repo, {}, realtime, { schedule: async () => {} }) },
      { provide: LeadExpertCallService, useValue: {} },
      { provide: SalesContactService, useValue: new SalesContactService(db, realtime, { invalidateUsers: async () => {}, revokeInvalidatedUsers: async () => {} }) },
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
  axios.defaults.adapter = originalAdapter;
  await new Promise<void>(r => httpServer.close(() => r()));
  if (previousSecret === undefined) delete process.env.JWT_SECRET;
  else process.env.JWT_SECRET = previousSecret;
});

test("initiation uses primary phone and mapped employee, is concurrent/retry safe and never invents a conversation or stage change", async () => {
  const row = await lead();
  const id = randomUUID(),
    before = providerRequests;
  const results = await Promise.all([call(row.id, id).expect(202), call(row.id, id).expect(202), call(row.id, id).expect(202)]);
  assert.equal(providerRequests - before, 1);
  assert.equal(results.find(r => r.body.callId)!.body.state, "REQUESTED");
  assert.deepEqual(makePayloads.at(-1), { phone: "77008500001", user: "alice" });
  await call(row.id, id).expect(202);
  assert.equal(providerRequests - before, 1);
  assert.equal(await db.leadContactAttempt.count({ where: { leadId: row.id } }), 0);
  assert.equal((await db.lead.findUniqueOrThrow({ where: { id: row.id } })).salesStage, "POTENTIAL_CLIENT");
  assert(!(await feed(row.id).expect(200)).body.data.some((e: any) => e.type === "PHONE_CALL"));
});
test("documented final result adds one actual call, employee and talk duration; delayed/ringing events do not roll it back", async () => {
  const row = await lead("+77008500002");
  const started = (await call(row.id).expect(202)).body;
  const uid = started.providerCallId;
  history.set(uid, factual(uid, "77008500002", "alice", "success", "https://records.example.test/call.mp3?signature=private-record-token"));
  await Promise.all([callback(completed(uid, "77008500002")).expect(200), callback(completed(uid, "77008500002")).expect(200)]);
  await callback({ cmd: "event", callid: uid, type: "OUTGOING", direction: "out", user: "bob", phone: "77008500002" }).expect(200);
  const data = (await feed(row.id).expect(200)).body.data.filter((e: any) => e.type === "PHONE_CALL");
  assert.equal(data.length, 1);
  assert.equal(data[0].data.result, "SUCCESS");
  assert.equal(data[0].data.durationSeconds, 117);
  assert.equal(data[0].data.totalDurationSeconds, 124);
  assert.equal(data[0].data.employee.userId, manager);
  assert.equal(data[0].data.employee.pbxUser, "alice");
  assert.equal(data[0].occurredAt, "2026-12-08T09:00:00.000Z");
  assert(!JSON.stringify(data).includes("private-record-token"));
  assert.equal((await db.lead.findUniqueOrThrow({ where: { id: row.id } })).salesStage, "POTENTIAL_CLIENT");
});
test("intermediate event before initiation response and final history use one canonical row", async () => {
  const row = await lead("+77008500003");
  beforeMakeResponse = async (uid, phone, user) => {
    await callback({ cmd: "event", callid: uid, type: "OUTGOING", direction: "out", phone, user }).expect(200);
  };
  let result: any;
  try {
    result = (await call(row.id).expect(202)).body;
  } finally {
    beforeMakeResponse = undefined;
  }
  assert.equal(await db.salesPhoneCall.count({ where: { providerCallId: result.providerCallId } }), 1);
  assert.equal((await db.salesPhoneCall.findUniqueOrThrow({ where: { id: result.callId } })).leadId, row.id);
});
test("unknown external result never triggers a blind retry, including a new request ID while verification is needed", async () => {
  const row = await lead("+77008500004"),
    id = randomUUID(),
    before = providerRequests;
  dropMake = true;
  try {
    const first = (await call(row.id, id).expect(202)).body;
    assert.equal(first.state, "UNKNOWN");
    assert(first.requiresVerification);
    await call(row.id, id).expect(202);
    await call(row.id).expect(409);
    assert.equal(providerRequests - before, 1);
  } finally {
    dropMake = false;
  }
});
test("inbound unknown or ambiguous family calls do not create or arbitrarily bind deals", async () => {
  const first = await lead("+77008500005"),
    second = await lead("+77008500005", other);
  const before = await db.lead.count();
  const uid = "incoming-family";
  history.set(uid, { ...factual(uid, "77008500005"), type: "in" });
  await callback({ ...completed(uid, "77008500005"), type: "in" }).expect(200);
  assert.equal((await db.salesPhoneCall.findUniqueOrThrow({ where: { providerCallId: uid } })).leadId, null);
  assert.equal(await db.lead.count(), before);
  for (const [row, actor] of [
    [first, manager],
    [second, other],
  ] as const)
    assert(!(await feed(row.id, actor).expect(200)).body.data.some((e: any) => e.type === "PHONE_CALL"));
  assert((await feed(first.id, director).expect(200)).body.data.some((e: any) => e.type === "PHONE_CALL"));
  await callback({ ...completed("unknown-contact", "77008509999"), type: "in", status: "missed", duration: 0 }).expect(200);
  assert.equal(await db.lead.count(), before);
});
test("missed call is not a successful conversation and a late recording updates the same call", async () => {
  const row = await lead("+77008500006"),
    r = (await call(row.id).expect(202)).body,
    uid = r.providerCallId;
  history.set(uid, { ...factual(uid, "77008500006", "alice", "noanswer"), duration: 0 });
  await callback(completed(uid, "77008500006", "Busy")).expect(200);
  let item = (await feed(row.id).expect(200)).body.data.find((e: any) => e.type === "PHONE_CALL");
  assert.equal(item.data.result, "NO_ANSWER");
  assert.equal(item.data.recording.available, false);
  assert.equal(item.data.recording.playbackUrl, null);
  const success = await lead("+77008500007"),
    s = (await call(success.id).expect(202)).body;
  history.set(s.providerCallId, factual(s.providerCallId, "77008500007"));
  await callback(completed(s.providerCallId, "77008500007")).expect(200);
  history.set(s.providerCallId, factual(s.providerCallId, "77008500007", "alice", "success", "https://records.example.test/call.mp3"));
  await callback(completed(s.providerCallId, "77008500007", "Success", "https://records.example.test/call.mp3")).expect(200);
  item = (await feed(success.id).expect(200)).body.data.find((e: any) => e.type === "PHONE_CALL");
  assert.equal(item.entityId, s.callId);
  assert.equal(item.data.recording.available, true);
  assert.equal(await db.salesPhoneCall.count({ where: { providerCallId: s.providerCallId } }), 1);
});
test("authorized streaming/download support audio ranges without exposing credentials; foreign and former owners cannot fetch it", async () => {
  const row = await lead("+77008500008"),
    s = (await call(row.id).expect(202)).body;
  history.set(s.providerCallId, factual(s.providerCallId, "77008500008", "alice", "success", "https://records.example.test/call.mp3"));
  await callback(completed(s.providerCallId, "77008500008")).expect(200);
  const path = `/sales/leads/${row.id}/calls/${s.callId}/recording`;
  const full = await http(manager, "get", path).expect(200);
  assert.match(full.headers["content-type"], /audio\/mpeg/);
  assert.match(full.headers["content-disposition"], /^inline/);
  const partial = await http(manager, "get", path).set("Range", "bytes=0-2").expect(206);
  assert.equal(partial.headers["content-range"], `bytes 0-2/${audio.length}`);
  assert.match((await http(manager, "get", path + "?download=true").expect(200)).headers["content-disposition"], /^attachment/);
  await http(other, "get", path).expect(404);
  assert(!(await feed(row.id, other).expect(200)).body.data.some((e: any) => e.source === "phone" || e.type === "PHONE_CALL"));
  await http(expert, "get", path).expect(403);
  for (const actor of [director, company]) await http(actor, "get", path).expect(200);
  await db.lead.update({ where: { id: row.id }, data: { assignedSalesManagerId: other } });
  await http(manager, "get", path).expect(404);
  await http(other, "get", path).expect(200);
  assert(audioRequests.every(h => h["x-api-key"] === undefined && h.authorization === undefined));
});
test("primary-contact edits and redial use the new number while old call facts and employee remain unchanged", async () => {
  const row = await lead("+77008500009"),
    s = (await call(row.id).expect(202)).body;
  history.set(s.providerCallId, factual(s.providerCallId, "77008500009"));
  await callback(completed(s.providerCallId, "77008500009")).expect(200);
  await repo.updateDetails(row.id, manager, { phone: "+77008500010" });
  const old = await db.salesPhoneCall.findUniqueOrThrow({ where: { id: s.callId } });
  await http(manager, "post", `/sales/leads/${row.id}/calls/${s.callId}/redial`).send({ requestId: randomUUID() }).expect(202);
  assert.equal(makePayloads.at(-1).phone, "77008500010");
  assert.deepEqual(await db.salesPhoneCall.findUniqueOrThrow({ where: { id: s.callId } }), old);
});
test("call rights, revoked permissions, pool ownership and outbound restrictions are enforced without blocking incoming facts", async () => {
  const row = await lead("+77008500011");
  for (const actor of [director, company, expert]) await call(row.id, randomUUID(), actor).expect(403);
  await call(row.id, randomUUID(), other).expect(404);
  const pool = await db.lead.create({ data: { salesStage: "UNPROCESSED" } });
  await call(pool.id).expect(404);
  await db.salesContactRestriction.create({ data: { contactKey: "PHONE:+77008500011", originLeadId: row.id, createdById: manager, reason: "Do not contact" } });
  await call(row.id).expect(409);
  await callback({ ...completed("restricted-in", "77008500011"), type: "in" }).expect(200);
  assert.equal(await db.salesPhoneCall.count({ where: { providerCallId: "restricted-in" } }), 1);
  await db.permission.update({ where: { code: "SALES_LEADS_MANAGE_OWN" }, data: { deletedAt: new Date() } });
  try {
    await call(row.id).expect(403);
  } finally {
    await db.permission.update({ where: { code: "SALES_LEADS_MANAGE_OWN" }, data: { deletedAt: null } });
  }
});
test("invalid credentials/payloads and unsafe recording URLs fail safely; disabled Kcell leaves the existing timeline usable", async () => {
  const row = await lead("+77008500012");
  await callback(completed("invalid", "77008500012"), "wrong").expect(401);
  await callback({ ...completed("invalid", "77008500012"), start: "broken" }).expect(400);
  const c = await db.salesPhoneCall.create({
    data: {
      providerCallId: "unsafe-link",
      leadId: row.id,
      phoneNumber: row.phoneNumber!,
      direction: "OUTBOUND",
      result: "SUCCESS",
      startedAt: new Date(),
      recordingUrl: "https://private.invalid/file?secret=private-provider-token",
    },
  });
  const unsafe = await http(manager, "get", `/sales/leads/${row.id}/calls/${c.id}/recording`).expect(503);
  assert(!JSON.stringify(unsafe.body).includes("private-provider-token"));
  config.set("KCELL_ENABLED", "false");
  try {
    await call(row.id).expect(503);
    await feed(row.id).expect(200);
  } finally {
    config.set("KCELL_ENABLED", "true");
  }
});
test("a temporary history failure retains callback facts and a retry completes the same row", async () => {
  const row = await lead("+77008500013"),
    s = (await call(row.id).expect(202)).body;
  failHistory = true;
  try {
    await callback(completed(s.providerCallId, "77008500013")).expect(503);
    assert.equal(await db.salesPhoneCall.count({ where: { providerCallId: s.providerCallId } }), 1);
  } finally {
    failHistory = false;
  }
  history.set(s.providerCallId, factual(s.providerCallId, "77008500013"));
  await callback(completed(s.providerCallId, "77008500013")).expect(200);
  assert.equal(await db.salesPhoneCall.count({ where: { providerCallId: s.providerCallId } }), 1);
});
test("an explicit manual attempt link preserves both facts and shows the call only once in the unified timeline", async () => {
  const row = await lead("+77008500014"),
    s = (await call(row.id).expect(202)).body;
  history.set(s.providerCallId, factual(s.providerCallId, "77008500014"));
  await callback(completed(s.providerCallId, "77008500014")).expect(200);
  await http(manager, "post", `/sales/leads/${row.id}/contact-attempts`)
    .send({
      requestId: randomUUID(),
      phoneCallId: s.callId,
      occurredAt: "2026-12-08T09:00:00.000Z",
      channel: "PHONE",
      direction: "OUTBOUND",
      outcome: "CONTACTED",
      note: "Manual qualification",
    })
    .expect(201);
  const events = (await feed(row.id).expect(200)).body.data;
  assert.equal(events.filter((e: any) => e.type === "PHONE_CALL").length, 1);
  assert.equal(events.filter((e: any) => e.type === "CONTACT_ATTEMPT").length, 0);
  assert.equal(events.find((e: any) => e.type === "PHONE_CALL").data.contactAttempt.note, "Manual qualification");
  assert.equal(await db.leadContactAttempt.count({ where: { leadId: row.id } }), 1);
});

test("expired audio URLs refresh safely through history and invalid ranges do not become gateway errors", async () => {
  const row = await lead("+77008500015"),
    s = (await call(row.id).expect(202)).body;
  history.set(s.providerCallId, factual(s.providerCallId, "77008500015", "alice", "success", "https://records.example.test/call.mp3"));
  await callback(completed(s.providerCallId, "77008500015")).expect(200);
  await db.salesPhoneCall.update({ where: { id: s.callId }, data: { recordingUrl: "https://records.example.test/missing.mp3" } });
  const path = `/sales/leads/${row.id}/calls/${s.callId}/recording`;
  await http(manager, "get", path).expect(200);
  await http(manager, "get", path).set("Range", "bytes=0-1,3-4").expect(416);
});
test("a closed deal cannot bypass existing outbound restrictions through click-to-call", async () => {
  const row = await lead("+77008500016");
  await db.lead.update({ where: { id: row.id }, data: { status: "REJECTED", salesStage: "CLOSED_LOST", rejectedAt: new Date(), rejectionReason: "Closed" } });
  const before = providerRequests;
  await call(row.id).expect(409);
  assert.equal(providerRequests, before);
});

test("recording authorization is checked again after provider I/O when ownership changes", async () => {
  const row = await lead("+77008500017"),
    s = (await call(row.id).expect(202)).body;
  history.set(s.providerCallId, factual(s.providerCallId, "77008500017", "alice", "success", "https://records.example.test/call.mp3"));
  await callback(completed(s.providerCallId, "77008500017")).expect(200);
  beforeAudioResponse = async () => {
    await db.lead.update({ where: { id: row.id }, data: { assignedSalesManagerId: other } });
  };
  try {
    await http(manager, "get", `/sales/leads/${row.id}/calls/${s.callId}/recording`).expect(404);
  } finally {
    beforeAudioResponse = undefined;
  }
});
test("a PostgreSQL callback failure rolls back the call and a safe delivery retry persists it once", async () => {
  await db.$executeRawUnsafe(
    `CREATE FUNCTION kcell_fixture_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture-private-crm-token'; RETURN NEW; END; $$`,
  );
  await db.$executeRawUnsafe('CREATE TRIGGER kcell_fixture_failure BEFORE INSERT ON "SalesPhoneCall" FOR EACH ROW EXECUTE FUNCTION kcell_fixture_failure()');
  try {
    const response = await callback(completed("database-failure", "77008500018")).expect(503);
    assert(!JSON.stringify(response.body).includes("fixture-private-crm-token"));
    assert.equal(await db.salesPhoneCall.count({ where: { providerCallId: "database-failure" } }), 0);
  } finally {
    await db.$executeRawUnsafe('DROP TRIGGER kcell_fixture_failure ON "SalesPhoneCall"');
    await db.$executeRawUnsafe("DROP FUNCTION kcell_fixture_failure()");
  }
  await callback(completed("database-failure", "77008500018")).expect(200);
  await callback(completed("database-failure", "77008500018")).expect(200);
  assert.equal(await db.salesPhoneCall.count({ where: { providerCallId: "database-failure" } }), 1);
});
test("adding a proven attempt link invalidates an in-flight cursor and rejects foreign-call links without losing manual history", async () => {
  const row = await lead("+77008500019"),
    s = (await call(row.id).expect(202)).body;
  history.set(s.providerCallId, factual(s.providerCallId, "77008500019"));
  await callback(completed(s.providerCallId, "77008500019")).expect(200);
  const attempt = { requestId: randomUUID(), occurredAt: "2026-12-08T09:00:00.000Z", channel: "PHONE", direction: "OUTBOUND", outcome: "CONTACTED", note: "Actual qualification" };
  await http(manager, "post", `/sales/leads/${row.id}/contact-attempts`).send(attempt).expect(201);
  await db.leadActivity.create({ data: { leadId: row.id, type: "LEAD_CREATED", createdAt: new Date("2026-01-01T00:00:00Z") } });
  const first = (await feed(row.id).query({ limit: 1 }).expect(200)).body;
  assert(first.meta.nextCursor);
  await http(manager, "post", `/sales/leads/${row.id}/contact-attempts`)
    .send({ ...attempt, phoneCallId: s.callId })
    .expect(201);
  await feed(row.id).query({ limit: 1, cursor: first.meta.nextCursor }).expect(409);
  assert.equal((await feed(row.id).expect(200)).body.data.filter((e: any) => e.type === "CONTACT_ATTEMPT").length, 0);
  const foreign = await lead("+77008500020", other);
  const callRow = await db.salesPhoneCall.create({
    data: { providerCallId: "foreign-link", leadId: foreign.id, phoneNumber: foreign.phoneNumber!, direction: "OUTBOUND", result: "SUCCESS", startedAt: new Date() },
  });
  await http(manager, "post", `/sales/leads/${row.id}/contact-attempts`)
    .send({ ...attempt, requestId: randomUUID(), phoneCallId: callRow.id })
    .expect(409);
  assert.equal(await db.leadContactAttempt.count({ where: { leadId: row.id } }), 1);
});

test("call pins are per deal, concurrent-safe, preserve a single fact and invalidate the old cursor", async () => {
  const row = await lead("+77008500029");
  const callRow = await db.salesPhoneCall.create({
    data: { providerCallId: randomUUID(), leadId: row.id, phoneNumber: row.phoneNumber!, direction: "OUTBOUND", startedAt: new Date("2026-01-01"), result: "NO_ANSWER" },
  });
  await db.leadActivity.create({ data: { leadId: row.id, actorUserId: manager, type: "LEAD_CREATED" } });
  const page = (await feed(row.id).query({ limit: 1 }).expect(200)).body;
  assert(page.meta.nextCursor);
  const pin = (actor = manager, pinned = true) =>
    request(app.getHttpServer())
      .patch(`/api/v1/sales/leads/${row.id}/activities/phone:${callRow.id}/pin`)
      .set("Authorization", "Bearer " + jwt.sign({ sub: actor }, { secret }))
      .send({ pinned });
  await pin(other).expect(404);
  await pin(director).expect(403);
  await Promise.all([pin().expect(200), pin().expect(200)]);
  const pinned = (await feed(row.id).expect(200)).body.data;
  assert.equal(pinned[0].id, `phone:${callRow.id}`);
  assert(pinned[0].pinnedAt);
  assert(pinned[0].activityId);
  assert.equal(pinned.filter((e: { type: string }) => e.type === "PHONE_CALL").length, 1);
  assert.equal(pinned.filter((e: { type: string }) => e.type === "PHONE_CALL_PIN").length, 0);
  assert.equal(await db.leadActivity.count({ where: { leadId: row.id, type: "PHONE_CALL_PIN" } }), 1);
  await feed(row.id).query({ limit: 1, cursor: page.meta.nextCursor }).expect(409);
  await pin(manager, false).expect(200);
  const restored = (await feed(row.id).expect(200)).body.data.find((e: { id: string }) => e.id === `phone:${callRow.id}`);
  assert.equal(restored.pinnedAt, null);
  assert.equal(await db.salesPhoneCall.count({ where: { providerCallId: callRow.providerCallId } }), 1);
});

test("an ambiguous child association never turns a contact-call pin into a global family pin", async () => {
  const a = await lead("+77008500030"),
    b = await lead("+77008500030");
  const incoming = await db.salesPhoneCall.create({
    data: { providerCallId: randomUUID(), phoneNumber: a.phoneNumber!, direction: "INBOUND", startedAt: new Date("2026-01-01"), result: "MISSED" },
  });
  const pin = (id: number) =>
    request(app.getHttpServer())
      .patch(`/api/v1/sales/leads/${id}/activities/phone:${incoming.id}/pin`)
      .set("Authorization", "Bearer " + jwt.sign({ sub: manager }, { secret }))
      .send({ pinned: true });
  await pin(a.id).expect(200);
  const item = (events: { data: { id: string; pinnedAt: string | null }[] }) => events.data.find(e => e.id === `phone:${incoming.id}`)!;
  assert(item((await feed(a.id).expect(200)).body).pinnedAt);
  assert.equal(item((await feed(b.id).expect(200)).body).pinnedAt, null);
  assert.equal((await db.salesPhoneCall.findUniqueOrThrow({ where: { id: incoming.id } })).leadId, null);
  await db.lead.update({ where: { id: b.id }, data: { assignedSalesManagerId: other } });
  await pin(a.id).expect(404);
});
