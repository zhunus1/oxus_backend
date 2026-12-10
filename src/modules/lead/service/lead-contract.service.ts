import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from "@nestjs/common";
import { randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import * as bcrypt from "bcrypt";
import { PrismaService } from "src/database/prisma.service";
import { Prisma } from "generated/prisma/client";
import type { Lead, LeadContractSigningParty } from "generated/prisma/client";
import { PrepareLeadContractDto } from "../api/dto/sales/prepare-lead-contract.dto";
import { manualContractRead } from "src/modules/contract/domain/manual-contract-confirmation";
import { contractJourneyMilestone } from "src/modules/contract/domain/contract-journey";
import { USER_JOURNEY_EVENT } from "src/modules/user-journey/user-journey.constants";
import type { SalesContractSignatureDto } from "../api/dto/sales/sales-contract-authorization.dto";
import { salesCommercialLead } from "../domain/sales-commercial-access";
import { confirmedDealPayments, confirmedLeadReceipt, recordSalesPaymentJourney } from "../domain/sales-payment-receipts";
import { installmentSchedule, pastPaymentDate } from "src/modules/contract/domain/manual-contract";
import { normalizePhoneNumber } from "../domain/phone-number";
import { requireApprovedContractFile } from "../domain/lead-contract-file";
import { leadTransaction } from "../domain/lead-transaction";
import { leadStatusUpdate } from "../domain/lead-status";
import { requireContractPreparer, requireHeldConsultationForContract, salesDraftCommercialTerms, unsignedContractLead } from "../domain/sales-contract-preparation";
import { lockStudentWithoutContract } from "src/modules/contract/domain/contract-creation";
import { LeadRealtimeGateway } from "../realtime/lead-realtime.gateway";
import { LeadStudentInvitationService } from "./lead-student-invitation.service";

function fullName(person: { firstname: string; lastname: string; middlename?: string | null }) {
  return [person.lastname, person.firstname, person.middlename].filter(Boolean).join(" ");
}

/** Holds contract terms until both parties have signed the approved file. */
@Injectable()
export class LeadContractService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly realtime: LeadRealtimeGateway,
    private readonly invitations: LeadStudentInvitationService,
  ) {}

  async prepareAssigned(actorId: number, leadId: number, dto: PrepareLeadContractDto) {
    const phone = normalizePhoneNumber(dto.phone);
    if (!phone || !dto.firstname.trim() || !dto.lastname.trim()) throw new BadRequestException("Student name and valid phone are required");
    if (dto.serviceStartDate && dto.serviceEndDate && new Date(dto.serviceEndDate) <= new Date(dto.serviceStartDate))
      throw new BadRequestException("Service end must follow start");
    const parent = dto.parent
      ? {
          ...dto.parent,
          firstname: dto.parent.firstname.trim(),
          lastname: dto.parent.lastname.trim(),
          middlename: dto.parent.middlename?.trim() || null,
          ...(dto.parent.phone ? { phone: normalizePhoneNumber(dto.parent.phone) } : {}),
        }
      : undefined;
    if (parent && (!parent.firstname || !parent.lastname || (dto.parent?.phone && !parent.phone))) throw new BadRequestException("Valid parent name and phone are required");
    const result = await leadTransaction(this.prisma, async tx => {
      await requireContractPreparer(tx, actorId);
      const lead = await tx.lead.findFirst({ where: { id: leadId, contractPreparerId: actorId, ...unsignedContractLead } });
      if (!lead) throw new NotFoundException("Assigned contract preparation not found");
      const previous = await tx.leadContractDraft.findUnique({ where: { leadId } });
      if (lead.role === "parent" && !parent) throw new BadRequestException("Separate parent identity is required for a parent lead");
      await requireHeldConsultationForContract(tx, leadId);
      const { terms } = await salesDraftCommercialTerms(tx, lead, dto);
      const data = JSON.parse(
        JSON.stringify({
          ...dto,
          ...terms,
          phone,
          email: dto.email.trim().toLowerCase(),
          firstname: dto.firstname.trim(),
          lastname: dto.lastname.trim(),
          middlename: dto.middlename?.trim() || null,
          parent,
        }),
      ) as Prisma.InputJsonObject;
      if (previous?.reviewRequired && isDeepStrictEqual(previous.data, data)) return { lead, draft: previous, changed: false };
      const draft = await tx.leadContractDraft.upsert({
        where: { leadId },
        create: { leadId, data, reviewRequired: true },
        update: { data, reviewRequired: true, revision: { increment: 1 }, reviewFileId: null },
      });
      await tx.leadCallback.updateMany({ where: { leadId, status: "SCHEDULED" }, data: { status: "CANCELLED", cancelledAt: new Date() } });
      await tx.notificationLog.updateMany({ where: { leadId, type: "LEAD_CALLBACK_REMINDER", status: "PENDING" }, data: { status: "CANCELLED" } });
      const updated = await tx.lead.update({ where: { id: leadId }, data: { ...leadStatusUpdate(lead.status, "CONTRACT_PENDING"), callbackReason: null } });
      await tx.leadActivity.create({
        data: { leadId, actorUserId: actorId, type: previous ? "CONTRACT_DRAFT_UPDATED" : "CONTRACT_PREPARED", metadata: { manual: true } },
      });
      return { lead: updated, draft, changed: true };
    });
    if (result.changed) this.changed(result.lead);
    return { leadId, draft: result.draft };
  }

  legacyMutation(): never {
    throw new ForbiddenException("Use the authorized Sales contract workflow");
  }

  signatures(actorId: number, leadId: number, party: LeadContractSigningParty) {
    return leadTransaction(this.prisma, async tx => {
      const lead = await salesCommercialLead(tx, actorId, leadId, party);
      const fileId = lead.contractDraft?.reviewFileId;
      const signatures = fileId ? await tx.leadContractSignature.findMany({ where: { fileId }, orderBy: { party: "asc" } }) : [];
      return { leadId, contractId: lead.contractId, signatures };
    });
  }

  async sign(actorId: number, leadId: number, party: LeadContractSigningParty, dto: SalesContractSignatureDto) {
    const signedAt = pastPaymentDate(dto.signedAt, "signedAt");
    const evidenceReference = dto.evidenceReference?.trim();
    if (!evidenceReference || evidenceReference.length > 255 || !["IN_OFFICE", "APPROVED_REMOTE"].includes(dto.method)) {
      throw new BadRequestException("Provide the signing method and a reference to the signed evidence");
    }
    let password: string | undefined;
    const result = await leadTransaction(this.prisma, async tx => {
      const lead = await salesCommercialLead(tx, actorId, leadId, party);
      const draft = lead.contractDraft;
      if (!draft || draft.revision !== dto.revision || draft.reviewFileId !== dto.fileId) throw new ConflictException("Select the current approved contract PDF");
      const { id: fileId, reviewedAt } = await requireApprovedContractFile(tx, draft);
      if (!reviewedAt || signedAt < reviewedAt) throw new ConflictException("The signature cannot precede approval of this PDF");
      const previous = await tx.leadContractSignature.findUnique({ where: { fileId_party: { fileId, party } } });
      if (previous) {
        if (previous.signedAt.getTime() !== signedAt.getTime() || previous.evidenceReference !== evidenceReference || previous.method !== dto.method) {
          throw new ConflictException("This party has already signed with different evidence");
        }
        return { lead, signature: previous, contractId: lead.contractId, changed: false, invitationRequired: false };
      }
      if (lead.contractId || lead.status !== "CONTRACT_PENDING" || lead.salesStage === "CLOSED_LOST") throw new ConflictException("Deal is not awaiting signing");
      const other = await tx.leadContractSignature.findUnique({ where: { fileId_party: { fileId, party: party === "COMPANY" ? "CLIENT" : "COMPANY" } } });
      if (draft.signedAt && !other) throw new ConflictException("Historical signature requires document reconciliation");
      const terms = draft.data as unknown as PrepareLeadContractDto;
      const { terms: validated, schedule } = await salesDraftCommercialTerms(tx, lead, terms);
      const signature = await tx.leadContractSignature.create({ data: { fileId, party, actorId, signedAt, method: dto.method, evidenceReference } });
      if (!draft.signedAt) await tx.leadContractDraft.update({ where: { leadId }, data: { signedAt } });
      await tx.leadActivity.create({
        data: {
          leadId,
          actorUserId: actorId,
          type: "CONTRACT_PARTY_SIGNED",
          metadata: { fileId, revision: draft.revision, party, method: dto.method, signedAt: signedAt.toISOString() },
        },
      });
      if (!other) return { lead, signature, contractId: null, changed: true, invitationRequired: false };
      const client = party === "CLIENT" ? signature : other;
      const company = party === "COMPANY" ? signature : other;
      const expert = lead.assignedExpertUserId && (await tx.consultantProfile.findUnique({ where: { userId: lead.assignedExpertUserId } }));
      if (!expert) throw new ConflictException("The deal requires an assigned expert profile");
      password ??= await bcrypt.hash(randomBytes(32).toString("base64url"), 12);
      const { student, reused } = await this.createStudent(tx, lead, { ...terms, existingStudentId: dto.existingStudentId ?? terms.existingStudentId }, expert.id, password);
      await lockStudentWithoutContract(tx, student.id);
      const now = new Date();
      const receipts = await confirmedDealPayments(tx, leadId, terms.currency, now);
      const plan = schedule ?? (receipts.firstPaidAt ? installmentSchedule(terms.price, validated.installmentCount, receipts.firstPaidAt) : null);
      const contract = await tx.contract.create({
        data: {
          studentId: student.id,
          contractNumber: `OXUS-${new Intl.DateTimeFormat("en", { year: "numeric", timeZone: "Asia/Almaty" }).format(now)}-CRM-${String(leadId).padStart(6, "0")}`,
          status: receipts.amount.gte(terms.price) ? "PAID" : "SIGNED",
          ...validated,
          subscriptionTier: terms.subscriptionTier,
          price: terms.price,
          currency: terms.currency,
          partyDetails: draft.data as Prisma.InputJsonObject,
          studentName: fullName(terms),
          clientFullName: fullName(terms.parent ?? terms),
          clientPhone: terms.parent?.phone ?? (terms.parent ? lead.phoneNumber : terms.phone),
          serviceStartDate: terms.serviceStartDate ? new Date(terms.serviceStartDate) : undefined,
          serviceEndDate: terms.serviceEndDate ? new Date(terms.serviceEndDate) : undefined,
          studentSignedAt: client.signedAt,
          expertSignedAt: company.signedAt,
          signedByUserId: company.actorId,
          paidAt: receipts.amount.gte(terms.price) ? receipts.paidAt : null,
          ...(plan && { installments: { create: plan } }),
        },
        ...manualContractRead,
      });
      await tx.lead.update({ where: { id: leadId }, data: { contractId: contract.id } });
      const completedAt = client.signedAt > company.signedAt ? client.signedAt : company.signedAt;
      await contractJourneyMilestone(tx, student.id, USER_JOURNEY_EVENT.CONTRACT_SIGNED, completedAt, { contractId: contract.id, fileId });
      if (receipts.firstPaidAt) {
        const paid = await tx.leadPaymentReceipt.findMany({
          where: { leadId, currency: contract.currency, ...confirmedLeadReceipt(now) },
          orderBy: [{ paidAt: "asc" }, { id: "asc" }],
        });
        for (const receipt of paid) await recordSalesPaymentJourney(tx, contract, receipt);
      }
      if (!reused) await tx.leadStudentInvitation.create({ data: { userId: student.id, expiresAt: new Date(now.getTime() + 7 * 86400_000) } });
      return { lead, signature, contractId: contract.id, changed: true, invitationRequired: !reused };
    });
    if (result.invitationRequired) await this.invitations.enqueue();
    if (result.changed) this.changed({ ...result.lead, contractId: result.contractId });
    return { leadId, signature: result.signature, contractId: result.contractId };
  }

  private changed(lead: Lead) {
    if (lead.assignedSalesManagerId) this.realtime.emitLeadUpdated(lead.assignedSalesManagerId, lead);
    if (lead.assignedExpertUserId) this.realtime.emitExpertLeadUpdated(lead.assignedExpertUserId, lead.id);
  }

  private async createStudent(tx: Prisma.TransactionClient, lead: Lead, dto: PrepareLeadContractDto, expertId: number, password: string) {
    const leadId = lead.id;
    const phoneNumber = normalizePhoneNumber(dto.phone)!;
    const email = dto.email.trim().toLowerCase();
    const middlename = dto.middlename?.trim() || null;
    const questionnaire = (lead.expertQuestionnaire ?? {}) as Prisma.JsonObject;
    const citizenshipCountryId = typeof questionnaire.citizenshipCountryId === "number" ? questionnaire.citizenshipCountryId : undefined;
    const birthDate = typeof questionnaire.birthDate === "string" ? new Date(questionnaire.birthDate) : undefined;
    const users = await tx.user.findMany({ where: { OR: [{ email: { equals: email, mode: "insensitive" } }, { phoneNumber }] }, include: { role: true, portrait: true } });
    let student = users[0];
    if (users.length) {
      if (users.length !== 1 || student.email.toLowerCase() !== email || student.phoneNumber !== phoneNumber) {
        const emailExists = users.some(user => user.email.toLowerCase() === email);
        throw new ConflictException(emailExists ? "Пользователь с такой электронной почтой уже существует." : "Пользователь с таким номером телефона уже существует.");
      }
      if (student.deletedAt || !["STUDENT", "SCHOOLBOY"].includes(student.role.code)) throw new ConflictException("Account cannot be used as a student");
      if (student.portrait?.consultantProfileId && student.portrait.consultantProfileId !== expertId)
        throw new ConflictException("Student belongs to another expert; use the existing transfer process");
      if (await tx.contract.findFirst({ where: { studentId: student.id }, select: { id: true } })) throw new ConflictException("Student already has a contract");
      if (dto.existingStudentId !== student.id)
        throw new ConflictException({
          code: "EXISTING_STUDENT_CONFIRMATION_REQUIRED",
          message: "Confirm reuse of the matching student account",
          studentId: student.id,
        });
    } else {
      if (dto.existingStudentId) throw new ConflictException("Existing student does not match supplied contacts");
      const role = await tx.role.findUnique({ where: { code: "STUDENT" } });
      if (!role) throw new ConflictException("Student role is not configured");
      student = await tx.user.create({
        data: { firstname: dto.firstname.trim(), lastname: dto.lastname.trim(), middlename, email, phoneNumber, password, roleId: role.id, citizenshipCountryId },
        include: { role: true, portrait: true },
      });
    }
    if (users.length && !student.portrait?.isIdentityLocked) {
      const identity: Prisma.UserUpdateInput = {
        ...(!student.citizenshipCountryId && citizenshipCountryId ? { citizenshipCountryId } : {}),
        ...(!student.middlename && middlename ? { middlename } : {}),
      };
      if (Object.keys(identity).length) await tx.user.update({ where: { id: student.id }, data: identity });
    }
    const previousMeta = student.portrait?.meta;
    let preservedMeta: Prisma.JsonObject = {};
    if (previousMeta !== null && previousMeta !== undefined) {
      preservedMeta = typeof previousMeta === "object" && !Array.isArray(previousMeta) ? previousMeta : { legacyMeta: previousMeta };
    }
    const meta = {
      ...preservedMeta,
      leadId,
      expertQuestionnaire: questionnaire,
    };
    await tx.studentPortrait.upsert({
      where: { userId: student.id },
      create: {
        userId: student.id,
        birthDate,
        meta,
      },
      update: {
        ...(!student.portrait?.isIdentityLocked && !student.portrait?.birthDate ? { birthDate } : {}),
        meta,
      },
    });
    return { student, reused: users.length > 0 };
  }
}
