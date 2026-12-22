/** Run after nest build with DATABASE_URL pointing to a disposable local *_test database. */
import "reflect-metadata";
import { bookingQualification, plannedParticipants } from "./sales-fixtures";
import { wazzupOff } from "./wazzup-off.fixture";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { after, before, test } from "node:test";
import { Logger, ValidationPipe, type INestApplication } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { JwtService } from "@nestjs/jwt";
import { Test } from "@nestjs/testing";
import request from "supertest";
import type { PrismaService as PrismaServiceType } from "../src/database/prisma.service";

const built = createRequire(resolve("package.json"));
const { PrismaService } = built("./dist/src/database/prisma.service.js");
const { JwtAuthGuard } = built("./dist/src/modules/admin/auth/rbac/auth.guard.js");
const { RolesGuard } = built("./dist/src/modules/admin/auth/rbac/roles.guard.js");
const { LEAD_PERMISSION } = built("./dist/src/modules/lead/domain/lead.constants.js");
const { LeadExpertCallService } = built("./dist/src/modules/lead/service/lead-expert-call.service.js");
const { ExpertLeadService } = built("./dist/src/modules/lead/service/expert-lead.service.js");
const { LeadRealtimeGateway } = built("./dist/src/modules/lead/realtime/lead-realtime.gateway.js");
const { SalesV2Controller } = built("./dist/src/modules/lead/api/sales-v2.controller.js");
const { SalesLeadController } = built("./dist/src/modules/lead/api/sales-lead.controller.js");
const { SalesDealActionsController } = built("./dist/src/modules/lead/api/sales-deal-actions.controller.js");
const { SalesResponsibleController } = built("./dist/src/modules/lead/api/sales-responsible.controller.js");
const { SalesResponsibleService } = built("./dist/src/modules/lead/service/sales-responsible.service.js");
const { SalesContactController } = built("./dist/src/modules/lead/api/sales-contact.controller.js");
const { SalesContactService } = built("./dist/src/modules/lead/service/sales-contact.service.js");
const { ExpertLeadController } = built("./dist/src/modules/lead/api/expert-lead.controller.js");
const { ExpertLeadCallController } = built("./dist/src/modules/lead/api/expert-lead-call.controller.js");
const { ManualLeadV2Service } = built("./dist/src/modules/lead/service/manual-lead-v2.service.js");
const { CalculatorQuestionnaireService } = built("./dist/src/modules/lead/service/calculator-questionnaire.service.js");
const { LeadAvailabilityService } = built("./dist/src/modules/lead/service/lead-availability.service.js");
const { SalesLeadService } = built("./dist/src/modules/lead/service/sales-lead.service.js");
const { SalesDealActionsService } = built("./dist/src/modules/lead/service/sales-deal-actions.service.js");
const { ExpertConsultationBriefController, SalesConsultationMaterialsController } = built("./dist/src/modules/lead/api/consultation-brief.controller.js");
const { ConsultationBriefService } = built("./dist/src/modules/lead/service/consultation-brief.service.js");
const { SalesConsultationController } = built("./dist/src/modules/lead/api/sales-consultation.controller.js");
const { SalesConsultationService } = built("./dist/src/modules/lead/service/sales-consultation.service.js");
const { LeadContractService } = built("./dist/src/modules/lead/service/lead-contract.service.js");
const { LeadGuestMeetingService } = built("./dist/src/modules/lead/service/lead-guest-meeting.service.js");
const { LeadStudentInvitationService } = built("./dist/src/modules/lead/service/lead-student-invitation.service.js");
const databaseUrl = new URL(process.env.DATABASE_URL ?? "");
assert(["localhost", "127.0.0.1"].includes(databaseUrl.hostname) && databaseUrl.pathname.endsWith("_test"), "Use a disposable local *_test PostgreSQL database");
const prisma: PrismaServiceType = new PrismaService();
const jwt = new JwtService();
const secret = randomUUID();
const runId = randomUUID();
const originalSecret = process.env.JWT_SECRET;
const events: { room: string; name: string; payload: unknown }[] = [];
const realtime = new LeadRealtimeGateway(jwt, prisma);
realtime.server = { to: (room: string) => ({ emit: (name: string, payload: unknown) => events.push({ room, name, payload }) }) };
const calls = new LeadExpertCallService(prisma, realtime);
let app: INestApplication;
let salesId: number;
let sequence = 0;

async function user(role: string) {
  return prisma.user.create({
    data: {
      email: `${runId}-${++sequence}@example.test`,
      firstname: "Visibility",
      lastname: "Fixture",
      password: "unused-test-hash",
      timezone: "UTC",
      role: { connect: { code: role } },
    },
  });
}

async function fixture() {
  const expert = await user("EXPERT");
  const otherExpert = await user("EXPERT");
  await prisma.consultantProfile.create({ data: { id: 1000000 + expert.id, userId: expert.id, isActive: true } });
  for (let dayOfWeek = 1; dayOfWeek <= 7; dayOfWeek++) await prisma.expertSchedule.create({ data: { expertId: expert.id, dayOfWeek, startMinute: 0, endMinute: 1440 } });
  const createdAt = new Date("2020-01-01T00:00:00Z");
  const lead = await prisma.lead.create({ data: { ...bookingQualification, assignedSalesManagerId: salesId, status: "NEW", createdAt, statusChangedAt: createdAt } });
  const start = new Date();
  start.setUTCDate(start.getUTCDate() + 3);
  start.setUTCHours(10, 0, 0, 0);
  return {
    expert,
    otherExpert,
    lead,
    booking: { expertUserId: expert.id, startTime: start.toISOString(), endTime: new Date(+start + 1800000).toISOString(), plannedParticipants },
  };
}

function http(id: number, method: "get" | "post" | "patch" | "put", path: string) {
  return request(app.getHttpServer())
    [method](`/api/v1${path}`)
    .set("Authorization", `Bearer ${jwt.sign({ sub: id }, { secret })}`);
}

function v2Booking(booking: Awaited<ReturnType<typeof fixture>>["booking"]) {
  return { ...booking, format: "ONLINE", endTime: new Date(Date.parse(booking.startTime) + 3600_000).toISOString(), plannedParticipants };
}

const { ExpertTaskController } = built("./dist/src/modules/lead/api/expert-task.controller.js");
const { SalesLeadRepository } = built("./dist/src/modules/lead/repository/sales-lead.repository.js");

