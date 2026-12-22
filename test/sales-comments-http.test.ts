/** Owned PostgreSQL and real MinIO only. No live user data or external messages. */
import "reflect-metadata";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { after, before, test } from "node:test";
import { ConfigService } from "@nestjs/config";
import { ValidationPipe, type INestApplication } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { JwtService } from "@nestjs/jwt";
import { Test } from "@nestjs/testing";
import { SwaggerModule, DocumentBuilder } from "@nestjs/swagger";
import { ListObjectsV2Command, PutObjectCommand, DeleteObjectCommand } from "@aws-sdk/client-s3";
import request from "supertest";
import type { PrismaService as Database } from "../src/database/prisma.service";

const built = createRequire(resolve("package.json"));
const klass = (path: string, name: string) => built(`./dist/src/${path}.js`)[name];
const PrismaService = klass("database/prisma.service", "PrismaService");
const SalesLeadRepository = klass("modules/lead/repository/sales-lead.repository", "SalesLeadRepository");
const SalesLeadService = klass("modules/lead/service/sales-lead.service", "SalesLeadService");
const SalesLeadController = klass("modules/lead/api/sales-lead.controller", "SalesLeadController");
const SalesCommentService = klass("modules/lead/service/sales-comment.service", "SalesCommentService");
const SalesCommentController = klass("modules/lead/api/sales-comment.controller", "SalesCommentController");
const SalesCommentStorageService = klass("common/utils/minio/sales-comment-storage.service", "SalesCommentStorageService");
const LeadExpertCallService = klass("modules/lead/service/lead-expert-call.service", "LeadExpertCallService");
const SalesResponsibleService = klass("modules/lead/service/sales-responsible.service", "SalesResponsibleService");
const SalesResponsibleController = klass("modules/lead/api/sales-responsible.controller", "SalesResponsibleController");
const ExpertLeadService = klass("modules/lead/service/expert-lead.service", "ExpertLeadService");
const MinioService = klass("common/utils/minio/minio.service", "MinioService");
const JwtAuthGuard = klass("modules/admin/auth/rbac/auth.guard", "JwtAuthGuard");
const RolesGuard = klass("modules/admin/auth/rbac/roles.guard", "RolesGuard");
const url = new URL(process.env.DATABASE_URL ?? ""),
  endpoint = new URL(process.env.MINIO_TEST_ENDPOINT ?? "");
assert(["localhost", "127.0.0.1"].includes(url.hostname) && url.pathname.endsWith("_test"));
assert(endpoint.hostname === "127.0.0.1" && endpoint.protocol === "http:" && endpoint.port);
assert(process.env.MINIO_TEST_ACCESS_KEY?.startsWith("test-") && process.env.MINIO_TEST_RUN_ID);
const db: Database = new PrismaService();
const base = `sc-${process.env.MINIO_TEST_RUN_ID}`;
const minio = new MinioService(
  new ConfigService({
    AWS_BUCKET_NAME: base,
    AWS_MINIO_ENDPOINT: endpoint.toString(),
    AWS_ACCESS_KEY_ID: process.env.MINIO_TEST_ACCESS_KEY,
    AWS_SECRET_ACCESS_KEY: process.env.MINIO_TEST_SECRET_KEY,
  }),
);
const storage = new SalesCommentStorageService(minio);
const bucket = `${base}-sales-comments`;
const client = minio.getS3Client(),
  send = client.send.bind(client);
let failPutAt = 0,
  puts = 0,
  failDelete = false;
client.send = async (command: any, options?: any) => {
  if (command instanceof PutObjectCommand && ++puts === failPutAt) throw new Error("Synthetic PUT failure");
  if (command instanceof DeleteObjectCommand && failDelete) throw new Error("Synthetic DELETE failure");
  return send(command, options);
};
const realtime = { emitLeadUpdated() {}, emitExpertLeadUpdated() {}, emitNotification() {} };
const repo = new SalesLeadRepository(db);
const comments = new SalesCommentService(db, repo, storage, realtime);
let app: INestApplication, manager: number, other: number, director: number, company: number, expert: number, admin: number;
const jwt = new JwtService(),
  secret = randomUUID(),
  oldSecret = process.env.JWT_SECRET;
