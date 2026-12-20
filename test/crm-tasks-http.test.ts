/** Run through run-sales-comments.mjs on a fresh local DB and private MinIO. */
import "reflect-metadata";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { ServiceUnavailableException, ValidationPipe, type INestApplication } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { ScheduleModule } from "@nestjs/schedule";
import { JwtService } from "@nestjs/jwt";
import { Test } from "@nestjs/testing";
import { SwaggerModule, DocumentBuilder } from "@nestjs/swagger";
import request from "supertest";
import { utils, write } from "xlsx";
import type { PrismaService as Database } from "../src/database/prisma.service";
import { localTestDatabaseUrl } from "./runner-utils.mjs";
const built = createRequire(resolve("package.json"));
const load = (path: string, name: string) => built("./dist/src/" + path + ".js")[name];
const modulePath = "modules/crm-tasks/";
const DatabaseClass = load("database/prisma.service", "PrismaService");
const Minio = load("common/utils/minio/minio.service", "MinioService");
const Files = load(modulePath + "task-files.service", "TaskFilesService");
const { overdue } = built("./dist/src/" + modulePath + "task-read.service.js");
localTestDatabaseUrl(process.env.DATABASE_URL);
const endpoint = new URL(process.env.MINIO_TEST_ENDPOINT ?? "");
assert(endpoint.protocol === "http:" && endpoint.hostname === "127.0.0.1" && endpoint.port);
assert(process.env.MINIO_TEST_RUN_ID && process.env.MINIO_TEST_ACCESS_KEY?.startsWith("test-"));
const jwt = new JwtService(),
  secret = randomUUID();
const base = "/api/v1/crm/tasks";
let app: INestApplication, db: Database, author: number, worker: number, other: number, outsider: number, admin: number;
const token = (id: number) => jwt.sign({ sub: id }, { secret, expiresIn: 120 });
function http(id: number, method: "get" | "post" | "patch" | "put" | "delete", path = "") {
  return request(app.getHttpServer())
    [method](base + path)
    .set("Authorization", "Bearer " + token(id));
}
async function task(extra: object = {}) {
  return (
    await http(author, "post")
      .send({ requestId: randomUUID(), title: "Вебинар", ...extra })
      .expect(201)
  ).body;
}
async function patch(id: number, version: number, body: object, user = worker) {
  return http(user, "patch", "/" + id).send({ expectedVersion: version, ...body });
}
function nested() {
  return {
    assigneeIds: [worker],
    subtasks: [{ title: "Prepare notes" }, { title: "Confirm venue", status: "IN_PROGRESS" }],
    checklists: [
      { title: "One", items: [{ title: "A" }, { title: "B" }] },
      { title: "Two", items: [{ title: "C" }] },
    ],
  };
}
before(async () => {
  process.env.JWT_SECRET = secret;
  const transport = new Minio(
    new ConfigService({
      AWS_BUCKET_NAME: "crm-" + randomUUID().slice(0, 12),
      AWS_MINIO_ENDPOINT: endpoint.href,
      AWS_ACCESS_KEY_ID: process.env.MINIO_TEST_ACCESS_KEY,
      AWS_SECRET_ACCESS_KEY: process.env.MINIO_TEST_SECRET_KEY,
    }),
  );
  const mod = await Test.createTestingModule({ imports: [ScheduleModule.forRoot(), load(modulePath + "crm-tasks.module", "CrmTasksModule")] })
    .overrideProvider(Minio)
    .useValue(transport)
    .compile();
  app = mod.createNestApplication();
  app.setGlobalPrefix("api/v1");
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
  await app.listen(0, "127.0.0.1");
  db = app.get(DatabaseClass);
  const employee = await db.role.create({
    data: {
      code: "TASK_FIXTURE",
      name: "Staff fixture",
      permissions: { connectOrCreate: { where: { code: "VIEW_CRM" }, create: { code: "VIEW_CRM", name: "CRM", description: "synthetic" } } },
    },
  });
  const external = await db.role.create({ data: { code: "TASK_EXTERNAL", name: "External fixture" } });
  const adminRole = await db.role.upsert({ where: { code: "ADMIN" }, create: { code: "ADMIN", name: "Admin fixture" }, update: {} });
  async function member(roleId: number) {
    return (await db.user.create({ data: { roleId, firstname: "Staff", lastname: "Fixture", email: randomUUID() + "@example.test", password: "unused" } })).id;
  }
  [author, worker, other, outsider, admin] = await Promise.all([member(employee.id), member(employee.id), member(employee.id), member(external.id), member(adminRole.id)]);
});
after(async () => {
  await app?.close();
});