before(async () => {
  Logger.overrideLogger(false);
  process.env.JWT_SECRET = secret;
  await prisma.$connect();
  for (const [code, permissions] of [
    ["SALES_MANAGER", [LEAD_PERMISSION.READ_UNASSIGNED, LEAD_PERMISSION.MANAGE_OWN, LEAD_PERMISSION.READ_EXPERT_SLOTS]],
    ["EXPERT", [LEAD_PERMISSION.RESPOND_EXPERT_CALL]],
  ] as const) {
    for (const permission of permissions) await prisma.permission.upsert({ where: { code: permission }, create: { code: permission, name: permission }, update: {} });
    await prisma.role.upsert({
      where: { code },
      create: { code, name: code, permissions: { connect: permissions.map(code => ({ code })) } },
      update: { permissions: { connect: permissions.map(code => ({ code })) } },
    });
  }
  salesId = (await user("SALES_MANAGER")).id;
  const module = await Test.createTestingModule({
    controllers: [
      SalesV2Controller,
      SalesLeadController,
      SalesResponsibleController,
      SalesContactController,
      SalesDealActionsController,
      SalesConsultationMaterialsController,
      ExpertConsultationBriefController,
      SalesConsultationController,
      ExpertTaskController,
      ExpertLeadController,
      ExpertLeadCallController,
    ],
    providers: [
      { provide: LeadExpertCallService, useValue: calls },
      { provide: ExpertLeadService, useValue: new ExpertLeadService(prisma, realtime) },
      { provide: SalesLeadService, useValue: new SalesLeadService(new SalesLeadRepository(prisma), {}, realtime, { schedule: async () => {} }) },
      { provide: SalesDealActionsService, useValue: new SalesDealActionsService(prisma, realtime, { schedule: async () => {} }) },
      { provide: ConsultationBriefService, useValue: new ConsultationBriefService(prisma, realtime) },
      { provide: SalesConsultationService, useValue: new SalesConsultationService(prisma, realtime) },
      { provide: SalesResponsibleService, useValue: new SalesResponsibleService(prisma, realtime, wazzupOff) },
      { provide: SalesContactService, useValue: new SalesContactService(prisma, realtime, wazzupOff) },
      { provide: LeadAvailabilityService, useValue: new LeadAvailabilityService(prisma) },
      ...[ManualLeadV2Service, CalculatorQuestionnaireService, LeadContractService, LeadGuestMeetingService, LeadStudentInvitationService].map(provide => ({
        provide,
        useValue: {},
      })),
    ],
  })
    .overrideGuard(JwtAuthGuard)
    .useValue(new JwtAuthGuard(new Reflector(), jwt, prisma))
    .overrideGuard(RolesGuard)
    .useValue(new RolesGuard(new Reflector()))
    .compile();
  app = module.createNestApplication();
  app.setGlobalPrefix("api/v1");
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true, forbidUnknownValues: false }));
  // The suite owns the listener; Supertest must not listen/close for each request.
  await app.listen(0, "127.0.0.1");
});

after(async () => {
  await app?.close();
  await prisma.$disconnect();
  realtime.onModuleDestroy();
  if (originalSecret === undefined) delete process.env.JWT_SECRET;
  else process.env.JWT_SECRET = originalSecret;
});

for (const flow of ["preview-save", "legacy"] as const)
  test(`HTTP: ${flow} online booking immediately appears in the assigned expert NEW tab`, async () => {
    const { expert, otherExpert, lead, booking } = await fixture();
    const list = (id: number, query = { tab: "NEW" }) => http(id, "get", "/expert/leads").query(query).expect(200);
    assert.equal((await list(expert.id)).body.meta.total, 0);
    let call;
    if (flow === "preview-save") {
      const preview = await http(salesId, "post", `/sales/v2/leads/${lead.id}/meeting-preview`).send(v2Booking(booking)).expect(201);
      assert(preview.body.guestUrl);
      assert.equal((await list(expert.id)).body.meta.total, 0, "Generating an invitation alone must not assign the lead");
      assert.equal((await prisma.lead.findUniqueOrThrow({ where: { id: lead.id } })).assignedExpertUserId, null);
      assert.equal((await prisma.lead.findUniqueOrThrow({ where: { id: lead.id } })).salesStage, null);
      call = (await http(salesId, "post", `/sales/v2/leads/${lead.id}/meetings`).send({ invitationId: preview.body.invitationId }).expect(201)).body;
      const retry = await http(salesId, "post", `/sales/v2/leads/${lead.id}/meetings`).send({ invitationId: preview.body.invitationId }).expect(201);
      assert.equal(retry.body.id, call.id);
    } else {
      call = (await http(salesId, "post", `/sales/leads/${lead.id}/expert-calls`).send(booking).expect(201)).body;
    }
    assert.equal(call.status, "REQUESTED");
    assert.equal(call.lead.salesStage, "CONSULTATION_SCHEDULED");
    assert.equal(call.meetingId, null, "Lead visibility must not require a confirmed Meeting");
    const result = (await list(expert.id)).body;
    assert.equal(result.meta.total, 1);
    assert.equal(result.data[0].id, lead.id);
    assert.equal(result.data[0].assignedExpertUserId, expert.id);
    assert.equal(result.data[0].status, "CALL_SCHEDULED");
    assert.equal((await prisma.lead.findUniqueOrThrow({ where: { id: lead.id } })).salesStage, "CONSULTATION_SCHEDULED");
    assert.equal(await prisma.leadActivity.count({ where: { leadId: lead.id, type: "LEAD_SALES_STAGE_CHANGED" } }), 1);
    const statusChangedAt = result.data[0].statusChangedAt;
    assert(new Date(statusChangedAt) > lead.createdAt, "Booking must record the status transition time");
    assert.equal((await http(expert.id, "get", "/expert/leads").expect(200)).body.meta.total, 1, "Default tab must be NEW");
    assert.equal((await http(expert.id, "get", "/expert/leads/summary").expect(200)).body.NEW, 1);
    assert.equal((await list(otherExpert.id)).body.meta.total, 0);
    await http(otherExpert.id, "get", `/expert/leads/${lead.id}`).expect(404);
    await http(salesId, "get", "/expert/leads").expect(403);
    for (const name of ["expert-lead.updated", "expert-lead.summary.updated"]) {
      assert(events.some(event => event.room === `expert:user:${expert.id}` && event.name === name && (event.payload as { leadId: number }).leadId === lead.id));
    }
    await http(expert.id, "post", `/expert/leads/${lead.id}/start`).expect(201);
    assert.equal((await list(expert.id)).body.meta.total, 1, "Starting work must retain the NEW card");
    await http(expert.id, "patch", `/expert/leads/${lead.id}/questionnaire`).send({ additionalInformation: "Updated questionnaire" }).expect(200);
    await http(expert.id, "patch", `/expert/lead-calls/${call.id}/respond`).send({ action: "confirm" }).expect(200);
    assert.equal((await list(expert.id)).body.meta.total, 1, "Confirming the call must retain the NEW card");
    assert.equal((await list(expert.id)).body.data[0].statusChangedAt, statusChangedAt, "Starting, editing and confirming must preserve the lead status timestamp");
  });

