import "reflect-metadata";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { Client } from "pg";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { Logger, ValidationPipe } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { JwtService } from "@nestjs/jwt";
import { Test } from "@nestjs/testing";
import request from "supertest";
import type { Prisma } from "../generated/prisma/client";
import { PrismaService } from "../src/database/prisma.service";

test("historical Sales backfill requires evidence, preserves prior records and is safe to repeat", async () => {
  const url = new URL(process.env.DATABASE_URL ?? "");
  assert(["localhost", "127.0.0.1"].includes(url.hostname) && url.pathname.endsWith("_test"), "Use a disposable local *_test database");
  const prisma = new PrismaService();
  const client = new Client({ connectionString: url.toString() });
  await client.connect();
  try {
    const at = new Date(Date.now() - 86400_000);
    const future = new Date(Date.now() + 86400_000);
    const user = async (code: string) => {
      await prisma.role.upsert({ where: { code }, create: { code, name: code }, update: {} });
      return prisma.user.create({ data: { firstname: "Migration", lastname: "Fixture", email: `${randomUUID()}@example.test`, password: "unused", role: { connect: { code } } } });
    };
    const manager = await user("SALES_MANAGER");
    const expert = await user("EXPERT");
    const student = await user("STUDENT");
    const lead = (data: Prisma.LeadUncheckedCreateInput = {}) => prisma.lead.create({ data: { phoneNumber: "+77000000001", ...data } });
    const owned = { assignedSalesManagerId: manager.id, acceptedAt: at };
    const call = { salesManagerId: manager.id, expertUserId: expert.id, startTime: at, endTime: new Date(+at + 3600_000) };
    const withCall = { ...owned, assignedExpertUserId: expert.id };
    const contract = async (confirmed: boolean, paid: boolean, supported = false) =>
      prisma.contract.create({
        data: {
          studentId: student.id,
          contractNumber: randomUUID(),
          subscriptionTier: "EXPERT_MENTORSHIP",
          price: 100,
          status: "SIGNED",
          studentSignedAt: at,
          expertSignedAt: at,
          ...(supported ? { supportStartedAt: at } : {}),
          installments: {
            create: {
              amount: 50,
              number: 1,
              dueDate: at,
              paidAt: paid ? at : undefined,
              confirmedAt: confirmed ? at : undefined,
              confirmedByUserId: confirmed ? manager.id : undefined,
            },
          },
        },
      });
    const booked = await lead({
      ...withCall,
      status: "OFFICE_INVITED",
      expertCalls: { create: { ...call, startTime: future, endTime: new Date(+future + 3600_000), format: "OFFICE", officeCode: "almaty", officeAddress: "Office" } },
    });
    const held = await lead({ ...withCall, status: "RECALL", expertCalls: { create: { ...call, status: "COMPLETED", outcome: "FOLLOW_UP", completedAt: call.endTime } } });
    const signed = await lead({ ...owned, status: "CONTRACT_PENDING", contractId: (await contract(false, false)).id });
    const paid = await lead({ ...owned, status: "CONVERTED", convertedAt: at, contractId: (await contract(true, true, true)).id });
    const bareRecall = await lead({ ...owned, status: "RECALL", callbackReason: "NO_ANSWER" });
    const missed = await lead({
      ...owned,
      status: "RECALL",
      callbacks: { create: { salesManagerId: manager.id, scheduledFor: at, status: "COMPLETED", reason: "NO_ANSWER", completedAt: at } },
    });
    const ambiguous = await lead({ ...owned, status: "CONVERTED", convertedAt: at, contractId: (await contract(false, true, true)).id });
    const noShow = await lead({ ...withCall, status: "RECALL", expertCalls: { create: { ...call, status: "COMPLETED", outcome: "NO_SHOW", completedAt: call.endTime } } });
    const expired = await lead({ ...withCall, status: "CALL_SCHEDULED", expertCalls: { create: call } });
    const tentative = await lead({
      ...withCall,
      status: "CALL_SCHEDULED",
      expertCalls: { create: { ...call, startTime: future, endTime: new Date(+future + 3600_000), shortNotice: true } },
    });
    const school = await lead({ inquiryType: "SCHOOL_BASE", schoolName: "School", studentName: "Student" });
    const declined = await lead({ ...owned, status: "REJECTED", rejectedAt: at, rejectionReason: "Перенос поступления" });
    const working = await lead({ ...owned, familyInterestConfirmed: true, inquiryRequest: "Admission", qualification: "QUALIFIED" });
    const direct = await lead({
      submissions: { create: { sourceId: 1, rawPayload: { questionnaire: ["original"] } } },
      activities: { create: { type: "LEAD_CREATED", createdAt: at, metadata: { historical: true } } },
    });
    const assigned = await lead(owned);
    const existing = await lead({ salesStage: "IN_PROGRESS", ...owned });
    const archived = await lead({ deletedAt: at });
    const expected = new Map([
      [booked.id, "CONSULTATION_SCHEDULED"],
      [held.id, "CONSULTATION_COMPLETED"],
      [signed.id, "POTENTIAL_CLIENT"],
      [paid.id, "PREPAYMENT_RECEIVED"],
      [bareRecall.id, null],
      [missed.id, "NO_ANSWER"],
      [ambiguous.id, null],
      [noShow.id, null],
      [expired.id, null],
      [tentative.id, null],
      [school.id, "SCHOOL_BASE"],
      [declined.id, "CLOSED_LOST"],
      [working.id, "IN_PROGRESS"],
      [direct.id, "UNPROCESSED"],
      [assigned.id, "ASSIGNED"],
      [existing.id, "IN_PROGRESS"],
      [archived.id, null],
    ]);
    const scope = { id: { in: [...expected.keys()] } };
    const readLeads = () =>
      prisma.lead.findMany({
        where: scope,
        orderBy: { id: "asc" },
        include: { callbacks: true, expertCalls: true, contract: { include: { installments: true } }, tasks: true, submissions: true },
      });
    const before = await readLeads();
    const originalActivity = await prisma.leadActivity.findFirstOrThrow({ where: { leadId: direct.id, type: "LEAD_CREATED" } });
    const sql = await readFile("src/prisma/migrations/20261129230000_backfill_sales_stages/migration.sql", "utf8");
    await client.query(sql);
    const after = await readLeads();
    assert.deepEqual(
      after.map(({ id, salesStage }) => [id, salesStage]),
      before.map(({ id }) => [id, expected.get(id)]),
    );
    assert.deepEqual(
      after.map(record => ({ ...record, salesStage: null })),
      before.map(record => ({ ...record, salesStage: null })),
    );
    assert.deepEqual(await prisma.leadActivity.findUnique({ where: { id: originalActivity.id } }), originalActivity);
    const readReviews = () => prisma.salesMigrationReview.findMany({ where: { leadId: scope.id }, orderBy: { leadId: "asc" } });
    const reviews = await readReviews();
    assert.deepEqual(
      reviews.map(row => row.leadId).sort((a, b) => a - b),
      [bareRecall.id, ambiguous.id, noShow.id, expired.id, tentative.id].sort((a, b) => a - b),
    );
    assert.equal(reviews.find(row => row.leadId === ambiguous.id)?.originalStatus, "CONVERTED");
    const activities = await prisma.leadActivity.findMany({ where: { leadId: scope.id }, orderBy: { id: "asc" } });
    await client.query(sql);
    assert.deepEqual(await readLeads(), after);
    assert.deepEqual(await readReviews(), reviews);
    assert.deepEqual(await prisma.leadActivity.findMany({ where: { leadId: scope.id }, orderBy: { id: "asc" } }), activities);
  } finally {
    await client.end();
    await prisma.$disconnect();
  }
});