const pdf = readFileSync("test/fixtures/student-documents/blank.pdf"),
  png = readFileSync("test/fixtures/student-documents/pixel.png");
const api = (actor: number, method: "get" | "post" | "patch" | "delete", path: string) =>
  request(app.getHttpServer())
    [method](`/api/v1${path}`)
    .set("Authorization", `Bearer ${jwt.sign({ sub: actor }, { secret })}`);
const newLead = () => db.lead.create({ data: { assignedSalesManagerId: manager, assignedExpertUserId: expert, salesStage: "ASSIGNED", phoneNumber: "+77001234567" } });
const post = (id: number, text?: string, requestId = randomUUID(), actor = manager) => {
  const req = api(actor, "post", `/sales/leads/${id}/comments`).field("requestId", requestId);
  return text === undefined ? req : req.field("text", text);
};
const pin = (id: number, activityId: number, pinned: boolean, actor = manager) => api(actor, "patch", `/sales/leads/${id}/activities/${activityId}/pin`).send({ pinned });
const history = (id: number, actor = manager) => api(actor, "get", `/sales/leads/${id}/activities`);
const download = (id: number, commentId: number, attachmentId: string, actor = manager) =>
  api(actor, "get", `/sales/leads/${id}/comments/${commentId}/attachments/${attachmentId}/download`);