for (const outcome of ["FOLLOW_UP", "NO_SHOW", "RESCHEDULED", "DECLINED"] as const)
  test(`HTTP: consultation outcome ${outcome} synchronizes the sales stage`, async () => {
    const { expert, lead, booking } = await fixture();
    await prisma.lead.update({ where: { id: lead.id }, data: { salesStage: "ASSIGNED" } });
    const call = (await http(salesId, "post", `/sales/leads/${lead.id}/expert-calls`).send(booking).expect(201)).body;
    if (outcome === "DECLINED") {
      await http(expert.id, "patch", `/expert/lead-calls/${call.id}/respond`).send({ action: "decline" }).expect(200);
    } else {
      await http(expert.id, "patch", `/expert/lead-calls/${call.id}/respond`).send({ action: "confirm" }).expect(200);
      await prisma.leadExpertCall.update({ where: { id: call.id }, data: { startTime: new Date(Date.now() - 7200_000), endTime: new Date(Date.now() - 3600_000) } });
      const outcomeDto = { reason: outcome, ...(outcome === "FOLLOW_UP" ? { actualParticipants: plannedParticipants, heldAt: new Date().toISOString() } : {}) };
      await http(expert.id, "post", `/expert/leads/${lead.id}/follow-up`).send(outcomeDto).expect(201);
      await http(expert.id, "post", `/expert/leads/${lead.id}/follow-up`).send(outcomeDto).expect(409);
    }
    const expected = outcome === "FOLLOW_UP" ? "CONSULTATION_COMPLETED" : "IN_PROGRESS";
    assert.equal((await prisma.lead.findUniqueOrThrow({ where: { id: lead.id } })).salesStage, expected);
    assert.equal(await prisma.leadActivity.count({ where: { leadId: lead.id, type: "LEAD_SALES_STAGE_CHANGED" } }), 2);
  });

test("HTTP: a confirmed no-show schedules one action at the ten-minute deadline, even after repeat booking", async () => {
  const { expert, lead, booking } = await fixture();
  const path = `/sales/leads/${lead.id}/expert-calls`;
  const noShow = (callId: number) => http(expert.id, "post", `/expert/leads/${lead.id}/follow-up`).send({ callId, reason: "NO_SHOW", comment: "Семья не подключилась" });
  let previousId = 0;
  for (const delay of [1000, 2000]) {
    const call = (await http(salesId, "post", path).send(booking).expect(201)).body;
    await http(expert.id, "patch", `/expert/lead-calls/${call.id}/respond`).send({ action: "confirm" }).expect(200);
    if (previousId) await noShow(previousId).expect(201);
    await noShow(call.id).expect(409);
    const startTime = new Date(Date.now() - 3_600_000 - delay);
    await prisma.leadExpertCall.update({ where: { id: call.id }, data: { startTime, endTime: new Date(+startTime + 1_800_000) } });
    await Promise.all([noShow(call.id).expect(201), noShow(call.id).expect(201)]);
    const next = await prisma.leadTask.findMany({ where: { expertCallId: call.id, automationKey: { endsWith: ":REBOOK" }, cancelledAt: null, completedAt: null } });
    assert.equal(next.length, 1);
    assert.equal(+next[0].dueAt, +startTime + 600_000);
    assert.equal(next[0].assigneeId, salesId);
    const stored = await prisma.leadExpertCall.findUniqueOrThrow({ where: { id: call.id } });
    assert.equal(stored.outcome, "NO_SHOW");
    assert.equal(await prisma.leadTask.count({ where: { expertCallId: call.id, automationKey: { endsWith: ":BRIEF" } } }), 0);
    if (previousId) {
      assert.equal(await prisma.leadTask.count({ where: { expertCallId: previousId, automationKey: { endsWith: ":REBOOK" }, completedAt: { not: null } } }), 1);
    }
    previousId = call.id;
  }
});

test("HTTP: an ordinary callback preserves a confirmed consultation, then explicit rescheduling retains its history", async () => {
  const { expert, lead, booking } = await fixture();
  const sales = `/sales/leads/${lead.id}`;
  const v2 = `/sales/v2/leads/${lead.id}`;
  const call = (await http(salesId, "post", `${sales}/expert-calls`).send(booking).expect(201)).body;
  await http(expert.id, "patch", `/expert/lead-calls/${call.id}/respond`).send({ action: "confirm" }).expect(200);
  const scheduledFor = new Date(Math.ceil((Date.now() + 86_400_000) / 900_000) * 900_000).toISOString();
  await http(salesId, "post", `${sales}/callbacks`).send({ requestId: randomUUID(), scheduledFor }).expect(201);
  const current = await prisma.leadExpertCall.findUniqueOrThrow({ where: { id: call.id } });
  assert.equal(current.status, "CONFIRMED");
  const disposition = `${sales}/consultations/${call.id}/outcome`;
  await http(salesId, "post", disposition).send({ outcome: "RESCHEDULED", reason: "Семья попросила другое время" }).expect(200);
  await http(salesId, "post", disposition).send({ outcome: "RESCHEDULED", reason: "Семья попросила другое время" }).expect(200);
  assert.equal(await prisma.leadTask.count({ where: { expertCallId: call.id, automationKey: { endsWith: ":REBOOK" } } }), 1);
  assert.equal((await http(salesId, "get", sales).expect(200)).body.consultationDate, null);
  const replacement = v2Booking({ ...booking, startTime: new Date(+new Date(booking.startTime) + 86400_000).toISOString() });
  const preview = (
    await http(salesId, "post", `${v2}/meeting-preview`)
      .send({ ...replacement, replacesCallId: call.id })
      .expect(201)
  ).body;
  const newCall = (await http(salesId, "post", `${v2}/meetings`).send({ invitationId: preview.invitationId }).expect(201)).body;
  assert.notEqual(newCall.id, call.id);
  assert.equal(newCall.replacesCallId, call.id);
  const timeline = (await http(salesId, "get", `${sales}/activities`).query({ limit: 100 }).expect(200)).body.data;
  const replaced = timeline.find((e: { type: string; entityId: number }) => e.type === "EXPERT_CALL_REQUESTED" && e.entityId === newCall.id);
  assert.equal(replaced.actor.id, salesId);
  assert.equal(replaced.data.previousStartTime, call.startTime);
  assert.equal(replaced.data.previousEndTime, call.endTime);
  assert.equal(replaced.data.startTime, newCall.startTime);
  assert.equal(replaced.data.endTime, newCall.endTime);
  assert.equal((await prisma.leadExpertCall.findUniqueOrThrow({ where: { id: call.id } })).outcome, "RESCHEDULED");
  await http(salesId, "post", `${v2}/meeting-preview`)
    .send({ ...v2Booking(booking), replacesCallId: call.id })
    .expect(409);
});

test("HTTP: pause only cancels a consultation when it explicitly replaces the booking", async () => {
  for (const cancelsBooking of [false, true]) {
    const { expert, lead, booking } = await fixture();
    const path = `/sales/leads/${lead.id}`;
    const call = (await http(salesId, "post", `${path}/expert-calls`).send(booking).expect(201)).body;
    const { meetingId } = (await http(expert.id, "patch", `/expert/lead-calls/${call.id}/respond`).send({ action: "confirm" }).expect(200)).body;
    const stage = (await prisma.lead.findUniqueOrThrow({ where: { id: lead.id } })).salesStage;
    await http(salesId, "post", `${path}/pause`)
      .send({
        requestId: randomUUID(),
        reason: "Семья согласовала паузу",
        returnAt: booking.endTime,
        ...(cancelsBooking ? { cancelCallId: call.id } : {}),
      })
      .expect(201);
    assert.equal((await prisma.lead.findUniqueOrThrow({ where: { id: lead.id } })).salesStage, stage);
    const stored = await prisma.leadExpertCall.findUniqueOrThrow({ where: { id: call.id } });
    assert.equal(stored.status, cancelsBooking ? "CANCELLED" : "CONFIRMED");
    assert.equal(stored.outcome, cancelsBooking ? "CANCELLED" : null);
    assert.equal((await prisma.meeting.findUniqueOrThrow({ where: { id: meetingId } })).status, cancelsBooking ? "CANCELLED" : "SCHEDULED");
    const open = await prisma.leadTask.count({ where: { leadId: lead.id, expertCallId: call.id, cancelledAt: null, completedAt: null } });
    assert.equal(open, cancelsBooking ? 0 : 3);
  }
});

