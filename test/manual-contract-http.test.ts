/** Run against a disposable local *_test database after nest build and migrations. */
import "reflect-metadata";
import assert from "node:assert/strict";
import { randomInt, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { Readable } from "node:stream";
import { before, after, test } from "node:test";
import { Test } from "@nestjs/testing";
import { JwtService } from "@nestjs/jwt";
import { Reflector } from "@nestjs/core";
import { Logger, ValidationPipe, type INestApplication } from "@nestjs/common";
import request from "supertest";
import { useContainer } from "class-validator";
import type { PrismaService as PrismaServiceType } from "../src/database/prisma.service";
import { approveContractFileFixture, assignedContractFixture, finishSalesContract, heldConsultation, salesSignatureFixture } from "./sales-fixtures";

const built = createRequire(resolve("package.json"));
const klass = (path: string, name: string) => built(`./dist/src/${path}.js`)[name];
const PrismaService = klass("database/prisma.service", "PrismaService");
const LeadContractService = klass("modules/lead/service/lead-contract.service", "LeadContractService");
const SalesContractAuthorizationController = klass("modules/lead/api/sales-contract-authorization.controller", "SalesContractAuthorizationController");
const SalesPaymentController = klass("modules/lead/api/sales-contract-authorization.controller", "SalesPaymentController");
const SalesContractPriceChangeController = klass("modules/lead/api/sales-contract-price-change.controller", "SalesContractPriceChangeController");
const SalesContractPriceChangeService = klass("modules/lead/service/sales-contract-price-change.service", "SalesContractPriceChangeService");
const SalesRefundController = klass("modules/lead/api/sales-refund.controller", "SalesRefundController");
const SalesRefundService = klass("modules/lead/service/sales-refund.service", "SalesRefundService");
const SalesPaymentControlService = klass("modules/lead/service/sales-payment-control.service", "SalesPaymentControlService");
const LeadNotificationProcessor = klass("modules/lead/service/lead-notification.processor", "LeadNotificationProcessor");
const SalesSlaController = klass("modules/lead/api/sales-sla.controller", "SalesSlaController");
const SalesSlaService = klass("modules/lead/service/sales-sla.service", "SalesSlaService");
const SalesPaymentService = klass("modules/lead/service/sales-payment.service", "SalesPaymentService");
const ExpertLeadService = klass("modules/lead/service/expert-lead.service", "ExpertLeadService");
const ExpertLeadController = klass("modules/lead/api/expert-lead.controller", "ExpertLeadController");
const SalesPrepaymentController = klass("modules/lead/api/sales-prepayment.controller", "SalesPrepaymentController");
const SalesHandoffController = klass("modules/lead/api/sales-handoff.controller", "SalesHandoffController");
const SalesManagerHandoffController = klass("modules/lead/api/sales-handoff.controller", "SalesManagerHandoffController");
const ExpertSupportHandoffController = klass("modules/lead/api/sales-handoff.controller", "ExpertSupportHandoffController");
const SalesHandoffService = klass("modules/lead/service/sales-handoff.service", "SalesHandoffService");
const SalesConsultationController = klass("modules/lead/api/sales-consultation.controller", "SalesConsultationController");
const SalesConsultationService = klass("modules/lead/service/sales-consultation.service", "SalesConsultationService");
const ContractPreparerController = klass("modules/lead/api/sales-contract-preparation.controller", "ContractPreparerController");
const SalesContractAssignmentController = klass("modules/lead/api/sales-contract-preparation.controller", "SalesContractAssignmentController");
const SalesContractPreparationService = klass("modules/lead/service/sales-contract-preparation.service", "SalesContractPreparationService");
const ContractPreparerFileController = klass("modules/lead/api/sales-contract-file.controller", "ContractPreparerFileController");
const SalesContractFileReviewController = klass("modules/lead/api/sales-contract-file.controller", "SalesContractFileReviewController");
const ExpertContractDraftFileController = klass("modules/lead/api/sales-contract-file.controller", "ExpertContractDraftFileController");
const SalesContractFileService = klass("modules/lead/service/sales-contract-file.service", "SalesContractFileService");
const validateStudentDocumentFile = klass("common/utils/minio/student-document-file", "validateStudentDocumentFile");
const SalesLeadRepository = klass("modules/lead/repository/sales-lead.repository", "SalesLeadRepository");
const SalesLeadService = klass("modules/lead/service/sales-lead.service", "SalesLeadService");
const LeadGuestMeetingService = klass("modules/lead/service/lead-guest-meeting.service", "LeadGuestMeetingService");
const LeadStudentInvitationService = klass("modules/lead/service/lead-student-invitation.service", "LeadStudentInvitationService");
const ContractService = klass("modules/contract/service/contract.service", "ContractService");
const ContractRepository = klass("modules/contract/repository/contract.repository", "ContractRepository");
const ExpertContractController = klass("modules/contract/api/expert-contract.controller", "ExpertContractController");
const ContractController = klass("modules/contract/api/contract.controller", "ContractController");
const ManualContractService = klass("modules/contract/service/manual-contract.service", "ManualContractService");
const ManualContractController = klass("modules/contract/api/manual-contract.controller", "ManualContractController");
const FinanceService = klass("modules/admin/finance.service", "FinanceService");
const JwtAuthGuard = klass("modules/admin/auth/rbac/auth.guard", "JwtAuthGuard");
const RolesGuard = klass("modules/admin/auth/rbac/roles.guard", "RolesGuard");
const ExistsValidator = klass("common/validators/exists.validator", "ExistsValidator");
const databaseUrl = new URL(process.env.DATABASE_URL ?? "");
assert(["127.0.0.1", "localhost"].includes(databaseUrl.hostname) && databaseUrl.pathname.endsWith("_test"), "Use a disposable local *_test database");
const prisma: PrismaServiceType = new PrismaService();
const jwt = new JwtService();
const runId = randomUUID();
const secret = randomUUID();
const originalSecret = process.env.JWT_SECRET;
const realtime = { emitLeadUpdated() {}, emitExpertLeadUpdated() {}, emitExpertCallRemoved() {}, emitNotification() {} };
const invitations = { async enqueue() {} };
const storedDraftFiles = new Map<string, Buffer>();
let pauseDraftUpload: (() => Promise<void>) | undefined;
const draftStorage = {
  async uploadPrivateDocument(file: Express.Multer.File, options: { beforeUpload(key: string): Promise<void> }) {
    const { buffer } = validateStudentDocumentFile(file);
    const key = `contract-drafts/${randomUUID()}`;
    await options.beforeUpload(key);
    storedDraftFiles.set(key, Buffer.from(buffer));
    const pause = pauseDraftUpload;
    pauseDraftUpload = undefined;
    await pause?.();
  },
  async streamPrivateDocument(key: string) {
    const buffer = storedDraftFiles.get(key);
    assert(buffer);
    return { stream: Readable.from(buffer), contentType: "application/pdf", size: buffer.length };
  },
  async deletePrivateDocument(key: string) {
    storedDraftFiles.delete(key);
  },
};
const contracts = new LeadContractService(prisma, realtime, invitations);
const payments = new SalesPaymentService(prisma, realtime);
const manual = new ManualContractService(prisma);
const leads = new ExpertLeadService(prisma, realtime);
const finance = new FinanceService(prisma);
const repo = Object.assign(new ContractRepository(), { prisma });
let seq = randomInt(100000000, 800000000);
let app: INestApplication;
let expert: number, otherExpert: number, studentActor: number, manager: number;
const paidAt = "2026-01-31T10:00:00Z";
const signedAt = "2026-01-30T10:00:00Z";
function identity(overrides = {}) {
  return {
    firstname: "Алия",
    lastname: "Омарова",
    middlename: "Сериковна",
    email: `${runId}-${++seq}@example.test`,
    phone: `+77${seq}`,
    subscriptionTier: "EXPERT_MENTORSHIP",
    price: 1500000,
    currency: "KZT",
    ...overrides,
  };
}
async function user(code: string) {
  const dto = identity();
  const user = await prisma.user.create({
    data: { firstname: dto.firstname, lastname: dto.lastname, email: dto.email, phoneNumber: dto.phone, password: "test-only", role: { connect: { code } } },
  });
  if (code === "EXPERT") await prisma.consultantProfile.create({ data: { userId: user.id, isActive: true } });
  return user;
}
async function fixture(overrides = {}, parent = false, includeHeld = true) {
  const lead = await prisma.lead.create({
    data: {
      assignedExpertUserId: expert,
      status: "RECALL",
      role: parent ? "parent" : "student",
      displayName: "Original parent name",
      email: `${runId}-parent@example.test`,
      expertCalls: includeHeld ? { create: heldConsultation(expert, manager) } : undefined,
    },
  });
  const dto = identity(overrides);
  return { lead, dto, path: `/expert/leads/${lead.id}/contract` };
}
function http(id: number, method: "get" | "post" | "patch" | "put", path: string) {
  return request(app.getHttpServer())
    [method](path)
    .set("Authorization", `Bearer ${jwt.sign({ sub: id }, { secret })}`);
}
async function prepare(overrides = {}) {
  const f = await fixture(overrides);
  await prisma.lead.update({ where: { id: f.lead.id }, data: { assignedSalesManagerId: manager } });
  const preparerId = await assignedContractFixture(prisma, f.lead.id, f.dto);
  await http(preparerId, "put", `/contract-preparer/leads/${f.lead.id}/draft`).send(f.dto).expect(200);
  await approveContractFileFixture(prisma, f.lead.id);
  return f;
}
function finish(leadId: number, amount = 1500000, existingStudentId?: number) {
  return finishSalesContract(prisma, contracts, payments, leadId, { amount, paidAt, existingStudentId });
}
async function signCompany(leadId: number) {
  return http((await user("COMPANY_DIRECTOR")).id, "post", `/sales/leads/${leadId}/contract/company-signature`).send(await salesSignatureFixture(prisma, leadId));
}
async function postReceipt(leadId: number, managerId: number, directorId: number, amount: number, date: string) {
  const base = `/sales/leads/${leadId}/payments`;
  const receipt = (await http(managerId, "post", base).send({ reference: randomUUID(), amount, currency: "KZT", paidAt: date }).expect(201)).body;
  return (await http(directorId, "post", `${base}/${receipt.id}/confirm`).expect(200)).body;
}

before(async () => {
  Logger.overrideLogger(false);
  process.env.JWT_SECRET = secret;
  await prisma.$connect();
  for (const code of ["EXPERT", "STUDENT", "ADMIN", "SALES_MANAGER"]) await prisma.role.upsert({ where: { code }, create: { code, name: code }, update: {} });
  const permission = await prisma.permission.upsert({
    where: { code: "EXPERT_LEAD_CALLS_RESPOND" },
    create: { code: "EXPERT_LEAD_CALLS_RESPOND", name: "Expert calls" },
    update: {},
  });
  await prisma.role.update({ where: { code: "EXPERT" }, data: { permissions: { connect: { id: permission.id } } } });
  expert = (await user("EXPERT")).id;
  otherExpert = (await user("EXPERT")).id;
  studentActor = (await user("STUDENT")).id;
  manager = (await user("SALES_MANAGER")).id;
  const module = await Test.createTestingModule({
    controllers: [
      ExpertLeadController,
      SalesContractAuthorizationController,
      SalesPaymentController,
      SalesSlaController,
      SalesRefundController,
      SalesContractPriceChangeController,
      ManualContractController,
      ExpertContractController,
      ContractController,
      SalesPrepaymentController,
      SalesHandoffController,
      SalesManagerHandoffController,
      ExpertSupportHandoffController,
      SalesConsultationController,
      ContractPreparerController,
      SalesContractAssignmentController,
      ContractPreparerFileController,
      SalesContractFileReviewController,
      ExpertContractDraftFileController,
    ],
    providers: [
      { provide: LeadContractService, useValue: contracts },
      { provide: SalesPaymentService, useValue: payments },
      { provide: SalesSlaService, useValue: new SalesSlaService(prisma) },
      { provide: SalesRefundService, useValue: new SalesRefundService(prisma, realtime) },
      { provide: SalesContractPriceChangeService, useValue: new SalesContractPriceChangeService(prisma, realtime) },
      { provide: ExpertLeadService, useValue: leads },
      { provide: LeadGuestMeetingService, useValue: {} },
      { provide: LeadStudentInvitationService, useValue: invitations },
      { provide: ManualContractService, useValue: manual },
      { provide: SalesLeadService, useValue: new SalesLeadService(new SalesLeadRepository(prisma), {}, realtime, {}) },
      { provide: SalesHandoffService, useValue: new SalesHandoffService(prisma, realtime) },
      { provide: SalesConsultationService, useValue: new SalesConsultationService(prisma, realtime) },
      { provide: SalesContractPreparationService, useValue: new SalesContractPreparationService(prisma, realtime) },
      { provide: SalesContractFileService, useValue: new SalesContractFileService(prisma, draftStorage, realtime) },
      { provide: ContractService, useValue: new ContractService(repo, {}, { enqueue() {} }, {}, { logEvent: async () => {} }, realtime) },
      { provide: ExistsValidator, useValue: new ExistsValidator(prisma) },
    ],
  })
    .overrideGuard(JwtAuthGuard)
    .useValue(new JwtAuthGuard(new Reflector(), jwt, prisma))
    .overrideGuard(RolesGuard)
    .useValue(new RolesGuard(new Reflector()))
    .compile();
  useContainer(module, { fallbackOnErrors: true });
  app = module.createNestApplication();
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true, forbidUnknownValues: false }));
  // The suite owns the listener; Supertest must not listen/close for each request.
  await app.listen(0, "127.0.0.1");
});
after(async () => {
  await app?.close();
  await prisma.$disconnect();
  if (originalSecret === undefined) delete process.env.JWT_SECRET;
  else process.env.JWT_SECRET = originalSecret;
});

test("legacy expert signature cannot bypass company and client signature authorization", async () => {
  const f = await fixture();
  await prisma.lead.update({ where: { id: f.lead.id }, data: { status: "CONTRACT_PENDING", contractDraft: { create: { data: f.dto } } } });
  await http(expert, "post", `${f.path}/signature`).send({ signedAt }).expect(403);
  assert.equal((await prisma.leadContractDraft.findUniqueOrThrow({ where: { leadId: f.lead.id } })).signedAt, null);
});

