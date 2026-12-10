/** Exercises the compiled Sales reporting API with a disposable PostgreSQL database. */
import "reflect-metadata";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { after, before, test } from "node:test";
import { ValidationPipe, type INestApplication } from "@nestjs/common";
import { JwtModule, JwtService } from "@nestjs/jwt";
import { Test } from "@nestjs/testing";
import request from "supertest";
import type { Prisma as PrismaTypes } from "../generated/prisma/client";
import type { PrismaService as Database } from "../src/database/prisma.service";
import { localTestDatabaseUrl } from "./runner-utils.mjs";

localTestDatabaseUrl(process.env.DATABASE_URL);
const built = createRequire(resolve("package.json"));
const { PrismaService } = built("./dist/src/database/prisma.service.js");
const prisma: Database = new PrismaService();
const jwt = new JwtService();
const secret = randomUUID();
const at = (day: number, time = "10:00:00") => new Date(`2025-02-${String(day).padStart(2, "0")}T${time}Z`);
const period = { from: "2025-02-01", to: "2025-03-01", limit: 100 };
let app: INestApplication;
let manager: number, successor: number, director: number, company: number, admin: number, expert: number, source: number, schoolSource: number;
let dealId: number, schoolId: number, uncertainId: number, batchId: string;
const previousSecret = process.env.JWT_SECRET;

async function user(code: string) {
  const role = await prisma.role.upsert({ where: { code }, update: {}, create: { name: code, code } });
  return (await prisma.user.create({ data: { firstname: code, lastname: "Fixture", email: `${randomUUID()}@example.test`, password: "unused", roleId: role.id } })).id;
}

async function activity(leadId: number, type: string, createdAt: Date, actorUserId: number, metadata: object) {
  await prisma.leadActivity.create({ data: { leadId, type, createdAt, actorUserId, metadata } });
}

const auth = (id: number) => `Bearer ${jwt.sign({ sub: id, roleCode: "SALES_DIRECTOR" }, { secret })}`;
const get = (path: string, query: object = {}, id = director) => request(app.getHttpServer()).get(`/api/v1/sales/reports/${path}`).set("Authorization", auth(id)).query(query);
const metric = (rows: { metric: string }[], name: string) => rows.find(row => row.metric === name) as { events: number; deals: number; amount?: string } | undefined;

