import { findAgreedContractOffer } from "../domain/sales-contract-preparation";
import { confirmedDealPayments, dealPaymentProgress } from "../domain/sales-payment-receipts";
import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from "@nestjs/common";
import { Prisma, type NotificationLog } from "generated/prisma/client";
import { PrismaService } from "src/database/prisma.service";
import { liveContractStudent } from "src/modules/contract/domain/contract-access";
import { contractJourneyMilestone } from "src/modules/contract/domain/contract-journey";
import { grantContractBenefits } from "src/modules/contract/domain/grant-contract-benefits";
import { USER_JOURNEY_EVENT } from "src/modules/user-journey/user-journey.constants";
import { endOfSalesWorkday, salesWorkDate } from "../domain/first-contact-deadline";
import { loadStaffCalendar } from "src/common/calendar/staff-calendar.repository";
import { LEAD_PERMISSION, SALES_DIRECTOR_ROLE, SALES_HANDOFF_MATERIALS_TASK, SALES_MANAGER_ROLE } from "../domain/lead.constants";
import { leadStatusUpdate } from "../domain/lead-status";
import { leadTransaction } from "../domain/lead-transaction";
import { completedCalls } from "../domain/sales-stage-transition";
import { LeadRealtimeGateway } from "../realtime/lead-realtime.gateway";

const handoffLeadSelect = {
  id: true,
  salesStage: true,
  status: true,
  assignedSalesManagerId: true,
  assignedExpertUserId: true,
  supportHandoff: true,
  contract: {
    select: {
      id: true,
      studentId: true,
      subscriptionTier: true,
      currency: true,
      price: true,
      status: true,
      studentSignedAt: true,
      expertSignedAt: true,
      supportStartedAt: true,
      supportApprovedByUserId: true,
    },
  },
} satisfies Prisma.LeadSelect;
type HandoffLead = Prisma.LeadGetPayload<{ select: typeof handoffLeadSelect }>;
type HandoffMaterial = { materials: string; nextSteps: string };
type HandoffActor = "DIRECTOR" | "MANAGER" | "EXPERT";
type HandoffPayments = { signed: boolean; paid: Prisma.Decimal; refunded: Prisma.Decimal; price: Prisma.Decimal | null; currency: string | null };

const actors = {
  DIRECTOR: { role: SALES_DIRECTOR_ROLE, permission: LEAD_PERMISSION.APPROVE_SUPPORT_HANDOFF },
  MANAGER: { role: SALES_MANAGER_ROLE, permission: LEAD_PERMISSION.MANAGE_OWN },
  EXPERT: { role: "EXPERT", permission: LEAD_PERMISSION.RESPOND_EXPERT_CALL },
};
const EXPERT_HANDOFF_TASK = "SUPPORT_HANDOFF:EXPERT:";