test("authenticated CRM access, minimal creation, searchable member directory and OpenAPI", async () => {
  await request(app.getHttpServer())
    .get(base + "/board")
    .expect(401);
  await http(outsider, "get", "/board").expect(403);
  await http(outsider, "post").send({ requestId: randomUUID(), title: "x" }).expect(403);
  const members = await http(worker, "get", "/members?q=Fixture").expect(200);
  assert(members.body.items.some(u => u.id === author));
  assert(!members.body.items.some(u => u.id === outsider));
  const t = await task();
  assert.equal(t.status, "OPEN");
  assert.equal(t.priority, null);
  assert.deepEqual(t.assignees, []);
  const explicit = await task({ priority: null });
  assert.equal(explicit.priority, null);
  const high = await patch(explicit.id, explicit.version, { priority: "HIGH" }, author);
  assert.equal(high.status, 200);
  assert.equal(high.body.priority, "HIGH");
  const reset = await patch(explicit.id, high.body.version, { priority: null }, author);
  assert.equal(reset.status, 200);
  assert.equal(reset.body.priority, null);
  assert.equal((await http(worker, "get", "/" + explicit.id).expect(200)).body.priority, null);
  await http(worker, "get", "/" + t.id).expect(200);
  await http(worker, "get", "/2147483648").expect(400);
  const doc = SwaggerModule.createDocument(app, new DocumentBuilder().setTitle("Tasks").setVersion("1").build());
  assert(doc.paths[base]?.post?.requestBody);
  assert(doc.paths[base + "/{id}/completion"]?.get);
  assert.match(doc.paths[base + "/{id}"]?.patch?.responses?.["400"]?.["description"] ?? "", /child edits/);
  assert.equal(
    Object.entries(doc.paths)
      .filter(([route]) => route.startsWith(base))
      .flatMap(([, ops]) => Object.keys(ops).filter(k => ["get", "post", "put", "patch", "delete"].includes(k))).length,
    20,
  );
});
test("concurrent creation retries and invalid payload rollback", async () => {
  const data = { title: "Unique", requestId: randomUUID(), assigneeIds: [worker] };
  const results = await Promise.all([http(author, "post").send(data), http(author, "post").send(data)]);
  assert.deepEqual(
    results.map(r => r.status),
    [201, 201],
  );
  assert.equal(results[0].body.id, results[1].body.id);
  await http(author, "post")
    .send({ ...data, title: "Changed" })
    .expect(409);
  const failed = { ...data, requestId: randomUUID(), initialComments: [{ requestId: randomUUID(), fileIds: [randomUUID()] }] };
  const before = await db.crmTaskNotice.count();
  await http(author, "post").send(failed).expect(409);
  assert.equal(await db.crmTask.count({ where: { requestId: failed.requestId } }), 0);
  assert.equal(await db.crmTaskNotice.count(), before);
  for (const invalid of [{ title: "  " }, { assigneeIds: [outsider] }, { status: "UNKNOWN" }, { dates: { start: null, due: { date: "2026-02-31" } } }]) {
    await http(author, "post")
      .send({ requestId: randomUUID(), title: "Test", ...invalid })
      .expect(400);
  }
});
test("competing claims, author versus assignee and stale versions", async () => {
  const t = await task({ description: "Filled" });
  const claims = await Promise.all([http(worker, "post", "/" + t.id + "/claim"), http(other, "post", "/" + t.id + "/claim")]);
  assert.deepEqual(claims.map(r => r.status).sort(), [200, 409]);
  const winner = claims[0].status === 200 ? worker : other,
    loser = winner === worker ? other : worker;
  const updated = (await http(author, "get", "/" + t.id)).body;
  assert.equal(updated.assignees.length, 1);
  assert.equal((await patch(t.id, updated.version, { title: "Changed" }, loser)).status, 403);
  assert.equal((await patch(t.id, updated.version, { status: "FAILED" }, author)).status, 403);
  assert.equal((await patch(t.id, updated.version, { assigneeIds: [loser] }, winner)).status, 403);
  const edits = await Promise.all([patch(t.id, updated.version, { priority: "HIGH" }, author), patch(t.id, updated.version, { title: "Renamed" }, author)]);
  assert.deepEqual(edits.map(r => r.status).sort(), [200, 409]);
  const t2 = (await http(author, "get", "/" + t.id)).body;
  const failure = await patch(t.id, t2.version, { status: "FAILED" }, winner);
  assert.equal(failure.status, 200);
  assert.equal((await patch(t.id, failure.body.version, { status: "IN_PROGRESS" }, admin)).status, 200);
});
test("five unfinished entries, cancel, parent only, reviewed version and atomic all", async () => {
  for (const mode of ["parent", "all"]) {
    const t = await task(nested());
    const preview = await http(worker, "get", "/" + t.id + "/completion").expect(200);
    assert.equal(preview.body.total, 5);
    assert.equal(preview.body.items.length, 3);
    const warning = await patch(t.id, t.version, { status: "DONE" });
    assert.equal(warning.status, 409);
    const unchanged = (await http(worker, "get", "/" + t.id)).body;
    assert.equal(unchanged.status, "OPEN");
    assert.equal(unchanged.version, t.version);
    const result = await patch(t.id, t.version, { status: "DONE", completion: mode });
    assert.equal(result.status, 200);
    assert.deepEqual(result.body.checklistProgress, { total: 3, done: mode === "all" ? 3 : 0 });
    const children = (await http(worker, "get", "/" + t.id + "/subtasks")).body;
    assert(children.every(c => (mode === "all" ? c.status === "DONE" : c.status !== "DONE")));
  }
});
test("search returns only matching child; own checklist item rights and history", async () => {
  const unique = randomUUID();
  const t = await task({
    assigneeIds: [worker],
    subtasks: [{ title: "child", description: unique }],
    checklists: [{ title: "List", items: [{ title: "tick", assigneeId: other }, { title: "other" }] }],
  });
  const board = (await http(worker, "get", "/board?q=" + unique)).body;
  assert.equal(board.columns.length, 5);
  assert.equal(board.columns[0].total, 1);
  assert.equal(board.columns[0].items[0].parentId, t.id);
  const items = (await http(worker, "get", "/" + t.id + "/completion")).body.items;
  assert.equal((await patch(t.id, t.version, { updateItems: [{ id: items[1].id, done: true }] }, other)).status, 403);
  const tick = await patch(t.id, t.version, { updateItems: [{ id: items[0].id, done: true }] }, other);
  assert.equal(tick.status, 200);
  const edit = await patch(t.id, tick.body.version, { description: "private revision", dates: { start: null, due: { date: "2026-01-01", minute: 0 } } });
  assert.equal(edit.status, 200);
  assert.equal(edit.body.status, "OPEN");
  assert(edit.body.overdue);
  const feed = (await http(worker, "get", "/" + t.id + "/timeline")).body.items;
  assert.deepEqual(feed.find(e => e.action === "description").details, {});
  assert.equal(feed.find(e => e.action === "dueDate").details.to, "2026-01-01");
});
test("Almaty midnight, precise time, absent date", () => {
  const due = new Date("2026-12-20T00:00:00.000Z");
  assert(!overdue(null, null));
  assert(!overdue(due, null, new Date("2026-12-20T18:59:59.999Z")));
  assert(overdue(due, null, new Date("2026-12-20T19:00:00Z")));
  assert(!overdue(due, 1080, new Date("2026-12-20T13:00:00Z")));
  assert(overdue(due, 1080, new Date("2026-12-20T13:00:00.001Z")));
});
test("thread, mention, terminal comments, retries, replacement reaction and Giphy outage", async () => {
  const t = await task({ status: "FAILED" });
  const path = "/" + t.id + "/comments";
  const msg = { requestId: randomUUID(), giphyId: "sampleGIF", content: [{ type: "mention", userId: worker }] };
  const root = (await http(other, "post", path).send(msg).expect(201)).body.id;
  assert.equal((await http(other, "post", path).send(msg).expect(201)).body.id, root);
  await http(author, "post", path)
    .send({ parentId: root, requestId: randomUUID(), content: [{ type: "text", text: "reply" }] })
    .expect(201);
  const reaction = path + "/" + root + "/reaction";
  for (const emoji of ["👍", "👎"]) await http(worker, "put", reaction).send({ emoji }).expect(200);
  assert.equal(await db.crmTaskReaction.count({ where: { commentId: root, userId: worker } }), 1);
  assert.equal(await db.crmTaskNotice.count({ where: { userId: worker, taskId: t.id, kind: "mention" } }), 1);
  assert.equal(await db.crmTaskNotice.count({ where: { userId: other, taskId: t.id, kind: "reply" } }), 1);
  await http(worker, "get", "/giphy/invalid.id").expect(400);
  await http(worker, "post", path).send({ requestId: randomUUID(), giphyId: "invalid.id" }).expect(400);
  const fetchOriginal = global.fetch;
  process.env.GIPHY_API_KEY = "synthetic";
  try {
    global.fetch = async () => Response.json({ data: { id: "sampleGIF", images: { original: { url: "https://media.giphy.com/media/sampleGIF/giphy.gif" } } } });
    assert.equal((await http(worker, "get", "/giphy/sampleGIF").expect(200)).body.available, true);
    global.fetch = async () => new Response(null, { status: 404 });
    assert.equal((await http(worker, "get", "/giphy/sampleGIF").expect(200)).body.available, false);
    global.fetch = async () => new Response(null, { status: 503 });
    await http(worker, "get", "/giphy/sampleGIF").expect(503);
  } finally {
    global.fetch = fetchOriginal;
    delete process.env.GIPHY_API_KEY;
  }
  assert.equal((await http(worker, "get", path + "/" + root + "/replies")).body.length, 1);
});
test("private uploads, context and owner binding, duplicate counting, cleanup and storage failures", async () => {
  const t = await task();
  const pdf = Buffer.from("%PDF-1.7\nSynthetic task\n%%EOF\n");
  const upload = (who: number, context: string, requestId: string, bytes = pdf) =>
    http(who, "post", "/uploads")
      .field("requestId", requestId)
      .field("context", context)
      .field("taskId", t.id)
      .attach("file", bytes, { filename: "note.pdf", contentType: "application/pdf" });
  await upload(other, "task", randomUUID()).expect(403);
  await upload(other, "comment", randomUUID(), Buffer.from("bad")).expect(400);
  const rid = randomUUID(),
    file = (await upload(other, "comment", rid).expect(201)).body;
  assert.equal((await upload(other, "comment", rid).expect(201)).body.id, file.id);
  await http(other, "get", "/" + t.id + "/attachments/" + file.id + "/content").expect(404);
  await http(worker, "post", "/" + t.id + "/comments")
    .send({ requestId: randomUUID(), fileIds: [file.id] })
    .expect(409);
  const msg = { requestId: randomUUID(), fileIds: [file.id] };
  await http(other, "post", "/" + t.id + "/comments")
    .send(msg)
    .expect(201);
  await http(other, "post", "/" + t.id + "/comments")
    .send(msg)
    .expect(201);
  assert.equal((await http(author, "get", "/" + t.id)).body.counts.files, 1);
  const download = await http(worker, "get", "/" + t.id + "/attachments/" + file.id + "/content").expect(200);
  assert.deepEqual(download.body, pdf);
  assert.match(download.headers["cache-control"], /private/);
  await http(outsider, "get", "/" + t.id + "/attachments/" + file.id + "/content").expect(403);
  const store = app.get(load(modulePath + "task-object-storage", "TaskObjectStorage"));
  const put = store.put;
  const attempt = randomUUID();
  try {
    store.put = async () => {
      throw new ServiceUnavailableException("Test storage failure");
    };
    await upload(other, "comment", attempt).expect(503);
  } finally {
    store.put = put;
  }
  assert.equal((await db.crmTaskFile.findFirstOrThrow({ where: { requestId: attempt } })).state, "cleaning");
  await app.get(Files).cleanup();
  assert.equal(await db.crmTaskFile.count({ where: { requestId: attempt } }), 0);
  const wb = utils.book_new();
  utils.book_append_sheet(wb, utils.aoa_to_sheet([["Task"]]), "Sheet1");
  for (const ext of ["xls", "xlsx"] as const) {
    const bytes = write(wb, { bookType: ext, type: "buffer" });
    const mime = ext === "xls" ? "application/vnd.ms-excel" : "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
    const staged = await http(author, "post", "/uploads")
      .field("context", "task")
      .field("requestId", randomUUID())
      .attach("file", bytes, { filename: "table." + ext, contentType: mime })
      .expect(201);
    await http(author, "delete", "/uploads/" + staged.body.id).expect(204);
    await app.get(Files).cleanup();
    assert.equal(await db.crmTaskFile.count({ where: { id: staged.body.id } }), 0);
  }
});
test("forced DB error rolls back entire cascade, notices and history; stale child invalidates parent preview", async () => {
  const t = await task(nested());
  const [child] = (await http(worker, "get", "/" + t.id + "/subtasks")).body;
  const update = await patch(child.id, child.version, { title: "Renamed" }, author);
  assert.equal(update.status, 200);
  assert.equal((await patch(t.id, t.version, { status: "DONE", completion: "all" })).status, 409);
  const version = (await http(author, "get", "/" + t.id)).body.version;
  const history = await db.auditLog.count({ where: { entityType: "CrmTask", entityId: t.id } });
  await db.$executeRawUnsafe(`CREATE FUNCTION crm_fixture_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic transaction failure'; END $$`);
  await db.$executeRawUnsafe(`CREATE TRIGGER crm_fixture_fail BEFORE UPDATE OF status ON "CrmTask" FOR EACH ROW WHEN (OLD."parentId" IS NULL) EXECUTE FUNCTION crm_fixture_fail()`);
  try {
    await http(admin, "patch", "/" + t.id)
      .send({ expectedVersion: version, status: "DONE", completion: "all", assigneeIds: [worker, other] })
      .expect(500);
  } finally {
    await db.$executeRawUnsafe(`DROP TRIGGER crm_fixture_fail ON "CrmTask"`);
    await db.$executeRawUnsafe("DROP FUNCTION crm_fixture_fail()");
  }
  assert.equal((await http(author, "get", "/" + t.id + "/completion")).body.total, 5);
  assert.equal(await db.auditLog.count({ where: { entityType: "CrmTask", entityId: t.id } }), history);
  assert.equal(await db.crmTaskNotice.count({ where: { taskId: t.id, userId: other } }), 0);
});
test("real Socket.IO namespace delivers committed notice to its recipient and no removal event", async () => {
  const received: number[] = [];
  const socket = await subscribeToNotices(worker, notice => received.push(notice.taskId));
  const otherReceived: number[] = [];
  let otherSocket: WebSocket | undefined;
  try {
    otherSocket = await subscribeToNotices(other, notice => otherReceived.push(notice.taskId));
    const t = await task({ assigneeIds: [worker] });
    await waitForNotice(() => received.includes(t.id));
    const marker = await task({ assigneeIds: [other] });
    await waitForNotice(() => otherReceived.includes(marker.id));
    assert(!otherReceived.includes(t.id));
    const before = await db.crmTaskNotice.count({ where: { taskId: t.id } });
    assert.equal((await patch(t.id, t.version, { assigneeIds: [] }, author)).status, 200);
    assert.equal(await db.crmTaskNotice.count({ where: { taskId: t.id } }), before);
  } finally {
    otherSocket?.close();
    socket.close();
  }
});

