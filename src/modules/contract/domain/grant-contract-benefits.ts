import type { Contract, Prisma } from "generated/prisma/client";
import { TIER_SLOTS } from "src/modules/studentportrait/domain/contract-benefits";

/** The caller must establish that the contract has never granted benefits. */
export async function grantContractBenefits(tx: Prisma.TransactionClient, contract: Pick<Contract, "studentId" | "subscriptionTier">, expertId?: number) {
  const { studentId, subscriptionTier } = contract;
  await tx.studentPortrait.upsert({
    where: { userId: studentId },
    create: { userId: studentId, subscription: subscriptionTier, consultantProfileId: expertId },
    update: { subscription: subscriptionTier, ...(expertId ? { consultantProfileId: expertId } : {}) },
  });
  const totalSlots = TIER_SLOTS[subscriptionTier];
  if (totalSlots && expertId) {
    await tx.studentPackage.upsert({
      where: { studentId_expertId: { studentId, expertId } },
      create: { studentId, expertId, totalSlots },
      update: { totalSlots: { increment: totalSlots } },
    });
  }
}