test("Sales signatures and bank receipts enforce independent roles and survive retries", async () => {
  const f = await prepare();
  const leadId = f.lead.id;
  const base = `/sales/leads/${leadId}`;
  await prisma.lead.update({ where: { id: leadId }, data: { assignedSalesManagerId: manager } });
  const owner = manager;
  const draft = await prisma.leadContractDraft.findUniqueOrThrow({ where: { leadId } });
  const director = (await user("SALES_DIRECTOR")).id;
  const company = (await user("COMPANY_DIRECTOR")).id;
  const accountant = (await user("ACCOUNTANT")).id;
  const admin = (await user("ADMIN")).id;
  const outsider = (await user("SALES_MANAGER")).id;
  const payment = { reference: randomUUID(), amount: 750000, currency: "KZT", paidAt };
  const signature = { fileId: draft.reviewFileId, revision: draft.revision, method: "IN_OFFICE", evidenceReference: "archive:document-08", signedAt: new Date().toISOString() };

  await http(admin, "post", `${base}/payments`).send(payment).expect(403);
  await http(outsider, "post", `${base}/payments`).send(payment).expect(404);
  await http(accountant, "post", `${base}/payments`)
    .send({ ...payment, currency: "USD" })
    .expect(409);
  const receipts = await Promise.all([http(accountant, "post", `${base}/payments`).send(payment).expect(201), http(owner, "post", `${base}/payments`).send(payment).expect(201)]);
  const receiptId = receipts[0].body.id;
  assert.equal(receipts[1].body.id, receiptId);
  const confirm = `${base}/payments/${receiptId}/confirm`;
  for (const actor of [owner, accountant, admin, company, expert]) await http(actor, "post", confirm).expect(403);
  await Promise.all([http(director, "post", confirm).expect(200), http(director, "post", confirm).expect(200)]);
  const prepaid = await prisma.lead.findUniqueOrThrow({ where: { id: leadId } });
  assert.equal(prepaid.salesStage, "PREPAYMENT_RECEIVED");
  assert.equal(prepaid.contractId, null);

  const companyPath = `${base}/contract/company-signature`;
  const clientPath = `${base}/contract/client-signature`;
  for (const actor of [owner, director, accountant, admin, expert]) await http(actor, "post", companyPath).send(signature).expect(403);
  await http(outsider, "post", clientPath).send(signature).expect(404);
  await http(company, "post", companyPath)
    .send({ ...signature, fileId: randomUUID() })
    .expect(409);
  await http(company, "post", companyPath)
    .send({ ...signature, revision: draft.revision + 1 })
    .expect(409);
  await http(company, "post", companyPath).send(signature).expect(201);
  assert.equal((await prisma.lead.findUniqueOrThrow({ where: { id: leadId } })).contractId, null);
  await Promise.all([http(owner, "post", clientPath).send(signature).expect(201), http(owner, "post", clientPath).send(signature).expect(201)]);
  await http(company, "post", companyPath).send(signature).expect(201);
  await http(company, "post", companyPath)
    .send({ ...signature, evidenceReference: "archive:different-document" })
    .expect(409);

  const saved = await prisma.lead.findUniqueOrThrow({ where: { id: leadId }, include: { contract: true, paymentReceipts: true } });
  assert.equal(saved.contract?.signedByUserId, company);
  assert.equal(saved.contract?.status, "SIGNED");
  assert.equal(saved.contract?.supportStartedAt, null);
  assert.equal(saved.paymentReceipts.length, 1);
  assert.equal(saved.paymentReceipts[0].confirmedById, director);
  assert.equal(await prisma.leadContractSignature.count({ where: { fileId: draft.reviewFileId! } }), 2);
  assert.equal((await http(company, "get", `${base}/contract/approved-file`).expect(200)).body.file.id, draft.reviewFileId);
  const signed = (await http(owner, "get", `${base}/contract/signatures`).expect(200)).body;
  assert.equal(signed.contractId, saved.contractId);
  assert.equal(signed.signatures.length, 2);
  await http(admin, "get", `${base}/contract/signatures`).expect(403);
  await http(outsider, "get", `${base}/payments`).expect(404);
  await prisma.lead.update({ where: { id: leadId }, data: { assignedSalesManagerId: outsider } });
  await http(owner, "get", `${base}/contract/signatures`).expect(404);
  await http(owner, "get", `${base}/payments`).expect(404);

  const amounts = [300000, 450000];
  const items = await Promise.all(
    amounts.map(amount =>
      http(outsider, "post", `${base}/payments`)
        .send({ ...payment, amount, reference: randomUUID() })
        .expect(201),
    ),
  );
  await Promise.all(items.map(item => http(director, "post", `${base}/payments/${item.body.id}/confirm`).expect(200)));
  const fullyPaid = await prisma.contract.findUniqueOrThrow({ where: { id: saved.contractId! } });
  assert.equal(fullyPaid.status, "PAID");
  assert.equal(fullyPaid.paidAt?.toISOString(), new Date(paidAt).toISOString());
  assert.equal(fullyPaid.supportStartedAt, null);
});

test("refunds preserve payments and gate handoff using the exact net amount", async () => {
  const f = await prepare();
  const leadId = f.lead.id;
  const director = (await user("SALES_DIRECTOR")).id;
  const company = (await user("COMPANY_DIRECTOR")).id;
  const accountant = (await user("ACCOUNTANT")).id;
  const admin = (await user("ADMIN")).id;
  const otherManager = (await user("SALES_MANAGER")).id;
  const lead = `/sales/leads/${leadId}`;
  const path = `${lead}/refunds`;
  const handoff = `${lead}/handoff`;
  const { contract } = await finish(leadId, 750000);
  const receipt = await prisma.leadPaymentReceipt.findFirstOrThrow({ where: { leadId } });
  const originalPrepayment = await prisma.leadActivity.findFirstOrThrow({
    where: { leadId, type: "LEAD_SALES_STAGE_CHANGED", metadata: { path: ["reason"], equals: "PREPAYMENT_CONFIRMED" } },
  });
  const body = {
    paymentId: receipt.id,
    amount: "0.01",
    currency: "KZT",
    reason: "Корректировка суммы",
    refundedAt: paidAt,
    reference: randomUUID(),
    evidenceReference: "bank:refund-09",
  };

  const revision = (await http(manager, "post", `${handoff}/submit`).send({ materials: "Договор", nextSteps: "Связаться с семьёй" }).expect(201)).body.revision;
  await http(director, "post", `${handoff}/approve`).expect(201);
  const original = await prisma.contract.findUniqueOrThrow({ where: { id: contract.id } });
  const pending = (await http(accountant, "post", path).send(body).expect(201)).body;
  assert.equal(pending.confirmedAt, null);
  assert.equal((await http(director, "get", handoff).expect(200)).body.confirmedPaidAmount, "750000");
  for (const actor of [manager, director, company, expert, admin]) await http(actor, "post", path).send(body).expect(403);
  await http(otherManager, "get", path).expect(404);
  await http(manager, "post", `${path}/${pending.id}/confirm`).expect(403);
  await http(director, "post", `${path}/${pending.id}/confirm`).expect(409);
  await http(director, "post", `${path}/${pending.id}/company-approval`).expect(403);
  await http(company, "post", `${path}/${pending.id}/company-approval`).expect(200);
  const confirmed = (await http(director, "post", `${path}/${pending.id}/confirm`).expect(200)).body;
  const duplicate = (await http(director, "post", `${path}/${pending.id}/confirm`).expect(200)).body;
  assert.equal(confirmed.confirmedById, director);
  assert.deepEqual(duplicate, confirmed);
  assert.equal((await http(accountant, "post", path).send(body).expect(201)).body.id, pending.id);
  const financial = (await http(manager, "get", `${lead}/payments`).expect(200)).body.financial;
  assert.equal(financial.grossPaidAmount, "750000");
  assert.equal(financial.refundedAmount, "0.01");
  assert.equal(financial.netPaidAmount, "749999.99");
  assert.equal(financial.remainingAmount, "750000.01");
  assert.equal(financial.firstPaidAt, new Date(paidAt).toISOString());
  const progress = (await http(director, "get", handoff).expect(200)).body;
  assert.equal(progress.confirmedPaidAmount, "749999.99");
  assert.equal(progress.ready, false);
  await http(expert, "post", `/expert/leads/${leadId}/handoff/accept`).send({ revision }).expect(409);
  assert.deepEqual(await prisma.leadPaymentReceipt.findUniqueOrThrow({ where: { id: receipt.id } }), receipt);
  assert.deepEqual(await prisma.contract.findUniqueOrThrow({ where: { id: contract.id } }), original);
  assert.deepEqual(await prisma.leadActivity.findUniqueOrThrow({ where: { id: originalPrepayment.id } }), originalPrepayment);
});

test("refund registration validates the origin, currency, precision and cumulative balance under concurrency", async () => {
  const f = await prepare();
  const leadId = f.lead.id;
  const director = (await user("SALES_DIRECTOR")).id;
  const company = (await user("COMPANY_DIRECTOR")).id;
  const accountant = (await user("ACCOUNTANT")).id;
  const path = `/sales/leads/${leadId}/refunds`;
  await finish(leadId, 750000);
  const receipt = await prisma.leadPaymentReceipt.findFirstOrThrow({ where: { leadId } });
  const pending = await payments.register(manager, leadId, { reference: randomUUID(), amount: 100, currency: "KZT", paidAt });
  const input = (amount: string) => ({
    paymentId: receipt.id,
    amount,
    currency: "KZT",
    reason: "Два возврата по одному поступлению",
    refundedAt: paidAt,
    reference: randomUUID(),
    evidenceReference: "bank:multi",
  });
  const register = (dto: ReturnType<typeof input>) => http(accountant, "post", path).send(dto);
  const approve = (id: string) => http(company, "post", `${path}/${id}/company-approval`);
  const confirm = (id: string) => http(director, "post", `${path}/${id}/confirm`);
  await register({ ...input("1"), paymentId: pending.id }).expect(409);
  await register({ ...input("1"), paymentId: randomUUID() }).expect(404);
  await register({ ...input("1"), currency: "USD" }).expect(409);
  await register({ ...input("1"), refundedAt: "2025-12-31T10:00:00Z" }).expect(409);
  await register(input("750000.01")).expect(409);
  await register(input("0.001")).expect(400);
  await register(input("0")).expect(400);

  const body = input("600000.01");
  const sameRefund = await Promise.all([register(body).expect(201), register(body).expect(201)]);
  const one = sameRefund[0].body;
  assert.equal(sameRefund[1].body.id, one.id);
  await register({ ...body, amount: "1" }).expect(409);
  const two = (await register(input("600000.01")).expect(201)).body;
  await Promise.all([approve(one.id).expect(200), approve(two.id).expect(200)]);
  const result = await Promise.all([confirm(one.id), confirm(two.id)]);
  assert.deepEqual(result.map(r => r.status).sort(), [200, 409]);
  const last = (await register(input("149999.99")).expect(201)).body;
  await approve(last.id).expect(200);
  await Promise.all([confirm(last.id).expect(200), confirm(last.id).expect(200)]);
  await register(input("0.01")).expect(409);
  const listed = (await http(accountant, "get", path).expect(200)).body.refunds;
  assert.equal(listed.filter((refund: { confirmedAt: string | null }) => refund.confirmedAt).length, 2);
  assert.equal((await http(manager, "get", `/sales/leads/${leadId}/payments`).expect(200)).body.financial.netPaidAmount, "0");
  assert.deepEqual(await prisma.leadPaymentReceipt.findUniqueOrThrow({ where: { id: receipt.id } }), receipt);
});

test("a full refund after the support start preserves access and financial history", async () => {
  const f = await prepare();
  const leadId = f.lead.id;
  const director = (await user("SALES_DIRECTOR")).id;
  const company = (await user("COMPANY_DIRECTOR")).id;
  const accountant = (await user("ACCOUNTANT")).id;
  const designated = (await user("SALES_MANAGER")).id;
  await prisma.lead.update({ where: { id: leadId }, data: { assignedSalesManagerId: designated } });
  const { contract } = await finish(leadId);
  const receipt = await prisma.leadPaymentReceipt.findFirstOrThrow({ where: { leadId } });
  const base = `/sales/leads/${leadId}`;
  const path = `${base}/refunds`;
  const handoff = `${base}/handoff`;
  const { revision } = (await http(designated, "post", `${handoff}/submit`).send({ materials: "Договор", nextSteps: "Проверить анкету" }).expect(201)).body;
  await http(director, "post", `${handoff}/approve`).expect(201);
  await http(expert, "post", `/expert/leads/${leadId}/handoff/accept`).send({ revision }).expect(201);
  const before = await prisma.contract.findUniqueOrThrow({ where: { id: contract.id } });
  const access = await prisma.studentPackage.findFirstOrThrow({ where: { studentId: contract.studentId } });

  const refundDate = "2026-02-15T10:00:00Z";
  const refund = (
    await http(accountant, "post", path)
      .send({
        paymentId: receipt.id,
        amount: "1500000",
        currency: "KZT",
        reason: "Полный возврат",
        refundedAt: refundDate,
        reference: randomUUID(),
        evidenceReference: "bank:full",
      })
      .expect(201)
  ).body;
  await http(company, "post", `${path}/${refund.id}/company-approval`).expect(200);
  await http(director, "post", `${path}/${refund.id}/confirm`).expect(200);

  const financial = (await http(designated, "get", `${base}/payments`).expect(200)).body.financial;
  assert.equal(financial.paymentStatus, "UNPAID");
  assert.equal(financial.remainingAmount, "1500000");
  assert.equal(financial.firstPaidAt, new Date(paidAt).toISOString());
  assert.equal((await http(director, "get", handoff).expect(200)).body.handoffStatus, "STARTED");
  assert.equal((await prisma.lead.findUniqueOrThrow({ where: { id: leadId } })).salesStage, "PREPAYMENT_RECEIVED");
  assert.deepEqual(await prisma.contract.findUniqueOrThrow({ where: { id: contract.id } }), before);
  assert.deepEqual(await prisma.studentPackage.findFirstOrThrow({ where: { id: access.id } }), access);
  const list = await finance.listContracts({ studentId: contract.studentId, sortBy: "createdAt", sortOrder: "desc" });
  assert.equal(list.data[0].paidAmount, 0);
  assert.equal(list.data[0].refundedAmount, 1500000);
  assert.equal(list.data[0].remainingAmount, 1500000);
  const read = (from: string, to: string) => finance.getCashFlow({ from, to, managerId: designated });
  assert.deepEqual((await read("2026-01-01T00:00:00Z", "2026-02-01T00:00:00Z")).byCurrency, [
    { currency: "KZT", grossPaidAmount: "1500000", refundedAmount: "0", netPaidAmount: "1500000" },
  ]);
  assert.deepEqual((await read("2026-02-01T00:00:00Z", "2026-03-01T00:00:00Z")).byCurrency, [
    { currency: "KZT", grossPaidAmount: "0", refundedAmount: "1500000", netPaidAmount: "-1500000" },
  ]);
});