test("HTTP: booking, rescheduling and declining keep only current consultation tasks and reminders", async () => {
  const { expert, lead, booking } = await fixture();
  const path = `/sales/leads/${lead.id}/expert-calls`;
  const call = (await http(salesId, "post", path).send(booking).expect(201)).body;
  const tasks = () => prisma.leadTask.findMany({ where: { leadId: lead.id }, orderBy: { dueAt: "asc" } });
  const first = await tasks();
  assert.equal(first.length, 3);
  assert(first.every(task => task.expertCallId === call.id));
  assert.deepEqual(
    first.map(task => [task.assigneeId, +task.dueAt]),
    [
      [salesId, +new Date(booking.startTime) - 86400_000],
      [salesId, +new Date(booking.startTime) - 7200_000],
      [expert.id, +new Date(booking.startTime)],
    ],
  );
  const moved = { startTime: new Date(+new Date(booking.startTime) + 86400_000).toISOString(), endTime: new Date(+new Date(booking.endTime) + 86400_000).toISOString() };
  const firstEvent = events.length;
  await http(salesId, "patch", `${path}/${call.id}`).send(moved).expect(200);
  await http(salesId, "patch", `${path}/${call.id}`).send(moved).expect(200);
  const refreshes = events.slice(firstEvent).filter(e => e.name === "lead.updated");
  assert.deepEqual(refreshes, [{ room: [`sales:user:${salesId}`, "sales:all-deals"], name: "lead.updated", payload: { id: lead.id } }]);
  const all = await tasks();
  assert.equal(all.length, 6);
  assert.equal(all.filter(task => task.cancelledAt).length, 3);
  assert(all.filter(task => !task.cancelledAt).every(task => task.expertCallId === call.id));
  const reminders = await prisma.notificationLog.findMany({ where: { leadId: lead.id, type: "LEAD_CONSULTATION_CONFIRMATION_REMINDER" } });
  assert.equal(reminders.filter(item => item.status === "PENDING").length, 2);
  assert.equal(reminders.filter(item => item.status === "CANCELLED").length, 2);
  const managerTasks = async () => {
    const list = await http(salesId, "get", "/sales/tasks").query({ limit: 100 }).expect(200);
    return list.body.data.filter((task: { leadId: number }) => task.leadId === lead.id).map((task: { id: number }) => task.id);
  };
  assert.deepEqual(
    await managerTasks(),
    all.filter(task => task.assigneeId === salesId && !task.cancelledAt).map(task => task.id),
  );
  await http(expert.id, "patch", `/expert/lead-calls/${call.id}/respond`).send({ action: "decline" }).expect(200);
  const afterDecline = await tasks();
  const toRebook = afterDecline.find(task => task.automationKey?.endsWith(":REBOOK"));
  assert.ok(toRebook && !toRebook.cancelledAt);
  assert(afterDecline.filter(task => task !== toRebook).every(task => task.cancelledAt));
  assert.deepEqual(await managerTasks(), [toRebook.id]);
  assert.equal(
    await prisma.notificationLog.count({ where: { leadId: lead.id, status: "PENDING", type: { in: ["LEAD_CONSULTATION_CONFIRMATION_REMINDER", "LEAD_EXPERT_CALL_REMINDER"] } } }),
    0,
  );
});

test("HTTP: saving a v2 invitation creates tasks once and a rescheduled outcome retires them", async () => {
  const { expert, lead, booking } = await fixture();
  const path = `/sales/v2/leads/${lead.id}`;
  const { invitationId } = (await http(salesId, "post", `${path}/meeting-preview`).send(v2Booking(booking)).expect(201)).body;
  assert.equal(await prisma.leadTask.count({ where: { leadId: lead.id } }), 0);
  const call = (await http(salesId, "post", `${path}/meetings`).send({ invitationId }).expect(201)).body;
  const retry = (await http(salesId, "post", `${path}/meetings`).send({ invitationId }).expect(201)).body;
  assert.equal(retry.id, call.id);
  const { meetingId } = (await http(expert.id, "patch", `/expert/lead-calls/${call.id}/respond`).send({ action: "confirm" }).expect(200)).body;
  await http(expert.id, "post", `/expert/leads/${lead.id}/follow-up`).send({ reason: "RESCHEDULED" }).expect(201);
  const tasks = await prisma.leadTask.findMany({ where: { leadId: lead.id } });
  assert.equal(tasks.length, 4);
  const toRebook = tasks.find(task => task.automationKey?.endsWith(":REBOOK"));
  assert.ok(toRebook && !toRebook.cancelledAt && !toRebook.completedAt);
  assert(tasks.filter(task => task !== toRebook).every(task => task.expertCallId === call.id && task.cancelledAt && !task.completedAt));
  assert.equal((await prisma.meeting.findUniqueOrThrow({ where: { id: meetingId } })).status, "CANCELLED");
  await http(salesId, "post", `${path}/meeting-preview`).send(v2Booking(booking)).expect(201);
});