@Injectable()
export class SalesHandoffService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly realtime: LeadRealtimeGateway,
  ) {}

  status(actorId: number, leadId: number, actor: "DIRECTOR" | "MANAGER" = "DIRECTOR") {
    return leadTransaction(this.prisma, async tx => {
      const lead = await this.load(tx, actorId, leadId, actor);
      return this.progress(lead, await this.payments(tx, lead));
    });
  }

  async submit(actorId: number, leadId: number, input: HandoffMaterial) {
    const materials = input.materials?.trim();
    const nextSteps = input.nextSteps?.trim();
    if (!materials || materials.length > 4000 || !nextSteps || nextSteps.length > 2000) throw new BadRequestException("Provide the handoff materials and agreed next steps");

    const result = await leadTransaction(this.prisma, async tx => {
      const lead = await this.load(tx, actorId, leadId, "MANAGER");
      const payments = await this.payments(tx, lead);
      const progress = this.progress(lead, payments);
      const contract = this.requirePendingContract(lead, progress.signed);
      await this.requireExpertAndStudent(tx, lead, contract.studentId);
      const expertUserId = lead.assignedExpertUserId!;
      const previous = lead.supportHandoff;
      const sameRecipient = previous?.expertUserId === expertUserId && previous?.contractId === contract.id;
      if (sameRecipient && previous.materials === materials && previous.nextSteps === nextSteps && !previous.missingReason) {
        return { lead, progress, notifications: [], changed: false };
      }
      const now = new Date();
      const values = { contractId: contract.id, expertUserId, submittedById: actorId, materials, nextSteps, submittedAt: now };
      const handoff = await tx.leadSupportHandoff.upsert({
        where: { leadId },
        create: { ...values, leadId },
        update: {
          ...values,
          revision: { increment: 1 },
          approvedAt: sameRecipient ? previous.approvedAt : null,
          missingReason: null,
          changesRequestedAt: null,
        },
      });
      if (!sameRecipient && previous?.approvedAt) {
        lead.contract = await tx.contract.update({ where: { id: contract.id }, data: { supportApprovedByUserId: null }, select: handoffLeadSelect.contract.select });
      }
      await tx.leadTask.updateMany({
        where: {
          leadId,
          OR: [{ automationKey: { startsWith: EXPERT_HANDOFF_TASK } }, { automationKey: { startsWith: SALES_HANDOFF_MATERIALS_TASK } }],
          completedAt: null,
          cancelledAt: null,
        },
        data: { cancelledAt: now },
      });
      await tx.leadActivity.create({
        data: { leadId, actorUserId: actorId, type: "SUPPORT_HANDOFF_SUBMITTED", metadata: { revision: handoff.revision, expertUserId } },
      });
      lead.supportHandoff = handoff;
      const notifications = handoff.approvedAt ? await this.prepareExpertTask(tx, leadId, expertUserId, handoff.revision, now) : [];
      return { lead, progress: this.progress(lead, payments), notifications, changed: true };
    });
    return this.publish(result);
  }

  async approve(actorId: number, leadId: number) {
    const result = await leadTransaction(this.prisma, async tx => {
      const lead = await this.load(tx, actorId, leadId, "DIRECTOR");
      const payments = await this.payments(tx, lead);
      const progress = this.progress(lead, payments);
      if (progress.supportStartedAt) return { lead, progress, changed: false, notifications: [] };

      const contract = this.requirePendingContract(lead, progress.signed);
      if (!progress.ready) throw new ConflictException("The deal must have at least 50 percent of its price in confirmed payments before handoff");
      const handoff = lead.supportHandoff;
      if (!handoff || handoff.contractId !== contract.id || !handoff.expertUserId || handoff.expertUserId !== lead.assignedExpertUserId)
        throw new ConflictException("The manager must submit the handoff materials for the current expert");
      if (handoff.approvedAt) return { lead, progress, changed: false, notifications: [] };

      await this.requireExpertAndStudent(tx, lead, contract.studentId);
      const now = new Date();
      lead.supportHandoff = await tx.leadSupportHandoff.update({ where: { leadId }, data: { approvedAt: now } });
      lead.contract = await tx.contract.update({ where: { id: contract.id }, data: { supportApprovedByUserId: actorId }, select: handoffLeadSelect.contract.select });
      await tx.leadActivity.create({
        data: {
          leadId,
          actorUserId: actorId,
          type: "SUPPORT_HANDOFF_APPROVED",
          metadata: { revision: handoff.revision, contractId: contract.id, expertUserId: handoff.expertUserId },
        },
      });
      const notifications = await this.prepareExpertTask(tx, leadId, handoff.expertUserId, handoff.revision, now);
      return { lead, progress: this.progress(lead, payments), notifications, changed: true };
    });
    return this.publish(result);
  }

  expertPacket(actorId: number, leadId: number) {
    return leadTransaction(this.prisma, async tx => {
      const lead = await this.load(tx, actorId, leadId, "EXPERT");
      const handoff = this.requireExpertHandoff(lead, actorId);
      const [record, consultation] = await Promise.all([
        tx.lead.findUniqueOrThrow({
          where: { id: leadId },
          select: {
            displayName: true,
            phoneNumber: true,
            email: true,
            role: true,
            studentName: true,
            inquiryRequest: true,
            contract: {
              select: {
                id: true,
                contractNumber: true,
                partyDetails: true,
                price: true,
                currency: true,
                subscriptionTier: true,
                paymentType: true,
                studentSignedAt: true,
                expertSignedAt: true,
                scanFileKey: true,
                student: { select: { id: true, firstname: true, lastname: true, phoneNumber: true, email: true } },
                installments: { orderBy: { number: "asc" }, select: { number: true, amount: true, dueDate: true, paidAt: true, confirmedAt: true } },
              },
            },
          },
        }),
        tx.leadExpertCall.findFirst({
          where: { leadId, ...completedCalls(new Date()) },
          orderBy: [{ completedAt: "desc" }, { id: "desc" }],
          select: {
            id: true,
            completedAt: true,
            heldAt: true,
            actualParticipants: true,
            questionnaire: true,
            briefs: { orderBy: { revision: "desc" }, take: 1, select: { revision: true, submittedById: true, submittedAt: true, content: true } },
          },
        }),
      ]);
      if (!record.contract) throw new NotFoundException("Handoff contract not found");
      const {
        contract: { scanFileKey, ...contract },
        ...family
      } = record;
      const { briefs, ...meeting } = consultation ?? { briefs: [] };
      return {
        ...this.progress(lead, await this.payments(tx, lead)),
        materials: handoff.materials,
        nextSteps: handoff.nextSteps,
        family,
        consultation: consultation ? { ...meeting, brief: briefs[0] ?? null } : null,
        contract: { ...contract, hasSignedScan: Boolean(scanFileKey) },
      };
    });
  }

  async requestChanges(actorId: number, leadId: number, revision: number, note: string) {
    const reason = note?.trim();
    if (!reason || reason.length > 2000) throw new BadRequestException("Explain which materials are missing");
    const result = await leadTransaction(this.prisma, async tx => {
      const lead = await this.load(tx, actorId, leadId, "EXPERT");
      const handoff = this.requireExpertHandoff(lead, actorId, revision);
      const payments = await this.payments(tx, lead);
      const progress = this.progress(lead, payments);
      if (progress.supportStartedAt) throw new ConflictException("Support has already started");
      this.requirePendingContract(lead, progress.signed);
      if (handoff.missingReason === reason) return { lead, progress, changed: false, notifications: [] };
      if (handoff.missingReason) throw new ConflictException("The manager is already addressing this revision");
      const now = new Date();
      lead.supportHandoff = await tx.leadSupportHandoff.update({ where: { leadId }, data: { missingReason: reason, changesRequestedAt: now } });
      await this.finishExpertTask(tx, leadId, revision, now);
      if (lead.assignedSalesManagerId) {
        await this.createTask(tx, leadId, lead.assignedSalesManagerId, `${SALES_HANDOFF_MATERIALS_TASK}${revision}`, "Уточнить материалы для передачи клиента", now);
      }
      await tx.leadActivity.create({
        data: { leadId, actorUserId: actorId, type: "SUPPORT_HANDOFF_CHANGES_REQUESTED", metadata: { revision, reason } },
      });
      const notifications = await this.notify(
        tx,
        leadId,
        [lead.assignedSalesManagerId, lead.contract?.supportApprovedByUserId],
        "LEAD_SUPPORT_HANDOFF_CHANGES_REQUESTED",
        revision,
        now,
      );
      return { lead, progress: this.progress(lead, payments), notifications, changed: true };
    });
    return this.publish(result);
  }

  async accept(actorId: number, leadId: number, revision: number) {
    const result = await leadTransaction(this.prisma, async tx => {
      const lead = await this.load(tx, actorId, leadId, "EXPERT");
      const handoff = this.requireExpertHandoff(lead, actorId, revision);
      const payments = await this.payments(tx, lead);
      const progress = this.progress(lead, payments);
      if (handoff.acceptedAt && progress.supportStartedAt) return { lead, progress, changed: false, notifications: [] };
      if (handoff.missingReason) throw new ConflictException("Review the updated materials before accepting the client");
      const contract = this.requirePendingContract(lead, progress.signed);
      if (!progress.ready) throw new ConflictException("The deal must still meet the signature and payment requirements");
      const expertProfileId = await this.requireExpertAndStudent(tx, lead, contract.studentId);

      const now = new Date();
      lead.supportHandoff = await tx.leadSupportHandoff.update({ where: { leadId }, data: { acceptedAt: now } });
      lead.contract = await tx.contract.update({ where: { id: contract.id }, data: { supportStartedAt: now }, select: handoffLeadSelect.contract.select });
      await grantContractBenefits(tx, contract, expertProfileId);
      await tx.lead.update({ where: { id: leadId }, data: { ...leadStatusUpdate(lead.status, "CONVERTED"), convertedAt: now } });
      lead.status = "CONVERTED";
      await this.finishExpertTask(tx, leadId, revision, now);
      await tx.leadActivity.create({
        data: {
          leadId,
          actorUserId: actorId,
          type: USER_JOURNEY_EVENT.LEAD_CONVERTED,
          metadata: {
            reason: "SUPPORT_HANDOFF_ACCEPTED",
            revision,
            contractId: contract.id,
            studentId: contract.studentId,
            expertId: actorId,
            approvedByUserId: contract.supportApprovedByUserId,
            confirmedPaidAmount: progress.confirmedPaidAmount,
            requiredAmount: progress.requiredAmount,
            currency: contract.currency,
          },
        },
      });
      await contractJourneyMilestone(tx, contract.studentId, USER_JOURNEY_EVENT.LEAD_CONVERTED, now, { leadId, contractId: contract.id, actorUserId: actorId });
      return { lead, progress: this.progress(lead, payments), notifications: [], changed: true };
    });
    return this.publish(result);
  }

  private async load(tx: Prisma.TransactionClient, actorId: number, leadId: number, actor: HandoffActor) {
    const { role, permission } = actors[actor];
    const user = await tx.user.findFirst({
      where: {
        id: actorId,
        deletedAt: null,
        role: { code: role, deletedAt: null, permissions: { some: { code: permission, deletedAt: null } } },
        ...(actor === "EXPERT" ? { consultantProfile: { isActive: true } } : {}),
      },
      select: { id: true },
    });
    if (!user) throw new ForbiddenException("Sales handoff permission required");
    const lead = await tx.lead.findFirst({
      where: {
        id: leadId,
        deletedAt: null,
        ...(actor === "MANAGER" ? { assignedSalesManagerId: actorId } : actor === "EXPERT" ? { assignedExpertUserId: actorId } : {}),
      },
      select: handoffLeadSelect,
    });
    if (!lead) throw new NotFoundException("Lead not found");
    return lead;
  }

  private requirePendingContract(lead: HandoffLead, signed: boolean) {
    if (lead.status !== "CONTRACT_PENDING" || lead.salesStage === "CLOSED_LOST" || lead.contract?.supportStartedAt) throw new ConflictException("The deal is not awaiting handoff");
    if (!lead.contract || !signed) throw new ConflictException("Both contract signatures are required");
    return lead.contract;
  }

  private requireExpertHandoff(lead: HandoffLead, actorId: number, revision?: number) {
    const handoff = lead.supportHandoff;
    if (!handoff?.approvedAt || handoff.expertUserId !== actorId || handoff.contractId !== lead.contract?.id) throw new NotFoundException("Approved handoff not found");
    if (revision !== undefined && handoff.revision !== revision) throw new ConflictException("The handoff materials changed. Refresh and retry.");
    return handoff;
  }

  private async requireExpertAndStudent(tx: Prisma.TransactionClient, lead: HandoffLead, studentId: number) {
    const expert =
      lead.assignedExpertUserId &&
      (await tx.consultantProfile.findFirst({
        where: { userId: lead.assignedExpertUserId, isActive: true, user: { deletedAt: null, role: { code: "EXPERT", deletedAt: null } } },
        select: { id: true },
      }));
    if (!expert) throw new ConflictException("The deal needs an active assigned expert");
    const student = await tx.user.findFirst({ where: { id: studentId, ...liveContractStudent }, select: { portrait: { select: { consultantProfileId: true } } } });
    if (!student) throw new ConflictException("The contract needs an active student account");
    if (student.portrait?.consultantProfileId && student.portrait.consultantProfileId !== expert.id) throw new ConflictException("Student belongs to another expert");
    return expert.id;
  }

  private async payments(tx: Prisma.TransactionClient, lead: HandoffLead): Promise<HandoffPayments> {
    const { contract } = lead;
    const now = new Date();
    const signed = !!(
      contract?.studentSignedAt &&
      contract.expertSignedAt &&
      contract.studentSignedAt <= now &&
      contract.expertSignedAt <= now &&
      (contract.status === "SIGNED" || contract.status === "PAID")
    );
    const offer = contract ? null : await findAgreedContractOffer(tx, lead);
    const currency = contract?.currency ?? offer?.currency ?? null;
    const amount = contract?.price ?? offer?.amount;
    const totals = currency ? await confirmedDealPayments(tx, lead.id, currency, now, contract?.id) : null;
    return {
      signed,
      currency,
      price: amount !== undefined ? new Prisma.Decimal(amount) : null,
      paid: totals?.amount ?? new Prisma.Decimal(0),
      refunded: totals?.refunded ?? new Prisma.Decimal(0),
    };
  }

  private progress(lead: HandoffLead, { signed, paid, refunded, price, currency }: HandoffPayments) {
    const { contract, supportHandoff } = lead;
    const handoff = supportHandoff?.contractId === contract?.id && supportHandoff?.expertUserId === lead.assignedExpertUserId ? supportHandoff : null;
    const financial = price ? dealPaymentProgress(price, paid) : null;
    const paymentRequirementMet = financial?.paymentRequirementMet ?? false;
    const ready = signed && paymentRequirementMet && lead.status === "CONTRACT_PENDING" && !contract?.supportStartedAt && lead.salesStage !== "CLOSED_LOST";
    const handoffStatus = contract?.supportStartedAt
      ? "STARTED"
      : handoff?.missingReason
        ? "CHANGES_REQUESTED"
        : handoff?.approvedAt
          ? "AWAITING_EXPERT"
          : handoff
            ? "AWAITING_DIRECTOR"
            : "AWAITING_MATERIALS";
    return {
      id: lead.id,
      salesStage: lead.salesStage,
      contractId: contract?.id ?? null,
      currency,
      signed,
      ready,
      confirmedPaidAmount: paid.toString(),
      refundedAmount: refunded.toString(),
      remainingAmount: financial?.remaining.toString() ?? null,
      paymentPercent: financial?.paymentPercent ?? null,
      paymentRequirementMet,
      requiredAmount: price?.div(2).toDecimalPlaces(2, Prisma.Decimal.ROUND_UP).toString() ?? null,
      supportStartedAt: contract?.supportStartedAt ?? null,
      supportApprovedByUserId: handoff?.approvedAt || contract?.supportStartedAt ? (contract?.supportApprovedByUserId ?? null) : null,
      handoffStatus,
      revision: handoff?.revision ?? null,
      assignedExpertUserId: handoff?.expertUserId ?? lead.assignedExpertUserId,
      materials: handoff?.materials ?? null,
      nextSteps: handoff?.nextSteps ?? null,
      submittedAt: handoff?.submittedAt ?? null,
      approvedAt: handoff?.approvedAt ?? null,
      acceptedAt: handoff?.acceptedAt ?? null,
      missingReason: handoff?.missingReason ?? null,
      changesRequestedAt: handoff?.changesRequestedAt ?? null,
    };
  }

  private async prepareExpertTask(tx: Prisma.TransactionClient, leadId: number, expertId: number, revision: number, now: Date) {
    await this.createTask(tx, leadId, expertId, `${EXPERT_HANDOFF_TASK}${revision}`, "Проверить материалы и подтвердить приём клиента", now, "EXPERT");
    return this.notify(tx, leadId, [expertId], "LEAD_SUPPORT_HANDOFF_READY", revision, now);
  }

  private async createTask(
    tx: Prisma.TransactionClient,
    leadId: number,
    assigneeId: number,
    automationKey: string,
    title: string,
    now: Date,
    role: "SALES_MANAGER" | "EXPERT" = "SALES_MANAGER",
  ) {
    const calendar = await loadStaffCalendar(tx, assigneeId, role, { gte: salesWorkDate(now) });
    const dueAt = endOfSalesWorkday(now, calendar);
    await tx.leadTask.createMany({ data: [{ leadId, assigneeId, automationKey, title, dueAt }], skipDuplicates: true });
  }

  private async finishExpertTask(tx: Prisma.TransactionClient, leadId: number, revision: number, now: Date) {
    await tx.leadTask.updateMany({
      where: { leadId, automationKey: `${EXPERT_HANDOFF_TASK}${revision}`, completedAt: null, cancelledAt: null },
      data: { completedAt: now },
    });
  }

  private notify(tx: Prisma.TransactionClient, leadId: number, recipients: (number | null | undefined)[], type: string, revision: number, now: Date) {
    const ids = [...new Set(recipients.filter((id): id is number => id != null))];
    if (!ids.length) return Promise.resolve([]);
    return tx.notificationLog.createManyAndReturn({
      data: ids.map(userId => ({
        leadId,
        userId,
        channel: "IN_APP",
        type,
        status: "SENT",
        content: "",
        scheduledFor: now,
        sentAt: now,
        deliveryKey: `${type}:${leadId}:${revision}:${userId}`,
        metadata: { leadId, params: { leadId, revision } },
      })),
      skipDuplicates: true,
    });
  }

  private publish<T>(result: { lead: HandoffLead; progress: T; changed: boolean; notifications: NotificationLog[] }): T {
    const { lead } = result;
    if (result.changed) {
      if (lead.assignedSalesManagerId) this.realtime.emitLeadUpdated(lead.assignedSalesManagerId, { id: lead.id });
      if (lead.assignedExpertUserId) this.realtime.emitExpertLeadUpdated(lead.assignedExpertUserId, lead.id);
      for (const notification of result.notifications) this.realtime.emitNotification(notification.userId, notification);
    }
    return result.progress;
  }
}
