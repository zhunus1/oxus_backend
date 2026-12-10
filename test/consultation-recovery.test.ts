/** Run only on an isolated, migrated loopback PostgreSQL. Exercise the actual operator command. */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { after, before, test } from "node:test";
import { promisify } from "node:util";
import type { LeadExpertCallStatus } from "../generated/prisma/client";
import type { PrismaService as Database } from "../src/database/prisma.service";

const url = new URL(process.env.DATABASE_URL ?? "");
assert(["localhost", "127.0.0.1"].includes(url.hostname) && !url.search && url.pathname.endsWith("_test"));
const built = createRequire(resolve("package.json"));
const db: Database = new (built("./dist/src/database/prisma.service.js").PrismaService)();
const cli = "dist/src/prisma/recover-sales-consultations.js";
const exec = promisify(execFile);
interface Entry {
  callId: number;
  leadId: number;
  expertUserId: number;
  startTime: string;
  reservedUntil: string;
  status: string;
  missing: { reserve: boolean; tasks: string[]; reminders: string[] };
  conflicts: { source: string; id: number }[];
}
async function run(...args: string[]) {
  const { stdout } = await exec(process.execPath, [cli, ...args]);
  return stdout
    .trim()
    .split("\n")
    .map(line => JSON.parse(line) as Entry);
}
const future = () => new Date(Date.now() + 3 * 86400000);
const minutes = (date: Date, count: number) => new Date(+date + count * 60000);
let manager: number;
async function staff(role: string) {
  return db.user.create({ data: { firstname: "Fixture", lastname: "Staff", email: randomUUID() + "@example.test", password: "unused", role: { connect: { code: role } } } });
}
async function expert() {
  const user = await staff("EXPERT");
  return db.consultantProfile.create({ data: { userId: user.id } });
}
async function call(expertUserId: number, startTime = future(), status: LeadExpertCallStatus = "CONFIRMED", reservedUntil: Date | null = null, shortNotice = false) {
  const lead = await db.lead.create({ data: { assignedSalesManagerId: manager, assignedExpertUserId: expertUserId } });
  return db.leadExpertCall.create({
    data: { leadId: lead.id, expertUserId, salesManagerId: manager, startTime, endTime: minutes(startTime, 60), status, reservedUntil, shortNotice },
  });
}
async function state(id: number) {
  const record = await db.leadExpertCall.findUniqueOrThrow({ where: { id } });
  return {
    record,
    tasks: await db.leadTask.findMany({ where: { leadId: record.leadId }, orderBy: { id: "asc" } }),
    logs: await db.notificationLog.findMany({ where: { leadId: record.leadId }, orderBy: { id: "asc" } }),
  };
}
before(async () => {
  await db.role.upsert({ where: { code: "EXPERT" }, create: { code: "EXPERT", name: "Expert" }, update: {} });
  manager = (await staff("SALES_MANAGER")).id;
});
after(() => db.$disconnect());

test("default preview is read-only; concurrent apply restores once and subsequent apply changes nothing", async () => {
  const c = await call((await expert()).userId);
  const original = await state(c.id);
  const preview = (await run()).find(row => row.callId === c.id)!;
  assert.equal(preview.status, "planned");
  assert.equal(preview.missing.reserve, true);
  assert.equal(preview.missing.tasks.length, 3);
  assert.equal(preview.missing.reminders.length, 4);
  assert.deepEqual(await state(c.id), original);
  const parallel = await Promise.all([run("--apply"), run("--apply")]);
  assert.deepEqual(parallel.map(rows => rows.find(row => row.callId === c.id)!.status).sort(), ["restored", "unchanged"]);
  const result = await state(c.id);
  assert.deepEqual(result.record, { ...original.record, reservedUntil: minutes(c.startTime, 75) });
  assert.equal(result.tasks.length, 3);
  assert.equal(result.logs.length, 4);
  assert.deepEqual(result.logs.find(log => log.type === "LEAD_TASK_OVERDUE")?.scheduledFor, c.endTime);
  assert(result.logs.every(log => log.status === "PENDING" && log.scheduledFor > new Date()));
  assert(!result.logs.some(log => log.type === "LEAD_EXPERT_CALL_ASSIGNED"));
  await run("--apply");
  assert.deepEqual(await state(c.id), result);
});