test("HTTP: a short-notice reservation needs the assigned expert before stage advancement and tasks", async t => {
  const { expert, otherExpert, lead, booking } = await fixture();
  await prisma.lead.update({ where: { id: lead.id }, data: { salesStage: "ASSIGNED", callbackReason: "FOLLOW_UP" } });
  const dto = v2Booking(booking);
  const now = new Date(Date.parse(dto.startTime) - 3600_000);
  const callback = await prisma.leadCallback.create({ data: { leadId: lead.id, salesManagerId: salesId, scheduledFor: new Date(+now + 30 * 60_000) } });
  t.mock.timers.enable({ apis: ["Date"], now });
  const day = { from: dto.startTime, to: dto.startTime };
  const slotsPath = `/sales/v2/experts/${expert.id}/slots`;
  const available = (await http(salesId, "get", slotsPath).query(day).expect(200)).body.slots.find(slot => slot.startTime === dto.startTime);
  const reservedUntil = new Date(Date.parse(dto.endTime) + 900_000).toISOString();
  assert.deepEqual(available, { startTime: dto.startTime, endTime: dto.endTime, reservedUntil, available: true, reason: null, requiresExpertConfirmation: true });
  const path = `/sales/v2/leads/${lead.id}`;
  const preview = (await http(salesId, "post", `${path}/meeting-preview`).send(dto).expect(201)).body;
  assert.equal(preview.requiresExpertConfirmation, true);
  const saved = (await http(salesId, "post", `${path}/meetings`).send({ invitationId: preview.invitationId }).expect(201)).body;
  assert.equal(saved.status, "REQUESTED");
  assert.equal(saved.shortNotice, true);
  assert.equal(saved.reservedUntil, reservedUntil);
  assert.equal(saved.meetingId, null);
  assert.equal(saved.lead.salesStage, "ASSIGNED");
  assert.equal(
    (await http(salesId, "patch", `/sales/leads/${lead.id}/stage`).send({ salesStage: "CONSULTATION_SCHEDULED", consultationDate: saved.startTime }).expect(409)).body.code,
    "CONSULTATION_BOOKING_REQUIRED",
  );
  assert.equal((await prisma.leadCallback.findUniqueOrThrow({ where: { id: callback.id } })).status, "SCHEDULED");
  assert.equal(await prisma.leadTask.count({ where: { expertCallId: saved.id } }), 0);
  const competing = (await http(salesId, "get", slotsPath).query(day).expect(200)).body.slots;
  assert.equal(competing.find(slot => slot.startTime === dto.endTime).reason, "BUSY");
  assert.equal(competing.find(slot => slot.startTime === reservedUntil).available, true);
  await http(salesId, "patch", `/sales/leads/${lead.id}/stage`).send({ salesStage: "CONSULTATION_SCHEDULED" }).expect(409);
  const respond = `/expert/lead-calls/${saved.id}/respond`;
  await http(otherExpert.id, "patch", respond).send({ action: "confirm" }).expect(404);
  const confirmed = (await http(expert.id, "patch", respond).send({ action: "confirm" }).expect(200)).body;
  assert.equal(confirmed.lead.salesStage, "CONSULTATION_SCHEDULED");
  assert.equal((await prisma.leadCallback.findUniqueOrThrow({ where: { id: callback.id } })).status, "CANCELLED");
  assert.equal(confirmed.meeting.endTime, dto.endTime);
  const tasks = await prisma.leadTask.findMany({ where: { expertCallId: saved.id }, orderBy: { dueAt: "asc" } });
  assert.deepEqual(
    tasks.map(task => task.automationKey?.split(":").at(-1)),
    ["CONFIRM_NOW", "MEETING"],
  );
});

test("HTTP: the full Sales reservation must fit before an expert break or end of shift", async () => {
  const { expert, lead, booking } = await fixture();
  const dto = v2Booking(booking);
  const date = new Date(dto.startTime);
  const dayOfWeek = date.getUTCDay() || 7;
  await prisma.expertSchedule.updateMany({ where: { expertId: expert.id, dayOfWeek }, data: { startMinute: 9 * 60, endMinute: 11 * 60 } });
  const path = `/sales/v2/leads/${lead.id}/meeting-preview`;
  await http(salesId, "post", path).send(dto).expect(400);
  await prisma.expertSchedule.updateMany({ where: { expertId: expert.id, dayOfWeek }, data: { endMinute: 11 * 60 + 15 } });
  await http(salesId, "post", path).send(dto).expect(201);
});

test("HTTP: both booking routes require qualification, and saving rechecks the edited lead", async () => {
  const { lead, booking } = await fixture();
  const leadPath = `/sales/leads/${lead.id}`;
  const meetingPath = `/sales/v2/leads/${lead.id}`;
  await http(salesId, "patch", leadPath).send({ decisionParticipants: null, qualification: "NEEDS_CLARIFICATION" }).expect(200);
  const legacy = await http(salesId, "post", `${leadPath}/expert-calls`).send(booking).expect(409);
  const preview = await http(salesId, "post", `${meetingPath}/meeting-preview`).send(v2Booking(booking)).expect(409);
  for (const response of [legacy, preview]) {
    assert.equal(response.body.code, "LEAD_QUALIFICATION_INCOMPLETE");
    assert.deepEqual(response.body.fields, ["decisionParticipants", "qualification"]);
  }
  const edited = await http(salesId, "patch", leadPath).send({ decisionParticipants: "  Родитель и ученик  ", qualification: "QUALIFIED" }).expect(200);
  assert.equal(edited.body.decisionParticipants, "Родитель и ученик");
  const savedPreview = await http(salesId, "post", `${meetingPath}/meeting-preview`).send(v2Booking(booking)).expect(201);
  const { invitationId } = savedPreview.body;
  await http(salesId, "patch", leadPath).send({ admissionYear: null }).expect(200);
  const save = await http(salesId, "post", `${meetingPath}/meetings`).send({ invitationId }).expect(409);
  assert.equal(save.body.code, "LEAD_QUALIFICATION_INCOMPLETE");
  assert.deepEqual(save.body.fields, ["admissionYear"]);
  assert.equal(await prisma.leadExpertCall.count({ where: { leadId: lead.id } }), 0);
  await http(salesId, "patch", leadPath).send({ admissionYear: bookingQualification.admissionYear }).expect(200);
  await http(salesId, "post", `${meetingPath}/meetings`).send({ invitationId }).expect(201);
});

test("HTTP: a booked consultation stays with the expert and only the new Sales owner can open it", async () => {
  const { expert, lead, booking } = await fixture();
  const [director, next] = await Promise.all([user("SALES_DIRECTOR"), user("SALES_MANAGER")]);
  const path = `/sales/v2/leads/${lead.id}`;
  const { invitationId } = (await http(salesId, "post", `${path}/meeting-preview`).send(v2Booking(booking)).expect(201)).body;
  const save = (managerId: number) => http(managerId, "post", `${path}/meetings`).send({ invitationId });
  const { id } = (await save(salesId).expect(201)).body;
  const expertPath = `/expert/lead-calls/${id}`;
  const confirmed = (await http(expert.id, "patch", `${expertPath}/respond`).send({ action: "confirm" }).expect(200)).body;
  const meeting = await prisma.meeting.findUniqueOrThrow({ where: { id: confirmed.meetingId } });
  await http(director.id, "patch", `/sales/leads/${lead.id}/responsible`).send({ expectedManagerId: salesId, managerId: next.id, requestId: randomUUID() }).expect(200);
  await save(salesId).expect(404);
  const reopened = (await save(next.id).expect(201)).body;
  assert.equal(reopened.id, id);
  assert.equal(reopened.invitationId, invitationId);
  assert.equal(reopened.meetingId, meeting.id);
  assert.equal(reopened.expertUserId, expert.id);
  assert.equal(reopened.salesManagerId, next.id);
  assert.equal((await http(expert.id, "get", expertPath).expect(200)).body.meetingId, meeting.id);
  assert.deepEqual(await prisma.meeting.findUniqueOrThrow({ where: { id: meeting.id } }), meeting);
});