test("keyset timeline preserves events and comments across page boundaries while new activity arrives", async () => {
  const t = await task({ assigneeIds: [worker] });
  const path = "/" + t.id + "/timeline";
  for (const text of ["one", "two", "three"])
    await http(worker, "post", "/" + t.id + "/comments")
      .send({ requestId: randomUUID(), content: [{ type: "text", text }] })
      .expect(201);
  const key = (entry: { kind: string; id: number }) => entry.kind + entry.id;
  const original = (await http(author, "get", path).expect(200)).body.items.map(key);
  const first = (await http(author, "get", path + "?limit=2").expect(200)).body;
  await http(worker, "post", "/" + t.id + "/comments")
    .send({ requestId: randomUUID(), content: [{ type: "text", text: "new" }] })
    .expect(201);
  let cursor = first.nextBefore;
  const found = first.items.map(key);
  while (cursor) {
    const page = (await http(author, "get", path + "?limit=2&before=" + cursor).expect(200)).body;
    found.unshift(...page.items.map(key));
    cursor = page.nextBefore;
  }
  assert.deepEqual(found, original);
  await http(author, "get", path + "?before=invalid").expect(400);
});

test("a cancelled or failed form leaves uploads private; successful create binds all intended files once", async () => {
  const attach = async (context: "task" | "comment", name: string, mime: string) => {
    const staged = await http(author, "post", "/uploads")
      .field("context", context)
      .field("requestId", randomUUID())
      .attach("file", resolve("test/fixtures/student-documents", name), { contentType: mime })
      .expect(201);
    return staged.body.id;
  };
  const photo = await attach("task", "pixel.jpg", "image/jpeg");
  const image = await attach("comment", "pixel.png", "image/png");
  const invalid = { requestId: randomUUID(), title: "New form", fileIds: [photo], initialComments: [{ requestId: randomUUID(), fileIds: [image, randomUUID()] }] };
  await http(author, "post").send(invalid).expect(409);
  assert.equal(await db.crmTask.count({ where: { requestId: invalid.requestId } }), 0);
  assert.equal(await db.crmTaskFile.count({ where: { id: { in: [photo, image] }, state: "ready" } }), 2);
  invalid.initialComments[0].fileIds = [image];
  const created = (await http(author, "post").send(invalid).expect(201)).body;
  assert.deepEqual(created.counts, { files: 2, comments: 1, children: 0 });
  const files = (await http(worker, "get", "/" + created.id + "/attachments").expect(200)).body;
  assert.equal(files.find(f => f.id === photo).commentId, null);
  assert(files.find(f => f.id === image).commentId > 0);
  const expired = await attach("task", "pixel.png", "image/png");
  await db.crmTaskFile.update({ where: { id: expired }, data: { expiresAt: new Date(Date.now() - 1000) } });
  await http(author, "post")
    .send({ requestId: randomUUID(), title: "Expired file", fileIds: [expired] })
    .expect(409);
  await app.get(Files).cleanup();
  assert.equal(await db.crmTaskFile.count({ where: { id: expired } }), 0);
  await http(author, "post", "/uploads")
    .field("context", "task")
    .field("requestId", randomUUID())
    .attach("file", Buffer.alloc(25 * 1024 * 1024 + 1), { filename: "too-large.png", contentType: "image/png" })
    .expect(413);
});