test("refunds accept individually confirmed historical installments and preserve the original record", async () => {
  const f = await prepare();
  const leadId = f.lead.id;
  const { contract } = await finish(leadId, 0);
  const director = (await user("SALES_DIRECTOR")).id;
  const company = (await user("COMPANY_DIRECTOR")).id;
  const accountant = (await user("ACCOUNTANT")).id;
  const historical = await prisma.contractInstallment.create({
    data: {
      contractId: contract.id,
      number: 1,
      amount: "750000.01",
      dueDate: new Date(paidAt),
      paidAt: new Date(paidAt),
      confirmedAt: new Date(paidAt),
      confirmedByUserId: expert,
    },
  });
  const path = `/sales/leads/${leadId}/refunds`;
  const refund = (
    await http(accountant, "post", path)
      .send({
        paymentId: historical.id,
        reference: randomUUID(),
        reason: "Сверка исторического платежа",
        evidenceReference: "bank:legacy",
        amount: "0.02",
        currency: "KZT",
        refundedAt: paidAt,
      })
      .expect(201)
  ).body;
  assert.equal(refund.installmentId, historical.id);
  assert.equal(refund.receiptId, null);
  await http(company, "post", `${path}/${refund.id}/company-approval`).expect(200);
  await http(director, "post", `${path}/${refund.id}/confirm`).expect(200);
  const financial = (await http(manager, "get", `/sales/leads/${leadId}/payments`).expect(200)).body.financial;
  assert.equal(financial.netPaidAmount, "749999.99");
  assert.equal(financial.firstPaidAt, new Date(paidAt).toISOString());
  assert.deepEqual(await prisma.contractInstallment.findUniqueOrThrow({ where: { id: historical.id } }), historical);
});

test("a refund before signing preserves the first payment and prevents a later signature from marking the contract paid", async () => {
  const f = await prepare();
  const leadId = f.lead.id;
  const director = (await user("SALES_DIRECTOR")).id;
  const company = (await user("COMPANY_DIRECTOR")).id;
  const accountant = (await user("ACCOUNTANT")).id;
  const receipt = await postReceipt(leadId, manager, director, 1500000, paidAt);
  const path = `/sales/leads/${leadId}/refunds`;
  const refund = (
    await http(accountant, "post", path)
      .send({
        paymentId: receipt.id,
        amount: "1500000",
        currency: "KZT",
        refundedAt: paidAt,
        reference: randomUUID(),
        reason: "Возврат предоплаты",
        evidenceReference: "bank:before-signing",
      })
      .expect(201)
  ).body;
  await http(company, "post", `${path}/${refund.id}/company-approval`).expect(200);
  await http(director, "post", `${path}/${refund.id}/confirm`).expect(200);

  const { lead, contract } = await finish(leadId, 0);
  assert.equal(contract.status, "SIGNED");
  assert.equal(contract.paidAt, null);
  assert.equal(lead.salesStage, "PREPAYMENT_RECEIVED");
  const state = (await http(manager, "get", `/sales/leads/${leadId}/payments`).expect(200)).body.financial;
  assert.equal(state.firstPaidAt, new Date(paidAt).toISOString());
  assert.equal(state.netPaidAmount, "0");
});

test("refund confirmation is rolled back if the financial activity cannot be written", async () => {
  const f = await prepare();
  const leadId = f.lead.id;
  const director = (await user("SALES_DIRECTOR")).id;
  const company = (await user("COMPANY_DIRECTOR")).id;
  const accountant = (await user("ACCOUNTANT")).id;
  const receipt = await postReceipt(leadId, manager, director, 500000, paidAt);
  const path = `/sales/leads/${leadId}/refunds`;
  const refund = (
    await http(accountant, "post", path)
      .send({
        paymentId: receipt.id,
        amount: "100000.25",
        currency: "KZT",
        refundedAt: paidAt,
        reference: randomUUID(),
        reason: "Проверка транзакции",
        evidenceReference: "bank:rollback",
      })
      .expect(201)
  ).body;
  await http(company, "post", `${path}/${refund.id}/company-approval`).expect(200);
  await prisma.$executeRawUnsafe(`
    CREATE FUNCTION test_reject_refund() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.type = 'PAYMENT_REFUND_CONFIRMED' THEN RAISE EXCEPTION 'synthetic history failure'; END IF;
      RETURN NEW;
    END;
    $$
  `);
  await prisma.$executeRawUnsafe('CREATE TRIGGER test_reject_refund BEFORE INSERT ON "LeadActivity" FOR EACH ROW EXECUTE FUNCTION test_reject_refund()');
  try {
    await http(director, "post", `${path}/${refund.id}/confirm`).expect(500);
    const stored = await prisma.leadPaymentRefund.findUniqueOrThrow({ where: { id: refund.id } });
    assert.equal(stored.confirmedAt, null);
    assert.equal(stored.confirmedById, null);
    const state = (await http(manager, "get", `/sales/leads/${leadId}/payments`).expect(200)).body.financial;
    assert.equal(state.netPaidAmount, "500000");
  } finally {
    await prisma.$executeRawUnsafe('DROP TRIGGER test_reject_refund ON "LeadActivity"');
    await prisma.$executeRawUnsafe("DROP FUNCTION test_reject_refund()");
  }
  await http(director, "post", `${path}/${refund.id}/confirm`).expect(200);
  const state = (await http(manager, "get", `/sales/leads/${leadId}/payments`).expect(200)).body.financial;
  assert.equal(state.netPaidAmount, "399999.75");
});

test("Sales price change needs both commercial approvals and family agreement before changing finance or PDF", async () => {
  const { lead, dto } = await prepare();
  const leadId = lead.id;
  const director = (await user("SALES_DIRECTOR")).id;
  const company = (await user("COMPANY_DIRECTOR")).id;
  const admin = (await user("ADMIN")).id;
  const outsider = (await user("SALES_MANAGER")).id;
  const base = `/sales/leads/${leadId}`;
  const path = `${base}/contract/price-changes`;
  const receipt = await postReceipt(leadId, manager, director, 800000, paidAt);
  const original = await prisma.leadPaymentReceipt.findUniqueOrThrow({ where: { id: receipt.id } });
  const draft = await prisma.leadContractDraft.findUniqueOrThrow({ where: { leadId } });
  const file = await prisma.leadContractFile.findUniqueOrThrow({ where: { id: draft.reviewFileId! } });
  const signed = await salesSignatureFixture(prisma, leadId);
  const input = { requestId: randomUUID(), newPrice: "1800000.02", currency: "KZT", reason: "Уточнена стоимость услуги" };
  const confirmation = { familyAgreement: "Семья подтвердила стоимость в переписке" };
  const state = async () => (await http(manager, "get", `${base}/payments`).expect(200)).body.financial;
  await http(outsider, "post", path).send(input).expect(404);
  for (const actor of [admin, company, director, expert]) await http(actor, "post", path).send(input).expect(403);
  const requests = await Promise.all([http(manager, "post", path).send(input).expect(201), http(manager, "post", path).send(input).expect(201)]);
  const requestId = requests[0].body.id;
  assert.equal(requests[1].body.id, requestId);
  const url = `${path}/${requestId}`;
  await http(director, "post", `${url}/approve`).expect(409);
  await http(manager, "post", `${url}/family-acceptance`).send(confirmation).expect(409);
  await http(manager, "post", `${url}/company-approval`).expect(403);
  await http(company, "post", `${url}/company-approval`).expect(200);
  await Promise.all([http(director, "post", `${url}/approve`).expect(200), http(director, "post", `${url}/approve`).expect(200)]);
  assert.equal((await state()).price, "1500000");
  assert.equal((await state()).paymentRequirementMet, true);
  await Promise.all([
    http(manager, "post", `${url}/family-acceptance`).send(confirmation).expect(200),
    http(manager, "post", `${url}/family-acceptance`).send(confirmation).expect(200),
  ]);
  const changed = await state();
  assert.equal(changed.price, "1800000.02");
  assert.equal(changed.remainingAmount, "1000000.02");
  assert.equal(changed.paymentPercent, "44.44");
  assert.equal(changed.paymentRequirementMet, false);
  const stale = await http(company, "post", `${base}/contract/company-signature`).send(signed).expect(409);
  assert.match(stale.body.message, /current approved/);
  await http(manager, "post", `${base}/contract-file/${file.id}/review`).send({ decision: "APPROVED" }).expect(409);
  const nextDraft = await prisma.leadContractDraft.findUniqueOrThrow({ where: { leadId } });
  assert.equal(nextDraft.revision, draft.revision + 1);
  assert.equal(nextDraft.reviewFileId, null);
  assert.deepEqual(await prisma.leadContractFile.findUniqueOrThrow({ where: { id: file.id } }), file);
  const preparer = (await prisma.lead.findUniqueOrThrow({ where: { id: leadId } })).contractPreparerId!;
  await http(preparer, "put", `/contract-preparer/leads/${leadId}/draft`).send(dto).expect(409);
  const pdf = Buffer.from("%PDF-1.7\nrevised price fixture\n%%EOF\n");
  const response = await http(preparer, "post", `/contract-preparer/leads/${leadId}/draft/${nextDraft.revision}/file`)
    .attach("file", pdf, { filename: "updated.pdf", contentType: "application/pdf" })
    .expect(201);
  await http(manager, "post", `${base}/contract-file/${response.body.file.id}/review`).send({ decision: "APPROVED" }).expect(200);
  const { contract } = await finish(leadId, 0);
  assert.equal(contract.price, 1800000.02);
  const progress = (await http(director, "get", `${base}/handoff`).expect(200)).body;
  assert.equal(progress.requiredAmount, "900000.01");
  assert.equal(progress.ready, false);
  await http(director, "post", `${base}/handoff/approve`).expect(409);
  assert.deepEqual(await prisma.leadPaymentReceipt.findUniqueOrThrow({ where: { id: receipt.id } }), original);
  const history = (await http(manager, "get", path).expect(200)).body.changes;
  assert.equal(history.length, 1);
  assert.equal(history[0].previousPrice, "1500000");
  assert.equal(history[0].newPrice, "1800000.02");
  assert.equal(history[0].approvedById, director);
});

test("competing price decreases apply once and recalculate handoff from net receipts without rewriting facts", async () => {
  const { lead } = await prepare();
  const leadId = lead.id;
  const company = (await user("COMPANY_DIRECTOR")).id;
  const director = (await user("SALES_DIRECTOR")).id;
  const accountant = (await user("ACCOUNTANT")).id;
  const base = `/sales/leads/${leadId}`;
  const prices = `${base}/contract/price-changes`;
  const receipt = await postReceipt(leadId, manager, director, 600000, paidAt);
  const refund = (
    await http(accountant, "post", `${base}/refunds`)
      .send({
        paymentId: receipt.id,
        amount: "20000",
        currency: "KZT",
        reason: "Возврат части аванса",
        refundedAt: paidAt,
        reference: randomUUID(),
        evidenceReference: "bank:before-price-review",
      })
      .expect(201)
  ).body;
  await http(company, "post", `${base}/refunds/${refund.id}/company-approval`).expect(200);
  await http(director, "post", `${base}/refunds/${refund.id}/confirm`).expect(200);
  const paymentsBefore = await prisma.leadPaymentReceipt.findMany({ where: { leadId } });
  const refundsBefore = await prisma.leadPaymentRefund.findMany({ where: { leadId } });

  const rows = await Promise.all(
    ["1000000", "1100000"].map(async newPrice => {
      const id = randomUUID();
      const body = { requestId: id, newPrice, currency: "KZT", reason: "Согласована меньшая стоимость" };
      await http(manager, "post", prices).send(body).expect(201);
      await http(company, "post", `${prices}/${id}/company-approval`).expect(200);
      await http(director, "post", `${prices}/${id}/approve`).expect(200);
      return id;
    }),
  );
  await http(manager, "post", prices).send({ requestId: rows[0], newPrice: "900000", currency: "KZT", reason: "Подмена" }).expect(409);
  const apply = (id: string) => http(manager, "post", `${prices}/${id}/family-acceptance`).send({ familyAgreement: "Согласовано с семьёй" });
  const results = await Promise.all(rows.map(apply));
  assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
  const winner = results.find(r => r.status === 200)!.body;
  assert.equal(winner.appliedRevision, 1);
  assert.equal(await prisma.leadActivity.count({ where: { leadId, type: "CONTRACT_PRICE_CHANGED" } }), 1);
  const financial = (await http(manager, "get", `${base}/payments`).expect(200)).body.financial;
  assert.equal(financial.price, winner.newPrice);
  assert.equal(financial.netPaidAmount, "580000");
  assert.equal(financial.refundedAmount, "20000");
  assert.equal(financial.paymentRequirementMet, true);
  assert.equal(financial.remainingAmount, winner.newPrice === "1000000" ? "420000" : "520000");

  await approveContractFileFixture(prisma, leadId);
  const { contract } = await finish(leadId, 0);
  const progress = (await http(director, "get", `${base}/handoff`).expect(200)).body;
  assert.equal(progress.requiredAmount, winner.newPrice === "1000000" ? "500000" : "550000");
  assert.equal(progress.ready, true);
  assert.equal(contract.price.toString(), winner.newPrice);
  assert.deepEqual(await prisma.leadPaymentReceipt.findMany({ where: { leadId } }), paymentsBefore);
  assert.deepEqual(await prisma.leadPaymentRefund.findMany({ where: { leadId } }), refundsBefore);
});

