import { financialControl, planOrder } from "../domain/sales-payment-control";
import { BadRequestException, ConflictException, Injectable, NotFoundException } from "@nestjs/common";
import { Prisma } from "generated/prisma/client";
import { PrismaService } from "src/database/prisma.service";
import { installmentSchedule, pastPaymentDate } from "src/modules/contract/domain/manual-contract";
import type { RegisterSalesPaymentDto } from "../api/dto/sales/sales-contract-authorization.dto";
import { leadTransaction } from "../domain/lead-transaction";
import { salesCommercialLead } from "../domain/sales-commercial-access";
import { agreedContractOffer } from "../domain/sales-contract-preparation";
import { confirmedDealPayments, recordSalesPaymentJourney } from "../domain/sales-payment-receipts";
import { recordSalesStageChange } from "../domain/sales-stage-transition";
import { LeadRealtimeGateway } from "../realtime/lead-realtime.gateway";

@Injectable()
export class SalesPaymentService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly realtime: LeadRealtimeGateway,
  ) {}

  list(actorId: number, leadId: number) {
    return leadTransaction(this.prisma, async tx => {
      const lead = await salesCommercialLead(tx, actorId, leadId, "READ_PAYMENT");
      const [receipts, installments] = await Promise.all([
        tx.leadPaymentReceipt.findMany({ where: { leadId }, orderBy: [{ paidAt: "asc" }, { id: "asc" }] }),
        lead.contractId ? tx.contractInstallment.findMany({ where: { contractId: lead.contractId }, orderBy: planOrder }) : [],
      ]);
      const { financial, issue } = await financialControl(tx, lead, installments, new Date());
      return { leadId, receipts, installments, financial, reviewRequired: issue };
    });
  }

  register(actorId: number, leadId: number, input: RegisterSalesPaymentDto) {
    const reference = input.reference?.trim();
    if (!reference || reference.length > 255 || !Number.isFinite(input.amount)) throw new BadRequestException("Provide a valid payment amount and reference");
    const amount = new Prisma.Decimal(input.amount);
    if (!amount.gt(0) || amount.decimalPlaces() > 2 || amount.gt("9999999999.99")) throw new BadRequestException("Invalid payment amount");
    const paidAt = pastPaymentDate(input.paidAt, "paidAt");

    return leadTransaction(this.prisma, async tx => {
      const lead = await salesCommercialLead(tx, actorId, leadId, "REGISTER_PAYMENT");
      const previous = await tx.leadPaymentReceipt.findUnique({ where: { reference } });
      if (previous) {
        if (previous.leadId !== leadId || previous.currency !== input.currency || !previous.amount.equals(amount) || previous.paidAt.getTime() !== paidAt.getTime()) {
          throw new ConflictException("Payment reference already belongs to another receipt");
        }
        return previous;
      }

      const currency = await this.paymentCurrency(tx, lead);
      if (currency !== input.currency) throw new ConflictException("The payment currency must match the deal");
      if (lead.contract) {
        const historical = await tx.contractInstallment.findFirst({
          where: { contractId: lead.contract.id, amount, paidAt, confirmedAt: { not: null } },
          select: { id: true },
        });
        if (historical) throw new ConflictException("A historical receipt with this amount and date already exists");
        if (lead.contract.status === "PAID") {
          const [receipts, installment] = await Promise.all([
            tx.leadPaymentReceipt.findFirst({ where: { leadId, confirmedAt: { not: null } }, select: { id: true } }),
            tx.contractInstallment.findFirst({ where: { contractId: lead.contract.id, paidAt: { not: null } }, select: { id: true } }),
          ]);
          if (!receipts && !installment) throw new ConflictException("Reconcile the historical paid contract before adding a receipt");
        }
      }
      return tx.leadPaymentReceipt.create({ data: { leadId, reference, amount, currency, paidAt, registeredById: actorId } });
    });
  }

  async confirm(actorId: number, leadId: number, receiptId: string) {
    const { receipt, lead, changed } = await leadTransaction(this.prisma, async tx => {
      const lead = await salesCommercialLead(tx, actorId, leadId, "CONFIRM_PAYMENT");
      const previous = await tx.leadPaymentReceipt.findFirst({ where: { id: receiptId, leadId } });
      if (!previous) throw new NotFoundException("Payment receipt not found");
      if (previous.confirmedAt) return { receipt: previous, lead, changed: false };
      if ((await this.paymentCurrency(tx, lead)) !== previous.currency) throw new ConflictException("The payment currency must match the deal");
      const now = new Date();
      const receipt = await tx.leadPaymentReceipt.update({ where: { id: receiptId }, data: { confirmedAt: now, confirmedById: actorId } });

      if (lead.salesStage === "POTENTIAL_CLIENT" || (lead.status === "CONTRACT_PENDING" && lead.salesStage !== "PREPAYMENT_RECEIVED")) {
        await recordSalesStageChange(tx, lead, actorId, "PREPAYMENT_RECEIVED", "PREPAYMENT_CONFIRMED", {
          receiptId,
          amount: receipt.amount.toString(),
          currency: receipt.currency,
          paidAt: receipt.paidAt.toISOString(),
          receiptRecordedByUserId: receipt.registeredById,
        });
        lead.salesStage = "PREPAYMENT_RECEIVED";
      }
      // Also serialize different receipts for the same deal, including when the
      // canonical agreement or the code that assembles its totals is running.
      await tx.lead.update({ where: { id: leadId }, data: { salesStage: lead.salesStage } });

      const contract = lead.contract;
      if (contract) {
        const verified = await confirmedDealPayments(tx, leadId, contract.currency, now, contract.id);
        if (
          verified.firstReceiptAt &&
          contract.installmentCount &&
          !(await tx.contractInstallment.findFirst({ where: { contractId: contract.id }, select: { id: true } })) &&
          lead.contractDraft?.reviewFileId &&
          (await tx.leadContractSignature.findUnique({ where: { fileId_party: { fileId: lead.contractDraft.reviewFileId, party: "COMPANY" } }, select: { fileId: true } }))
        ) {
          await tx.contractInstallment.createMany({
            data: installmentSchedule(contract.price, contract.installmentCount, verified.firstReceiptAt).map(item => ({ ...item, contractId: contract.id })),
            skipDuplicates: true,
          });
        }
        if (contract.status === "SIGNED" && contract.studentSignedAt && contract.expertSignedAt && verified.amount.gte(contract.price)) {
          await tx.contract.update({ where: { id: contract.id }, data: { status: "PAID", paidAt: contract.paidAt ?? verified.paidAt } });
        }
        await recordSalesPaymentJourney(tx, contract, receipt);
      }
      return { receipt, lead, changed: true };
    });
    if (changed) {
      if (lead.assignedSalesManagerId) this.realtime.emitLeadUpdated(lead.assignedSalesManagerId, { id: leadId });
      if (lead.assignedExpertUserId) this.realtime.emitExpertLeadUpdated(lead.assignedExpertUserId, leadId);
    }
    return receipt;
  }

  private async paymentCurrency(tx: Prisma.TransactionClient, lead: Awaited<ReturnType<typeof salesCommercialLead>>) {
    if (lead.salesStage === "CLOSED_LOST" || lead.status === "REJECTED") throw new ConflictException("Deal does not accept receipts");
    if (lead.contract) return lead.contract.currency;
    return (await agreedContractOffer(tx, lead)).currency;
  }
}