for (const code of ["ACCOUNTANT", "CONTRACT_PREPARER", "COMPANY_DIRECTOR"]) {
  test("commercial CRM access for " + code, async () => {
    const role = await db.role.findUniqueOrThrow({ where: { code }, include: { permissions: true } });
    const employee = await db.user.create({ data: { roleId: role.id, firstname: "Commercial", lastname: code, email: randomUUID() + "@example.test", password: "unused" } });
    await http(employee.id, "get", "/board").expect(200);
    const directory = await http(author, "get", "/members?q=" + code).expect(200);
    assert(directory.body.items.some(person => person.id === employee.id));
    const live: number[] = [];
    const socket = await subscribeToNotices(employee.id, notice => live.push(notice.id));
    try {
      const t = await task({ assigneeIds: [employee.id] });
      await http(author, "post", "/" + t.id + "/comments")
        .send({ requestId: randomUUID(), content: [{ type: "mention", userId: employee.id }] })
        .expect(201);
      const notices = await http(employee.id, "get", "/notifications").expect(200);
      assert.deepEqual(
        notices.body
          .filter(n => n.taskId === t.id)
          .map(n => n.kind)
          .sort(),
        ["assigned", "mention"],
      );
      await waitForNotice(() => notices.body.every(notice => live.includes(notice.id)));
    } finally {
      socket.close();
    }
    await db.role.update({ where: { id: role.id }, data: { permissions: { set: [] } } });
    try {
      await http(employee.id, "get", "/board").expect(403);
      await http(employee.id, "get", "/notifications").expect(403);
      assert(!(await http(author, "get", "/members?q=" + code)).body.items.some(person => person.id === employee.id));
      await http(author, "post")
        .send({ requestId: randomUUID(), title: "Revoked", assigneeIds: [employee.id] })
        .expect(400);
    } finally {
      await db.role.update({ where: { id: role.id }, data: { permissions: { set: role.permissions.map(({ id }) => ({ id })) } } });
    }
  });
}