test("HTTP: a held meeting sends the follow-up task and notification to the current manager", async () => {
  const { expert, otherExpert, lead, booking } = await fixture();
  const call = (await http(salesId, "post", `/sales/leads/${lead.id}/expert-calls`).send(booking).expect(201)).body;
  await http(expert.id, "patch", `/expert/lead-calls/${call.id}/respond`).send({ action: "confirm" }).expect(200);
  const now = Date.now();
  await prisma.leadExpertCall.update({ where: { id: call.id }, data: { startTime: new Date(now - 7200_000), endTime: new Date(now - 3600_000) } });
  const currentManager = await user("SALES_MANAGER");
  await prisma.lead.update({ where: { id: lead.id }, data: { assignedSalesManagerId: currentManager.id } });
  const nextActionAt = new Date(now + 86400_000).toISOString();
  const fact = { reason: "FOLLOW_UP", nextActionAt, actualParticipants: plannedParticipants, heldAt: new Date(now - 3600_000).toISOString() };
  await http(expert.id, "post", `/expert/leads/${lead.id}/follow-up`).send(fact).expect(201);
  await http(expert.id, "post", `/expert/leads/${lead.id}/follow-up`).send(fact).expect(409);
  const completed = await prisma.leadExpertCall.findUniqueOrThrow({ where: { id: call.id } });
  const tasks = await prisma.leadTask.findMany({ where: { expertCallId: call.id } });
  assert.equal(tasks.length, 5);
  const brief = tasks.find(task => task.automationKey?.endsWith(":BRIEF"));
  const followUp = tasks.find(task => task.automationKey?.endsWith(":FOLLOW_UP"));
  assert(brief && followUp && completed.completedAt);
  assert.equal(brief.assigneeId, expert.id);
  assert.equal(+brief.dueAt, Date.parse(fact.heldAt) + 900_000);
  assert.equal(followUp.assigneeId, currentManager.id);
  assert.equal(followUp.dueAt.toISOString(), nextActionAt);
  assert.equal(completed.salesManagerId, salesId);
  const notification = await prisma.notificationLog.findFirstOrThrow({ where: { leadId: lead.id, type: "LEAD_FOLLOW_UP" } });
  assert.equal(notification.userId, currentManager.id);
  assert.equal(tasks.filter(task => task.cancelledAt).length, 2);
  const myTasks = await http(expert.id, "get", "/expert/leads/tasks").query({ completed: false }).expect(200);
  assert.deepEqual(
    myTasks.body.data.map((task: { id: number }) => task.id),
    [brief.id],
  );
  const taskPath = `/expert/leads/${lead.id}/tasks/${brief.id}`;
  await http(otherExpert.id, "patch", taskPath).send({ completed: true }).expect(404);
  await http(expert.id, "patch", taskPath).send({ completed: true }).expect(409);
  assert.equal((await http(expert.id, "get", "/expert/leads/tasks").query({ completed: false }).expect(200)).body.meta.total, 1);
});

test("HTTP: a repeat consultation preserves the agreed offer stage", async () => {
  const { expert, lead, booking } = await fixture();
  await prisma.lead.update({ where: { id: lead.id }, data: { salesStage: "POTENTIAL_CLIENT" } });
  const call = (await http(salesId, "post", `/sales/leads/${lead.id}/expert-calls`).send(booking).expect(201)).body;
  assert.equal(call.lead.salesStage, "POTENTIAL_CLIENT");
  await http(expert.id, "patch", `/expert/lead-calls/${call.id}/respond`).send({ action: "confirm" }).expect(200);
  const now = Date.now();
  await prisma.leadExpertCall.update({ where: { id: call.id }, data: { startTime: new Date(now - 7200_000), endTime: new Date(now - 3600_000) } });
  await http(expert.id, "post", `/expert/leads/${lead.id}/follow-up`)
    .send({ reason: "FOLLOW_UP", actualParticipants: plannedParticipants, heldAt: new Date(now).toISOString() })
    .expect(201);
  assert.equal((await prisma.lead.findUniqueOrThrow({ where: { id: lead.id } })).salesStage, "POTENTIAL_CLIENT");
  assert.equal(await prisma.leadActivity.count({ where: { leadId: lead.id, type: "LEAD_SALES_STAGE_CHANGED" } }), 0);
});