test("a signature and activation of a competing price cannot both succeed", async () => {
  const { lead } = await prepare();
  const leadId = lead.id;
  const company = (await user("COMPANY_DIRECTOR")).id;
  const director = (await user("SALES_DIRECTOR")).id;
  const path = `/sales/leads/${leadId}/contract`;
  const requestId = randomUUID();
  const change = `${path}/price-changes/${requestId}`;
  const signature = await salesSignatureFixture(prisma, leadId);
  await http(manager, "post", `${path}/price-changes`).send({ requestId, newPrice: "900000", currency: "KZT", reason: "Изменена стоимость" }).expect(201);
  await http(company, "post", `${change}/company-approval`).expect(200);
  await http(director, "post", `${change}/approve`).expect(200);
  const [activated, signed] = await Promise.all([
    http(manager, "post", `${change}/family-acceptance`).send({ familyAgreement: "Семья согласилась" }),
    http(company, "post", `${path}/company-signature`).send(signature),
  ]);
  const draft = await prisma.leadContractDraft.findUniqueOrThrow({ where: { leadId } });
  if (signed.status === 201) {
    assert.equal(activated.status, 409);
    assert.equal(activated.body.code, "SIGNED_CONTRACT_PRICE_CHANGE_UNDEFINED");
    assert.equal(draft.reviewFileId, signature.fileId);
    assert.ok(draft.signedAt);
  } else {
    assert.equal(activated.status, 200);
    assert.equal(signed.status, 409);
    assert.equal(draft.reviewFileId, null);
    assert.equal(draft.signedAt, null);
  }
});

test("price changes fail closed after signing and preserve the signed PDF and all financial facts", async () => {
  const { lead } = await prepare();
  const leadId = lead.id;
  const { contract } = await finish(leadId, 1500000);
  const path = `/sales/leads/${leadId}/contract/price-changes`;
  const before = await prisma.contract.findUniqueOrThrow({ where: { id: contract.id }, include: { installments: true } });
  const draft = await prisma.leadContractDraft.findUniqueOrThrow({ where: { leadId } });
  const file = await prisma.leadContractFile.findUniqueOrThrow({ where: { id: draft.reviewFileId! }, include: { signatures: true } });
  const paymentsBefore = await prisma.leadPaymentReceipt.findMany({ where: { leadId } });
  const result = await http(manager, "post", path).send({ requestId: randomUUID(), newPrice: "1400000", currency: "KZT", reason: "Запрошена новая стоимость" }).expect(409);
  assert.equal(result.body.code, "SIGNED_CONTRACT_PRICE_CHANGE_UNDEFINED");
  assert.deepEqual(await prisma.contract.findUniqueOrThrow({ where: { id: contract.id }, include: { installments: true } }), before);
  assert.deepEqual(await prisma.leadContractFile.findUniqueOrThrow({ where: { id: file.id }, include: { signatures: true } }), file);
  assert.deepEqual(await prisma.leadPaymentReceipt.findMany({ where: { leadId } }), paymentsBefore);
});

test("an approved price is used even when the first draft has not yet been created", async () => {
  const { lead, dto } = await fixture();
  const leadId = lead.id;
  await prisma.lead.update({ where: { id: leadId }, data: { assignedSalesManagerId: manager } });
  const preparer = await assignedContractFixture(prisma, leadId, dto);
  const director = (await user("SALES_DIRECTOR")).id;
  const company = (await user("COMPANY_DIRECTOR")).id;
  const base = `/sales/leads/${leadId}/contract/price-changes`;
  const input = { requestId: randomUUID(), newPrice: "999999.99", currency: "KZT", reason: "Пересогласована цена до черновика" };
  await http(manager, "post", base)
    .send({ ...input, currency: "USD" })
    .expect(409);
  await http(manager, "post", base)
    .send({ ...input, newPrice: "12.345" })
    .expect(400);
  await http(manager, "post", base).send(input).expect(201);
  await http(company, "post", `${base}/${input.requestId}/company-approval`).expect(200);
  await http(director, "post", `${base}/${input.requestId}/approve`).expect(200);
  await http(manager, "post", `${base}/${input.requestId}/family-acceptance`).send({ familyAgreement: "Семья подтвердила" }).expect(200);
  assert.equal(await prisma.leadContractDraft.findUnique({ where: { leadId } }), null);
  const draft = await http(preparer, "put", `/contract-preparer/leads/${leadId}/draft`)
    .send({ ...dto, price: 999999.99 })
    .expect(200);
  assert.equal(draft.body.draft.revision, 1);
  assert.equal(draft.body.draft.data.price, 999999.99);
  assert.equal(draft.body.draft.reviewFileId, null);
});

test("Sales financial control projects overdue installments from verified money", async () => {
  const { lead } = await prepare({ paymentType: "INSTALLMENT", installmentCount: 3 });
  await finish(lead.id, 500000);
  const result = await http(manager, "get", `/sales/leads/${lead.id}/payments`).expect(200);
  assert.equal(result.body.financial.overdueAmount, "1000000");
  assert.equal(result.body.financial.nextPayment.amount, "500000");
  assert.equal(result.body.financial.nextPayment.dueDate, "2026-02-28");
  assert.equal(result.body.financial.scheduleStatus, "VERIFIED");
});

test("agreed dates and unequal amounts are preserved when signing and collecting", async () => {
  const paymentSchedule = [
    { dueDate: "2026-01-15", amount: "750000" },
    { dueDate: "2026-03-10", amount: "250000" },
    { dueDate: "2026-04-01", amount: "500000" },
  ];
  const { lead, dto } = await prepare({ paymentType: "INSTALLMENT", installmentCount: 3, paymentSchedule });
  const leadId = lead.id;
  const preparer = (await prisma.lead.findUniqueOrThrow({ where: { id: leadId } })).contractPreparerId!;
  const path = `/contract-preparer/leads/${leadId}/draft`;
  await http(preparer, "put", path)
    .send({ ...dto, paymentSchedule: [{ ...paymentSchedule[0], dueDate: "2026-02-30" }, ...paymentSchedule.slice(1)] })
    .expect(400);
  await http(preparer, "put", path)
    .send({ ...dto, paymentSchedule: [paymentSchedule[0], { ...paymentSchedule[1], amount: "249999.99" }, paymentSchedule[2]] })
    .expect(400);
  const { contract } = await finish(leadId, 0);
  assert.deepEqual(
    contract.installments.map(row => [row.dueDate.toISOString().slice(0, 10), row.amount.toString()]),
    paymentSchedule.map(row => [row.dueDate, row.amount]),
  );
  const director = (await user("SALES_DIRECTOR")).id;
  await postReceipt(leadId, manager, director, 750000, paidAt);
  const url = `/sales/leads/${leadId}/payments`;
  const financial = (await http(manager, "get", url).expect(200)).body.financial;
  assert.equal(financial.paymentPercent, "50.00");
  assert.equal(financial.paymentRequirementMet, true);
  assert.equal(financial.nextPayment.dueDate, "2026-03-10");
  assert.equal(financial.overdueAmount, "750000");
  await http((await user("SALES_MANAGER")).id, "get", url).expect(404);
  assert.equal((await http(director, "get", url).expect(200)).body.financial.overdueAmount, "750000");
});

test("payment control continues after handoff, cancels stale alerts and restarts once after refund", async () => {
  const f = await prepare({ paymentType: "INSTALLMENT", installmentCount: 3 });
  const leadId = f.lead.id;
  const owner = (await user("SALES_MANAGER")).id;
  await prisma.lead.update({ where: { id: leadId }, data: { assignedSalesManagerId: owner } });
  const workDate = klass("common/calendar/work-calendar", "workDate");
  await prisma.salesWorkdayOverride.create({
    data: {
      managerId: owner,
      date: workDate(new Date()),
      isWorking: true,
      startMinute: 0,
      endMinute: 1440,
      breakStartMinute: null,
      breakEndMinute: null,
    },
  });
  const director = (await user("SALES_DIRECTOR")).id;
  const company = (await user("COMPANY_DIRECTOR")).id;
  const accountant = (await user("ACCOUNTANT")).id;
  const { contract } = await finish(leadId, 750000);
  const base = `/sales/leads/${leadId}`;
  const submitted = await http(owner, "post", `${base}/handoff/submit`).send({ materials: "Договор и график", nextSteps: "Проверить анкету" }).expect(201);
  await http(director, "post", `${base}/handoff/approve`).expect(201);
  await http(expert, "post", `/expert/leads/${leadId}/handoff/accept`).send({ revision: submitted.body.revision }).expect(201);
  const original = await prisma.contract.findUniqueOrThrow({ where: { id: contract.id } });
  const workers = () => new SalesPaymentControlService(prisma, { schedule: async () => {} });
  const sweep = () => Promise.all([workers().reconcile(), workers().reconcile()]);
  const active = () => prisma.leadTask.findMany({ where: { leadId, automationKey: { startsWith: "PAYMENT_CONTROL:" }, completedAt: null, cancelledAt: null } });
  await sweep();
  await sweep();
  const [task] = await active();
  assert.equal((await active()).length, 1);
  assert.equal(task.dueAt.toISOString(), "2026-02-28T19:00:00.000Z");
  const notices = await prisma.notificationLog.findMany({ where: { taskId: task.id, status: "PENDING" } });
  assert.equal(notices.filter(row => row.userId === owner && row.type === "LEAD_TASK_OVERDUE").length, 1);
  assert.equal(notices.filter(row => row.userId === director && row.type === "LEAD_PAYMENT_OVERDUE").length, 1);
  const alert = notices.find(row => row.userId === director && row.type === "LEAD_PAYMENT_OVERDUE")!;
  const delivered: number[] = [];
  const delivery = () =>
    new LeadNotificationProcessor(prisma, { emitNotification: (_userId: number, notification: { id: number }) => delivered.push(notification.id) }).process({
      data: { notificationId: alert.id },
    });
  await Promise.all([delivery(), delivery()]);
  assert.deepEqual(delivered, [alert.id]);

  await http(owner, "get", "/sales/sla/overdue-payments?limit=100").expect(403);
  const report = (await http(director, "get", "/sales/sla/overdue-payments?limit=100").expect(200)).body.data;
  assert.ok(report.some((row: { leadId: number }) => row.leadId === leadId));

  await postReceipt(leadId, owner, director, 750000, "2026-02-12T10:00:00Z");
  const processor = new LeadNotificationProcessor(prisma, { emitNotification: () => assert.fail("Stale overdue notification was delivered") });
  for (const notice of notices) {
    if (notice.scheduledFor <= new Date()) await processor.process({ data: { notificationId: notice.id } });
  }
  await sweep();
  assert.equal((await active()).length, 0);
  assert.ok((await prisma.leadTask.findUniqueOrThrow({ where: { id: task.id } })).completedAt);
  assert.equal(await prisma.notificationLog.count({ where: { taskId: task.id, status: "PENDING" } }), 0);
  const paid = (await http(owner, "get", `${base}/payments`).expect(200)).body.financial;
  assert.equal(paid.paymentStatus, "PAID");
  assert.equal(paid.overdueAmount, "0");

  const first = await prisma.leadPaymentReceipt.findFirstOrThrow({ where: { leadId }, orderBy: { paidAt: "asc" } });
  const path = `${base}/refunds`;
  const refund = (
    await http(accountant, "post", path)
      .send({
        paymentId: first.id,
        amount: "5000.01",
        currency: "KZT",
        reason: "Частичный возврат",
        refundedAt: "2026-02-15T10:00:00Z",
        reference: randomUUID(),
        evidenceReference: "bank:payment-control",
      })
      .expect(201)
  ).body;
  await http(company, "post", `${path}/${refund.id}/company-approval`).expect(200);
  await http(director, "post", `${path}/${refund.id}/confirm`).expect(200);
  await sweep();
  assert.equal((await active()).length, 1);
  const [reopened] = await active();
  assert.notEqual(reopened.id, task.id);
  const balance = (await http(owner, "get", `${base}/payments`).expect(200)).body.financial;
  assert.equal(balance.overdueAmount, "5000.01");
  assert.equal(balance.remainingAmount, "5000.01");
  assert.equal((await prisma.contract.findUniqueOrThrow({ where: { id: contract.id } })).supportStartedAt?.toISOString(), original.supportStartedAt?.toISOString());
});

test("unverified legacy payments are flagged for review without receipts, tasks or stage changes", async () => {
  const student = await user("STUDENT");
  const contract = await prisma.contract.create({
    data: {
      studentId: student.id,
      contractNumber: randomUUID(),
      price: 1500000,
      currency: "KZT",
      subscriptionTier: "EXPERT_MENTORSHIP",
      status: "PAID",
      paidAt: new Date(paidAt),
    },
  });
  const lead = await prisma.lead.create({ data: { contractId: contract.id, assignedSalesManagerId: manager, status: "CONVERTED", salesStage: "PREPAYMENT_RECEIVED" } });
  const service = new SalesPaymentControlService(prisma, { schedule: async () => {} });
  await service.reconcile();
  await service.reconcile();
  const response = (await http(manager, "get", `/sales/leads/${lead.id}/payments`).expect(200)).body;
  assert.equal(response.reviewRequired, "PAYMENT_HISTORY_UNVERIFIED");
  assert.equal(response.financial.scheduleStatus, "REVIEW_REQUIRED");
  assert.equal(response.financial.paymentStatus, "REVIEW_REQUIRED");
  assert.equal(response.financial.grossPaidAmount, "0");
  assert.equal(await prisma.leadTask.count({ where: { leadId: lead.id, automationKey: { startsWith: "PAYMENT_CONTROL:" } } }), 0);
  assert.equal(await prisma.leadPaymentReceipt.count({ where: { leadId: lead.id } }), 0);
  assert.deepEqual(await prisma.contract.findUniqueOrThrow({ where: { id: contract.id } }), contract);
  assert.equal((await prisma.lead.findUniqueOrThrow({ where: { id: lead.id } })).salesStage, "PREPAYMENT_RECEIVED");
});

