import { salesCommercialActor } from "src/modules/lead/domain/sales-commercial-access";
import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from "@nestjs/common";
import { Prisma } from "generated/prisma/client";
import { PrismaService } from "src/database/prisma.service";
import { leadTransaction } from "src/modules/lead/domain/lead-transaction";
import { liveContractStudent } from "../domain/contract-access";
import { ConfirmInstallmentDto } from "../api/dto/manual-contract.dto";
import { manualContractRead } from "../domain/manual-contract-confirmation";
import { pastPaymentDate } from "../domain/manual-contract";
import { USER_JOURNEY_EVENT } from "src/modules/user-journey/user-journey.constants";

@Injectable()
export class ManualContractService {
  constructor(private readonly prisma: PrismaService) {}

  obsoleteConfirmation(): never {
    throw new ForbiddenException("Use the separate authorized signature and payment operations");
  }

  async confirmInstallment(id: string, number: number, actorId: number, dto: ConfirmInstallmentDto) {
    const paidAt = pastPaymentDate(dto.paidAt, "paidAt");
    const contract = await leadTransaction(this.prisma, async tx => {
      await salesCommercialActor(tx, actorId, "CONFIRM_PAYMENT");
      const contract = await tx.contract.findFirst({ where: { id, student: liveContractStudent }, ...manualContractRead });
      if (!contract) throw new NotFoundException("Contract not found");
      if (await tx.lead.findUnique({ where: { contractId: id }, select: { id: true } })) {
        throw new ConflictException("Confirm Sales receipts on the deal");
      }
      if (!contract.manualConfirmedAt) throw new ConflictException("Confirm the contract and first payment first");
      const installment = contract.installments.find(item => item.number === number);
      if (!installment) throw new BadRequestException("Unknown installment number");
      if (!installment.amount.equals(new Prisma.Decimal(dto.amount))) throw new BadRequestException("Amount must equal the scheduled installment");
      if (installment.paidAt) {
        if (installment.paidAt.getTime() !== paidAt.getTime()) throw new ConflictException("Payment already confirmed with another date");
        return contract;
      }
      const previous = contract.installments.filter(item => item.number < number);
      if (previous.some(item => !item.paidAt || item.paidAt > paidAt)) throw new BadRequestException("Confirm installments in chronological order");
      await tx.contractInstallment.update({ where: { id: installment.id }, data: { paidAt, confirmedAt: new Date(), confirmedByUserId: actorId } });
      await tx.userJourneyEvent.create({
        data: {
          userId: contract.studentId,
          eventType: USER_JOURNEY_EVENT.CONTRACT_INSTALLMENT_PAID,
          occurredAt: paidAt,
          eventData: { contractId: id, installmentNumber: number, amount: installment.amount.toString(), currency: contract.currency, actorUserId: actorId, manual: true },
        },
      });
      await tx.auditLog.create({
        data: {
          userId: actorId,
          action: "CONTRACT_INSTALLMENT_PAID",
          entityType: "User",
          entityId: contract.studentId,
          details: { contractId: id, number, paidAt: dto.paidAt, amount: dto.amount },
        },
      });
      const fullyPaid = contract.installments.every(item => item.id === installment.id || item.paidAt);
      return tx.contract.update({ where: { id }, data: fullyPaid ? { status: "PAID", paidAt } : {}, ...manualContractRead });
    });
    return contract;
  }
}