test("partial work retains completed tasks, amended deadlines, original deliveries and open rebooking", async () => {
  const c = await call((await expert()).userId);
  const prefix = `CALL:${c.id}:1:`;
  const day = await db.leadTask.create({
    data: { leadId: c.leadId, expertCallId: c.id, automationKey: prefix + "CONFIRM_DAY_BEFORE", assigneeId: manager, title: "Done", dueAt: future(), completedAt: new Date() },
  });
  const amended = minutes(c.startTime, -110);
  const two = await db.leadTask.create({
    data: { leadId: c.leadId, expertCallId: c.id, automationKey: prefix + "CONFIRM_TWO_HOURS_BEFORE", assigneeId: manager, title: "Adjusted", dueAt: amended },
  });
  const rebook = await db.leadTask.create({ data: { leadId: c.leadId, automationKey: "CALL:0:1:REBOOK", assigneeId: manager, title: "Rebook", dueAt: future() } });
  const mail = await db.notificationLog.create({
    data: {
      leadId: c.leadId,
      userId: c.expertUserId,
      channel: "EMAIL",
      content: "",
      status: "SENT",
      type: "LEAD_EXPERT_CALL_REMINDER",
      deliveryKey: "existing-" + randomUUID(),
      scheduledFor: minutes(c.startTime, -10),
      metadata: { callId: c.id, startTime: c.startTime.toISOString(), endTime: c.endTime.toISOString() },
    },
  });
  const prior = await state(c.id);
  await run("--apply");
  const result = await state(c.id);
  for (const original of [day, two, rebook])
    assert.deepEqual(
      result.tasks.find(task => task.id === original.id),
      original,
    );
  assert.deepEqual(
    result.logs.find(log => log.id === mail.id),
    mail,
  );
  for (const saved of prior.logs)
    assert.deepEqual(
      result.logs.find(log => log.id === saved.id),
      saved,
    );
  const added = result.logs.filter(log => !prior.logs.some(old => old.id === log.id));
  assert.equal(added.length, 2);
  assert.equal(added.find(log => log.type === "LEAD_CONSULTATION_CONFIRMATION_REMINDER")?.scheduledFor.toISOString(), amended.toISOString());
  assert.deepEqual(added.find(log => log.type === "LEAD_TASK_OVERDUE")?.scheduledFor, c.endTime);
  assert.equal(result.tasks.length, 4);
});

test("all conflicting reservations are reported symmetrically including buffer-only overlaps, end boundaries are free", async () => {
  const e = await expert(),
    start = future();
  const a = await call(e.userId, start),
    b = await call(e.userId, minutes(start, 65)),
    c = await call(e.userId, minutes(start, 130), "REQUESTED", minutes(start, 205));
  const d = await call(e.userId, minutes(start, 205));
  const regular = await db.consultation.create({ data: { consultantProfileId: e.id, clientId: manager, startTime: minutes(start, 62), endTime: minutes(start, 63) } });
  const beforeRows = await Promise.all([a, b, c].map(row => state(row.id)));
  const rows = await run("--apply");
  for (const [i, item] of [a, b, c].entries()) {
    const report = rows.find(row => row.callId === item.id)!;
    assert.equal(report.status, "conflict");
    assert.equal(report.leadId, item.leadId);
    assert.equal(report.expertUserId, e.userId);
    assert.equal(report.startTime, item.startTime.toISOString());
    assert.equal(report.reservedUntil, minutes(item.startTime, 75).toISOString());
    assert(report.missing.tasks.length > 0);
    const ids = report.conflicts.map(ref => ref.source + ":" + ref.id).sort();
    assert.deepEqual(
      ids,
      (i === 0 ? ["LeadExpertCall:" + b.id, "Consultation:" + regular.id] : i === 1 ? ["LeadExpertCall:" + a.id, "LeadExpertCall:" + c.id] : ["LeadExpertCall:" + b.id]).sort(),
    );
    assert.deepEqual(await state(item.id), beforeRows[i]);
  }
  assert.equal(rows.find(row => row.callId === d.id)?.status, "restored");
});