test("an expert must record the consultation as held before a new draft can be prepared", async () => {
  const f = await fixture({}, false, false);
  const followUpPath = `/expert/leads/${f.lead.id}/follow-up`;
  await prisma.lead.update({ where: { id: f.lead.id }, data: { status: "CALL_SCHEDULED", salesStage: "CONSULTATION_SCHEDULED", assignedSalesManagerId: manager } });
  const times = { startTime: new Date(Date.now() - 7200_000), endTime: new Date(Date.now() - 3600_000) };
  const booking = { leadId: f.lead.id, salesManagerId: manager, expertUserId: expert, ...times, status: "CONFIRMED" as const };
  const call = await prisma.leadExpertCall.create({ data: booking });
  await http(expert, "post", f.path).send(f.dto).expect(403);
  assert.equal(await prisma.leadContractDraft.count({ where: { leadId: f.lead.id } }), 0);
  assert.equal((await prisma.leadExpertCall.findUniqueOrThrow({ where: { id: call.id } })).status, "CONFIRMED");
  await http(expert, "post", followUpPath).send({ reason: "NO_SHOW" }).expect(201);
  await http(expert, "post", f.path).send(f.dto).expect(403);
  const repeat = await prisma.leadExpertCall.create({ data: booking });
  await prisma.lead.update({ where: { id: f.lead.id }, data: { status: "CALL_SCHEDULED", salesStage: "CONSULTATION_SCHEDULED" } });
  await http(expert, "post", followUpPath).send({ reason: "FOLLOW_UP" }).expect(201);
  await http(expert, "post", f.path).send(f.dto).expect(403);
  const preparerId = await assignedContractFixture(prisma, f.lead.id, f.dto);
  await http(preparerId, "put", `/contract-preparer/leads/${f.lead.id}/draft`).send(f.dto).expect(200);
  const calls = await prisma.leadExpertCall.findMany({ where: { leadId: f.lead.id }, orderBy: { id: "asc" }, select: { id: true, outcome: true } });
  assert.deepEqual(calls, [
    { id: call.id, outcome: "NO_SHOW" },
    { id: repeat.id, outcome: "FOLLOW_UP" },
  ]);
});

test("only the Sales Director can correct a held consultation and a concurrent retry preserves one audit event", async () => {
  const [director, admin] = await Promise.all([user("SALES_DIRECTOR"), user("ADMIN")]);
  const f = await fixture();
  const leadId = f.lead.id;
  await prisma.lead.update({
    where: { id: leadId },
    data: { assignedSalesManagerId: manager, salesStage: "CONSULTATION_COMPLETED", familyInterestConfirmed: true, inquiryRequest: "Поступление", qualification: "QUALIFIED" },
  });
  const original = await prisma.leadExpertCall.findFirstOrThrow({ where: { leadId } });
  const meeting = await prisma.meeting.create({ data: { roomName: randomUUID(), status: "COMPLETED" } });
  const before = await prisma.leadExpertCall.update({
    where: { id: original.id },
    data: { responseComment: "Эксперт ошибся карточкой", meetingId: meeting.id, questionnaire: { goal: "University" } },
  });
  const expertActivity = await prisma.leadActivity.create({
    data: { leadId, actorUserId: expert, type: "EXPERT_FOLLOW_UP", metadata: { callId: original.id, reason: "FOLLOW_UP" } },
  });
  await prisma.leadTask.createMany({
    data: [
      { leadId, expertCallId: original.id, title: "Провести консультацию", assigneeId: expert, dueAt: original.startTime, completedAt: original.completedAt },
      { leadId, expertCallId: original.id, title: "Подготовить бриф", assigneeId: expert, dueAt: original.startTime },
      { leadId, title: "Отправить материалы", assigneeId: manager, dueAt: original.startTime },
    ],
  });

  const collection = `/sales/leads/${leadId}/consultations`;
  const path = `${collection}/${original.id}/correct-outcome`;
  const decision = { outcome: "NO_SHOW", reason: "  Семья не пришла  " };
  const [one, two] = await Promise.all([http(director.id, "post", path).send(decision), http(director.id, "post", path).send(decision)]);
  for (const response of [one, two]) assert.equal(response.status, 200, JSON.stringify(response.body));
  assert.equal(one.body.correction.id, two.body.correction.id);
  assert.equal(one.body.salesStage, "IN_PROGRESS");
  assert.equal(one.body.call.outcome, "NO_SHOW");
  const listing = await http(director.id, "get", collection).expect(200);
  assert.equal(listing.body.data[0].id, original.id);
  assert.equal(listing.body.data[0].correction.id, one.body.correction.id);
  for (const id of [expert, manager, admin.id]) {
    await http(id, "post", path).send(decision).expect(403);
    await http(id, "get", collection).expect(403);
  }
  await http(director.id, "post", path).send({ outcome: "FOLLOW_UP", reason: "Новая встреча" }).expect(400);
  await http(director.id, "post", path)
    .send({ ...decision, reason: "  " })
    .expect(400);
  await http(director.id, "post", path)
    .send({ ...decision, reason: "Другая причина" })
    .expect(409);
  await http(director.id, "post", `${collection}/${2_147_483_647}/correct-outcome`).send(decision).expect(404);
  await http(expert, "post", f.path).send(f.dto).expect(403);

  const current = await prisma.leadExpertCall.findUniqueOrThrow({ where: { id: original.id } });
  assert.equal(current.outcome, "NO_SHOW");
  assert.deepEqual(current.completedAt, before.completedAt);
  assert.deepEqual(current.questionnaire, before.questionnaire);
  assert.equal((await prisma.meeting.findUniqueOrThrow({ where: { id: meeting.id } })).status, "CANCELLED");
  assert.deepEqual(await prisma.leadActivity.findUniqueOrThrow({ where: { id: expertActivity.id } }), expertActivity);
  const audit = await prisma.leadActivity.findMany({ where: { leadId, type: "LEAD_CONSULTATION_OUTCOME_CORRECTED" } });
  assert.equal(audit.length, 1);
  assert.equal(audit[0].actorUserId, director.id);
  const metadata = audit[0].metadata as any;
  assert.equal(metadata.callId, original.id);
  assert.equal(metadata.reason, decision.reason.trim());
  assert.equal(metadata.from.outcome, "FOLLOW_UP");
  assert.equal(metadata.from.responseComment, before.responseComment);
  assert.equal(metadata.to.outcome, "NO_SHOW");
  const tasks = await prisma.leadTask.findMany({ where: { leadId } });
  assert.ok(tasks.find(task => task.title === "Провести консультацию")?.completedAt);
  assert.ok(tasks.find(task => task.title === "Подготовить бриф")?.cancelledAt);
  assert.equal(tasks.find(task => task.title === "Отправить материалы")?.cancelledAt, null);
  const rebooking = tasks.filter(task => task.automationKey?.endsWith(":REBOOK"));
  assert.equal(rebooking.length, 1);
  assert.equal(rebooking[0].assigneeId, manager);
  assert.equal(+rebooking[0].dueAt, +before.startTime + 600_000);
});

test("correcting consultations preserves other held calls and falls back to a valid booking", async () => {
  const director = await user("SALES_DIRECTOR");
  const f = await fixture();
  const leadId = f.lead.id;
  await prisma.lead.update({ where: { id: leadId }, data: { salesStage: "CONSULTATION_COMPLETED", assignedSalesManagerId: manager } });
  const first = await prisma.leadExpertCall.findFirstOrThrow({ where: { leadId } });
  const second = await prisma.leadExpertCall.create({ data: { leadId, ...heldConsultation(expert, manager) } });
  const correct = (callId: number, outcome: "RESCHEDULED" | "CANCELLED", reason: string) =>
    http(director.id, "post", `/sales/leads/${leadId}/consultations/${callId}/correct-outcome`).send({ outcome, reason }).expect(200);
  assert.equal((await correct(first.id, "RESCHEDULED", "Встречу перенесли")).body.salesStage, "CONSULTATION_COMPLETED");
  const nextCall = await prisma.leadExpertCall.create({
    data: {
      leadId,
      expertUserId: expert,
      salesManagerId: manager,
      startTime: new Date(Date.now() + 86400_000),
      endTime: new Date(Date.now() + 90000_000),
      status: "CONFIRMED",
    },
  });
  const corrected = await correct(second.id, "CANCELLED", "Старую запись отменили");
  assert.equal(corrected.body.call.status, "CANCELLED");
  assert.equal(corrected.body.salesStage, "CONSULTATION_SCHEDULED");
  const leadAfter = await prisma.lead.findUniqueOrThrow({ where: { id: leadId } });
  assert.equal(leadAfter.consultationDate?.toISOString(), nextCall.startTime.toISOString());
  const transition = await prisma.leadActivity.findFirstOrThrow({ where: { leadId, type: "LEAD_SALES_STAGE_CHANGED" }, orderBy: { id: "desc" } });
  assert.deepEqual((transition.metadata as any).evidence, {
    callId: nextCall.id,
    consultationDate: nextCall.startTime.toISOString(),
    correctedCallId: second.id,
    outcome: "CANCELLED",
  });
  const page = await http(director.id, "get", `/sales/leads/${leadId}/consultations?page=2&limit=1`).expect(200);
  assert.deepEqual(page.body.meta, { page: 2, limit: 1, total: 3, totalPages: 3 });
  assert.equal(page.body.data[0].id, second.id);
  assert.equal(await prisma.leadTask.count({ where: { leadId } }), 0);
});

test("correcting the last held consultation with an expired booking requires rebooking", async () => {
  const director = await user("SALES_DIRECTOR");
  const { lead } = await fixture();
  const original = await prisma.leadExpertCall.findFirstOrThrow({ where: { leadId: lead.id } });
  await prisma.lead.update({ where: { id: lead.id }, data: { salesStage: "CONSULTATION_COMPLETED", assignedSalesManagerId: manager, consultationDate: original.startTime } });
  await prisma.leadExpertCall.create({
    data: {
      leadId: lead.id,
      expertUserId: expert,
      salesManagerId: manager,
      status: "CONFIRMED",
      startTime: new Date(Date.now() - 7200000),
      endTime: new Date(Date.now() - 3600000),
    },
  });
  const result = await http(director.id, "post", `/sales/leads/${lead.id}/consultations/${original.id}/correct-outcome`)
    .send({ outcome: "CANCELLED", reason: "Отмена" })
    .expect(200);
  assert.notEqual(result.body.salesStage, "CONSULTATION_SCHEDULED");
  assert.equal((await prisma.lead.findUniqueOrThrow({ where: { id: lead.id } })).consultationDate, null);
  assert.equal(await prisma.leadTask.count({ where: { expertCallId: original.id, automationKey: { endsWith: ":REBOOK" } } }), 1);
});

test("Sales Director assigns a preparer and only the current assignee can prepare the agreed contract", async () => {
  const [director, preparer, replacement, outsider] = await Promise.all([user("SALES_DIRECTOR"), user("CONTRACT_PREPARER"), user("CONTRACT_PREPARER"), user("CONTRACT_PREPARER")]);
  const f = await fixture();
  const id = f.lead.id;
  const assignment = `/sales/leads/${id}/contract-preparer`;
  const scope = `/contract-preparer/leads/${id}`;
  const queue = "/sales/contract-preparation-queue";
  await prisma.lead.update({ where: { id }, data: { assignedSalesManagerId: manager, salesStage: "CONSULTATION_COMPLETED", expertQuestionnaire: { gc: "private" } } });
  await http(director.id, "put", assignment).send({ preparerId: preparer.id }).expect(409);
  assert.equal(
    (await http(director.id, "get", queue).expect(200)).body.data.some((row: { id: number }) => row.id === id),
    false,
  );
  await new SalesLeadRepository(prisma).acceptOffer(
    id,
    manager,
    { packageName: "Сопровождение", amount: f.dto.price, currency: f.dto.currency, nextStep: "Подготовить договор" },
    new Date(Date.now() + 3600_000),
  );
  const catalog = await http(director.id, "get", "/sales/contract-preparers?limit=100").expect(200);
  assert.ok(catalog.body.data.some((row: { id: number }) => row.id === preparer.id));
  await http(manager, "get", queue).expect(403);
  assert.equal((await http(director.id, "get", queue).expect(200)).body.data.find((row: { id: number }) => row.id === id).preparer, null);
  await http(manager, "put", assignment).send({ preparerId: preparer.id }).expect(403);
  await http(director.id, "put", assignment).send({ preparerId: expert }).expect(400);
  await http(expert, "post", f.path).send(f.dto).expect(403);
  const assign = () => http(director.id, "put", assignment).send({ preparerId: preparer.id }).expect(200);
  await Promise.all([assign(), assign()]);
  assert.equal((await http(director.id, "get", queue).expect(200)).body.data.find((row: { id: number }) => row.id === id).preparer.id, preparer.id);
  await http(outsider.id, "get", scope).expect(404);
  await http(outsider.id, "put", `${scope}/draft`).send(f.dto).expect(404);
  const list = await http(preparer.id, "get", "/contract-preparer/leads").expect(200);
  assert.deepEqual(
    list.body.data.map((row: { id: number }) => row.id),
    [id],
  );
  const detail = await http(preparer.id, "get", scope).expect(200);
  assert.equal(detail.body.offer.amount, f.dto.price);
  assert.equal("expertQuestionnaire" in detail.body, false);
  assert.equal("contract" in detail.body, false);
  await http(preparer.id, "get", "/contracts").expect(403);
  await http(preparer.id, "post", `${f.path}/signature`).send({ signedAt }).expect(403);
  await http(preparer.id, "put", `${scope}/draft`)
    .send({ ...f.dto, price: 750000 })
    .expect(409);
  const save = () => http(preparer.id, "put", `${scope}/draft`).send(f.dto).expect(200);
  await Promise.all([save(), save()]);
  assert.equal(await prisma.leadActivity.count({ where: { leadId: id, type: "CONTRACT_PREPARED" } }), 1);
  assert.equal(await prisma.user.count({ where: { email: f.dto.email } }), 0);
  await http(expert, "patch", f.path)
    .send({ ...f.dto, middlename: "Другое" })
    .expect(403);
  await http(director.id, "put", assignment).send({ preparerId: replacement.id }).expect(200);
  await http(preparer.id, "get", scope).expect(404);
  await http(preparer.id, "put", `${scope}/draft`).send(f.dto).expect(404);
  await http(replacement.id, "put", `${scope}/draft`)
    .send({ ...f.dto, middlename: "Другое" })
    .expect(200);
  const actions = await prisma.leadActivity.findMany({ where: { leadId: id, type: "CONTRACT_PREPARER_ASSIGNED" }, orderBy: { id: "asc" } });
  assert.deepEqual(
    actions.map(({ actorUserId, metadata }) => ({ actorUserId, metadata })),
    [
      { actorUserId: director.id, metadata: { from: null, to: preparer.id } },
      { actorUserId: director.id, metadata: { from: preparer.id, to: replacement.id } },
    ],
  );
  await approveContractFileFixture(prisma, id);
  assert.equal((await signCompany(f.lead.id)).status, 201);
  await http(replacement.id, "get", scope).expect(404);
  await http(replacement.id, "put", `${scope}/draft`).send(f.dto).expect(404);
  await http(director.id, "put", assignment).send({ preparerId: preparer.id }).expect(409);
});