before(async () => {
  process.env.JWT_SECRET = secret;
  await prisma.$connect();
  const { SalesReportsController } = built("./dist/src/modules/lead/api/sales-reports.controller.js");
  const { SalesReportsService } = built("./dist/src/modules/lead/service/sales-reports.service.js");
  const { SalesContractFileReviewController } = built("./dist/src/modules/lead/api/sales-contract-file.controller.js");
  const { SalesContractFileService } = built("./dist/src/modules/lead/service/sales-contract-file.service.js");
  const module = await Test.createTestingModule({
    imports: [JwtModule],
    controllers: [SalesReportsController, SalesContractFileReviewController],
    providers: [SalesReportsService, { provide: PrismaService, useValue: prisma }, { provide: SalesContractFileService, useValue: new SalesContractFileService(prisma, {}, {}) }],
  }).compile();
  app = module.createNestApplication();
  app.setGlobalPrefix("api/v1");
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true, forbidUnknownValues: false }));
  await app.listen(0, "127.0.0.1");

  manager = await user("SALES_MANAGER");
  successor = await user("SALES_MANAGER");
  director = await user("SALES_DIRECTOR");
  company = await user("COMPANY_DIRECTOR");
  admin = await user("ADMIN");
  expert = await user("EXPERT");
  const student = await user("STUDENT");
  source = (await prisma.leadSource.findUniqueOrThrow({ where: { code: "whatsapp" } })).id;
  schoolSource = (await prisma.leadSource.findUniqueOrThrow({ where: { code: "school-base" } })).id;

  const contract = await prisma.contract.create({
    data: {
      contractNumber: "REPORTS-FIXTURE",
      studentId: student,
      subscriptionTier: "EXPERT_MENTORSHIP",
      price: 1000,
      currency: "KZT",
      studentSignedAt: at(13),
      expertSignedAt: at(14),
      createdAt: at(12),
      status: "SIGNED",
    },
  });
  dealId = (
    await prisma.lead.create({
      data: {
        originSourceId: source,
        inquiryType: "INBOUND",
        salesStage: "PREPAYMENT_RECEIVED",
        status: "CONTRACT_PENDING",
        assignedSalesManagerId: successor,
        acceptedAt: at(2, "10:05:00"),
        branchCode: "almaty",
        role: "parent",
        familyInterestConfirmed: true,
        qualification: "QUALIFIED",
        contractId: contract.id,
        createdAt: at(1),
        studentId: student,
      },
    })
  ).id;
  await activity(dealId, "LEAD_ACCEPTED", at(2, "10:05:00"), manager, { taskId: null });
  await activity(dealId, "LEAD_DETAILS_UPDATED", at(4), manager, {
    changes: { familyInterestConfirmed: { from: false, to: true }, branchCode: { from: "shymkent", to: "almaty" } },
  });
  await activity(dealId, "LEAD_DETAILS_UPDATED", at(5), manager, { changes: { qualification: { from: null, to: "QUALIFIED" } } });
  await activity(dealId, "LEAD_RESPONSIBLE_CHANGED", at(10), director, { previousManagerId: manager, managerId: successor });
  for (const atDay of [12, 19])
    await activity(dealId, "LEAD_SALES_STAGE_CHANGED", at(atDay), successor, {
      from: "CONSULTATION_COMPLETED",
      to: "POTENTIAL_CLIENT",
      reason: "OFFER_ACCEPTED",
      evidence: { offer: { packageName: "Fixture", amount: 1000, currency: "KZT", nextStep: "Payment", nextActionAt: at(15).toISOString() } },
    });
  await prisma.leadTask.create({
    data: {
      leadId: dealId,
      assigneeId: successor,
      title: "First contact fixture",
      automationKey: "FIRST_CONTACT",
      createdAt: at(2, "10:05:00"),
      dueAt: at(2, "10:35:00"),
      completedAt: at(2, "10:35:00"),
    },
  });
  for (const [day, timestamp, actorUserId, outcome] of [
    [2, "10:35:00", manager, "NO_ANSWER"],
    [3, "10:00:00", manager, "CONTACTED"],
    [11, "10:00:00", successor, "CALL_BACK_REQUESTED"],
  ] as const)
    await prisma.leadContactAttempt.create({
      data: {
        requestId: randomUUID(),
        leadId: dealId,
        occurredAt: at(day, timestamp),
        createdAt: at(day, timestamp),
        actorUserId,
        outcome,
        channel: "PHONE",
        direction: "OUTBOUND",
      },
    });

  const missed = await prisma.leadExpertCall.create({
    data: {
      leadId: dealId,
      salesManagerId: successor,
      bookedByManagerId: manager,
      expertUserId: expert,
      createdAt: at(5),
      startTime: at(6),
      endTime: at(6, "11:00:00"),
      status: "COMPLETED",
      outcome: "NO_SHOW",
      completedAt: at(6, "10:20:00"),
    },
  });
  for (const [day, repeat, replacesCallId] of [
    [8, false, missed.id],
    [11, true, null],
  ] as const) {
    const call = await prisma.leadExpertCall.create({
      data: {
        leadId: dealId,
        salesManagerId: successor,
        bookedByManagerId: day === 8 ? manager : successor,
        expertUserId: expert,
        isRepeat: repeat,
        replacesCallId,
        createdAt: at(day - 1, "16:00:00"),
        startTime: at(day),
        endTime: at(day, "11:00:00"),
        heldAt: at(day, "11:00:00"),
        completedAt: at(day, "11:02:00"),
        status: "COMPLETED",
        outcome: "FOLLOW_UP",
      },
    });
    for (const [revision, time] of [
      [1, day === 8 ? "11:15:00" : "11:16:00"],
      [2, "11:20:00"],
    ] as const)
      await prisma.leadConsultationBrief.create({ data: { callId: call.id, revision, requestId: randomUUID(), submittedById: expert, submittedAt: at(day, time), content: {} } });
  }
  const installment1 = await prisma.contractInstallment.create({
    data: {
      id: randomUUID(),
      contractId: contract.id,
      number: 1,
      amount: 500,
      dueDate: at(15),
      paidAt: at(9),
      confirmedAt: at(10),
      confirmedByUserId: director,
    },
  });
  await prisma.contractInstallment.create({ data: { id: randomUUID(), contractId: contract.id, number: 2, amount: 500, dueDate: at(21) } });
  await prisma.leadPaymentReceipt.create({
    data: {
      leadId: dealId,
      reference: "report-paid",
      amount: 100,
      currency: "KZT",
      paidAt: at(16),
      confirmedAt: at(17),
      registeredById: director,
      confirmedById: director,
    },
  });
  await prisma.leadPaymentReceipt.create({
    data: {
      leadId: dealId,
      reference: "report-unconfirmed",
      amount: 999,
      currency: "KZT",
      paidAt: at(16),
      registeredById: director,
    },
  });
  await prisma.leadPaymentRefund.create({
    data: {
      leadId: dealId,
      installmentId: installment1.id,
      reference: "report-refund",
      amount: 150,
      currency: "KZT",
      refundedAt: at(18),
      reason: "Fixture",
      evidenceReference: "Fixture",
      registeredById: director,
      companyApprovedAt: at(18),
      companyApprovedById: company,
      confirmedAt: at(19),
      confirmedById: director,
    },
  });

  schoolId = (
    await prisma.lead.create({
      data: {
        originSourceId: schoolSource,
        inquiryType: "SCHOOL_BASE",
        salesStage: "NO_ANSWER",
        schoolName: "School A",
        assignedSalesManagerId: manager,
        acceptedAt: at(5),
        createdAt: at(3),
      },
    })
  ).id;
  const batch = await prisma.schoolLeadImportBatch.create({
    data: {
      sourceId: schoolSource,
      schoolCode: "A",
      schoolName: "School A",
      externalBatchId: "school-feb",
      inputHash: "fixture",
      createdAt: at(3),
      createdCount: 1,
      reviewCount: 1,
      rows: {
        create: [
          { externalRowId: "linked", lineNumber: 1, outcome: "CREATED", data: {}, leadId: schoolId },
          { externalRowId: "unresolved", lineNumber: 2, outcome: "REVIEW_REQUIRED", data: {} },
        ],
      },
    },
  });
  batchId = batch.id;
  await prisma.schoolLeadAssignment.create({
    data: { leadId: schoolId, batchId, externalRowId: "linked", managerId: manager, assignedById: director, assignedAt: at(5), firstContactDueAt: at(5, "11:00:00") },
  });
  uncertainId = (
    await prisma.lead.create({
      data: {
        originSourceId: source,
        salesStage: "PREPAYMENT_RECEIVED",
        status: "CONVERTED",
        createdAt: at(4),
        assignedSalesManagerId: manager,
      },
    })
  ).id;
  await prisma.lead.create({ data: { originSourceId: source, inquiryType: "INBOUND", salesStage: "UNPROCESSED", createdAt: new Date("2025-02-28T19:00:00Z") } });
});