test("completion rejects child changes before applying any part of the patch", async () => {
  const t = await task(nested());
  const preview = (await http(worker, "get", "/" + t.id + "/completion").expect(200)).body;
  const { id, checklistId } = preview.items[0];
  const tick = await patch(t.id, t.version, { updateItems: [{ id, done: true }] });
  assert.equal(tick.status, 200);
  const before = (await http(worker, "get", "/" + t.id + "/completion")).body;
  for (const change of [
    { subtasks: [{ title: "New child" }] },
    { checklists: [{ title: "New list", items: [{ title: "New item" }] }] },
    { addItems: [{ checklistId, title: "New item" }] },
    { updateItems: [{ id, done: false }] },
  ]) {
    const res = await patch(t.id, before.version, { status: "DONE", completion: "all", title: "Changed", ...change });
    assert.equal(res.status, 400);
    assert.deepEqual((await http(worker, "get", "/" + t.id + "/completion")).body, before);
    const current = (await http(worker, "get", "/" + t.id)).body;
    assert.equal(current.title, t.title);
    assert.equal(current.status, "OPEN");
  }
  const [add, close] = await Promise.all([
    patch(t.id, before.version, { subtasks: [{ title: "Late child" }] }),
    patch(t.id, before.version, { status: "DONE", completion: "all" }),
  ]);
  assert.deepEqual([add.status, close.status].sort(), [200, 409]);
  const children = (await http(worker, "get", "/" + t.id + "/subtasks")).body;
  assert(!children.some(child => child.title === "Late child" && child.status === "DONE"));
});

