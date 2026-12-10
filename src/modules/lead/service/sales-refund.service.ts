import { BadRequestException, ConflictException, Injectable, NotFoundException } from "@nestjs/common";
import { Prisma, type LeadPaymentRefund } from "generated/prisma/client";
import { PrismaService } from "src/database/prisma.service";
import { pastPaymentDate } from "src/modules/contract/domain/manual-contract";
import { refundDecimal, type RegisterSalesRefundDto } from "../api/dto/sales/register-sales-refund.dto";
import { leadTransaction } from "../domain/lead-transaction";
import { salesCommercialLead } from "../domain/sales-commercial-access";
import { confirmedLeadRefund } from "../domain/sales-payment-receipts";
import { LeadRealtimeGateway } from "../realtime/lead-realtime.gateway";

type RefundSource = Pick<LeadPaymentRefund, "receiptId" | "installmentId">;
type CommercialLead = Awaited<ReturnType<typeof salesCommercialLead>>;

@Injectable()
export class SalesRefundService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly realtime: LeadRealtimeGateway,
  ) {}

  list(actorId: number, leadId: number) {
    return leadTransaction(this.prisma, async tx => {
      await salesCommercialLead(tx, actorId, leadId, "READ_REFUND");
      const refunds = await tx.leadPaymentRefund.findMany({ where: { leadId }, orderBy: [{ refundedAt: "asc" }, { id: "asc" }] });
      return { leadId, refunds };
    });
  }

  register(actorId: number, leadId: number, input: RegisterSalesRefundDto) {
    const { currency, paymentId } = input;
    const reference = input.reference?.trim();
    const reason = input.reason?.trim();
    const evidenceReference = input.evidenceReference?.trim();
    if (!reference || reference.length > 255 || !evidenceReference || evidenceReference.length > 255 || !reason || reason.length > 2000) {
      throw new BadRequestException("Provide the operation reference, evidence and reason for the refund");
    }
    if (typeof input.amount !== "string" || !refundDecimal.test(input.amount)) throw new BadRequestException("Send the exact refund amount as a decimal string");
    const amount = new Prisma.Decimal(input.amount);
    if (!amount.gt(0)) throw new BadRequestException("The refund amount must be positive");
    const refundedAt = pastPaymentDate(input.refundedAt, "refundedAt");

    return leadTransaction(this.prisma, async tx => {
      const lead = await salesCommercialLead(tx, actorId, leadId, "REGISTER_REFUND");
      const previous = await tx.leadPaymentRefund.findUnique({ where: { reference } });
      if (previous) {
        if (
          previous.leadId !== leadId ||
          (previous.receiptId ?? previous.installmentId) !== paymentId ||
          !previous.amount.equals(amount) ||
          previous.currency !== currency ||
          previous.refundedAt.getTime() !== refundedAt.getTime() ||
          previous.reason !== reason ||
          previous.evidenceReference !== evidenceReference
        ) {
          throw new ConflictException("This refund reference already has different details");
        }
        return previous;
      }
      const now = new Date();
      const source = await this.findSource(tx, lead, paymentId, now);
      await this.assertAvailable(tx, { amount, currency, refundedAt }, source, now);
      return tx.leadPaymentRefund.create({
        data: { leadId, ...source.key, amount, currency, reference, reason, evidenceReference, refundedAt, registeredById: actorId },
      });
    });
  }

  approveCompany(actorId: number, leadId: number, refundId: string) {
    return leadTransaction(this.prisma, async tx => {
      const lead = await salesCommercialLead(tx, actorId, leadId, "APPROVE_COMPANY_REFUND");
      const refund = await this.findRefund(tx, leadId, refundId);
      if (refund.companyApprovedAt) return refund;
      const now = new Date();
      const source = await this.findSource(tx, lead, refund.receiptId ?? refund.installmentId!, now);
      await this.assertAvailable(tx, refund, source, now);
      return tx.leadPaymentRefund.update({ where: { id: refund.id }, data: { companyApprovedAt: now, companyApprovedById: actorId } });
    });
  }

  async confirm(actorId: number, leadId: number, refundId: string) {
    const result = await leadTransaction(this.prisma, async tx => {
      const lead = await salesCommercialLead(tx, actorId, leadId, "CONFIRM_REFUND");
      const refund = await this.findRefund(tx, leadId, refundId);
      if (refund.confirmedAt) return { lead, refund, changed: false };
      if (!refund.companyApprovedAt) throw new ConflictException("Company director approval is required");
      const now = new Date();
      const source = await this.findSource(tx, lead, refund.receiptId ?? refund.installmentId!, now);
      await this.assertAvailable(tx, refund, source, now);
      // Serialize balance changes with receipt confirmation and support acceptance on the same deal.
      await tx.lead.update({ where: { id: leadId }, data: { updatedAt: now } });
      const confirmed = await tx.leadPaymentRefund.update({ where: { id: refund.id }, data: { confirmedAt: now, confirmedById: actorId } });
      await tx.leadActivity.create({
        data: {
          leadId,
          actorUserId: actorId,
          type: "PAYMENT_REFUND_CONFIRMED",
          metadata: {
            refundId,
            paymentId: refund.receiptId ?? refund.installmentId,
            amount: refund.amount.toString(),
            currency: refund.currency,
            refundedAt: refund.refundedAt.toISOString(),
          },
        },
      });
      return { lead, refund: confirmed, changed: true };
    });
    if (result.changed) {
      if (result.lead.assignedSalesManagerId) this.realtime.emitLeadUpdated(result.lead.assignedSalesManagerId, { id: leadId });
      if (result.lead.assignedExpertUserId) this.realtime.emitExpertLeadUpdated(result.lead.assignedExpertUserId, leadId);
    }
    return result.refund;
  }

  private async findRefund(tx: Prisma.TransactionClient, leadId: number, id: string) {
    const refund = await tx.leadPaymentRefund.findFirst({ where: { id, leadId } });
    if (!refund) throw new NotFoundException("Refund not found");
    return refund;
  }

  private async findSource(tx: Prisma.TransactionClient, lead: CommercialLead, paymentId: string, now: Date) {
    const receipt = await tx.leadPaymentReceipt.findFirst({
      where: { id: paymentId, leadId: lead.id },
      select: { id: true, amount: true, currency: true, paidAt: true, confirmedAt: true, confirmedById: true },
    });
    if (receipt) {
      if (!receipt.confirmedAt || !receipt.confirmedById || receipt.confirmedAt > now || receipt.paidAt > now) {
        throw new ConflictException("The original payment must be confirmed");
      }
      return { key: { receiptId: receipt.id, installmentId: null }, ...receipt };
    }
    const contract = lead.contract;
    const installment = contract && (await tx.contractInstallment.findFirst({ where: { id: paymentId, contractId: contract.id } }));
    if (!installment || !contract) throw new NotFoundException("Original payment not found");
    if (
      !installment.confirmedAt ||
      !installment.confirmedByUserId ||
      !installment.paidAt ||
      !installment.amount.gt(0) ||
      installment.confirmedAt > now ||
      installment.paidAt > now
    ) {
      throw new ConflictException("The original payment must be confirmed");
    }
    return { key: { receiptId: null, installmentId: installment.id }, amount: installment.amount, currency: contract.currency, paidAt: installment.paidAt };
  }

  private async assertAvailable(
    tx: Prisma.TransactionClient,
    refund: Pick<LeadPaymentRefund, "currency" | "amount" | "refundedAt">,
    source: { key: RefundSource; amount: Prisma.Decimal; currency: string; paidAt: Date },
    now: Date,
  ) {
    if (refund.currency !== source.currency) throw new ConflictException("Refund currency must match the original payment");
    if (refund.refundedAt < source.paidAt) throw new ConflictException("A refund cannot precede the original payment");
    const total = await tx.leadPaymentRefund.aggregate({ where: { ...source.key, ...confirmedLeadRefund(now) }, _sum: { amount: true } });
    if (refund.amount.gt(source.amount.minus(total._sum.amount ?? 0))) throw new ConflictException("Refund exceeds the remaining amount of the original payment");
  }
}