test("apply rechecks changed bookings; past and inactive calls are untouched and elapsed reminders are omitted", async () => {
  const e = await expert();
  const c = await call(e.userId);
  const old = await call(e.userId, minutes(new Date(), -200));
  const ended = await call(e.userId, future(), "COMPLETED");
  const declined = await call(e.userId, future(), "DECLINED");
  const first = await run("--dry-run");
  assert.equal(first.find(row => row.callId === c.id)?.status, "planned");
  await db.leadExpertCall.update({ where: { id: c.id }, data: { status: "CANCELLED" } });
  const beforeRows = await Promise.all([old, ended, declined, c].map(item => state(item.id)));
  const imminent = await call(e.userId, minutes(new Date(), 5));
  const short = await call(e.userId, minutes(new Date(), 100), "REQUESTED", null, true);
  const rows = await run("--apply");
  for (const [i, item] of [old, ended, declined, c].entries()) {
    assert(!rows.some(row => row.callId === item.id));
    assert.deepEqual(await state(item.id), beforeRows[i]);
  }
  const imminentLogs = (await state(imminent.id)).logs;
  assert.deepEqual(
    imminentLogs.map(log => log.type),
    ["LEAD_TASK_OVERDUE"],
  );
  assert.deepEqual(imminentLogs[0].scheduledFor, imminent.endTime);
  const urgent = await state(short.id);
  assert.equal(urgent.tasks.length, 0);
  assert.deepEqual(
    urgent.logs.map(log => log.type),
    ["LEAD_EXPERT_CALL_REMINDER"],
  );
});

test("database write failure rolls back reserve, tasks and reminders for the affected booking", async () => {
  const c = await call((await expert()).userId);
  const original = await state(c.id);
  await db.$executeRawUnsafe(`ALTER TABLE "NotificationLog" ADD CONSTRAINT task09_fail_reminder CHECK ("leadId" <> ${c.leadId}) NOT VALID`);
  try {
    await assert.rejects(run("--apply"));
    assert.deepEqual(await state(c.id), original);
  } finally {
    await db.$executeRawUnsafe('ALTER TABLE "NotificationLog" DROP CONSTRAINT task09_fail_reminder');
  }
  await run("--apply");
  assert.equal((await state(c.id)).tasks.length, 3);
});

test("an existing meeting task with no end-of-meeting alert gets one future alert across concurrent runs", async () => {
  const start = future();
  const c = await call((await expert()).userId, start, "CANCELLED", minutes(start, 75));
  const task = await db.leadTask.create({
    data: { leadId: c.leadId, expertCallId: c.id, assigneeId: c.expertUserId, dueAt: start, title: "Meeting", automationKey: `CALL:${c.id}:1:MEETING` },
  });
  assert.equal(await db.notificationLog.count({ where: { taskId: task.id } }), 0);
  await db.leadExpertCall.update({ where: { id: c.id }, data: { status: "CONFIRMED" } });
  await Promise.all([run("--apply"), run("--apply")]);
  const notices = await db.notificationLog.findMany({ where: { taskId: task.id } });
  assert.equal(notices.length, 1);
  assert.equal(notices[0].type, "LEAD_TASK_OVERDUE");
  assert.deepEqual(notices[0].scheduledFor, c.endTime);
  assert.deepEqual(await db.leadTask.findUniqueOrThrow({ where: { id: task.id } }), task);
});

test("reserve-only repair preserves legacy meeting length, persisted work and all delivery history", async () => {
  const start = future();
  const c = await call((await expert()).userId, start);
  await db.leadExpertCall.update({ where: { id: c.id }, data: { endTime: minutes(start, 30) } });
  await run("--apply");
  await db.leadExpertCall.update({ where: { id: c.id }, data: { reservedUntil: null } });
  const original = await state(c.id);
  const [row] = (await run("--dry-run")).filter(item => item.callId === c.id);
  assert.deepEqual(row.missing, { reserve: true, tasks: [], reminders: [] });
  await run("--apply");
  const result = await state(c.id);
  assert.deepEqual(result, { ...original, record: { ...original.record, reservedUntil: minutes(start, 75) } });
});