test("HTTP: consultation brief records attendance, independent deadlines, permissions and version history", async () => {
  const { expert, otherExpert, lead, booking } = await fixture();
  const v2 = `/sales/v2/leads/${lead.id}`;
  const bookingDto = v2Booking(booking);
  await http(salesId, "post", `${v2}/meeting-preview`)
    .send({ ...bookingDto, plannedParticipants: [] })
    .expect(400);
  const preview = (await http(salesId, "post", `${v2}/meeting-preview`).send(bookingDto).expect(201)).body;
  const call = (await http(salesId, "post", `${v2}/meetings`).send({ invitationId: preview.invitationId }).expect(201)).body;
  assert.deepEqual(call.plannedParticipants, plannedParticipants);
  assert.equal(call.bookingDecisionParticipants, bookingQualification.decisionParticipants);
  assert.equal(call.bookedByManagerId, salesId);
  assert.equal(call.isRepeat, false);
  const materials = `/sales/leads/${lead.id}/consultations/${call.id}/materials`;
  const briefPath = `/expert/leads/${lead.id}/consultations/${call.id}/brief`;
  const followUp = `/expert/leads/${lead.id}/follow-up`;
  const actualParticipants = [plannedParticipants[0]];
  const heldAt = new Date(Date.now() - 1_800_000).toISOString();
  const nextActionAt = new Date(Date.now() + 86_400_000).toISOString();
  const brief = {
    requestId: randomUUID(),
    expectedRevision: 0,
    decisionParticipants: "Мать и отец",
    admissionGoal: "Поступление на инженерную программу",
    admissionYear: 2028,
    academicProfile: "11 класс, IELTS 6.5",
    conclusion: "Профиль подходит для инженерных программ",
    recommendations: "Сравнить две программы",
    constraintsAndChecks: "Проверить требования",
    familyReaction: "Интерес к обеим программам",
    familyConcerns: "Уточняют стоимость",
    purchaseReadiness: "Пока обсуждают",
    nextStep: "Сравнить программы",
    nextStepAt: nextActionAt,
    nextStepOwner: "Менеджер",
    promisedMaterials: "Список программ",
    offer: { calculationOwner: "Менеджер", calculationDueAt: nextActionAt },
  };
  await http(expert.id, "put", briefPath).send(brief).expect(409);
  await http(expert.id, "patch", `/expert/leads/${lead.id}/questionnaire`).send({ additionalInformation: "Исходная анкета эксперта" }).expect(200);
  await http(expert.id, "patch", `/expert/lead-calls/${call.id}/respond`).send({ action: "confirm" }).expect(200);
  await http(expert.id, "post", followUp).send({ callId: call.id, reason: "FOLLOW_UP", actualParticipants }).expect(409);
  await prisma.leadExpertCall.update({ where: { id: call.id }, data: { startTime: new Date(Date.now() - 7_200_000), endTime: new Date(Date.now() - 3_600_000) } });
  await http(expert.id, "post", followUp).send({ callId: call.id, reason: "FOLLOW_UP", heldAt }).expect(400);
  await http(expert.id, "post", followUp).send({ callId: call.id, reason: "FOLLOW_UP", actualParticipants }).expect(400);
  const fact = { callId: call.id, reason: "FOLLOW_UP", actualParticipants, heldAt, nextActionAt };
  await Promise.all([http(expert.id, "post", followUp).send(fact).expect(201), http(expert.id, "post", followUp).send(fact).expect(201)]);
  const awaiting = (await http(salesId, "get", materials).expect(200)).body;
  assert.deepEqual(awaiting.actualParticipants, actualParticipants);
  assert.equal(awaiting.heldAt, heldAt);
  assert.equal(awaiting.briefStatus, "OVERDUE");
  assert.equal(awaiting.brief, null);
  const tasks = await prisma.leadTask.findMany({ where: { expertCallId: call.id } });
  const briefTasks = tasks.filter(task => task.automationKey?.endsWith(":BRIEF"));
  assert.equal(briefTasks.length, 1);
  assert.equal(+briefTasks[0].dueAt, Date.parse(heldAt) + 900_000);
  assert.equal(tasks.find(task => task.automationKey?.endsWith(":FOLLOW_UP"))?.dueAt.toISOString(), nextActionAt);
  await http(expert.id, "patch", `/expert/leads/${lead.id}/tasks/${briefTasks[0].id}`).send({ completed: true }).expect(409);
  await prisma.lead.update({ where: { id: lead.id }, data: { assignedExpertUserId: otherExpert.id } });
  const openTasks = (await http(expert.id, "get", "/expert/leads/tasks").query({ completed: false }).expect(200)).body.data;
  assert.ok(openTasks.some((task: { id: number }) => task.id === briefTasks[0].id));
  await http(otherExpert.id, "get", briefPath).expect(404);
  await http(otherExpert.id, "put", briefPath).send(brief).expect(404);
  await http(salesId, "put", briefPath).send(brief).expect(403);
  const otherManager = await user("SALES_MANAGER");
  await http(otherManager.id, "get", materials).expect(404);
  await http(expert.id, "put", briefPath)
    .send({ ...brief, academicProfile: " " })
    .expect(400);
  await http(expert.id, "put", briefPath)
    .send({ ...brief, offer: { calculationOwner: "Менеджер" } })
    .expect(400);
  const [one, two] = await Promise.all([http(expert.id, "put", briefPath).send(brief).expect(200), http(expert.id, "put", briefPath).send(brief).expect(200)]);
  assert.equal(one.body.brief.revision, 1);
  assert.equal(two.body.brief.revision, 1);
  const second = { ...brief, requestId: randomUUID(), expectedRevision: 1, familyReaction: "Готовы обсудить предложение" };
  await http(expert.id, "put", briefPath).send(second).expect(200);
  await http(expert.id, "put", briefPath).send(brief).expect(200);
  const report = (await http(salesId, "get", materials).expect(200)).body;
  assert.equal(report.briefStatus, "SUBMITTED_LATE");
  assert.equal(report.brief.revision, 2);
  assert.equal(report.brief.submittedById, expert.id);
  assert.deepEqual(
    report.history.map((row: { revision: number }) => row.revision),
    [2, 1],
  );
  assert.equal(report.questionnaire.additionalInformation, "Исходная анкета эксперта");
  assert.ok((await prisma.leadTask.findUniqueOrThrow({ where: { id: briefTasks[0].id } })).completedAt);
  const listing = `/sales/leads/${lead.id}/consultation-materials`;
  assert.equal((await http(salesId, "get", listing).expect(200)).body.data[0].briefStatus, "SUBMITTED_LATE");
  await http(otherManager.id, "get", listing).expect(404);

  const startTime = new Date(Date.parse(bookingDto.startTime) + 86_400_000).toISOString();
  const endTime = new Date(Date.parse(startTime) + 3_600_000).toISOString();
  const repeated = { ...bookingDto, startTime, endTime, repeatPurpose: "Проверить требования двух программ" };
  await http(salesId, "post", `${v2}/meeting-preview`)
    .send({ ...repeated, repeatPurpose: undefined })
    .expect(400);
  const another = (await http(salesId, "post", `${v2}/meeting-preview`).send(repeated).expect(201)).body;
  const newCall = (await http(salesId, "post", `${v2}/meetings`).send({ invitationId: another.invitationId }).expect(201)).body;
  assert.equal(newCall.isRepeat, true);
  assert.equal(newCall.repeatPurpose, repeated.repeatPurpose);
  await http(expert.id, "patch", `/expert/lead-calls/${newCall.id}/respond`).send({ action: "confirm" }).expect(200);
  const workday = new Date("2026-11-23T05:00:00.000Z");
  await prisma.leadExpertCall.update({
    where: { id: newCall.id },
    data: {
      startTime: new Date(+workday - 3_600_000),
      endTime: workday,
    },
  });
  await http(expert.id, "post", followUp).send({ callId: newCall.id, reason: "FOLLOW_UP", heldAt: workday, actualParticipants }).expect(201);
  const defaultNext = await prisma.leadTask.findFirstOrThrow({ where: { expertCallId: newCall.id, automationKey: { endsWith: ":FOLLOW_UP" } } });
  assert.equal(defaultNext.dueAt.toISOString(), "2026-11-23T07:00:00.000Z");
  const repeatBrief = `/expert/leads/${lead.id}/consultations/${newCall.id}/brief`;
  const readyOffer = { packageName: "Сопровождение", scope: "Сравнение программ", price: 150000, currency: "KZT", terms: "Согласованный график оплаты" };
  await http(expert.id, "put", repeatBrief)
    .send({ ...brief, offer: readyOffer })
    .expect(200);
  assert.equal((await http(expert.id, "get", repeatBrief).expect(200)).body.brief.revision, 1);
  assert.equal((await http(salesId, "get", materials).expect(200)).body.brief.revision, 2);
  const director = await user("SALES_DIRECTOR");
  await http(director.id, "post", `/sales/leads/${lead.id}/consultations/${call.id}/correct-outcome`).send({ outcome: "NO_SHOW", reason: "Исправление факта" }).expect(200);
  const corrected = (await http(salesId, "get", materials).expect(200)).body;
  assert.equal(corrected.briefStatus, "VOIDED");
  assert.equal(corrected.history.length, 2);
  await http(expert.id, "put", briefPath)
    .send({ ...second, requestId: randomUUID(), expectedRevision: 2 })
    .expect(409);
});

test("HTTP: NEW sorts both consultation statuses by status change before pagination, with ID breaking ties", async () => {
  const expert = await user("EXPERT");
  const old = new Date("2020-01-01T00:00:00Z");
  const recent = new Date("2021-01-01T00:00:00Z");
  const create = (status: "CALL_SCHEDULED" | "OFFICE_INVITED", createdAt: Date, statusChangedAt: Date) =>
    prisma.lead.create({ data: { status, createdAt, statusChangedAt, assignedExpertUserId: expert.id } });
  const newestCreated = await create("CALL_SCHEDULED", recent, old);
  const firstChanged = await create("CALL_SCHEDULED", old, recent);
  const secondChanged = await create("OFFICE_INVITED", old, recent);
  const ids: number[] = [];
  for (let page = 1; page <= 3; page++) {
    const result = await http(expert.id, "get", "/expert/leads").query({ tab: "NEW", page, limit: 1 }).expect(200);
    assert.deepEqual(result.body.meta, { page, limit: 1, total: 3, totalPages: 3 });
    ids.push(result.body.data[0].id);
  }
  assert.deepEqual(ids, [secondChanged.id, firstChanged.id, newestCreated.id]);
  await http(expert.id, "patch", `/expert/leads/${newestCreated.id}/questionnaire`).send({ additionalInformation: "Do not move this card" }).expect(200);
  const result = await http(expert.id, "get", "/expert/leads").expect(200);
  assert.deepEqual(
    result.body.data.map((lead: { id: number }) => lead.id),
    ids,
    "Questionnaire editing must not reorder cards; omitted tab defaults to NEW",
  );
});