test("Manual placement in prepayment does not create or imply a financial receipt", async () => {
  const manager = (await user("SALES_MANAGER")).id;
  const country = await prisma.country.findFirstOrThrow();
  const lead = await prisma.lead.create({
    data: {
      assignedSalesManagerId: manager,
      salesStage: "ASSIGNED",
      studentName: "Ученик",
      firstName: "Имя",
      lastName: "Фамилия",
      phoneNumber: "+77005551234",
      targetCountriesOverride: [country.id],
      cityOverride: "Алматы",
      studyAbroadPlan: "PREPARING",
      inquiryType: "INBOUND",
      originalSourceText: "Офис",
    },
  });
  const sales = new SalesLeadRepository(prisma);
  const moved = await sales.changeStage(lead.id, manager, { salesStage: "PREPAYMENT_RECEIVED" });
  assert.equal(moved.lead.salesStage, "PREPAYMENT_RECEIVED");
  const payments = (await http(manager, "get", `/sales/leads/${lead.id}/payments`).expect(200)).body;
  assert.equal(payments.financial, null);
  assert.equal(payments.reviewRequired, null);
  assert.equal(await prisma.leadPaymentReceipt.count({ where: { leadId: lead.id } }), 0);
});

test("a private draft file must be reviewed by the owning manager before the company director can sign", async () => {
  const f = await fixture();
  await prisma.lead.update({ where: { id: f.lead.id }, data: { assignedSalesManagerId: manager } });
  const preparerId = await assignedContractFixture(prisma, f.lead.id, f.dto);
  const otherManager = await user("SALES_MANAGER");
  const draftPath = `/contract-preparer/leads/${f.lead.id}/draft`;
  const managerPath = `/sales/leads/${f.lead.id}/contract-file`;
  const expertFilePath = `${f.path}/file`;
  const pdf = Buffer.from("%PDF-1.7\ncontract fixture\n%%EOF\n");
  const initial = await http(preparerId, "put", draftPath).send(f.dto).expect(200);
  const uploadPath = (revision: number) => `${draftPath}/${revision}/file`;
  const upload = (revision: number, bytes = pdf) => http(preparerId, "post", uploadPath(revision)).attach("file", bytes, { filename: "draft.pdf", contentType: "application/pdf" });
  const company = (await user("COMPANY_DIRECTOR")).id;
  const signature = (fileId: string, revision = initial.body.draft.revision) =>
    http(company, "post", `/sales/leads/${f.lead.id}/contract/company-signature`).send({
      fileId,
      revision,
      signedAt: new Date().toISOString(),
      method: "IN_OFFICE",
      evidenceReference: "archive:file-test",
    });
  const review = (fileId: string, decision: "APPROVED" | "RETURNED", reason?: string) => http(manager, "post", `${managerPath}/${fileId}/review`).send({ decision, reason });

  await upload(initial.body.draft.revision, Buffer.from("not a PDF")).expect(400);
  const first = (await upload(initial.body.draft.revision).expect(201)).body.file;
  assert.equal(first.status, "SUBMITTED");
  assert.equal("fileKey" in first, false);
  assert.equal((await http(manager, "get", managerPath).expect(200)).body.file.id, first.id);
  await http(otherManager.id, "get", `${managerPath}/content`).expect(404);
  await http(otherManager.id, "post", `${managerPath}/${first.id}/review`).send({ decision: "APPROVED" }).expect(404);
  const download = await http(manager, "get", `${managerPath}/content`)
    .buffer(true)
    .parse((response, done) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () => done(null, Buffer.concat(chunks)));
      response.on("error", done);
    })
    .expect(200);
  assert.equal(download.headers["cache-control"], "private, no-store");
  assert.match(download.headers["content-disposition"], /^attachment/);
  assert.deepEqual(download.body, pdf);
  await http(expert, "get", expertFilePath).expect(404);
  await signature(first.id).expect(409);
  await http(expert, "post", `${f.path}/confirm`).send({ signedAt, paidAt, amount: 1500000 }).expect(403);
  await review(first.id, "RETURNED", " ").expect(400);
  await review(first.id, "RETURNED", "Проверьте данные заказчика").expect(200);
  await review(first.id, "APPROVED").expect(409);

  const second = (await upload(initial.body.draft.revision).expect(201)).body.file;
  assert.notEqual(second.id, first.id);
  await review(first.id, "APPROVED").expect(409);
  await review(second.id, "APPROVED").expect(200);

  const sales = new SalesLeadRepository(prisma);
  const country = await prisma.country.findFirstOrThrow();
  await sales.updateDetails(f.lead.id, manager, {
    studentName: "Ученик",
    city: "Алматы",
    targetCountryIds: [country.id],
    firstName: "Имя",
    lastName: "Фамилия",
    phone: "+77770010020",
    studyAbroadPlan: "PREPARING",
    inquiryType: "INBOUND",
    source: "phone-call",
    originalSourceText: "Офис",
  });
  await sales.changeStage(f.lead.id, manager, { salesStage: "CONSULTATION_COMPLETED" });
  const next = new Date(Date.now() + 3600_000);
  await assert.rejects(
    sales.acceptOffer(f.lead.id, manager, { packageName: "Сопровождение", amount: 750000, currency: "KZT", nextStep: "Обновить договор" }, next),
    /price-change workflow/,
  );
  const director = (await user("SALES_DIRECTOR")).id;
  const changeId = randomUUID();
  const changes = `/sales/leads/${f.lead.id}/contract/price-changes`;
  await http(manager, "post", changes).send({ requestId: changeId, newPrice: "750000", currency: "KZT", reason: "Пересогласована стоимость" }).expect(201);
  await http(company, "post", `${changes}/${changeId}/company-approval`).expect(200);
  await http(director, "post", `${changes}/${changeId}/approve`).expect(200);
  await http(manager, "post", `${changes}/${changeId}/family-acceptance`).send({ familyAgreement: "Подтверждено в переписке" }).expect(200);
  assert.equal((await prisma.lead.findUniqueOrThrow({ where: { id: f.lead.id } })).salesStage, "CONSULTATION_COMPLETED");
  await sales.acceptOffer(f.lead.id, manager, { packageName: "Сопровождение", amount: 750000, currency: "KZT", nextStep: "Обновить договор" }, next);
  await signature(second.id).expect(409);
  const revised = await http(preparerId, "put", draftPath)
    .send({ ...f.dto, price: 750000 })
    .expect(200);
  assert.equal(revised.body.draft.revision, initial.body.draft.revision + 1);
  await upload(initial.body.draft.revision).expect(409);
  await signature(second.id).expect(409);
  const third = (await upload(revised.body.draft.revision).expect(201)).body.file;
  await review(third.id, "APPROVED").expect(200);
  await review(third.id, "APPROVED").expect(200);
  await http(expert, "get", expertFilePath).expect(200);
  await signature(third.id, revised.body.draft.revision).expect(201);
  await upload(revised.body.draft.revision).expect(404);
  await review(third.id, "RETURNED", "Поздняя правка").expect(409);
  const versions = await prisma.leadContractFile.findMany({ where: { leadId: f.lead.id }, orderBy: { createdAt: "asc" } });
  assert.deepEqual(
    versions.map(({ id, status }) => ({ id, status })),
    [
      { id: first.id, status: "RETURNED" },
      { id: second.id, status: "APPROVED" },
      { id: third.id, status: "APPROVED" },
    ],
  );
  assert.ok(versions.every(row => storedDraftFiles.has(row.fileKey)));
});

test("a draft revision changed during storage upload never publishes the stale file", async () => {
  const f = await fixture();
  const leadId = f.lead.id;
  const preparerId = await assignedContractFixture(prisma, leadId, f.dto);
  const draftPath = `/contract-preparer/leads/${leadId}/draft`;
  const initial = await http(preparerId, "put", draftPath).send(f.dto).expect(200);
  let markStarted!: () => void;
  let finishUpload!: () => void;
  const started = new Promise<void>(resolve => {
    markStarted = resolve;
  });
  const release = new Promise<void>(resolve => {
    finishUpload = resolve;
  });
  pauseDraftUpload = () => {
    markStarted();
    return release;
  };
  const delivery = http(preparerId, "post", `${draftPath}/${initial.body.draft.revision}/file`)
    .attach("file", Buffer.from("%PDF-1.7\ncontract fixture\n%%EOF\n"), { filename: "draft.pdf", contentType: "application/pdf" })
    .then(response => response);
  try {
    await Promise.race([started, delivery.then(() => assert.fail("Upload returned before the storage hook"))]);
    await http(preparerId, "put", draftPath)
      .send({ ...f.dto, middlename: "Новая редакция" })
      .expect(200);
  } finally {
    finishUpload();
    pauseDraftUpload = undefined;
  }
  assert.equal((await delivery).status, 409);
  const stale = await prisma.leadContractFile.findFirstOrThrow({ where: { leadId } });
  assert.equal(stale.status, "ABORTED");
  assert.equal(storedDraftFiles.has(stale.fileKey), false);
  assert.equal((await prisma.leadContractDraft.findUniqueOrThrow({ where: { leadId } })).reviewFileId, null);
});

test("draft and manual signature leave no account, contract, invitation or payment", async () => {
  const f = await prepare();
  const draft = await prisma.leadContractDraft.findUniqueOrThrow({ where: { leadId: f.lead.id } });
  assert.equal((draft.data as any).middlename, "Сериковна");
  const lead = await prisma.lead.findUniqueOrThrow({ where: { id: f.lead.id } });
  assert.equal(lead.status, "CONTRACT_PENDING");
  assert.equal(lead.contractId, null);
  assert.equal((await signCompany(f.lead.id)).status, 201);
  assert.equal(await prisma.user.count({ where: { email: f.dto.email } }), 0);
  assert.equal((await prisma.lead.findUniqueOrThrow({ where: { id: lead.id } })).statusChangedAt.getTime(), lead.statusChangedAt.getTime());
  await http(expert, "patch", f.path)
    .send({ ...f.dto, price: 750000 })
    .expect(403);
});

test("parent identity is separate; original lead and questionnaire contacts are preserved", async () => {
  const f = await fixture({}, true);
  const parent = { firstname: "Марат", lastname: "Омаров", middlename: "Серикович", phone: "+77001234567" };
  const preparerId = await assignedContractFixture(prisma, f.lead.id, f.dto);
  await http(preparerId, "put", `/contract-preparer/leads/${f.lead.id}/draft`)
    .send({ ...f.dto, parent })
    .expect(200);
  await approveContractFileFixture(prisma, f.lead.id);
  const result = { body: await finish(f.lead.id) };
  const child = await prisma.user.findUniqueOrThrow({ where: { id: result.body.contract.studentId } });
  assert.equal(child.firstname, "Алия");
  assert.equal(child.phoneNumber, f.dto.phone);
  assert.equal(result.body.contract.clientFullName, "Омаров Марат Серикович");
  assert.equal(result.body.lead.displayName, "Original parent name");
});

test("obsolete commercial completion cannot create an account for any expert", async () => {
  const f = await prepare();
  for (const actor of [expert, otherExpert, studentActor]) {
    await http(actor, "post", `${f.path}/confirm`).send({ signedAt, paidAt, amount: 1500000 }).expect(403);
  }
  assert.equal(await prisma.user.count({ where: { email: f.dto.email } }), 0);
  assert.equal((await prisma.lead.findUniqueOrThrow({ where: { id: f.lead.id } })).contractId, null);
});

test("concurrent signing creates one account and invitation and leaves support pending", async () => {
  const f = await prepare();
  const [first, second] = await Promise.all([finish(f.lead.id), finish(f.lead.id)]);
  assert.equal(first.contract.id, second.contract.id);
  assert(!("studentOtpHash" in first.contract));
  assert.equal(first.lead.status, "CONTRACT_PENDING");
  assert.equal(first.contract.status, "PAID");
  assert.equal(await prisma.user.count({ where: { email: f.dto.email } }), 1);
  assert.equal(await prisma.leadStudentInvitation.count({ where: { userId: first.contract.studentId } }), 1);
  assert.equal(await prisma.studentPackage.count({ where: { studentId: first.contract.studentId } }), 0);
  const portrait = await prisma.studentPortrait.findUniqueOrThrow({ where: { userId: first.contract.studentId } });
  assert.equal(portrait.subscription, "FREE");
  assert.equal(portrait.consultantProfileId, null);
  assert.equal(await prisma.leadPaymentReceipt.count({ where: { leadId: f.lead.id } }), 1);
  await http(expert, "patch", f.path).send(f.dto).expect(403);
});

