import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from "@nestjs/common";
import { Prisma } from "generated/prisma/client";
import { pageBounds, type PageQueryDto } from "src/common/dto/page-query.dto";
import { PrismaService } from "src/database/prisma.service";
import { LEAD_ACTIVITY, LEAD_PERMISSION, SALES_DIRECTOR_ROLE } from "../domain/lead.constants";
import { leadTransaction } from "../domain/lead-transaction";
import {
  acceptedContractOfferActivity,
  activeContractPreparer,
  agreedContractOffer,
  requireContractPreparer,
  requireHeldConsultationForContract,
  unsignedContractLead,
} from "../domain/sales-contract-preparation";
import { dealNameSelect, dealPageDisplay } from "../repository/sales-deal-display";
import { activeCalls, completedCalls } from "../domain/sales-stage-transition";
import { contractFilePublicSelect } from "../domain/lead-contract-file";
import { LeadRealtimeGateway } from "../realtime/lead-realtime.gateway";

const personSelect = { id: true, firstname: true, lastname: true } satisfies Prisma.UserSelect;

@Injectable()
export class SalesContractPreparationService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly realtime: LeadRealtimeGateway,
  ) {}

  listPreparers(actorId: number, query: PageQueryDto) {
    const { page, limit, skip } = pageBounds(query);
    return this.prisma.$transaction(
      async tx => {
        await this.requireDirector(tx, actorId);
        const data = await tx.user.findMany({ where: activeContractPreparer, select: personSelect, orderBy: [{ lastname: "asc" }, { id: "asc" }], skip, take: limit });
        const total = await tx.user.count({ where: activeContractPreparer });
        return { data, meta: { page, limit, total, totalPages: Math.ceil(total / limit) } };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
  }

  listQueue(actorId: number, query: PageQueryDto) {
    const { page, limit, skip } = pageBounds(query);
    return this.prisma.$transaction(
      async tx => {
        await this.requireDirector(tx, actorId);
        const where = {
          ...unsignedContractLead,
          activities: { some: acceptedContractOfferActivity },
          expertCalls: { some: completedCalls(new Date()), none: activeCalls },
        } satisfies Prisma.LeadWhereInput;
        const rows = await tx.lead.findMany({
          where,
          select: { ...dealNameSelect, status: true, contractPreparer: { select: personSelect } },
          orderBy: { id: "desc" },
          skip,
          take: limit,
        });
        const total = await tx.lead.count({ where });
        const display = await dealPageDisplay(tx, rows);
        const data = rows.map(lead => ({ id: lead.id, title: display.get(lead.id)!.dealName, status: lead.status, preparer: lead.contractPreparer }));
        return { data, meta: { page, limit, total, totalPages: Math.ceil(total / limit) } };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
  }

  async assign(actorId: number, leadId: number, preparerId: number) {
    const result = await leadTransaction(this.prisma, async tx => {
      await this.requireDirector(tx, actorId);
      const lead = await tx.lead.findFirst({
        where: { id: leadId, deletedAt: null },
        select: {
          id: true,
          status: true,
          salesStage: true,
          contractPreparerId: true,
          assignedSalesManagerId: true,
          assignedExpertUserId: true,
          contractId: true,
          contractDraft: { select: { signedAt: true } },
        },
      });
      if (!lead) throw new NotFoundException("Lead not found");
      if (lead.contractId || lead.contractDraft?.signedAt || !["RECALL", "CONTRACT_PENDING"].includes(lead.status))
        throw new ConflictException("Only an unsigned deal awaiting contract preparation can be assigned");
      await agreedContractOffer(tx, lead);
      await requireHeldConsultationForContract(tx, leadId);
      const preparer = await tx.user.findFirst({ where: { id: preparerId, ...activeContractPreparer }, select: personSelect });
      if (!preparer) throw new BadRequestException("Select an active contract preparer");
      const changed = lead.contractPreparerId !== preparer.id;
      if (changed) {
        await tx.lead.update({ where: { id: leadId }, data: { contractPreparerId: preparer.id } });
        await tx.leadActivity.create({
          data: { leadId, actorUserId: actorId, type: LEAD_ACTIVITY.CONTRACT_PREPARER_ASSIGNED, metadata: { from: lead.contractPreparerId, to: preparer.id } },
        });
      }
      return { lead, preparer, changed };
    });
    const { lead, preparer, changed } = result;
    if (changed) {
      if (lead.assignedSalesManagerId) this.realtime.emitLeadUpdated(lead.assignedSalesManagerId, { id: leadId });
      if (lead.assignedExpertUserId) this.realtime.emitExpertLeadUpdated(lead.assignedExpertUserId, leadId);
    }
    return { leadId, preparer };
  }

  listAssigned(actorId: number, query: PageQueryDto) {
    const { page, limit, skip } = pageBounds(query);
    return this.prisma.$transaction(
      async tx => {
        await requireContractPreparer(tx, actorId);
        const where = { contractPreparerId: actorId, ...unsignedContractLead };
        const rows = await tx.lead.findMany({ where, select: { ...dealNameSelect, status: true }, orderBy: { id: "desc" }, skip, take: limit });
        const total = await tx.lead.count({ where });
        const display = await dealPageDisplay(tx, rows);
        const data = rows.map(lead => ({ id: lead.id, title: display.get(lead.id)!.dealName, status: lead.status }));
        return { data, meta: { page, limit, total, totalPages: Math.ceil(total / limit) } };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
  }

  detail(actorId: number, leadId: number) {
    return this.prisma.$transaction(
      async tx => {
        await requireContractPreparer(tx, actorId);
        const lead = await tx.lead.findFirst({
          where: { id: leadId, contractPreparerId: actorId, ...unsignedContractLead },
          select: {
            id: true,
            studentName: true,
            role: true,
            displayName: true,
            status: true,
            salesStage: true,
            email: true,
            phoneNumber: true,
            contractDraft: { select: { data: true, updatedAt: true, revision: true, reviewRequired: true, reviewFile: { select: contractFilePublicSelect } } },
          },
        });
        if (!lead) throw new NotFoundException("Assigned contract preparation not found");
        const { salesStage, ...data } = lead;
        const offer = await agreedContractOffer(tx, { id: leadId, salesStage });
        return { ...data, offer };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
  }

  private async requireDirector(tx: Prisma.TransactionClient, actorId: number) {
    const director = await tx.user.findFirst({
      where: {
        id: actorId,
        deletedAt: null,
        role: { code: SALES_DIRECTOR_ROLE, deletedAt: null, permissions: { some: { code: LEAD_PERMISSION.ASSIGN_CONTRACT_PREPARER, deletedAt: null } } },
      },
      select: { id: true },
    });
    if (!director) throw new ForbiddenException("Contract preparer assignment permission required");
  }
}