after(async () => {
  await app?.close();
  await prisma.$disconnect();
  if (previousSecret === undefined) delete process.env.JWT_SECRET;
  else process.env.JWT_SECRET = previousSecret;
});

test("reports enforce live commercial permissions and validate period/filter/grouping", async () => {
  await get("events", period, admin).expect(403);
  await get("events", period, manager).expect(403);
  await get("events", period, expert).expect(403);
  await get("events", period, company).expect(200);
  await get("events", { ...period, to: period.from }).expect(400);
  await get("events", { ...period, groupBy: "manager,rawSql" }).expect(400);
  await get("events", { ...period, from: "2025-02-01T10:00" }).expect(400);
});

test("report access reads the active user, role and grant inside the service", async () => {
  const { SalesReportsService } = built("./dist/src/modules/lead/service/sales-reports.service.js");
  const reports = new SalesReportsService(prisma);
  const actor = await user("SALES_DIRECTOR");
  const role = await prisma.role.findUniqueOrThrow({ where: { code: "SALES_DIRECTOR" } });
  const grant = { code: "SALES_REPORTS_READ" };
  const catalog = () => reports.catalog(actor);
  await prisma.user.update({ where: { id: actor }, data: { deletedAt: new Date() } });
  try {
    await assert.rejects(catalog(), { status: 403 });
  } finally {
    await prisma.user.update({ where: { id: actor }, data: { deletedAt: null } });
  }
  await prisma.role.update({ where: { id: role.id }, data: { deletedAt: new Date() } });
  try {
    await assert.rejects(catalog(), { status: 403 });
  } finally {
    await prisma.role.update({ where: { id: role.id }, data: { deletedAt: null } });
  }
  await prisma.role.update({ where: { id: role.id }, data: { permissions: { disconnect: grant } } });
  try {
    await assert.rejects(catalog(), { status: 403 });
  } finally {
    await prisma.role.update({ where: { id: role.id }, data: { permissions: { connect: grant } } });
  }
  assert((await catalog()).metrics.includes("inboundReceived"));
});

test("reports count first facts once and use the manager and branch at each event", async () => {
  const rows = (await get("events", period).expect(200)).body.data;
  assert.equal(metric(rows, "inboundReceived")?.deals, 2);
  assert.equal(metric(rows, "schoolReceived")?.deals, 1);
  assert.equal(metric(rows, "firstAssigned")?.deals, 2);
  assert.equal(metric(rows, "firstAttemptOnTime")?.deals, 1);
  assert.equal(metric(rows, "contactAttempts")?.events, 3);
  assert.equal(metric(rows, "contactAttempts")?.deals, 1);
  assert.equal(metric(rows, "phoneCalls")?.events, 3);
  assert.equal(metric(rows, "firstContact")?.deals, 1);
  assert.equal(metric(rows, "qualified")?.deals, 1);
  assert.equal(metric(rows, "interestConfirmed")?.deals, 1);
  assert.equal(metric(rows, "offersAgreed")?.deals, 1);
  const before = (await get("events", { ...period, branch: "shymkent", managerId: manager }).expect(200)).body.data;
  assert.equal(metric(before, "contactAttempts")?.events, 2);
  assert.equal(metric(before, "firstAssigned")?.deals, 1);
  assert.equal((await get("events/inboundReceived", { ...period, managerId: manager }).expect(200)).body.meta.total, 0);
  const after = (await get("events", { ...period, branch: "almaty", managerId: successor }).expect(200)).body.data;
  assert.equal(metric(after, "contactAttempts")?.events, 1);
  assert.equal(metric(after, "firstPaid")?.deals ?? 0, 0);
  assert.equal(metric(after, "signedContracts")?.deals, 1);
  const boundary = (await get("events", { from: "2025-02-01", to: "2025-02-02" }).expect(200)).body.data;
  assert.equal(metric(boundary, "firstAssigned")?.deals ?? 0, 0);
  const firstPayment = (await get("events/firstPaid", { ...period, managerId: manager }).expect(200)).body;
  assert.deepEqual(
    firstPayment.data.map((row: { leadId: number }) => row.leadId),
    [dealId],
  );
});