for (const [tab, status] of [
  ["FOLLOW_UP", "RECALL"],
  ["CONTRACTS", "CONTRACT_PENDING"],
  ["ARCHIVE", "REJECTED"],
] as const)
  test(`HTTP: ${tab} uses stage-entry sorting`, async () => {
    const expert = await user("EXPERT");
    const old = new Date("2020-01-01T00:00:00Z");
    const recent = new Date("2021-01-01T00:00:00Z");
    const create = (createdAt: Date, statusChangedAt: Date) => prisma.lead.create({ data: { status, createdAt, statusChangedAt, assignedExpertUserId: expert.id } });
    const first = await create(recent, old);
    const second = await create(old, recent);
    const result = await http(expert.id, "get", "/expert/leads").query({ tab }).expect(200);
    assert.deepEqual(
      result.body.data.map((lead: { id: number }) => lead.id),
      [second.id, first.id],
    );
  });

test("HTTP: a missed call or contact restriction retains an existing consultation and its expert work", async () => {
  const { expert, lead, booking } = await fixture();
  await prisma.lead.update({ where: { id: lead.id }, data: { phoneNumber: "+77076809192" } });
  const sales = `/sales/leads/${lead.id}`;
  const call = (await http(salesId, "post", `${sales}/expert-calls`).send(booking).expect(201)).body;
  const expertPath = `/expert/lead-calls/${call.id}`;
  const confirmed = (await http(expert.id, "patch", `${expertPath}/respond`).send({ action: "confirm" }).expect(200)).body;
  const active = await prisma.lead.findUniqueOrThrow({ where: { id: lead.id } });
  await http(salesId, "post", `${sales}/contact-attempts`)
    .send({
      requestId: randomUUID(),
      occurredAt: new Date().toISOString(),
      channel: "PHONE",
      outcome: "NO_ANSWER",
      nextActionAt: new Date(Date.now() + 86_400_000).toISOString(),
    })
    .expect(201);
  assert.equal((await prisma.lead.findUniqueOrThrow({ where: { id: lead.id } })).salesStage, active.salesStage);
  await http(salesId, "post", `${sales}/contact-restriction`).send({ reason: "Семья просит прекратить исходящие контакты" }).expect(200);
  const appointment = (await http(expert.id, "get", expertPath).expect(200)).body;
  assert.equal(appointment.status, "CONFIRMED");
  assert.equal(appointment.meetingId, confirmed.meetingId);
  const task = await prisma.leadTask.findFirstOrThrow({ where: { expertCallId: call.id, assigneeId: expert.id, automationKey: { endsWith: ":MEETING" } } });
  assert.equal(task.cancelledAt, null);
  const preview = await http(salesId, "post", `/sales/v2/leads/${lead.id}/meeting-preview`).send(v2Booking(booking)).expect(409);
  assert.equal(preview.body.code, "CONTACT_RESTRICTED");
  const now = Date.now();
  await prisma.leadExpertCall.update({ where: { id: call.id }, data: { startTime: new Date(now - 7200_000), endTime: new Date(now - 3600_000) } });
  await http(expert.id, "post", `/expert/leads/${lead.id}/follow-up`)
    .send({ reason: "FOLLOW_UP", actualParticipants: plannedParticipants, heldAt: new Date(now).toISOString() })
    .expect(201);
  assert.equal(await prisma.leadTask.count({ where: { expertCallId: call.id, automationKey: { endsWith: ":FOLLOW_UP" }, cancelledAt: null } }), 0);
  assert.equal(await prisma.leadTask.count({ where: { expertCallId: call.id, assigneeId: expert.id, automationKey: { endsWith: ":BRIEF" }, cancelledAt: null } }), 1);
});

test("inactive consultant profiles cannot be selected or confirmed through either booking flow", async () => {
  const { expert, lead, booking } = await fixture();
  const path = `/sales/leads/${lead.id}/expert-calls`,
    v2 = `/sales/v2/leads/${lead.id}`;
  const preview = (
    await http(salesId, "post", v2 + "/meeting-preview")
      .send(v2Booking(booking))
      .expect(201)
  ).body;
  const activate = (isActive: boolean) => prisma.consultantProfile.update({ where: { userId: expert.id }, data: { isActive } });
  await activate(false);
  await http(salesId, "post", path).send(booking).expect(404);
  await http(salesId, "post", v2 + "/meetings")
    .send({ invitationId: preview.invitationId })
    .expect(404);
  await activate(true);
  const call = (await http(salesId, "post", path).send(booking).expect(201)).body;
  await activate(false);
  await http(salesId, "patch", path + "/" + call.id)
    .send({ startTime: new Date(Date.parse(booking.startTime) + 60000).toISOString() })
    .expect(404);
  await http(expert.id, "patch", `/expert/lead-calls/${call.id}/respond`).send({ action: "confirm" }).expect(404);
  assert.equal((await prisma.leadExpertCall.findUniqueOrThrow({ where: { id: call.id } })).status, "REQUESTED");
});

test("legacy rescheduling rechecks short notice after acquiring the expert lock", async t => {
  const { lead, booking } = await fixture();
  const call = await calls.create(salesId, lead.id, booking);
  const newStart = Date.parse(booking.startTime) + 900000;
  t.mock.timers.enable({ apis: ["Date"], now: newStart - 4 * 3600000 - 1 });
  let locked = false;
  const database = prisma.$extends({
    query: {
      $executeRaw: async ({ args, query }) => {
        const result = await query(args);
        locked = true;
        t.mock.timers.tick(2);
        return result;
      },
    },
  });
  const service = new LeadExpertCallService(database, realtime);
  await assert.rejects(service.update(salesId, lead.id, call.id, { startTime: new Date(newStart).toISOString(), endTime: new Date(newStart + 1800000).toISOString() }), {
    status: 409,
  });
  assert(locked);
  assert.equal((await prisma.leadExpertCall.findUniqueOrThrow({ where: { id: call.id } })).startTime.toISOString(), booking.startTime);
});

test("callback status changes refresh the shared queue without a private lead payload", async () => {
  const { lead } = await fixture();
  await prisma.lead.update({ where: { id: lead.id }, data: { salesStage: "UNPROCESSED" } });
  const firstEvent = events.length;
  await http(salesId, "post", `/sales/leads/${lead.id}/callbacks`)
    .send({ requestId: randomUUID(), scheduledFor: new Date(Math.ceil((Date.now() + 86_400_000) / 900_000) * 900_000).toISOString() })
    .expect(201);
  const emitted = events.slice(firstEvent);
  assert(emitted.some(e => e.name === "lead.summary.updated" && e.room.includes("sales:unassigned")));
  assert(!emitted.some(e => e.name === "lead.updated" && e.room.includes("sales:unassigned")));
});