async function waitForNotice(predicate: () => boolean) {
  for (let n = 0; n < 250; n++) {
    if (predicate()) return;
    await delay(20);
  }
  assert.fail("Timed out waiting for CRM Tasks socket");
}
async function subscribeToNotices(userId: number, receive: (notice: { id: number; taskId: number }) => void) {
  const socket = new WebSocket((await app.getUrl()).replace("http:", "ws:") + "/socket.io/?EIO=4&transport=websocket");
  let ready = false;
  socket.addEventListener("message", e => {
    const frame = String(e.data);
    if (frame.startsWith("0")) socket.send("40/crm-tasks," + JSON.stringify({ token: token(userId) }));
    if (frame.startsWith("42/crm-tasks,")) {
      const [name, data] = JSON.parse(frame.slice("42/crm-tasks,".length));
      if (name === "task.ready") ready = true;
      if (name === "task.notification") receive(data);
    }
  });
  try {
    await waitForNotice(() => ready);
    return socket;
  } catch (error) {
    socket.close();
    throw error;
  }
}
test("reconnect restores late commits past a known notice and merges duplicate delivery", async () => {
  const t = await task();
  const deliveries: number[] = [];
  const restored = new Set<number>();
  const receive = (n: { id: number; taskId: number }) => {
    if (n.taskId === t.id) {
      deliveries.push(n.id);
    }
  };
  const first = await subscribeToNotices(worker, receive);
  const closed = new Promise(resolve => first.addEventListener("close", resolve, { once: true }));
  first.close();
  await closed;
  // Keep the smaller sequence value uncommitted while the newer notice becomes visible.
  const { Client } = await import("pg");
  const writer = new Client({ connectionString: process.env.DATABASE_URL });
  await writer.connect();
  try {
    await writer.query("BEGIN");
    const late = (await writer.query('INSERT INTO "CrmTaskNotice" ("taskId","userId",kind) VALUES ($1,$2,\'assigned\') RETURNING id', [t.id, worker])).rows[0].id;
    await http(author, "post", "/" + t.id + "/comments")
      .send({ requestId: randomUUID(), content: [{ type: "mention", userId: worker }] })
      .expect(201);
    const known = (await http(worker, "get", "/notifications?limit=1").expect(200)).body[0].id;
    assert(known > late);
    const second = await subscribeToNotices(worker, receive);
    try {
      const firstPage = (await http(worker, "get", "/notifications?limit=1")).body;
      assert.equal(firstPage[0].id, known);
      await writer.query("COMMIT");
      restored.add(firstPage[0].id);
      let before = known;
      for (;;) {
        const records = (await http(worker, "get", "/notifications?limit=1&beforeId=" + before).expect(200)).body;
        if (!records.length) break;
        assert(records[0].id < before);
        before = records[0].id;
        if (records[0].taskId === t.id) restored.add(before);
      }
      assert(restored.has(late), "REST must include the late commit");
      await waitForNotice(() => deliveries.includes(late));
      // Retry the same committed outbox entry as after a lost publication acknowledgement.
      await db.crmTaskNotice.update({ where: { id: late }, data: { publishedAt: null } });
      await waitForNotice(() => deliveries.filter(id => id === late).length >= 2);
      assert.deepEqual(
        [...new Set([...restored, ...deliveries])].sort((a, b) => a - b),
        [late, known],
      );
    } finally {
      second.close();
    }
  } finally {
    await writer.end();
  }
});

test("no-op patch preserves task and parent versions and stale writes still conflict", async () => {
  const t = await task({ assigneeIds: [worker, other], subtasks: [{ title: "Child" }], checklists: [{ title: "List", items: [{ title: "Item", assigneeId: author }] }] });
  const preview = (await http(worker, "get", "/" + t.id + "/completion")).body;
  const same = await patch(t.id, t.version, { title: t.title, assigneeIds: [other, worker], updateItems: [{ id: preview.items[0].id, done: false }] }, author);
  assert.equal(same.status, 200);
  assert.equal(same.body.version, t.version);
  assert.equal(same.body.updatedAt, t.updatedAt);
  const child = (await http(author, "get", "/" + t.id + "/subtasks")).body[0];
  assert.equal((await patch(child.id, child.version, { title: child.title }, author)).body.version, child.version);
  assert.equal((await http(worker, "get", "/" + t.id + "/completion")).body.version, t.version);
  assert.equal((await patch(child.id, child.version, { title: "Changed" }, author)).body.version, child.version + 1);
  assert.equal((await patch(t.id, t.version, { title: t.title }, author)).status, 409);
  assert.equal((await http(worker, "get", "/" + t.id + "/completion")).body.version, t.version + 1);
});

test("inactive staff and academic roles stay outside Tasks", async () => {
  const permission = await db.permission.findUniqueOrThrow({ where: { code: "VIEW_CRM" } });
  for (const code of ["STUDENT", "SCHOOLBOY", "INACTIVE_TASK_ROLE", "INACTIVE_TASK_USER"]) {
    const role = await db.role.upsert({
      where: { code },
      create: { code, name: code, permissions: { connect: { id: permission.id } } },
      update: { permissions: { connect: { id: permission.id } } },
    });
    const user = await db.user.create({
      data: {
        roleId: role.id,
        firstname: "Excluded",
        lastname: code,
        email: randomUUID() + "@example.test",
        password: "unused",
        deletedAt: code === "INACTIVE_TASK_USER" ? new Date() : null,
      },
    });
    if (code === "INACTIVE_TASK_ROLE") await db.role.update({ where: { id: role.id }, data: { deletedAt: new Date() } });
    await http(user.id, "get", "/board").expect(code === "INACTIVE_TASK_USER" ? 401 : 403);
    const members = await http(author, "get", "/members?q=" + code).expect(200);
    assert(!members.body.items.some(p => p.id === user.id));
  }
});