test("a reservation added after preview and a held consultation's remaining buffer prevent apply", async () => {
  const e = await expert(),
    start = future();
  const a = await call(e.userId, start);
  const original = await state(a.id);
  assert.equal((await run()).find(row => row.callId === a.id)?.status, "planned");
  const previous = await call(e.userId, minutes(start, -65), "COMPLETED", minutes(start, 10));
  await db.leadExpertCall.update({ where: { id: previous.id }, data: { outcome: "FOLLOW_UP" } });
  const report = (await run("--apply")).find(row => row.callId === a.id)!;
  assert.equal(report.status, "conflict");
  assert.deepEqual(report.conflicts, [{ source: "LeadExpertCall", id: previous.id }]);
  assert.deepEqual(await state(a.id), original);
});

test("recovery respects contact restrictions and does not reassign ambiguous work", async () => {
  const c = await call((await expert()).userId);
  const phone = "+77070000019";
  await db.lead.update({ where: { id: c.leadId }, data: { phoneNumber: phone } });
  await db.salesContactRestriction.create({ data: { contactKey: "PHONE:" + phone, originLeadId: c.leadId, createdById: manager, reason: "Fixture" } });
  const mismatch = await call((await expert()).userId);
  await db.lead.update({ where: { id: mismatch.leadId }, data: { assignedSalesManagerId: null } });
  const original = await state(mismatch.id);
  const rows = await run("--apply");
  assert.equal(rows.find(row => row.callId === mismatch.id)?.status, "review");
  assert.deepEqual(await state(mismatch.id), original);
  const result = await state(c.id);
  assert.deepEqual(
    result.tasks.map(row => row.assigneeId),
    [c.expertUserId],
  );
  assert(result.logs.every(row => row.userId === c.expertUserId));
});

test("rescheduled booking restores confirmations from its actual revision without replaying old notices", async () => {
  const e = await expert();
  const start = minutes(new Date(), 40);
  const c = await call(e.userId, start, "REQUESTED", minutes(start, 75));
  const bookedAt = minutes(start, -36 * 60);
  await db.leadExpertCall.update({ where: { id: c.id }, data: { scheduleVersion: 2 } });
  await db.leadActivity.create({
    data: {
      leadId: c.leadId,
      type: "EXPERT_CALL_UPDATED",
      createdAt: bookedAt,
      metadata: {
        callId: c.id,
        previousStartTime: minutes(start, 180).toISOString(),
        previousEndTime: minutes(start, 240).toISOString(),
        previousExpertUserId: e.userId,
        expertUserId: e.userId,
        startTime: start.toISOString(),
        endTime: c.endTime.toISOString(),
      },
    },
  });
  const obsolete = await db.notificationLog.create({
    data: {
      userId: e.userId,
      leadId: c.leadId,
      channel: "EMAIL",
      type: "LEAD_EXPERT_CALL_REMINDER",
      content: "",
      status: "CANCELLED",
      scheduledFor: minutes(start, -10),
      createdAt: minutes(bookedAt, -180),
      metadata: { callId: c.id, startTime: start.toISOString(), endTime: c.endTime.toISOString() },
    },
  });
  await run("--apply");
  const result = await state(c.id);
  assert.deepEqual(result.tasks.find(t => t.automationKey?.endsWith(":CONFIRM_DAY_BEFORE"))?.dueAt, minutes(start, -24 * 60));
  assert(!result.logs.some(log => log.type === "LEAD_CONSULTATION_CONFIRMATION_REMINDER"));
  assert.deepEqual(
    result.logs.find(log => log.id === obsolete.id),
    obsolete,
  );
  assert.equal(result.logs.filter(log => log.type === "LEAD_EXPERT_CALL_REMINDER" && log.status === "PENDING").length, 1);
  await run("--apply");
  assert.deepEqual(await state(c.id), result);
});

test("a historical duration leaving less than the brief buffer goes to the director unchanged", async () => {
  const c = await call((await expert()).userId);
  await db.leadExpertCall.update({ where: { id: c.id }, data: { endTime: minutes(c.startTime, 70) } });
  const original = await state(c.id);
  const report = (await run("--apply")).find(row => row.callId === c.id);
  assert.equal(report?.status, "review");
  assert.deepEqual(await state(c.id), original);
});