test("HTTP: the director assigns review without changing the sales owner, and the reviewer can resolve recorded evidence only", async () => {
  const url = new URL(process.env.DATABASE_URL ?? "");
  assert(["localhost", "127.0.0.1"].includes(url.hostname) && url.pathname.endsWith("_test"), "Use a disposable local *_test database");
  const prisma = new PrismaService();
  const built = createRequire(resolve("package.json"));
  const { SalesMigrationReviewController } = built("./dist/src/modules/lead/api/sales-migration-review.controller.js");
  const { SalesMigrationReviewService } = built("./dist/src/modules/lead/service/sales-migration-review.service.js");
  const { SalesLeadController } = built("./dist/src/modules/lead/api/sales-lead.controller.js");
  const { SalesLeadRepository } = built("./dist/src/modules/lead/repository/sales-lead.repository.js");
  const { SalesLeadService } = built("./dist/src/modules/lead/service/sales-lead.service.js");
  const { LeadExpertCallService } = built("./dist/src/modules/lead/service/lead-expert-call.service.js");
  const { JwtAuthGuard } = built("./dist/src/modules/admin/auth/rbac/auth.guard.js");
  const { RolesGuard } = built("./dist/src/modules/admin/auth/rbac/roles.guard.js");
  const secret = randomUUID();
  const originalSecret = process.env.JWT_SECRET;
  process.env.JWT_SECRET = secret;
  const jwt = new JwtService();
  const eventRecipients: number[] = [];
  const realtime = { emitLeadUpdated: (id: number) => eventRecipients.push(id) };
  Logger.overrideLogger(false);
  const module = await Test.createTestingModule({
    controllers: [SalesMigrationReviewController, SalesLeadController],
    providers: [
      { provide: SalesMigrationReviewService, useValue: new SalesMigrationReviewService(prisma, realtime) },
      { provide: SalesLeadService, useValue: new SalesLeadService(new SalesLeadRepository(prisma), {}, realtime, {}) },
      { provide: LeadExpertCallService, useValue: {} },
    ],
  })
    .overrideGuard(JwtAuthGuard)
    .useValue(new JwtAuthGuard(new Reflector(), jwt, prisma))
    .overrideGuard(RolesGuard)
    .useValue(new RolesGuard(new Reflector()))
    .compile();
  const app = module.createNestApplication();
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: true }));
  try {
    await app.listen(0, "127.0.0.1");
    const permission = "SALES_LEADS_REVIEW_MIGRATION";
    const poolPermission = "SALES_LEADS_READ_UNASSIGNED";
    const claimPermission = "SALES_LEADS_ACCEPT";
    for (const code of [permission, poolPermission, claimPermission]) await prisma.permission.upsert({ where: { code }, create: { code, name: code }, update: {} });
    const user = async (code: string, permissions: string[] = []) => {
      const connect = permissions.map(code => ({ code }));
      await prisma.role.upsert({ where: { code }, create: { code, name: code, permissions: { connect } }, update: { permissions: { connect } } });
      return prisma.user.create({ data: { firstname: "Review", lastname: "Fixture", email: `${randomUUID()}@example.test`, password: "unused", role: { connect: { code } } } });
    };
    const director = await user("SALES_DIRECTOR", [permission]);
    const owner = await user("SALES_MANAGER", [permission, poolPermission, claimPermission]);
    const reviewer = await user("SALES_MANAGER");
    const admin = await user("ADMIN", [permission]);
    const path = "/sales/migration-reviews";
    const http = (actor: number, method: "get" | "patch" | "post", route: string) =>
      request(app.getHttpServer())
        [method](route)
        .set("Authorization", `Bearer ${jwt.sign({ sub: actor }, { secret })}`);
    const lead = await prisma.lead.create({
      data: { status: "RECALL", assignedSalesManagerId: owner.id, migrationReview: { create: { originalStatus: "RECALL", reason: "INSUFFICIENT_EVIDENCE" } } },
    });
    const unassigned = await prisma.lead.create({ data: { status: "NEW", migrationReview: { create: { originalStatus: "NEW", reason: "INSUFFICIENT_EVIDENCE" } } } });
    const school = await prisma.lead.create({ data: { status: "NEW", salesStage: "SCHOOL_BASE", inquiryType: "SCHOOL_BASE" } });
    for (const outsidePool of [unassigned, school]) {
      assert.equal((await http(owner.id, "get", "/sales/leads").query({ search: outsidePool.id, salesStage: "UNPROCESSED" }).expect(200)).body.meta.total, 0);
      await http(owner.id, "get", `/sales/leads/${outsidePool.id}`).expect(404);
      await http(owner.id, "post", `/sales/leads/${outsidePool.id}/accept`).expect(409);
    }
    await http(admin.id, "get", path).expect(403);
    await http(owner.id, "get", `${path}/${lead.id}`).expect(404);
    assert.equal((await http(reviewer.id, "get", path).expect(200)).body.meta.total, 0);
    const details = await http(director.id, "get", `${path}/${lead.id}`).expect(200);
    assert.equal(details.body.originalStatus, "RECALL");
    assert.equal(details.body.classification.stage, null);
    await http(owner.id, "patch", `${path}/${lead.id}/assignee`).send({ reviewerId: owner.id }).expect(403);
    await http(director.id, "patch", `${path}/${lead.id}/assignee`).send({ reviewerId: admin.id }).expect(400);
    await http(director.id, "patch", `${path}/${lead.id}/assignee`).send({ reviewerId: reviewer.id }).expect(200);
    const mine = (await http(reviewer.id, "get", path).expect(200)).body;
    assert.equal(mine.meta.total, 1);
    assert.equal(mine.data[0].leadId, lead.id);
    const result = `${path}/${lead.id}/resolve`;
    await http(reviewer.id, "post", result).send({ salesStage: "PREPAYMENT_RECEIVED", note: "Запись проверена" }).expect(409);
    await prisma.lead.update({
      where: { id: lead.id },
      data: { familyInterestConfirmed: true, inquiryRequest: "Admission", qualification: "QUALIFIED", salesStage: "IN_PROGRESS" },
    });
    assert.equal((await http(owner.id, "get", "/sales/leads").query({ search: lead.id, salesStage: "IN_PROGRESS" }).expect(200)).body.meta.total, 0);
    const reviewed = (await http(reviewer.id, "post", result).send({ salesStage: "IN_PROGRESS", note: "Запись проверена" }).expect(200)).body;
    assert.equal(reviewed.resolvedStage, "IN_PROGRESS");
    assert.equal(reviewed.resolvedById, reviewer.id);
    assert.equal((await http(reviewer.id, "get", path).expect(200)).body.meta.total, 0);
    assert.equal((await http(reviewer.id, "get", path).query({ status: "RESOLVED" }).expect(200)).body.meta.total, 1);
    const current = await prisma.lead.findUniqueOrThrow({ where: { id: lead.id } });
    assert.equal(current.assignedSalesManagerId, owner.id);
    assert.equal(current.status, lead.status);
    assert.equal(+current.statusChangedAt, +lead.statusChangedAt);
    assert.equal((await http(owner.id, "get", "/sales/leads").query({ search: lead.id, salesStage: "IN_PROGRESS" }).expect(200)).body.meta.total, 1);
    await http(reviewer.id, "post", result).send({ salesStage: "IN_PROGRESS", note: "Запись проверена" }).expect(200);
    assert.deepEqual(eventRecipients, [owner.id]);
  } finally {
    await app.close();
    await prisma.$disconnect();
    if (originalSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = originalSecret;
  }
});