test("payments preserve planned dates and mark PAID after the actual receipts cover the price", async () => {
  const before = await finance.getSummary();
  const f = await prepare({ paymentType: "INSTALLMENT", installmentCount: 3 });
  const director = (await user("SALES_DIRECTOR")).id;
  const { contract, lead } = await finish(f.lead.id, 500000);
  assert.equal(contract.status, "SIGNED");
  assert.equal(contract.paidAt, null);
  assert.deepEqual(
    contract.installments.map(i => i.dueDate.toISOString().slice(0, 10)),
    ["2026-01-31", "2026-02-28", "2026-03-31"],
  );
  const paid = async () =>
    ((await finance.getSummary()).byCurrency.find((row: any) => row.currency === "KZT")?.totalPaidAmount ?? 0) -
    (before.byCurrency.find((row: any) => row.currency === "KZT")?.totalPaidAmount ?? 0);
  assert.equal(await paid(), 500000);
  await http(expert, "post", `/contracts/${contract.id}/installments/2/confirm`).send({ paidAt, amount: 500000 }).expect(403);
  await http(director, "post", `/contracts/${contract.id}/installments/2/confirm`).send({ paidAt, amount: 500000 }).expect(409);
  for (const date of ["2026-02-28", "2026-03-31"]) await postReceipt(f.lead.id, manager, director, 500000, `${date}T10:00:00Z`);
  const current = await prisma.contract.findUniqueOrThrow({ where: { id: contract.id }, include: { installments: { orderBy: { number: "asc" } } } });
  assert.equal(current.status, "PAID");
  assert.deepEqual(current.installments, contract.installments);
  assert.equal(await paid(), 1500000);
  assert.deepEqual((await prisma.lead.findUniqueOrThrow({ where: { id: f.lead.id } })).statusChangedAt, lead.statusChangedAt);
});

test("only the Sales Director can approve the deal's first positive receipt for kanban", async () => {
  const [director, manager, admin] = await Promise.all([user("SALES_DIRECTOR"), user("SALES_MANAGER"), user("ADMIN")]);
  const f = await prepare({ paymentType: "INSTALLMENT", installmentCount: 3 });
  await prisma.lead.update({ where: { id: f.lead.id }, data: { assignedSalesManagerId: manager.id, salesStage: "POTENTIAL_CLIENT" } });
  const url = `/sales/leads/${f.lead.id}/prepayment/confirm`;
  await http(director.id, "post", url).send({ installmentId: randomUUID() }).expect(409);
  assert.equal((await signCompany(f.lead.id)).status, 201);
  assert.equal((await prisma.lead.findUniqueOrThrow({ where: { id: f.lead.id } })).salesStage, "POTENTIAL_CLIENT");
  const confirmed = await finishSalesContract(prisma, contracts, payments, f.lead.id);
  await prisma.contractInstallment.createMany({
    data: [
      {
        contractId: confirmed.contract.id,
        number: 1,
        paidAt: new Date(paidAt),
        confirmedAt: new Date(paidAt),
        confirmedByUserId: expert,
        amount: 500000,
        dueDate: new Date(paidAt),
      },
      { contractId: confirmed.contract.id, number: 2, amount: 500000, dueDate: new Date("2026-02-28T00:00:00Z") },
    ],
  });
  const receipts = await prisma.contractInstallment.findMany({ where: { contractId: confirmed.contract.id }, orderBy: { number: "asc" } });
  assert.equal(confirmed.lead.salesStage, "POTENTIAL_CLIENT");
  const receipt = receipts[0];
  for (const id of [expert, manager.id, admin.id]) await http(id, "post", url).send({ installmentId: receipt.id }).expect(403);
  const receiptPath = `/sales/leads/${f.lead.id}/prepayment`;
  await http(manager.id, "get", receiptPath).expect(403);
  const pending = (await http(director.id, "get", receiptPath).expect(200)).body;
  assert.equal(pending.installmentId, receipt.id);
  assert.equal(pending.amount, "500000");
  assert.equal(pending.currency, "KZT");
  await http(director.id, "post", url).send({ installmentId: receipts[1].id }).expect(409);
  const approve = () => http(director.id, "post", url).send({ installmentId: receipt.id }).expect(201);
  const responses = await Promise.all([approve(), approve()]);
  assert.deepEqual(
    responses.map(response => response.body.salesStage),
    ["PREPAYMENT_RECEIVED", "PREPAYMENT_RECEIVED"],
  );
  const history = await prisma.leadActivity.findMany({
    where: { leadId: f.lead.id, type: "LEAD_SALES_STAGE_CHANGED", metadata: { path: ["reason"], equals: "PREPAYMENT_CONFIRMED" } },
  });
  assert.equal(history.length, 1);
  assert.equal(history[0].actorUserId, director.id);
  const evidence = (history[0].metadata as any).evidence;
  assert.equal(evidence.amount, "500000");
  assert.equal(evidence.paidAt, new Date(paidAt).toISOString());
  assert.equal(evidence.receiptRecordedByUserId, expert);
  assert.equal(await prisma.contractInstallment.count({ where: { contractId: confirmed.contract.id, paidAt: { not: null } } }), 1);
  assert.equal((await prisma.contract.findUniqueOrThrow({ where: { id: confirmed.contract.id } })).status, "SIGNED");

  const call = await prisma.leadExpertCall.findFirstOrThrow({ where: { leadId: f.lead.id } });
  const contractBefore = await prisma.contract.findUniqueOrThrow({ where: { id: confirmed.contract.id }, include: { installments: true } });
  const draftBefore = await prisma.leadContractDraft.findUniqueOrThrow({ where: { leadId: f.lead.id } });
  const correction = await http(director.id, "post", `/sales/leads/${f.lead.id}/consultations/${call.id}/correct-outcome`)
    .send({ outcome: "RESCHEDULED", reason: "Встреча перенесена, услуга согласована отдельно" })
    .expect(200);
  assert.equal(correction.body.salesStage, "PREPAYMENT_RECEIVED");
  assert.deepEqual(await prisma.contract.findUniqueOrThrow({ where: { id: confirmed.contract.id }, include: { installments: true } }), contractBefore);
  assert.deepEqual(await prisma.leadContractDraft.findUniqueOrThrow({ where: { leadId: f.lead.id } }), draftBefore);
});

test("support starts only after the director authorizes the submitted materials and the assigned expert accepts them", async () => {
  const [director, manager] = await Promise.all([user("SALES_DIRECTOR"), user("SALES_MANAGER")]);
  const f = await prepare({ paymentType: "INSTALLMENT", installmentCount: 3 });
  await prisma.lead.update({ where: { id: f.lead.id }, data: { assignedSalesManagerId: manager.id, salesStage: "POTENTIAL_CLIENT" } });
  const handoff = `/sales/leads/${f.lead.id}/handoff`;
  await http(director.id, "post", `${handoff}/approve`).expect(409);
  assert.equal((await signCompany(f.lead.id)).status, 201);
  await http(director.id, "post", `${handoff}/approve`).expect(409);
  const { contract } = await finish(f.lead.id, 500000);
  assert.equal(await prisma.studentPackage.count({ where: { studentId: contract.studentId } }), 0);
  const waiting = (await http(director.id, "get", handoff).expect(200)).body;
  assert.equal(waiting.salesStage, "PREPAYMENT_RECEIVED");
  assert.equal(waiting.confirmedPaidAmount, "500000");
  assert.equal(waiting.requiredAmount, "750000");
  assert.equal(waiting.ready, false);
  const unconfirmedId = contract.installments[2].id;
  await prisma.contractInstallment.update({ where: { id: unconfirmedId }, data: { paidAt: new Date(paidAt) } });
  assert.equal((await http(director.id, "get", handoff).expect(200)).body.confirmedPaidAmount, "500000");
  await http(director.id, "post", `${handoff}/approve`).expect(409);
  await prisma.contractInstallment.update({ where: { id: unconfirmedId }, data: { paidAt: null } });
  const secondReceipt = await postReceipt(f.lead.id, manager.id, director.id, 500000, "2026-02-28T10:00:00Z");
  assert.equal(await prisma.studentPackage.count({ where: { studentId: contract.studentId } }), 0);
  assert.equal((await http(director.id, "get", handoff).expect(200)).body.ready, true);
  await http(manager.id, "post", `${handoff}/approve`).expect(403);
  await http(expert, "post", `${handoff}/approve`).expect(403);
  await http(director.id, "post", `${handoff}/approve`).expect(409);
  const expertHandoff = `/expert/leads/${f.lead.id}/handoff`;
  const materials = { materials: "Подписанный договор и анкета в карточке", nextSteps: "Согласовать первую встречу в понедельник" };
  await http(expert, "post", `${expertHandoff}/accept`).send({ revision: 1 }).expect(404);
  const prepared = (await http(manager.id, "post", `${handoff}/submit`).send(materials).expect(201)).body;
  assert.equal(prepared.handoffStatus, "AWAITING_DIRECTOR");
  await http(expert, "get", expertHandoff).expect(404);
  const approve = () => http(director.id, "post", `${handoff}/approve`).expect(201);
  const [first, retry] = await Promise.all([approve(), approve()]);
  assert.equal(first.body.handoffStatus, "AWAITING_EXPERT");
  assert.equal(first.body.supportStartedAt, null);
  assert.equal(first.body.approvedAt, retry.body.approvedAt);
  assert.equal(first.body.supportApprovedByUserId, director.id);
  assert.equal(await prisma.studentPackage.count({ where: { studentId: contract.studentId } }), 0);
  assert.equal((await prisma.lead.findUniqueOrThrow({ where: { id: f.lead.id } })).status, "CONTRACT_PENDING");
  await http(otherExpert, "get", expertHandoff).expect(404);
  const packet = (await http(expert, "get", expertHandoff).expect(200)).body;
  assert.equal(packet.materials, materials.materials);
  assert.equal(packet.consultation.brief, null);
  await prisma.leadConsultationBrief.create({
    data: {
      callId: packet.consultation.id,
      revision: 1,
      requestId: randomUUID(),
      submittedById: expert,
      content: { recommendations: "Итоги консультации для передачи" },
    },
  });
  const withBrief = (await http(expert, "get", expertHandoff).expect(200)).body;
  assert.equal(withBrief.consultation.brief.content.recommendations, "Итоги консультации для передачи");
  assert.equal(packet.contract.id, contract.id);
  assert.equal(packet.contract.installments.length, 3);
  assert.equal("scanFileKey" in packet.contract, false);
  const task = await prisma.leadTask.findFirstOrThrow({ where: { leadId: f.lead.id, assigneeId: expert, automationKey: `SUPPORT_HANDOFF:EXPERT:${packet.revision}` } });
  assert.equal(task.completedAt, null);
  await prisma.leadPaymentReceipt.update({ where: { id: secondReceipt.id }, data: { confirmedAt: null, confirmedById: null } });
  await http(expert, "post", `${expertHandoff}/accept`).send({ revision: packet.revision }).expect(409);
  await prisma.leadPaymentReceipt.update({
    where: { id: secondReceipt.id },
    data: { confirmedAt: new Date(secondReceipt.confirmedAt), confirmedById: secondReceipt.confirmedById },
  });
  const returnForChanges = () =>
    http(expert, "post", `${expertHandoff}/request-changes`).send({ revision: packet.revision, reason: "Уточните ближайшую дату и контакт родителя" }).expect(201);
  await Promise.all([returnForChanges(), returnForChanges()]);
  const returned = (await http(manager.id, "get", `${handoff}/materials`).expect(200)).body;
  assert.equal(returned.handoffStatus, "CHANGES_REQUESTED");
  assert.equal(returned.missingReason, "Уточните ближайшую дату и контакт родителя");
  await http(expert, "post", `${expertHandoff}/accept`).send({ revision: packet.revision }).expect(409);
  const recipients = await prisma.notificationLog.findMany({ where: { leadId: f.lead.id, type: "LEAD_SUPPORT_HANDOFF_CHANGES_REQUESTED" }, select: { userId: true } });
  assert.deepEqual(
    recipients.map(row => row.userId).sort((a, b) => a - b),
    [director.id, manager.id].sort((a, b) => a - b),
  );

  const updated = (
    await http(manager.id, "post", `${handoff}/submit`)
      .send({ ...materials, nextSteps: "Связаться с родителем утром понедельника" })
      .expect(201)
  ).body;
  assert.equal(updated.handoffStatus, "AWAITING_EXPERT");
  assert.equal(updated.revision, packet.revision + 1);
  await http(expert, "post", `${expertHandoff}/accept`).send({ revision: packet.revision }).expect(409);
  const accept = () => http(expert, "post", `${expertHandoff}/accept`).send({ revision: updated.revision }).expect(201);
  const [accepted, repeated] = await Promise.all([accept(), accept()]);
  assert.ok(accepted.body.supportStartedAt);
  assert.equal(repeated.body.supportStartedAt, accepted.body.supportStartedAt);
  assert.equal(accepted.body.handoffStatus, "STARTED");
  assert.ok(await prisma.leadTask.findFirst({ where: { leadId: f.lead.id, automationKey: `SUPPORT_HANDOFF:EXPERT:${updated.revision}`, completedAt: { not: null } } }));
  const portrait = await prisma.studentPortrait.findUniqueOrThrow({ where: { userId: contract.studentId } });
  const profile = await prisma.consultantProfile.findUniqueOrThrow({ where: { userId: expert } });
  assert.equal(portrait.consultantProfileId, profile.id);
  assert.equal(portrait.subscription, "EXPERT_MENTORSHIP");
  const packages = await prisma.studentPackage.findMany({ where: { studentId: contract.studentId } });
  assert.deepEqual(
    packages.map(pkg => pkg.totalSlots),
    [10],
  );
  const lead = await prisma.lead.findUniqueOrThrow({ where: { id: f.lead.id } });
  assert.equal(lead.status, "CONVERTED");
  assert.equal(lead.salesStage, "PREPAYMENT_RECEIVED");
  assert.equal(await prisma.leadActivity.count({ where: { leadId: lead.id, type: "LEAD_CONVERTED" } }), 1);
});

