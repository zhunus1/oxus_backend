import { BadRequestException, ConflictException, Injectable, NotFoundException } from "@nestjs/common";
import { Prisma, type LeadContractPriceChange } from "generated/prisma/client";
import { PrismaService } from "src/database/prisma.service";
import { contractPriceDecimal, type RequestContractPriceChangeDto } from "../api/dto/sales/contract-price-change.dto";
import { leadTransaction } from "../domain/lead-transaction";
import { salesCommercialLead } from "../domain/sales-commercial-access";
import { findRecordedContractOffer } from "../domain/sales-contract-preparation";
import { LeadRealtimeGateway } from "../realtime/lead-realtime.gateway";

type CommercialLead = Awaited<ReturnType<typeof salesCommercialLead>>;

@Injectable()
export class SalesContractPriceChangeService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly realtime: LeadRealtimeGateway,
  ) {}

  list(actorId: number, leadId: number) {
    return leadTransaction(this.prisma, async tx => {
      await salesCommercialLead(tx, actorId, leadId, "READ_PRICE_CHANGES");
      const changes = await tx.leadContractPriceChange.findMany({ where: { leadId }, orderBy: [{ requestedAt: "desc" }, { id: "desc" }] });
      return { leadId, changes };
    });
  }

  request(actorId: number, leadId: number, input: RequestContractPriceChangeDto) {
    const reason = input.reason?.trim();
    if (!reason || reason.length > 2000 || typeof input.newPrice !== "string" || !contractPriceDecimal.test(input.newPrice)) {
      throw new BadRequestException("Provide a reason and an exact decimal price");
    }
    const price = new Prisma.Decimal(input.newPrice);
    if (!price.gt(0)) throw new BadRequestException("The new price must be positive");

    return leadTransaction(this.prisma, async tx => {
      const lead = await salesCommercialLead(tx, actorId, leadId, "REQUEST_PRICE_CHANGE");
      const previous = await tx.leadContractPriceChange.findUnique({ where: { id: input.requestId } });
      if (previous) {
        if (previous.leadId !== leadId || previous.reason !== reason || previous.currency !== input.currency || !previous.newPrice.equals(price)) {
          throw new ConflictException("This request ID already has different details");
        }
        return previous;
      }
      const offer = await this.currentUnsignedOffer(tx, lead);
      if (input.currency !== offer.currency || input.currency !== "KZT") throw new ConflictException("Keep the currency of the unsigned Sales agreement");
      if (price.equals(offer.amount)) throw new ConflictException("The new price equals the currently agreed price");
      return tx.leadContractPriceChange.create({
        data: {
          id: input.requestId,
          leadId,
          offerActivityId: offer.offerActivityId,
          priorRevision: offer.priceRevision,
          previousPrice: offer.amount,
          newPrice: price,
          currency: offer.currency,
          reason,
          requestedById: actorId,
        },
      });
    });
  }

  approve(actorId: number, leadId: number, id: string, party: "COMPANY" | "SALES") {
    return leadTransaction(this.prisma, async tx => {
      const lead = await salesCommercialLead(tx, actorId, leadId, party === "COMPANY" ? "APPROVE_COMPANY_PRICE_CHANGE" : "APPROVE_PRICE_CHANGE");
      const change = await this.findChange(tx, leadId, id);
      if (party === "COMPANY" ? change.companyApprovedAt : change.approvedAt) return change;
      await this.assertCurrent(tx, lead, change);
      if (party === "SALES" && !change.companyApprovedAt) throw new ConflictException("Company director approval is required");
      const now = new Date();
      return tx.leadContractPriceChange.update({
        where: { id },
        data: party === "COMPANY" ? { companyApprovedAt: now, companyApprovedById: actorId } : { approvedAt: now, approvedById: actorId },
      });
    });
  }

  async acceptByFamily(actorId: number, leadId: number, id: string, agreement: string) {
    const familyAgreement = agreement?.trim();
    if (!familyAgreement || familyAgreement.length > 2000) throw new BadRequestException("Record the family's agreement to the new price");
    const { lead, change, applied } = await leadTransaction(this.prisma, async tx => {
      const lead = await salesCommercialLead(tx, actorId, leadId, "REQUEST_PRICE_CHANGE");
      const change = await this.findChange(tx, leadId, id);
      if (change.appliedAt) {
        if (change.familyAgreement !== familyAgreement) throw new ConflictException("Family agreement has already been recorded");
        return { lead, change, applied: false };
      }
      if (!change.approvedAt) throw new ConflictException("Sales director approval is required");
      await this.assertCurrent(tx, lead, change);

      const now = new Date();
      // This row is also written by preparing, signing and confirming payment on a deal.
      await tx.lead.update({ where: { id: leadId }, data: { updatedAt: now } });
      const draft = lead.contractDraft;
      if (draft) {
        if (!draft.data || typeof draft.data !== "object" || Array.isArray(draft.data)) throw new ConflictException("The historic draft needs reconciliation");
        const installmentCount = typeof draft.data.installmentCount === "number" ? draft.data.installmentCount : 1;
        if (change.newPrice.times(100).lt(installmentCount)) throw new ConflictException("The new price cannot be divided into the contract's installment plan");
        await tx.leadContractDraft.update({
          where: { leadId },
          data: {
            data: { ...draft.data, price: change.newPrice.toNumber() },
            revision: { increment: 1 },
            reviewFileId: null,
            reviewRequired: true,
          },
        });
      }
      const applied = await tx.leadContractPriceChange.update({
        where: { id },
        data: { appliedAt: now, appliedById: actorId, appliedRevision: change.priorRevision + 1, familyAgreement },
      });
      await tx.leadActivity.create({
        data: {
          leadId,
          actorUserId: actorId,
          type: "CONTRACT_PRICE_CHANGED",
          metadata: {
            priceChangeId: id,
            previousPrice: change.previousPrice.toString(),
            newPrice: change.newPrice.toString(),
            currency: change.currency,
            previousDraftRevision: draft?.revision ?? null,
            previousFileId: draft?.reviewFileId ?? null,
          },
        },
      });
      return { lead, change: applied, applied: true };
    });
    if (applied) {
      if (lead.assignedSalesManagerId) this.realtime.emitLeadUpdated(lead.assignedSalesManagerId, { id: leadId });
      if (lead.assignedExpertUserId) this.realtime.emitExpertLeadUpdated(lead.assignedExpertUserId, leadId);
    }
    return change;
  }

  private async findChange(tx: Prisma.TransactionClient, leadId: number, id: string) {
    const change = await tx.leadContractPriceChange.findFirst({ where: { id, leadId } });
    if (!change) throw new NotFoundException("Price change not found");
    return change;
  }

  private async currentUnsignedOffer(tx: Prisma.TransactionClient, lead: CommercialLead) {
    const contract = lead.contract;
    if (lead.contractDraft?.signedAt || contract?.studentSignedAt || contract?.expertSignedAt || contract?.status === "SIGNED" || contract?.status === "PAID") {
      throw new ConflictException({
        code: "SIGNED_CONTRACT_PRICE_CHANGE_UNDEFINED",
        message: "A signed contract cannot be changed until the approved amendment process is defined",
      });
    }
    if (
      contract ||
      !["RECALL", "CONTRACT_PENDING"].includes(lead.status) ||
      !["CONSULTATION_COMPLETED", "POTENTIAL_CLIENT", "PREPAYMENT_RECEIVED"].includes(lead.salesStage ?? "")
    ) {
      throw new ConflictException("Deal must have an unsigned Sales agreement");
    }
    const offer = await findRecordedContractOffer(tx, lead.id);
    if (!offer) throw new ConflictException("Record the family's agreed offer before requesting a price change");
    return offer;
  }

  private async assertCurrent(tx: Prisma.TransactionClient, lead: CommercialLead, change: LeadContractPriceChange) {
    const offer = await this.currentUnsignedOffer(tx, lead);
    if (
      offer.offerActivityId !== change.offerActivityId ||
      offer.priceRevision !== change.priorRevision ||
      !change.previousPrice.equals(offer.amount) ||
      offer.currency !== change.currency
    ) {
      throw new ConflictException("The agreed terms changed. Create a request against the current price");
    }
  }
}