const attach = (req: request.Test, buffer = pdf, name = "note.pdf", contentType = "application/pdf") => req.attach("files", buffer, { filename: name, contentType });
const objects = async () => new Set((await client.send(new ListObjectsV2Command({ Bucket: bucket }))).Contents?.map(row => row.Key) ?? []);
before(async () => {
  process.env.JWT_SECRET = secret;
  await db.$connect();
  await storage.ensurePrivateBucket();
  await db.role.upsert({ where: { code: "EXPERT" }, create: { code: "EXPERT", name: "Expert" }, update: {} });
  await db.role.update({ where: { code: "EXPERT" }, data: { permissions: { connect: { code: "EXPERT_LEAD_CALLS_RESPOND" } } } });
  const user = async (code: string) =>
    (await db.user.create({ data: { firstname: "Comment", lastname: "Fixture", email: `${randomUUID()}@example.test`, password: "unused", role: { connect: { code } } } })).id;
  await db.role.upsert({ where: { code: "ADMIN" }, create: { code: "ADMIN", name: "Admin" }, update: {} });
  [manager, other, director, company, expert, admin] = await Promise.all([
    user("SALES_MANAGER"),
    user("SALES_MANAGER"),
    user("SALES_DIRECTOR"),
    user("COMPANY_DIRECTOR"),
    user("EXPERT"),
    user("ADMIN"),
  ]);
  const module = await Test.createTestingModule({
    controllers: [SalesLeadController, SalesResponsibleController, SalesCommentController],
    providers: [
      { provide: SalesLeadService, useValue: new SalesLeadService(repo, {}, realtime, { schedule: async () => {} }) },
      { provide: LeadExpertCallService, useValue: {} },
      { provide: SalesResponsibleService, useValue: new SalesResponsibleService(db, realtime, { invalidateUsers: async () => {}, synchronizeUsers: async () => {} }) },
      { provide: SalesCommentService, useValue: comments },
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
  client.destroy();
  await db.$disconnect();
  if (oldSecret === undefined) delete process.env.JWT_SECRET;
  else process.env.JWT_SECRET = oldSecret;
});

test("text-only comment persists author, immutable content and safe history", async () => {
  const lead = await newLead();
  const result = (await post(lead.id, "  Обсудили документы  ").expect(201)).body;
  assert.equal(result.type, "LEAD_COMMENT_CREATED");
  assert.equal(result.leadId, lead.id);
  assert.equal(result.actorUserId, manager);
  assert(result.createdAt);
  assert.equal(result.pinnedAt, null);
  assert.equal(result.metadata.text, "Обсудили документы");
  assert.deepEqual(result.metadata.attachments, []);
  assert.equal(result.actorUser.id, manager);
  assert((await history(lead.id).expect(200)).body.data.some((row: { activityId: number }) => row.activityId === result.id));
  await api(manager, "patch", `/sales/leads/${lead.id}/comments/${result.id}`).send({ text: "Changed" }).expect(404);
  await api(manager, "delete", `/sales/leads/${lead.id}/comments/${result.id}`).expect(404);
});

test("text and multiple files round-trip through real private MinIO; no object keys leak", async () => {
  const lead = await newLead();
  const comment = (await attach(attach(post(lead.id, "Материалы встречи")), png, "picture.png", "image/png").expect(201)).body;
  assert.equal(comment.metadata.attachments.length, 2);
  assert.deepEqual(
    comment.metadata.attachments.map((file: any) => file.originalName),
    ["note.pdf", "picture.png"],
  );
  const privateRow = await db.leadActivity.findUniqueOrThrow({ where: { id: comment.id } });
  const stored = (privateRow.metadata as any).attachments;
  assert(stored.every((file: any) => file.fileKey.startsWith("comments/")));
  for (const file of stored) {
    assert(!JSON.stringify(comment).includes(file.fileKey));
    assert(!JSON.stringify((await history(lead.id).expect(200)).body).includes(file.fileKey));
    const response = await fetch(new URL(`${bucket}/${file.fileKey}`, endpoint));
    await response.body?.cancel();
    assert([401, 403].includes(response.status));
  }
  const file = comment.metadata.attachments[0];
  assert.equal(file.sizeBytes, pdf.length);
  assert.equal(file.mimeType, "application/pdf");
  const response = await download(lead.id, comment.id, file.id).expect(200);
  assert.deepEqual(response.body, pdf);
  assert.match(response.headers["content-disposition"], /note\.pdf/);
  assert.equal(response.headers["cache-control"], "private, no-store");
  assert.equal(response.headers["x-content-type-options"], "nosniff");
  assert(!JSON.stringify((await new ExpertLeadService(db, realtime).detail(expert, lead.id)).activities).includes(stored[0].fileKey));
});

test("files-only publication and every agreed format use real content validation", async () => {
  for (const [name, mime] of [
    ["blank.pdf", "application/pdf"],
    ["pixel.jpg", "image/jpeg"],
    ["pixel.png", "image/png"],
    ["synthetic-legacy.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
  ]) {
    const lead = await newLead(),
      buffer = readFileSync(`test/fixtures/student-documents/${name}`);
    const result = (await attach(post(lead.id), buffer, name, mime).expect(201)).body;
    assert.equal(result.metadata.text, null);
    assert.equal(result.metadata.attachments[0].sizeBytes, buffer.length);
  }
});

test("empty, forged MIME/extension and unexpected fields cannot create comments or objects", async () => {
  const lead = await newLead(),
    before = await objects();
  await post(lead.id).expect(400);
  await post(lead.id, "   ").expect(400);
  await attach(post(lead.id), Buffer.from("not a PDF"), "fake.pdf").expect(400);
  await attach(post(lead.id), png, "fake.pdf").expect(400);
  await attach(post(lead.id), pdf, "fake.png").expect(400);
  await api(manager, "post", `/sales/leads/${lead.id}/comments`).send({ requestId: randomUUID(), text: "Valid", actorUserId: other }).expect(201);
  const row = await db.leadActivity.findFirstOrThrow({ where: { leadId: lead.id } });
  assert.equal(row.actorUserId, manager);
  assert.deepEqual(await objects(), before);
});

test("per-file, file-count and aggregate limits are enforced before storage writes", async () => {
  const lead = await newLead(),
    before = await objects();
  let count = post(lead.id);
  for (let i = 0; i < 6; i++) count = attach(count, pdf, `file-${i}.pdf`);
  await count.expect(400);
  await attach(post(lead.id), Buffer.alloc(50 * 1024 * 1024 + 1), "large.pdf").expect(413);
  let total = post(lead.id);
  for (let i = 0; i < 3; i++) total = attach(total, Buffer.alloc(35 * 1024 * 1024), `total-${i}.pdf`);
  await total.expect(413);
  assert.equal(await db.leadActivity.count({ where: { leadId: lead.id } }), 0);
  assert.deepEqual(await objects(), before);
});

test("several pins are shared, independently reversible and idempotent; existing history content stays intact", async () => {
  const lead = await newLead();
  const a = (await post(lead.id, "Первый").expect(201)).body,
    b = (await post(lead.id, "Второй").expect(201)).body;
  const taskEvent = await db.leadActivity.create({
    data: { leadId: lead.id, actorUserId: manager, type: "LEAD_TASK_CREATED", metadata: { taskId: 78, title: "Historical task" }, createdAt: new Date("2020-01-01") },
  });
  const before = await db.leadActivity.findUniqueOrThrow({ where: { id: a.id } });
  await pin(lead.id, a.id, true).expect(200);
  await pin(lead.id, b.id, true).expect(200);
  await pin(lead.id, taskEvent.id, true).expect(200);
  const pinned = (await pin(lead.id, a.id, true).expect(200)).body;
  assert(pinned.pinnedAt);
  const feed = (await history(lead.id, director).expect(200)).body.data;
  assert.deepEqual(new Set(feed.filter((row: any) => row.pinnedAt).map((row: any) => row.activityId)), new Set([a.id, b.id, taskEvent.id]));
  assert(feed.slice(0, 3).every((row: any) => row.pinnedAt));
  await pin(lead.id, a.id, false).expect(200);
  await pin(lead.id, a.id, false).expect(200);
  const after = await db.leadActivity.findUniqueOrThrow({ where: { id: a.id } });
  assert.deepEqual(after.metadata, before.metadata);
  assert.equal(+after.createdAt, +before.createdAt);
  assert((await db.leadActivity.findUniqueOrThrow({ where: { id: b.id } })).pinnedAt);
  assert.equal(await db.leadActivity.count({ where: { leadId: lead.id } }), 3);
});

test("a request ID replays text/files without re-upload; conflicting content is rejected", async () => {
  const lead = await newLead(),
    id = randomUUID();
  const first = (await attach(post(lead.id, "Same", id)).expect(201)).body;
  const before = await objects(),
    putCount = puts;
  const second = (await attach(post(lead.id, "Same", id)).expect(201)).body;
  assert.equal(second.id, first.id);
  assert.equal(puts, putCount);
  assert.deepEqual(await objects(), before);
  await attach(post(lead.id, "Different", id)).expect(409);
  await attach(post(lead.id, "Same", id), png, "picture.png", "image/png").expect(409);
  assert.equal(await db.leadActivity.count({ where: { leadId: lead.id } }), 1);
});

test("concurrent publication yields one comment and one retained set of attachments", async () => {
  const lead = await newLead(),
    id = randomUUID(),
    before = await objects();
  const replies = await Promise.all([attach(post(lead.id, "Concurrent", id)), attach(post(lead.id, "Concurrent", id))]);
  assert.deepEqual(
    replies.map(reply => reply.status),
    [201, 201],
    JSON.stringify(replies.map(reply => [reply.status, reply.body.message])),
  );
  assert.equal(replies[0].body.id, replies[1].body.id);
  assert.equal(await db.leadActivity.count({ where: { leadId: lead.id } }), 1);
  assert.equal((await objects()).size - before.size, 1);
});

test("failure uploading one file does not publish partial content and compensates completed uploads", async () => {
  const lead = await newLead(),
    before = await objects();
  failPutAt = puts + 2;
  try {
    await attach(attach(post(lead.id, "Failure")), png, "picture.png", "image/png").expect(503);
  } finally {
    failPutAt = 0;
  }
  assert.equal(await db.leadActivity.count({ where: { leadId: lead.id } }), 0);
  assert.deepEqual(await objects(), before);
});

test("database failure after successful uploads compensates all objects and allows retry", async () => {
  const lead = await newLead(),
    id = randomUUID(),
    before = await objects();
  await db.$executeRawUnsafe(
    `CREATE FUNCTION test_reject_comment() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.type='LEAD_COMMENT_CREATED' THEN RAISE EXCEPTION 'Synthetic publication failure'; END IF; RETURN NEW; END; $$`,
  );
  await db.$executeRawUnsafe(`CREATE TRIGGER test_comment_failure BEFORE INSERT ON "LeadActivity" FOR EACH ROW EXECUTE FUNCTION test_reject_comment()`);
  try {
    await attach(attach(post(lead.id, "Failure", id)), png, "picture.png", "image/png").expect(500);
  } finally {
    await db.$executeRawUnsafe(`DROP TRIGGER test_comment_failure ON "LeadActivity"`);
    await db.$executeRawUnsafe(`DROP FUNCTION test_reject_comment()`);
  }
  assert.equal(await db.leadActivity.count({ where: { leadId: lead.id } }), 0);
  assert.deepEqual(await objects(), before);
  await attach(post(lead.id, "Failure", id)).expect(201);
});

test("failed compensation retains a durable journal and restart recovery deletes only rolled-back objects", async () => {
  const lead = await newLead(),
    before = await objects();
  failPutAt = puts + 2;
  failDelete = true;
  try {
    await attach(attach(post(lead.id, "Recovery")), png, "picture.png", "image/png").expect(503);
  } finally {
    failPutAt = 0;
    failDelete = false;
  }
  assert(comments);
  assert(await db.auditLog.count({ where: { entityType: "SalesCommentUpload", entityId: lead.id, details: { path: ["state"], equals: "ROLLED_BACK" } } }));
  await comments.recoverRolledBackUploads();
  assert.deepEqual(await objects(), before);
  assert.equal(await db.leadActivity.count({ where: { leadId: lead.id } }), 0);
});

test("restart recovery reaches later pages even when the first rollback cannot be cleaned", async () => {
  const lead = await newLead();
  const keys = Array.from({ length: 101 }, () => `comments/${randomUUID()}`);
  const last = keys[keys.length - 1];
  await send(new PutObjectCommand({ Bucket: bucket, Key: last, Body: pdf }));
  await db.auditLog.createMany({
    data: keys.map((fileKey, index) => ({
      entityType: "SalesCommentUpload",
      action: "SALES_COMMENT_UPLOAD_PENDING",
      entityId: lead.id,
      userId: manager,
      details: { operationId: randomUUID(), fileKey: index === 0 ? "invalid-key" : fileKey, state: "ROLLED_BACK" },
    })),
  });
  await comments.recoverRolledBackUploads();
  const entries = await db.auditLog.findMany({ where: { entityType: "SalesCommentUpload", entityId: lead.id }, orderBy: { id: "asc" } });
  assert.equal(entries.length, 101);
  assert.equal((entries[0].details as { state: string }).state, "ROLLED_BACK");
  assert(entries.slice(1).every(row => (row.details as { state: string }).state === "CLEANED"));
  assert(!(await objects()).has(last));
});

test("foreign managers, the common pool and ID substitution cannot read, publish, pin or download", async () => {
  const lead = await newLead(),
    foreign = await newLead();
  const comment = (await attach(post(lead.id, "Private")).expect(201)).body,
    attachment = comment.metadata.attachments[0];
  await post(lead.id, "Denied", randomUUID(), other).expect(404);
  await history(lead.id, other).expect(404);
  await pin(lead.id, comment.id, true, other).expect(404);
  await pin(foreign.id, comment.id, true).expect(404);
  await download(lead.id, comment.id, attachment.id, other).expect(404);
  await download(foreign.id, comment.id, attachment.id).expect(404);
  await download(lead.id, comment.id, randomUUID()).expect(404);
  const pool = await db.lead.create({ data: { salesStage: "UNPROCESSED" } });
  await post(pool.id, "Denied").expect(404);
  await history(pool.id).expect(404);
  const preview = (await api(manager, "get", `/sales/leads/${pool.id}`).expect(200)).body;
  assert(!JSON.stringify(preview).includes("Private"));
});

test("administrators and directors read safely without commercial mutation rights; the assigned expert also receives safe metadata", async () => {
  const lead = await newLead(),
    comment = (await attach(post(lead.id, "Managers only write")).expect(201)).body;
  for (const actor of [director, company, expert, admin]) {
    assert((await history(lead.id, actor).expect(200)).body.data.some((row: any) => row.activityId === comment.id));
    await download(lead.id, comment.id, comment.metadata.attachments[0].id, actor).expect(200);
    await post(lead.id, "Denied", randomUUID(), actor).expect(403);
    await pin(lead.id, comment.id, true, actor).expect(403);
  }
});

test("reassignment revokes the former owner's attachment access and preserves the comment and original author", async () => {
  const lead = await newLead(),
    comment = (await attach(post(lead.id, "Before transfer")).expect(201)).body;
  await api(director, "patch", `/sales/leads/${lead.id}/responsible`).send({ requestId: randomUUID(), expectedManagerId: manager, managerId: other }).expect(200);
  await history(lead.id).expect(404);
  await download(lead.id, comment.id, comment.metadata.attachments[0].id).expect(404);
  const transferred = (await history(lead.id, other).expect(200)).body.data.find((row: any) => row.activityId === comment.id);
  assert.equal(transferred.actor.id, manager);
  await download(lead.id, comment.id, comment.metadata.attachments[0].id, other).expect(200);
});

test("permissions revoked during file upload prevent publication and trigger compensation", async () => {
  const lead = await newLead(),
    before = await objects();
  const original = storage.uploadPrivateDocument.bind(storage);
  let switched = false;
  storage.uploadPrivateDocument = async (...args: any[]) => {
    const result = await original(...args);
    if (!switched) {
      await db.lead.update({ where: { id: lead.id }, data: { assignedSalesManagerId: other } });
      switched = true;
    }
    return result;
  };
  try {
    await attach(post(lead.id, "Race")).expect(404);
  } finally {
    storage.uploadPrivateDocument = original;
  }
  assert(switched, "The owner must actually change after the object has been uploaded");
  assert.equal(await db.leadActivity.count({ where: { leadId: lead.id } }), 0);
  assert.deepEqual(await objects(), before);
});

test("Swagger exposes multipart arrays, immutable content, pin controls and binary download", () => {
  const doc = SwaggerModule.createDocument(app, new DocumentBuilder().addBearerAuth().build());
  const create: any = doc.paths["/api/v1/sales/leads/{id}/comments"]?.post;
  assert(create);
  assert(create.requestBody.content["multipart/form-data"].schema.properties.files.items.format === "binary");
  assert(doc.paths["/api/v1/sales/leads/{id}/activities/{activityId}/pin"]?.patch);
  assert(doc.paths["/api/v1/sales/leads/{id}/comments/{commentId}/attachments/{attachmentId}/download"]?.get);
});

test("an uncertain COMMIT acknowledgement preserves published objects and retry recovers the same comment", async () => {
  const lead = await newLead(),
    before = await objects(),
    requestId = randomUUID();
  const ambiguous = new Proxy(db, {
    get(target, key) {
      if (key === "$transaction")
        return async (...args: any[]) => {
          await (target.$transaction as any)(...args);
          throw new Error("Synthetic lost COMMIT acknowledgement");
        };
      return Reflect.get(target, key);
    },
  });
  const service = new SalesCommentService(ambiguous, repo, storage, realtime);
  await assert.rejects(
    service.create(manager, lead.id, { requestId, text: "Committed" }, [{ buffer: pdf, size: pdf.length, mimetype: "application/pdf", originalname: "note.pdf" }]),
  );
  assert.equal(await db.leadActivity.count({ where: { leadId: lead.id, type: "LEAD_COMMENT_CREATED" } }), 1);
  assert.equal((await objects()).size, before.size + 1);
  const replay = (await attach(post(lead.id, "Committed", requestId)).expect(201)).body;
  await download(lead.id, replay.id, replay.metadata.attachments[0].id).expect(200);
  assert.equal((await objects()).size, before.size + 1);
});

test("UTF-8 original filenames survive multipart parsing and download headers safely", async () => {
  const lead = await newLead(),
    originalName = "Договор Алматы.pdf";
  const result = (await attach(post(lead.id), pdf, originalName).expect(201)).body;
  assert.equal(result.metadata.attachments[0].originalName, originalName);
  const response = await download(lead.id, result.id, result.metadata.attachments[0].id).expect(200);
  assert.match(response.headers["content-disposition"], /filename\*=UTF-8''/i);
  assert(response.headers["content-disposition"].includes(encodeURIComponent(originalName)));
});