test("meetings count repeat sessions separately and measure the first brief against the held time", async () => {
  const rows = (await get("events", { ...period, expertId: expert }).expect(200)).body.data;
  assert.equal(metric(rows, "firstConsultationBooked")?.deals, 1);
  assert.equal(metric(rows, "consultationBookings")?.events, 3);
  assert.equal(metric(rows, "consultationsHeld")?.events, 2);
  assert.equal(metric(rows, "consultationsHeld")?.deals, 1);
  assert.equal(metric(rows, "consultationNoShows")?.events, 1);
  assert.equal(metric(rows, "consultationReschedules")?.events, 1);
  assert.equal(metric(rows, "repeatConsultationsHeld")?.events, 1);
  assert.equal(metric(rows, "briefOnTime")?.events, 1);
  assert.equal(metric(rows, "briefLate")?.events, 1);
});

test("cohorts use acquisition, preserve first ownership and separate imported rows, repeat events and uncertain facts", async () => {
  const result = (await get("cohorts", { ...period, sourceId: source, managerId: manager }).expect(200)).body.data;
  assert.equal(result.length, 1);
  assert.deepEqual(result[0].counts, { cohort: 1, attempted: 1, interested: 1, qualified: 1, held: 1, offered: 1, paid: 1, lost: 0 });
  const school = (await get("cohorts", { ...period, batchId }).expect(200)).body.data;
  assert.equal(school[0].counts.cohort, 1);
  assert.equal(school[0].counts.attempted, 0);
  const events = (await get("events", { ...period, batchId }).expect(200)).body.data;
  assert.equal(metric(events, "importedRows")?.events, 2);
  assert.equal(metric(events, "importedConflicts")?.events, 1);
  assert.equal(metric(events, "firstAssigned")?.deals, 1);
});

test("cash flow is separate from current debt and historical review, with an actionable drill-down", async () => {
  const rows = (await get("events", { ...period, currency: "KZT" }).expect(200)).body.data;
  assert.equal(metric(rows, "payments")?.amount, "600");
  assert.equal(metric(rows, "refunds")?.amount, "150");
  assert.equal(metric(rows, "netCash")?.amount, "450");
  const [balance] = (await get("balances", { sourceId: source }).expect(200)).body.data;
  assert.equal(balance.currency, "KZT");
  assert.equal(balance.remaining, "550");
  assert.equal(balance.overdue, "550");
  const overdue = (await get("worklists/overduePayments", { managerId: successor }).expect(200)).body;
  assert.equal(overdue.meta.total, 1);
  assert.equal(overdue.data[0].leadId, dealId);
  assert.equal(overdue.data[0].overdue, "550");
  const review = (await get("worklists/migrationReview").expect(200)).body.data;
  assert.ok(review.some((row: { leadId: number }) => row.leadId === uncertainId));
  const missing = (await get("worklists/startPaymentMissing").expect(200)).body.data;
  assert.ok(missing.some((row: { leadId: number }) => row.leadId === dealId));
  const noAnswer = (await get("worklists/noAnswer", { batchId }).expect(200)).body.data;
  assert.deepEqual(
    noAnswer.map((row: { leadId: number }) => row.leadId),
    [schoolId],
  );
});

