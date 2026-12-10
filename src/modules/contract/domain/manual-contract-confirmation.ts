import { ForbiddenException, NotFoundException } from "@nestjs/common";
import type { Prisma } from "generated/prisma/client";
import { assertContractAccess } from "./contract-access";
import { contractInternalOmit } from "./contract-read";

export const manualContractRead = {
  include: { installments: { orderBy: { number: "asc" } } },
  omit: contractInternalOmit,
} as const;

export async function ownedContract(tx: Prisma.TransactionClient, id: string, actorId: number, isAdmin = false) {
  // isAdmin is retained for internal call compatibility; authority always comes from the database.
  const actor = await assertContractAccess(tx, id, actorId, "manage");
  if (isAdmin && !actor.isAdmin) throw new ForbiddenException("Administrator access required");
  const contract = await tx.contract.findUnique({ where: { id }, ...manualContractRead });
  if (!contract) throw new NotFoundException("Contract not found");
  const lead = await tx.lead.findUnique({ where: { contractId: id } });
  const portrait = await tx.studentPortrait.findUnique({ where: { userId: contract.studentId }, include: { assignedExpert: { select: { userId: true } } } });
  const ownerId = portrait?.assignedExpert?.userId ?? (lead?.status === "CONTRACT_PENDING" ? lead.assignedExpertUserId : null);
  return { contract, lead, portrait, expertUserId: ownerId ?? (actor.isAdmin ? null : actorId) };
}
