import { randomUUID } from "node:crypto";
import type { PrismaService } from "../src/database/prisma.service";

export const plannedParticipants = [
  { name: "Мадина", role: "родитель" },
  { name: "Алия", role: "ученица" },
];

export const bookingQualification = {
  studentName: "Иван Петров",
  cityOverride: "Алматы",
  admissionYear: 2028,
  decisionParticipants: "Мама и ученик",
  inquiryRequest: "Поступление в университет",
  qualification: "QUALIFIED",
  familyInterestConfirmed: true,
} as const;

export function heldConsultation(expertUserId: number, salesManagerId: number) {
  const completedAt = new Date();
  return {
    expertUserId,
    salesManagerId,
    startTime: new Date(+completedAt - 7200_000),
    endTime: new Date(+completedAt - 3600_000),
    completedAt,
    status: "COMPLETED",
    outcome: "FOLLOW_UP",
  } as const;
}
export async function assignedContractFixture(prisma: PrismaService, leadId: number, terms: { price: number; currency: string }) {
  const lead = await prisma.lead.findUniqueOrThrow({ where: { id: leadId }, select: { contractPreparerId: true, assignedSalesManagerId: true } });
  if (lead.contractPreparerId) return lead.contractPreparerId;
  const preparer = await prisma.user.create({
    data: { email: `${randomUUID()}@example.test`, firstname: "Contract", lastname: "Preparer", password: "test-only", role: { connect: { code: "CONTRACT_PREPARER" } } },
  });
  await prisma.lead.update({
    where: { id: leadId },
    data: {
      contractPreparerId: preparer.id,
      salesStage: "POTENTIAL_CLIENT",
      activities: {
        create: {
          actorUserId: lead.assignedSalesManagerId,
          type: "LEAD_SALES_STAGE_CHANGED",
          metadata: { to: "POTENTIAL_CLIENT", reason: "OFFER_ACCEPTED", evidence: { offer: { packageName: "Expert Mentorship", amount: terms.price, currency: terms.currency } } },
        },
      },
    },
  });
  return preparer.id;
}

export async function approveContractFileFixture(prisma: PrismaService, leadId: number) {
  await prisma.$transaction(async tx => {
    const draft = await tx.leadContractDraft.findUniqueOrThrow({ where: { leadId } });
    if (!draft.reviewRequired || draft.reviewFileId) return;
    const now = new Date();
    const file = await tx.leadContractFile.create({
      data: {
        leadId,
        draftRevision: draft.revision,
        fileKey: `contract-drafts/${randomUUID()}`,
        sizeBytes: 32,
        status: "APPROVED",
        submittedAt: now,
        reviewedAt: now,
      },
    });
    await tx.leadContractDraft.update({ where: { leadId }, data: { reviewFileId: file.id } });
  });
}

export function commercialActorFixture(prisma: PrismaService, code: "SALES_MANAGER" | "SALES_DIRECTOR" | "COMPANY_DIRECTOR" | "ACCOUNTANT") {
  return prisma.user.create({
    data: { firstname: "Commercial", lastname: "Fixture", email: `${randomUUID()}@example.test`, password: "test-only", role: { connect: { code } } },
  });
}

export async function salesSignatureFixture(prisma: PrismaService, leadId: number) {
  const lead = await prisma.lead.findUniqueOrThrow({ where: { id: leadId }, include: { contractDraft: { include: { reviewFile: true } } } });
  const draft = lead.contractDraft!;
  const file = draft.reviewFile!;
  return { fileId: file.id, revision: draft.revision, method: "IN_OFFICE" as const, evidenceReference: `fixture:${file.id}`, signedAt: file.reviewedAt!.toISOString() };
}

export async function finishSalesContract(
  prisma: PrismaService,
  contracts: Pick<import("../src/modules/lead/service/lead-contract.service").LeadContractService, "sign">,
  payments: Pick<import("../src/modules/lead/service/sales-payment.service").SalesPaymentService, "register" | "confirm">,
  leadId: number,
  input: { amount?: number; paidAt?: string; existingStudentId?: number } = {},
) {
  const original = await prisma.lead.findUniqueOrThrow({ where: { id: leadId } });
  const managerId = original.assignedSalesManagerId ?? (await commercialActorFixture(prisma, "SALES_MANAGER")).id;
  if (!original.assignedSalesManagerId) await prisma.lead.update({ where: { id: leadId }, data: { assignedSalesManagerId: managerId } });
  const signature = await salesSignatureFixture(prisma, leadId);
  const company = await commercialActorFixture(prisma, "COMPANY_DIRECTOR");
  await contracts.sign(company.id, leadId, "COMPANY", signature);
  const result = await contracts.sign(managerId, leadId, "CLIENT", { ...signature, existingStudentId: input.existingStudentId });
  if (input.amount && input.paidAt) {
    const director = await commercialActorFixture(prisma, "SALES_DIRECTOR");
    const currency = (await prisma.contract.findUniqueOrThrow({ where: { id: result.contractId! }, select: { currency: true } })).currency;
    const receipt = await payments.register(managerId, leadId, {
      reference: `fixture:${leadId}:${input.paidAt}:${input.amount}`,
      currency,
      amount: input.amount,
      paidAt: input.paidAt,
    });
    await payments.confirm(director.id, leadId, receipt.id);
  }
  const contract = await prisma.contract.findUniqueOrThrow({
    where: { id: result.contractId! },
    include: { installments: { orderBy: { number: "asc" } } },
    omit: { studentOtpHash: true, studentOtpExpiry: true, expertOtpHash: true, expertOtpExpiry: true, scanFileKey: true },
  });
  const lead = await prisma.lead.findUniqueOrThrow({ where: { id: leadId } });
  const invitationRequired = !!(await prisma.leadStudentInvitation.findUnique({ where: { userId: contract.studentId } }));
  return { lead, contract, invitationRequired };
}