test("contract reporting records an actual owner-confirmed send once and does not count a draft or one signature as both", async () => {
  const lead = await prisma.lead.create({
    data: {
      originSourceId: source,
      inquiryType: "INBOUND",
      status: "CONTRACT_PENDING",
      salesStage: "POTENTIAL_CLIENT",
      acceptedAt: at(3),
      assignedSalesManagerId: manager,
      createdAt: at(3),
      contractDraft: { create: { data: {}, reviewRequired: true, signedAt: at(7) } },
    },
  });
  const file = await prisma.leadContractFile.create({
    data: {
      leadId: lead.id,
      draftRevision: 1,
      fileKey: randomUUID(),
      sizeBytes: 200,
      status: "APPROVED",
      reviewedAt: at(5),
      submittedAt: at(4),
    },
  });
  await prisma.leadContractDraft.update({ where: { leadId: lead.id }, data: { reviewFileId: file.id } });
  await prisma.leadContractSignature.create({
    data: {
      fileId: file.id,
      party: "COMPANY",
      actorId: company,
      method: "IN_OFFICE",
      evidenceReference: "reports",
      signedAt: at(7),
    },
  });
  const send = (actor: number, sentAt: Date) =>
    request(app.getHttpServer()).post(`/api/v1/sales/leads/${lead.id}/contract-file/${file.id}/sent`).set("Authorization", auth(actor)).send({ sentAt: sentAt.toISOString() });
  await send(admin, at(6)).expect(403);
  await send(successor, at(6)).expect(404);
  await send(manager, at(4)).expect(409);
  await Promise.all([send(manager, at(6)).expect(200), send(manager, at(6)).expect(200)]);
  await send(manager, at(8)).expect(409);
  const sent = (await get("events/contractsSent", period).expect(200)).body.data;
  assert.equal(sent.length, 1);
  assert.equal(sent[0].leadId, lead.id);
  assert.equal(new Date(sent[0].occurredAt).toISOString(), at(6).toISOString());
  assert.equal(sent[0].managerId, manager);
  const signed = (await get("events/signedContracts", period).expect(200)).body.data;
  assert.deepEqual(
    signed.map((row: { leadId: number }) => row.leadId),
    [dealId],
  );
});

test("current report counts expose the same deals as drill-down and reports honor permission removal", async () => {
  const filters = { managerId: successor, currency: "KZT" };
  const groups = (await get("worklists", { ...filters, groupBy: "manager,branch" }).expect(200)).body.data;
  const overdue = groups.find((row: { metric: string }) => row.metric === "overduePayments");
  assert.deepEqual(overdue.group, { manager: successor, branch: "almaty" });
  assert.equal(overdue.deals, (await get("worklists/overduePayments", filters).expect(200)).body.meta.total);
  const page = (await get("events/contactAttempts", { ...period, page: 2, limit: 1 }).expect(200)).body;
  assert.equal(page.meta.total, 3);
  assert.equal(page.data.length, 1);
  const empty = (await get("events/contactAttempts", { ...period, page: 4, limit: 1 }).expect(200)).body;
  assert.equal(empty.meta.total, 3);
  assert.deepEqual(empty.data, []);
  await prisma.permission.update({ where: { code: "SALES_REPORTS_READ" }, data: { deletedAt: new Date() } });
  try {
    await get("events", period).expect(403);
    await get("catalog", {}, company).expect(403);
  } finally {
    await prisma.permission.update({ where: { code: "SALES_REPORTS_READ" }, data: { deletedAt: null } });
  }
});

