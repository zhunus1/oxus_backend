import { ConflictException, ForbiddenException, Injectable, NotFoundException } from "@nestjs/common";
import { Prisma } from "generated/prisma/client";
import { PrismaService } from "src/database/prisma.service";
import { liveContractStudent } from "src/modules/contract/domain/contract-access";
import { contractJourneyMilestone } from "src/modules/contract/domain/contract-journey";
import { grantContractBenefits } from "src/modules/contract/domain/grant-contract-benefits";
import { USER_JOURNEY_EVENT } from "src/modules/user-journey/user-journey.constants";
import { LEAD_PERMISSION, SALES_DIRECTOR_ROLE } from "../domain/lead.constants";
import { leadStatusUpdate } from "../domain/lead-status";
import { leadTransaction } from "../domain/lead-transaction";
import { LeadRealtimeGateway } from "../realtime/lead-realtime.gateway";

@Injectable()
export class SalesHandoffService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly realtime: LeadRealtimeGateway,
  ) {}

  status(actorId: number, leadId: number) {
    return leadTransaction(this.prisma, async tx => (await this.details(tx, actorId, leadId)).progress);
  }

  async approve(actorId: number, leadId: number) {
    const result = await leadTransaction(this.prisma, async tx => {
      const { lead, progress } = await this.details(tx, actorId, leadId);
      const contract = lead.contract;
      if (progress.supportStartedAt) return { progress, changed: false, lead };
      if (lead.status === "CONVERTED") throw new ConflictException("Historical support requires review before a new grant");
      if (lead.status !== "CONTRACT_PENDING" || lead.salesStage === "CLOSED_LOST") throw new ConflictException("The deal is not awaiting handoff");
      if (!contract || !progress.signed) throw new ConflictException("Both contract signatures are required");
      if (!progress.ready) throw new ConflictException("The deal must have at least 50 percent of its price in confirmed payments before handoff");
      const expert =
        lead.assignedExpertUserId &&
        (await tx.consultantProfile.findFirst({
          where: { userId: lead.assignedExpertUserId, isActive: true, user: { deletedAt: null, role: { code: "EXPERT", deletedAt: null } } },
          select: { id: true },
        }));
      if (!expert) throw new ConflictException("The deal needs an active assigned expert");
      const student = await tx.user.findFirst({
        where: { id: contract.studentId, ...liveContractStudent },
        select: { portrait: { select: { consultantProfileId: true } } },
      });
      if (!student) throw new ConflictException("The contract needs an active student account");
      if (student.portrait?.consultantProfileId && student.portrait.consultantProfileId !== expert.id) throw new ConflictException("Student belongs to another expert");

      const startedAt = new Date();
      await tx.contract.update({ where: { id: contract.id }, data: { supportStartedAt: startedAt, supportApprovedByUserId: actorId } });
      await grantContractBenefits(tx, contract, expert.id);
      await tx.lead.update({ where: { id: leadId }, data: { ...leadStatusUpdate(lead.status, "CONVERTED"), convertedAt: startedAt } });
      await tx.leadActivity.create({
        data: {
          leadId,
          actorUserId: actorId,
          type: USER_JOURNEY_EVENT.LEAD_CONVERTED,
          metadata: {
            reason: "SUPPORT_HANDOFF_APPROVED",
            contractId: contract.id,
            studentId: contract.studentId,
            expertId: lead.assignedExpertUserId,
            confirmedPaidAmount: progress.confirmedPaidAmount,
            requiredAmount: progress.requiredAmount,
            currency: contract.currency,
          },
        },
      });
      await contractJourneyMilestone(tx, contract.studentId, USER_JOURNEY_EVENT.LEAD_CONVERTED, startedAt, { leadId, contractId: contract.id, actorUserId: actorId });
      return { progress: { ...progress, ready: false, supportStartedAt: startedAt, supportApprovedByUserId: actorId }, changed: true, lead };
    });
    if (result.changed) {
      if (result.lead.assignedSalesManagerId) this.realtime.emitLeadUpdated(result.lead.assignedSalesManagerId, { id: leadId });
      if (result.lead.assignedExpertUserId) this.realtime.emitExpertLeadUpdated(result.lead.assignedExpertUserId, leadId);
    }
    return result.progress;
  }

  private async details(tx: Prisma.TransactionClient, actorId: number, leadId: number) {
    const director = await tx.user.findFirst({
      where: {
        id: actorId,
        deletedAt: null,
        role: { code: SALES_DIRECTOR_ROLE, deletedAt: null, permissions: { some: { code: LEAD_PERMISSION.APPROVE_SUPPORT_HANDOFF, deletedAt: null } } },
      },
      select: { id: true },
    });
    if (!director) throw new ForbiddenException("Sales handoff approval permission required");
    const lead = await tx.lead.findFirst({
      where: { id: leadId, deletedAt: null },
      select: {
        id: true,
        salesStage: true,
        status: true,
        assignedSalesManagerId: true,
        assignedExpertUserId: true,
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
      },
    });
    if (!lead) throw new NotFoundException("Lead not found");
    const { contract } = lead;
    const now = new Date();
    const signed = !!(
      contract?.studentSignedAt &&
      contract.expertSignedAt &&
      contract.studentSignedAt <= now &&
      contract.expertSignedAt <= now &&
      (contract.status === "SIGNED" || contract.status === "PAID")
    );
    const receipts =
      contract &&
      (await tx.contractInstallment.aggregate({
        where: { contractId: contract.id, paidAt: { lte: now }, confirmedAt: { lte: now }, confirmedByUserId: { not: null }, amount: { gt: 0 } },
        _sum: { amount: true },
      }));
    const paid = receipts?._sum.amount ?? new Prisma.Decimal(0);
    const price = contract ? new Prisma.Decimal(contract.price) : null;
    const ready = signed && !!price?.gt(0) && paid.times(2).gte(price) && lead.status === "CONTRACT_PENDING" && !contract?.supportStartedAt && lead.salesStage !== "CLOSED_LOST";
    return {
      lead,
      progress: {
        id: lead.id,
        salesStage: lead.salesStage,
        contractId: contract?.id ?? null,
        currency: contract?.currency ?? null,
        signed,
        ready,
        confirmedPaidAmount: paid.toString(),
        requiredAmount: price?.div(2).toDecimalPlaces(2, Prisma.Decimal.ROUND_UP).toString() ?? null,
        supportStartedAt: contract?.supportStartedAt ?? null,
        supportApprovedByUserId: contract?.supportApprovedByUserId ?? null,
      },
    };
  }
}