test("detail and children keep the card version and checklist progress on the same snapshot", async () => {
  const root = await task({ subtasks: [{ title: "Child" }] });
  const [child] = (await http(admin, "get", "/" + root.id + "/subtasks")).body;
  const withList = await patch(child.id, child.version, { checklists: [{ title: "List", items: [{ title: "Item" }] }] }, admin);
  assert.equal(withList.status, 200);
  const item = (await http(admin, "get", "/" + child.id + "/completion").expect(200)).body.items[0];
  const actor = { id: admin, roleCode: "ADMIN" };
  for (const method of ["detail", "children"]) {
    const before = (await http(admin, "get", "/" + child.id).expect(200)).body;
    const markDone = before.checklistProgress.done === 0;
    // Commit through another connection after reading the card, before aggregating its items.
    const reader = db.$extends({
      query: {
        crmTask: {
          async findMany({ args, query }) {
            const rows = await query(args);
            const changed = await patch(child.id, before.version, { updateItems: [{ id: item.id, done: markDone }] }, admin);
            assert.equal(changed.status, 200);
            assert.equal(changed.body.version, before.version + 1);
            return rows;
          },
        },
      },
    });
    const service = new (load(modulePath + "task-read.service", "TaskReadService"))(reader);
    const card = method === "detail" ? await service.detail(actor, child.id) : (await service.children(actor, root.id, { page: 1, limit: 1 }))[0];
    assert.equal(card.version, before.version);
    assert.deepEqual(card.checklistProgress, before.checklistProgress);
    assert.equal((await http(admin, "get", "/" + child.id).expect(200)).body.checklistProgress.done, Number(markDone));
  }
});

test("DONE with child edits returns only persisted preview entries or rolls back with 400", async () => {
  const t = await task(nested());
  const preview = (await http(worker, "get", "/" + t.id + "/completion").expect(200)).body;
  for (const change of [
    { subtasks: [{ title: "Uncommitted" }] },
    { checklists: [{ title: "New", items: [{ title: "Uncommitted" }] }] },
    { addItems: [{ checklistId: preview.items[0].checklistId, title: "Uncommitted" }] },
    { updateItems: [{ id: preview.items[0].id, title: "Uncommitted" }] },
  ]) {
    const result = await patch(t.id, t.version, { status: "DONE", ...change });
    assert.equal(result.status, 400);
    assert.equal(result.body.subtasks, undefined);
    assert.equal(result.body.items, undefined);
    assert.deepEqual((await http(worker, "get", "/" + t.id + "/completion").expect(200)).body, preview);
  }
  const warning = await patch(t.id, t.version, { status: "DONE" });
  assert.equal(warning.status, 409);
  assert.deepEqual(warning.body, { code: "COMPLETION_CHOICE_REQUIRED", ...preview });
  const parent = await patch(t.id, t.version, { status: "DONE", completion: "parent", subtasks: [{ title: "Keep open" }] });
  assert.equal(parent.status, 200);
  assert.equal((await http(worker, "get", "/" + t.id + "/completion").expect(200)).body.total, preview.total + 1);
  const empty = await task({ assigneeIds: [worker] });
  assert.equal((await patch(empty.id, empty.version, { status: "DONE", subtasks: [{ title: "New child" }] })).status, 400);
  assert.equal((await http(worker, "get", "/" + empty.id + "/completion").expect(200)).body.total, 0);
  assert.equal((await patch(empty.id, empty.version, { status: "DONE", subtasks: [{ title: "Finished", status: "DONE" }] })).status, 200);
});

test("board keeps totals and empty columns beyond the last page and when filtering status", async () => {
  const q = randomUUID();
  const first = await task({ title: q });
  const second = await task({ title: q });
  const path = "/board?q=" + q + "&limit=1";
  const board = (await http(worker, "get", path + "&page=2").expect(200)).body;
  assert.deepEqual(
    board.columns.map(c => c.status),
    ["OPEN", "IN_PROGRESS", "IN_REVIEW", "DONE", "FAILED"],
  );
  assert.deepEqual(
    board.columns.map(c => c.total),
    [2, 0, 0, 0, 0],
  );
  assert.deepEqual(
    board.columns.flatMap(c => c.items.map(t => t.id)),
    [first.id],
  );
  const filtered = (await http(worker, "get", path + "&status=OPEN").expect(200)).body.columns;
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0].items[0].id, second.id);
  const beyond = (await http(worker, "get", path + "&page=3&status=OPEN").expect(200)).body.columns;
  assert.deepEqual(beyond, [{ status: "OPEN", total: 2, items: [], page: 3, limit: 1 }]);
});

test("addItems validates distinct checklists and staff, preserving item and history order and atomicity", async () => {
  const t = await task(nested());
  const lists = (await http(worker, "get", "/" + t.id + "/checklists").expect(200)).body;
  let version = t.version;
  for (const count of [1, 20, 100]) {
    const addItems = Array.from({ length: count }, (_, i) => ({ checklistId: lists[i % 2].id, title: count + "-" + i, assigneeId: i % 2 ? other : worker }));
    const result = await patch(t.id, version, { addItems });
    assert.equal(result.status, 200);
    version = result.body.version;
    const rows = await db.crmTaskItem.findMany({ where: { checklistId: { in: lists.map(list => list.id) }, title: { startsWith: count + "-" } }, orderBy: { id: "asc" } });
    assert.deepEqual(
      rows.map(({ checklistId, title, assigneeId }) => ({ checklistId, title, assigneeId })),
      addItems,
    );
    const history = await db.auditLog.findMany({ where: { entityType: "CrmTask", entityId: t.id, action: "item.added" }, orderBy: { id: "asc" } });
    assert.deepEqual(
      history.slice(-count).map(h => h.details),
      rows.map(({ id, title }) => ({ id, title })),
    );
  }
  const foreign = await task(nested());
  const [foreignList] = (await http(worker, "get", "/" + foreign.id + "/checklists").expect(200)).body;
  const item = { checklistId: lists[0].id, title: "Rolled back", assigneeId: worker };
  const before = (await http(worker, "get", "/" + t.id + "/completion").expect(200)).body;
  const events = await db.auditLog.count({ where: { entityType: "CrmTask", entityId: t.id } });
  for (const invalid of [
    { ...item, checklistId: foreignList.id },
    { ...item, assigneeId: outsider },
  ]) {
    assert.equal((await patch(t.id, version, { addItems: [item, invalid] })).status, 400);
    assert.deepEqual((await http(worker, "get", "/" + t.id + "/completion").expect(200)).body, before);
    assert.equal(await db.auditLog.count({ where: { entityType: "CrmTask", entityId: t.id } }), events);
  }
});