test("exactly half is sufficient and a historical package is never issued again", async () => {
  const director = await user("SALES_DIRECTOR");
  const f = await prepare({ paymentType: "INSTALLMENT", installmentCount: 2 });
  await prisma.lead.update({ where: { id: f.lead.id }, data: { assignedSalesManagerId: manager } });
  const { contract } = await finish(f.lead.id, 750000);
  const path = `/sales/leads/${f.lead.id}/handoff`;
  const waiting = (await http(director.id, "get", path).expect(200)).body;
  assert.equal(waiting.confirmedPaidAmount, waiting.requiredAmount);
  await prisma.contract.update({ where: { id: contract.id }, data: { expertSignedAt: null } });
  await http(director.id, "post", `${path}/approve`).expect(409);
  await prisma.contract.update({ where: { id: contract.id }, data: { expertSignedAt: new Date(signedAt) } });
  const submitted = (await http(manager, "post", `${path}/submit`).send({ materials: "Договор", nextSteps: "Проверить анкету" }).expect(201)).body;
  await http(director.id, "post", `${path}/approve`).expect(201);
  const started = (await http(expert, "post", `/expert/leads/${f.lead.id}/handoff/accept`).send({ revision: submitted.revision }).expect(201)).body.supportStartedAt;
  const pkg = await prisma.studentPackage.findFirstOrThrow({ where: { studentId: contract.studentId } });
  await prisma.studentPackage.update({ where: { id: pkg.id }, data: { usedSlots: 4 } });
  // A migrated legacy contract has a start timestamp and no retroactive approver.
  await prisma.contract.update({ where: { id: contract.id }, data: { supportApprovedByUserId: null } });
  await prisma.leadSupportHandoff.delete({ where: { leadId: f.lead.id } });
  const repeat = (await http(director.id, "post", `${path}/approve`).expect(201)).body;
  assert.equal(repeat.supportStartedAt, started);
  assert.equal(repeat.supportApprovedByUserId, null);
  const saved = await prisma.studentPackage.findUniqueOrThrow({ where: { id: pkg.id } });
  assert.equal(saved.totalSlots, pkg.totalSlots);
  assert.equal(saved.usedSlots, 4);
});

test("Cambridge price and schedule validation", async () => {
  for (const body of [{ price: 100000 }, { paymentType: "INSTALLMENT" }, { paymentType: "FULL", installmentCount: 2 }, { installmentCount: 0 }, { currency: "USD" }]) {
    const f = await fixture(body);
    const preparerId = await assignedContractFixture(prisma, f.lead.id, f.dto);
    await http(preparerId, "put", `/contract-preparer/leads/${f.lead.id}/draft`).send(f.dto).expect(400);
  }
  const f = await prepare({ price: 750000 });
  const result = { body: await finish(f.lead.id, 750000) };
  assert.equal(result.body.contract.price, 750000);
  const preview = await http(expert, "post", "/contracts/payment-schedule/preview")
    .send({ price: 750000, currency: "KZT", paymentType: "INSTALLMENT", installmentCount: 3, firstPaidAt: paidAt })
    .expect(201);
  assert.equal(preview.body.installments.length, 3);
});

test("all plan writers reject four or more installments without changing existing terms", async () => {
  const f = await prepare({ paymentType: "INSTALLMENT", installmentCount: 3 });
  const existing = await user("STUDENT");
  const owner = await prisma.consultantProfile.findUniqueOrThrow({ where: { userId: expert } });
  await prisma.studentPortrait.create({ data: { userId: existing.id, consultantProfileId: owner.id } });
  const direct = { studentId: existing.id, subscriptionTier: "EXPERT_MENTORSHIP", price: 1500000, currency: "KZT", paymentType: "INSTALLMENT", installmentCount: 3 };
  const created = await http(expert, "post", "/contracts").send(direct).expect(201);
  const draft = await prisma.leadContractDraft.findUniqueOrThrow({ where: { leadId: f.lead.id } });
  for (const installmentCount of [4, 7, 120, 121]) {
    await http(expert, "post", "/contracts/payment-schedule/preview")
      .send({ price: 1500000, currency: "KZT", paymentType: "INSTALLMENT", installmentCount, firstPaidAt: paidAt })
      .expect(400);
    const preparerId = await assignedContractFixture(prisma, f.lead.id, f.dto);
    await http(preparerId, "put", `/contract-preparer/leads/${f.lead.id}/draft`)
      .send({ ...f.dto, installmentCount })
      .expect(400);
    await http(expert, "post", "/contracts")
      .send({ ...direct, installmentCount })
      .expect(400);
    await http(expert, "patch", `/contracts/${created.body.id}/meta`).send({ installmentCount }).expect(400);
    // Direct repository calls must enforce the limit even with historical amount compatibility.
    await assert.rejects(repo.updateMeta(created.body.id, { paymentType: "INSTALLMENT", installmentCount }, expert), /count from 2 to 3/);
  }
  assert.deepEqual((await prisma.leadContractDraft.findUniqueOrThrow({ where: { leadId: f.lead.id } })).data, draft.data);
  assert.equal((await prisma.contract.findUniqueOrThrow({ where: { id: created.body.id } })).installmentCount, 3);
});

test("signed legacy drafts preserve four payments and require reconciliation before completion", async () => {
  const f = await prepare({ paymentType: "INSTALLMENT", installmentCount: 3 });
  const historical = { ...f.dto, paymentType: "INSTALLMENT", installmentCount: 4 };
  // Represent a draft signed before the new limit, not an API way to create new terms.
  const before = await prisma.leadContractDraft.update({ where: { leadId: f.lead.id }, data: { data: historical, signedAt: new Date(signedAt) } });
  assert.equal((await signCompany(f.lead.id)).status, 409);
  await http(expert, "post", `${f.path}/confirm`).send({ paidAt, amount: 375000 }).expect(403);
  assert.equal((await prisma.lead.findUniqueOrThrow({ where: { id: f.lead.id } })).contractId, null);
  const after = await prisma.leadContractDraft.findUniqueOrThrow({ where: { leadId: f.lead.id } });
  assert.deepEqual(after.data, before.data);
  assert.equal(after.signedAt?.getTime(), before.signedAt?.getTime());
});

test("a confirmation request signature cannot grandfather an unsigned four-payment draft", async () => {
  const f = await prepare({ paymentType: "INSTALLMENT", installmentCount: 3 });
  const data = { ...f.dto, paymentType: "INSTALLMENT", installmentCount: 4 };
  await prisma.leadContractDraft.update({ where: { leadId: f.lead.id }, data: { data } });
  assert.equal((await signCompany(f.lead.id)).status, 400);
  assert.equal((await prisma.leadContractDraft.findUniqueOrThrow({ where: { leadId: f.lead.id } })).signedAt, null);
  await http(expert, "post", `${f.path}/confirm`).send({ signedAt, paidAt, amount: 375000 }).expect(403);
  assert.equal((await prisma.lead.findUniqueOrThrow({ where: { id: f.lead.id } })).contractId, null);
  assert.equal(await prisma.user.count({ where: { email: f.dto.email } }), 0);
  assert.deepEqual((await prisma.leadContractDraft.findUniqueOrThrow({ where: { leadId: f.lead.id } })).data, data);
});

test("existing signed four-tranche plans keep their schedule and accept the last receipt", async () => {
  const existing = await user("STUDENT");
  const owner = await prisma.consultantProfile.findUniqueOrThrow({ where: { userId: expert } });
  await prisma.studentPortrait.create({ data: { userId: existing.id, consultantProfileId: owner.id } });
  const c = await prisma.contract.create({
    data: {
      studentId: existing.id,
      contractNumber: randomUUID(),
      price: 1500000,
      currency: "KZT",
      subscriptionTier: "EXPERT_MENTORSHIP",
      status: "SIGNED",
      paymentType: "INSTALLMENT",
      installmentCount: 4,
      manualConfirmedAt: new Date(paidAt),
      studentSignedAt: new Date(signedAt),
      expertSignedAt: new Date(signedAt),
      signedByUserId: expert,
    },
  });
  const dates = ["2026-01-31", "2026-02-28", "2026-03-31", "2026-04-30"];
  for (const [index, date] of dates.entries())
    await prisma.contractInstallment.create({
      data: {
        contractId: c.id,
        number: index + 1,
        amount: 375000,
        dueDate: new Date(`${date}T00:00:00Z`),
        ...(index < 3 ? { paidAt: new Date(`${date}T10:00:00Z`), confirmedAt: new Date(`${date}T10:00:00Z`), confirmedByUserId: expert } : {}),
      },
    });
  const before = await prisma.contractInstallment.findMany({ where: { contractId: c.id }, orderBy: { number: "asc" } });
  const read = await http(expert, "get", `/contracts/student/${existing.id}`).expect(200);
  assert.equal(read.body.installmentCount, 4);
  await http(expert, "post", `/contracts/${c.id}/confirm-manual`).send({ paidAt, signedAt, amount: 375000 }).expect(403);
  const director = (await user("SALES_DIRECTOR")).id;
  const result = await http(director, "post", `/contracts/${c.id}/installments/4/confirm`).send({ paidAt: "2026-04-30T10:00:00Z", amount: 375000 }).expect(201);
  assert.equal(result.body.status, "PAID");
  assert.equal(result.body.installmentCount, 4);
  assert.deepEqual(
    result.body.installments.map((i: any) => ({ id: i.id, number: i.number, amount: i.amount, dueDate: i.dueDate })),
    before.map(i => ({ id: i.id, number: i.number, amount: i.amount.toString(), dueDate: i.dueDate.toISOString() })),
  );
});

test("account reuse needs explicit approval at confirmation and preserves credentials", async () => {
  const existing = await user("STUDENT");
  const f = await prepare({ email: existing.email, phone: existing.phoneNumber });
  await assert.rejects(finish(f.lead.id), (error: any) => error.getResponse()?.code === "EXISTING_STUDENT_CONFIRMATION_REQUIRED");
  const result = await finish(f.lead.id, 1500000, existing.id);
  assert.equal(result.contract.studentId, existing.id);
  assert.equal(result.invitationRequired, false);
  assert.equal((await prisma.user.findUniqueOrThrow({ where: { id: existing.id } })).password, "test-only");
});

test("historical pending contracts require reconciliation and retain existing users", async () => {
  const existing = await user("STUDENT");
  await prisma.studentPortrait.create({ data: { userId: existing.id } });
  const c = await prisma.contract.create({
    data: { studentId: existing.id, contractNumber: randomUUID(), price: 100000, currency: "KZT", subscriptionTier: "EXPERT_MENTORSHIP", status: "PENDING_STUDENT" },
  });
  const lead = await prisma.lead.create({ data: { contractId: c.id, assignedExpertUserId: expert, status: "CONTRACT_PENDING" } });
  await http(expert, "post", `/contracts/${c.id}/manual-signature`).send({ signedAt }).expect(403);
  await http(expert, "post", `/contracts/${c.id}/confirm-manual`).send({ paidAt, amount: 100000 }).expect(403);
  assert.deepEqual(await prisma.contract.findUniqueOrThrow({ where: { id: c.id } }), c);
  assert.equal((await prisma.lead.findUniqueOrThrow({ where: { id: lead.id } })).status, "CONTRACT_PENDING");
  assert.equal(await prisma.studentPackage.count({ where: { studentId: existing.id } }), 0);
  assert.equal(await prisma.contract.count({ where: { studentId: existing.id } }), 1);
});

test("all four online signing routes are disabled even for old pending contracts", async () => {
  for (const action of ["otp", "sign"])
    for (const side of ["expert", "student"]) {
      const result = await http(side === "expert" ? expert : studentActor, "post", `/contracts/unused/${action}/${side}`)
        .send({})
        .expect(409);
      assert.equal(result.body.code, "MANUAL_SIGNATURE_REQUIRED");
    }
});

test("expert summary splits signing and signed, preserving the combined legacy tab", async () => {
  const summary = await http(expert, "get", "/expert/leads/summary").expect(200);
  assert(summary.body.SIGNING > 0);
  assert(summary.body.SIGNED > 0);
  assert.equal(summary.body.CONTRACTS, summary.body.SIGNING + summary.body.SIGNED);
  const lists = new Map();
  for (const tab of ["SIGNING", "SIGNED"]) {
    const list = await http(expert, "get", `/expert/leads?tab=${tab}`).expect(200);
    assert.equal(list.body.meta.total, summary.body[tab]);
    lists.set(
      tab,
      list.body.data.map((lead: { id: number }) => lead.id),
    );
  }
  const ids = lists.get("SIGNED");
  assert(ids.every((id: number) => !lists.get("SIGNING").includes(id)));
  const pendingSigned = await prisma.lead.findFirstOrThrow({ where: { id: { in: ids }, status: "CONTRACT_PENDING", contract: { status: { in: ["SIGNED", "PAID"] } } } });
  assert(ids.includes(pendingSigned.id));
});

test("legacy metadata cannot change a historical contract bearing a company-side signature", async () => {
  const student = await user("STUDENT");
  const owner = await prisma.consultantProfile.findUniqueOrThrow({ where: { userId: expert } });
  await prisma.studentPortrait.create({ data: { userId: student.id, consultantProfileId: owner.id } });
  const contract = await prisma.contract.create({
    data: {
      studentId: student.id,
      contractNumber: randomUUID(),
      price: 1500000,
      currency: "KZT",
      subscriptionTier: "EXPERT_MENTORSHIP",
      status: "PENDING_STUDENT",
      expertSignedAt: new Date(signedAt),
      signedByUserId: expert,
    },
  });
  await http(expert, "patch", `/contracts/${contract.id}/meta`).send({ price: 750000 }).expect(409);
  assert.deepEqual(await prisma.contract.findUniqueOrThrow({ where: { id: contract.id } }), contract);
});

test("historical unsigned contracts retain their amount and currency when setting manual installments", async () => {
  const existing = await user("STUDENT");
  const owner = await prisma.consultantProfile.findUniqueOrThrow({ where: { userId: expert } });
  await prisma.studentPortrait.create({ data: { userId: existing.id, consultantProfileId: owner.id } });
  const c = await prisma.contract.create({
    data: { studentId: existing.id, contractNumber: randomUUID(), price: 499, currency: "USD", subscriptionTier: "EXPERT_MENTORSHIP", status: "PENDING_STUDENT" },
  });
  await http(expert, "patch", `/contracts/${c.id}/meta`).send({ paymentType: "INSTALLMENT", installmentCount: 2 }).expect(200);
  await http(expert, "post", `/contracts/${c.id}/confirm-manual`).send({ signedAt, paidAt, amount: 249.5 }).expect(403);
  const current = await prisma.contract.findUniqueOrThrow({ where: { id: c.id } });
  assert.equal(current.price, 499);
  assert.equal(current.currency, "USD");
  assert.equal(current.status, "PENDING_STUDENT");
  assert.equal(await repo.usesManualPayments(existing.id), true);
  assert.equal(await repo.markPaidForStudent(existing.id), 0, "Legacy gateway must not mark the plan fully paid");
});