test(
  "reporting benchmark retains bounded SQL round trips and database-side paging",
  {
    skip: process.env.SALES_REPORT_BENCHMARK !== "1",
    timeout: 90_000,
  },
  async () => {
    const { Prisma }: typeof import("../generated/prisma/client") = built("./dist/generated/prisma/client.js");
    const { SalesReportsService } = built("./dist/src/modules/lead/service/sales-reports.service.js");
    const fixtureSource = (await prisma.leadSource.create({ data: { code: "report-benchmark", name: "Reporting load test" } })).id;
    await prisma.$executeRaw`
    INSERT INTO "Lead" ("originSourceId", "inquiryType", "salesStage", "assignedSalesManagerId", "acceptedAt", "branchCode", "createdAt", "updatedAt")
    SELECT ${fixtureSource}, 'INBOUND', 'ASSIGNED', CASE WHEN n % 3 = 0 THEN ${successor}::int ELSE ${manager}::int END,
      timestamp '2025-02-01' + (n % 90) * interval '1 day' + interval '15 minutes',
      CASE WHEN n % 2 = 0 THEN 'almaty' ELSE 'shymkent' END,
      timestamp '2025-02-01' + (n % 90) * interval '1 day', now()
    FROM generate_series(1, 16000) n
  `;
    await prisma.$executeRaw`
    INSERT INTO "LeadActivity" ("leadId", "actorUserId", type, metadata, "createdAt")
    SELECT id, CASE WHEN id % 5 = 0 THEN ${manager}::int ELSE "assignedSalesManagerId" END,
      'LEAD_ACCEPTED', jsonb_build_object('salesStage','ASSIGNED'), "acceptedAt"
    FROM "Lead" WHERE "originSourceId" = ${fixtureSource}
  `;
    await prisma.$executeRaw`
    INSERT INTO "LeadActivity" ("leadId", "actorUserId", type, metadata, "createdAt")
    SELECT id, ${director}, 'LEAD_RESPONSIBLE_CHANGED', jsonb_build_object('previousManagerId', ${manager}::int, 'managerId', "assignedSalesManagerId"),
      "acceptedAt" + interval '2 hours'
    FROM "Lead" WHERE "originSourceId" = ${fixtureSource} AND id % 5 = 0
  `;
    await prisma.$executeRaw`
    INSERT INTO "LeadContactAttempt" ("leadId","actorUserId","requestId","occurredAt",channel,outcome)
    SELECT l.id,l."assignedSalesManagerId",gen_random_uuid(),l."acceptedAt" + n * interval '40 minutes', 'PHONE',
      CASE WHEN n = 3 THEN 'CONTACTED'::"LeadContactOutcome" ELSE 'NO_ANSWER'::"LeadContactOutcome" END
    FROM "Lead" l CROSS JOIN generate_series(1,3) n WHERE l."originSourceId" = ${fixtureSource}
  `;
    await prisma.$executeRaw`
    INSERT INTO "LeadTask" ("leadId","assigneeId",title,"automationKey","dueAt","completedAt","createdAt","updatedAt")
    SELECT id, "assignedSalesManagerId", 'Fixture', 'FIRST_CONTACT', "acceptedAt" + interval '30 minutes',
      CASE WHEN id % 11 <> 0 THEN "acceptedAt" + interval '40 minutes' END, "acceptedAt", now()
    FROM "Lead" WHERE "originSourceId" = ${fixtureSource}
  `;
    await prisma.$executeRaw`
    INSERT INTO "LeadExpertCall" ("leadId","salesManagerId","bookedByManagerId","expertUserId","startTime","endTime","createdAt","updatedAt",status,outcome,"heldAt","completedAt")
    SELECT id,"assignedSalesManagerId","assignedSalesManagerId",${expert},
      "acceptedAt" + interval '1 day',"acceptedAt" + interval '25 hours',"acceptedAt" + interval '3 hours',now(),
      'COMPLETED','FOLLOW_UP',"acceptedAt" + interval '25 hours',"acceptedAt" + interval '25 hours'
    FROM "Lead" WHERE "originSourceId" = ${fixtureSource} AND id % 2 = 0
  `;
    await prisma.$executeRaw`
    INSERT INTO "LeadConsultationBrief" ("callId",revision,"requestId","submittedById","submittedAt",content)
    SELECT c.id,1,gen_random_uuid(),${expert},c."heldAt" + interval '14 minutes','{}'::jsonb
    FROM "LeadExpertCall" c JOIN "Lead" l ON l.id = c."leadId" WHERE l."originSourceId" = ${fixtureSource} AND l.id % 4 = 0
  `;
    await prisma.$executeRaw`
    INSERT INTO "LeadActivity" ("leadId","actorUserId",type,metadata,"createdAt")
    SELECT id,"assignedSalesManagerId",'LEAD_SALES_STAGE_CHANGED',
      jsonb_build_object('to','POTENTIAL_CLIENT','reason','OFFER_ACCEPTED','evidence',jsonb_build_object('offer',jsonb_build_object(
        'packageName','Fixture','amount',1000,'currency','KZT','nextActionAt',("acceptedAt" AT TIME ZONE 'UTC')))),
      "acceptedAt" + interval '2 days'
    FROM "Lead" WHERE "originSourceId" = ${fixtureSource} AND id % 10 = 0
  `;
    await prisma.$executeRaw`
    INSERT INTO "LeadPaymentReceipt" (id,"leadId",reference,amount,currency,"paidAt","registeredById","confirmedAt","confirmedById")
    SELECT gen_random_uuid()::text,id,'bench-' || id,500,'KZT',"acceptedAt" + interval '3 days',${director},"acceptedAt" + interval '4 days',${director}
    FROM "Lead" WHERE "originSourceId" = ${fixtureSource} AND id % 10 = 0
  `;
    await prisma.$executeRaw`
      INSERT INTO "User" (firstname,lastname,email,password,"roleId","updatedAt")
      SELECT 'Synthetic','Student','report-load-' || l.id || '@example.test','unused',r.id,now()
      FROM "Lead" l JOIN "Role" r ON r.code = 'STUDENT' WHERE l."originSourceId" = ${fixtureSource} AND l.id % 10 = 0
    `;
    await prisma.$executeRaw`
      INSERT INTO "Contract" (id,"contractNumber","studentId","subscriptionTier",price,currency,status,"studentSignedAt","expertSignedAt","createdAt","updatedAt")
      SELECT 'report-' || l.id,'report-' || l.id,u.id,'EXPERT_MENTORSHIP',1000,'KZT','SIGNED',l."acceptedAt",l."acceptedAt",l."acceptedAt",now()
      FROM "Lead" l JOIN "User" u ON u.email = 'report-load-' || l.id || '@example.test' WHERE l."originSourceId" = ${fixtureSource}
    `;
    await prisma.$executeRaw`
      UPDATE "Lead" l SET "contractId" = c.id, "studentId" = c."studentId" FROM "Contract" c
      WHERE c.id = 'report-' || l.id AND l."originSourceId" = ${fixtureSource}
    `;
    await prisma.$executeRaw`
      INSERT INTO "ContractInstallment" (id,"contractId",number,amount,"dueDate")
      SELECT gen_random_uuid()::text,c.id,n,500,c."createdAt"::date + 30 * n
      FROM "Contract" c CROSS JOIN generate_series(1,2) n WHERE c.id LIKE 'report-%'
    `;
    await prisma.$executeRaw`
      INSERT INTO "LeadPaymentRefund" (id,"leadId","receiptId",reference,amount,currency,reason,"evidenceReference","refundedAt",
          "registeredById","companyApprovedAt","companyApprovedById","confirmedAt","confirmedById")
      SELECT gen_random_uuid()::text,r."leadId",r.id,'report-refund-' || r.id,50,'KZT','Fixture','Fixture',r."paidAt" + interval '5 days',
        ${director},r."paidAt" + interval '6 days',${company},r."paidAt" + interval '7 days',${director}
      FROM "LeadPaymentReceipt" r WHERE r.reference LIKE 'bench-%' AND r."leadId" % 40 = 0
    `;
    for (const table of [
      "Lead",
      "LeadActivity",
      "LeadContactAttempt",
      "LeadTask",
      "LeadExpertCall",
      "LeadConsultationBrief",
      "LeadPaymentReceipt",
      "Contract",
      "ContractInstallment",
      "LeadPaymentRefund",
    ]) {
      await prisma.$executeRawUnsafe(`ANALYZE "${table}"`);
    }

    let roundTrips = 0;
    let capturePlan = false;
    let explain: Record<string, unknown> = {};
    const traced = {
      $transaction: (fn: (tx: unknown) => unknown, options: object) =>
        prisma.$transaction(async tx => {
          let statement: PrismaTypes.Sql | undefined;
          const result = await fn({
            $queryRaw: (chunks: TemplateStringsArray, ...values: unknown[]) => {
              roundTrips++;
              statement = Prisma.sql(chunks, ...values);
              return tx.$queryRaw(statement);
            },
          });
          if (capturePlan) {
            assert(statement);
            // EXPLAIN must use the same session settings as the actual report.
            const [row] = await tx.$queryRaw<{ "QUERY PLAN": Record<string, unknown>[] }[]>`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${statement}`;
            explain = row["QUERY PLAN"][0];
          }
          return result;
        }, options),
    };
    const service = new SalesReportsService(traced);
    const scope = { sourceId: fixtureSource, page: 1, limit: 20 };
    const queries = [
      ["events", () => service.events(director, { ...scope, from: "2025-02-01", to: "2025-03-01", groupBy: "manager,branch" })],
      ["cohorts", () => service.cohorts(director, { ...scope, from: "2025-02-01", to: "2025-03-01", groupBy: "manager,branch" })],
      ["worklist", () => service.lists(director, { ...scope, managerId: manager }, "overdueTasks")],
      ["balances", () => service.balances(director, { ...scope, groupBy: "manager,branch" })],
    ] as const;
    for (const [name, run] of queries) {
      const durations: number[] = [];
      for (let trial = 0; trial < 3; trial++) {
        roundTrips = 0;
        const start = performance.now();
        const result = await run();
        durations.push(Math.round(performance.now() - start));
        assert.equal(roundTrips, 2);
        assert.ok(result.data.length <= 20);
        assert.ok(result.meta.total > 0);
      }
      capturePlan = true;
      await run();
      capturePlan = false;
      assert.equal(explain.JIT, undefined);
      writeFileSync(join(tmpdir(), `oxus-sales-report-${name}-${process.pid}.json`), JSON.stringify(explain));
      const indexes = new Set([...JSON.stringify(explain).matchAll(/"Index Name":"([^"]+)"/g)].map(match => match[1]));
      const executionTime = explain["Execution Time"];
      assert(typeof executionTime === "number");
      console.log(`report benchmark ${name}: median ${durations.sort((a, b) => a - b)[1]} ms, SQL ${executionTime} ms, 2 queries, indexes ${[...indexes].join(", ")}`);
    }
  },
);

test("conversion excludes explicitly closed duplicates and cash separates currencies by operation date", async () => {
  const duplicate = await prisma.lead.create({
    data: {
      originSourceId: source,
      inquiryType: "INBOUND",
      salesStage: "CLOSED_LOST",
      status: "REJECTED",
      createdAt: at(8),
      rejectedAt: at(9),
      rejectionReason: "Дубль",
      assignedSalesManagerId: manager,
      acceptedAt: at(8),
    },
  });
  await activity(duplicate.id, "LEAD_ACCEPTED", at(8), manager, {});
  await activity(dealId, "LEAD_DETAILS_UPDATED", at(22), successor, { changes: { qualification: { from: null, to: "QUALIFIED" } } });
  const cohort = (await get("cohorts", { ...period, managerId: manager, sourceId: source }).expect(200)).body.data;
  assert.equal(cohort[0].counts.cohort, 2);
  assert.equal(cohort[0].counts.qualified, 1);
  assert.equal(cohort[0].counts.lost, 0);
  const later = (await get("events/qualified", { ...period, from: "2025-02-20" }).expect(200)).body;
  assert.equal(later.meta.total, 0);

  const dollar = await prisma.lead.create({ data: { originSourceId: source, inquiryType: "INBOUND", createdAt: at(8) } });
  await prisma.leadPaymentReceipt.create({
    data: {
      leadId: dollar.id,
      reference: "report-usd",
      amount: "12.52",
      currency: "USD",
      paidAt: at(16),
      confirmedAt: at(20),
      registeredById: director,
      confirmedById: director,
    },
  });
  const amounts = (await get("events", { ...period, sourceId: source, from: "2025-02-16", to: "2025-02-17", groupBy: "currency" }).expect(200)).body.data.filter(
    (row: { metric: string }) => row.metric === "payments",
  );
  assert.deepEqual(
    amounts.map((row: { currency: string; amount: string }) => [row.currency, row.amount]),
    [
      ["KZT", "100"],
      ["USD", "12.52"],
    ],
  );
});

test("handoff reports distinguish exact 50 percent, director approval, expert acceptance and actual start", async () => {
  const student = await user("STUDENT");
  const contract = await prisma.contract.create({
    data: {
      contractNumber: "REPORT-HANDOFF",
      studentId: student,
      subscriptionTier: "EXPERT_MENTORSHIP",
      price: 100,
      currency: "KZT",
      status: "SIGNED",
      studentSignedAt: at(10),
      expertSignedAt: at(10),
    },
  });
  const lead = await prisma.lead.create({
    data: {
      originSourceId: source,
      contractId: contract.id,
      assignedSalesManagerId: manager,
      assignedExpertUserId: expert,
      studentId: student,
      salesStage: "PREPAYMENT_RECEIVED",
      status: "CONTRACT_PENDING",
      inquiryType: "INBOUND",
      acceptedAt: at(8),
      createdAt: at(8),
    },
  });
  await prisma.contractInstallment.createMany({
    data: [1, 2].map(number => ({
      id: randomUUID(),
      contractId: contract.id,
      number,
      amount: 50,
      dueDate: at(number === 1 ? 11 : 28),
    })),
  });
  await prisma.leadPaymentReceipt.create({
    data: {
      leadId: lead.id,
      reference: "report-start-50",
      amount: 50,
      currency: "KZT",
      paidAt: at(11),
      registeredById: director,
      confirmedById: director,
      confirmedAt: at(11),
    },
  });
  const includes = async (name: string) => (await get(`worklists/${name}`, { studentId: student }).expect(200)).body.meta.total;
  assert.equal(await includes("readyForHandoff"), 1);
  assert.equal(await includes("expertPending"), 0);
  assert.equal(await includes("supportStarted"), 0);
  await prisma.leadSupportHandoff.create({
    data: {
      leadId: lead.id,
      contractId: contract.id,
      expertUserId: expert,
      submittedById: manager,
      materials: "Fixture",
      nextSteps: "Fixture",
      submittedAt: at(12),
      approvedAt: at(13),
    },
  });
  await prisma.contract.update({ where: { id: contract.id }, data: { supportApprovedByUserId: director } });
  assert.equal(await includes("readyForHandoff"), 0);
  assert.equal(await includes("expertPending"), 1);
  assert.equal(await includes("supportStarted"), 0);
  await prisma.leadSupportHandoff.update({ where: { leadId: lead.id }, data: { acceptedAt: at(14) } });
  await prisma.contract.update({ where: { id: contract.id }, data: { supportStartedAt: at(15) } });
  await prisma.lead.update({ where: { id: lead.id }, data: { status: "CONVERTED", convertedAt: at(15) } });
  assert.equal(await includes("expertPending"), 0);
  assert.equal(await includes("supportStarted"), 1);
  assert.equal(await includes("debts"), 1);
  const rows = (await get("events", { ...period, studentId: student }).expect(200)).body.data;
  for (const event of ["handoffSubmitted", "handoffApproved", "handoffAccepted", "supportStarted"]) assert.equal(metric(rows, event)?.deals, 1);
  const started = (await get("events/supportStarted", { ...period, studentId: student }).expect(200)).body.data[0];
  assert.equal(new Date(started.occurredAt).toISOString(), at(15).toISOString());
});