test("member search matches name words in either order and treats LIKE characters literally", async () => {
  const { roleId } = await db.user.findUniqueOrThrow({ where: { id: author } });
  const createMember = (firstname: string, lastname: string, email: string, deletedAt: Date | null = null) =>
    db.user.create({ data: { roleId, firstname, lastname, email, deletedAt, password: "unused" } });
  const first = await createMember("Лейла", "Тестова", "directory.one@example.test");
  const second = await createMember("Лейла", "Тестова", "directory.two@example.test");
  await createMember("Лейла", "Тестова", "directory.hidden@example.test", new Date());
  const latin = await createMember("Lina", "Example%_\\", "literal@example.test");
  await createMember("Lina", "ExampleXY", "decoy@example.test");
  async function search(q: string, page = 1) {
    return (await http(author, "get", "/members").query({ q, page, limit: 1 }).expect(200)).body;
  }
  for (const q of ["лейла", "ТЕСТОВА", "  лЕйЛа   тесТова ", "Тестова\tЛейла", "DIRECTORY."]) {
    const result = await search(q);
    assert.equal(result.total, 2);
    assert.deepEqual(
      result.items.map(u => u.id),
      [first.id],
    );
    assert.deepEqual(
      (await search(q, 2)).items.map(u => u.id),
      [second.id],
    );
    assert.deepEqual((await search(q, 3)).items, []);
  }
  for (const q of ["lina example%_\\", "EXAMPLE%_\\ LINA", "Lina %", "Lina _", "Lina \\", "LITERAL@EXAMPLE.TEST"]) {
    const result = await search(q);
    assert.equal(result.total, 1, q);
    assert.equal(result.items[0].id, latin.id);
  }
  assert.equal((await search("Лейла Example")).total, 0);
});

test("timeline and replies retain scoped display names after CRM access is revoked", async () => {
  const { roleId } = await db.user.findUniqueOrThrow({ where: { id: worker } });
  const person = await db.user.create({ data: { roleId, firstname: "Former", lastname: "Colleague", email: "former@example.test", password: "unused" } });
  const label = { id: person.id, firstname: person.firstname, lastname: person.lastname };
  const t = await task({ assigneeIds: [person.id] });
  const comments = "/" + t.id + "/comments";
  const mention = { type: "mention", userId: person.id };
  const content = [mention, { type: "text", text: " see also " }, mention];
  const root = (await http(worker, "post", comments).send({ requestId: randomUUID(), content }).expect(201)).body.id;
  const reply = (
    await http(author, "post", comments)
      .send({ requestId: randomUUID(), content: [mention], parentId: root })
      .expect(201)
  ).body.id;
  assert.equal((await patch(t.id, t.version, { assigneeIds: [] }, author)).status, 200);
  const external = await db.user.findUniqueOrThrow({ where: { id: outsider } });
  await db.user.update({ where: { id: person.id }, data: { roleId: external.roleId } });
  const card = (await http(author, "get", "/" + t.id).expect(200)).body;
  assert.equal((await http(author, "get", "/members?q=Former").expect(200)).body.total, 0);
  assert.equal((await patch(t.id, card.version, { assigneeIds: [person.id] }, author)).status, 400);
  await http(author, "post", comments)
    .send({ requestId: randomUUID(), content: [mention] })
    .expect(400);
  const timeline = "/" + t.id + "/timeline";
  await http(person.id, "get", timeline).expect(403);
  const firstPage = (await http(other, "get", timeline).query({ limit: 1 }).expect(200)).body;
  const entries = [...firstPage.items];
  let before = firstPage.nextBefore;
  while (before) {
    const page = (await http(other, "get", timeline).query({ limit: 1, before }).expect(200)).body;
    entries.push(...page.items);
    before = page.nextBefore;
  }
  assert.equal(entries.length, 4);
  for (const action of ["assigned", "unassigned"]) {
    const event = entries.find(e => e.action === action);
    assert.equal(event.details.userId, person.id);
    assert.equal(event.user.id, author);
    assert.deepEqual(event.referencedUsers, [label]);
  }
  assert.deepEqual(entries.find(e => e.action === "created").referencedUsers, []);
  const message = entries.find(e => e.kind === "comment");
  assert.equal(message.id, root);
  assert.deepEqual(message.content, content);
  assert.deepEqual(message.referencedUsers, [label]);
  const replies = comments + "/" + root + "/replies";
  assert.deepEqual((await http(other, "get", replies).expect(200)).body[0].referencedUsers, [label]);
  const mixed = (await http(other, "get", timeline).expect(200)).body.items;
  assert.deepEqual(mixed, entries.reverse());
  // Older JSON can refer to a user row that no longer exists.
  const missing = { type: "mention", userId: 2147483647 };
  await db.crmTaskComment.update({ where: { id: reply }, data: { content: [missing] } });
  const [orphan] = (await http(other, "get", replies).expect(200)).body;
  assert.deepEqual(orphan.content, [missing]);
  assert.deepEqual(orphan.referencedUsers, []);
  await db.auditLog.create({ data: { entityType: "CrmTask", entityId: t.id, action: "assigned", details: { userId: missing.userId }, userId: author } });
  const [missingTarget] = (await http(other, "get", timeline).query({ limit: 1 }).expect(200)).body.items;
  assert.equal(missingTarget.details.userId, missing.userId);
  assert.deepEqual(missingTarget.referencedUsers, []);
});
