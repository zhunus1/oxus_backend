import { ForbiddenException, NotFoundException } from "@nestjs/common";
import type { Prisma } from "generated/prisma/client";
import { ACCOUNTANT_ROLE, COMPANY_DIRECTOR_ROLE, LEAD_PERMISSION, SALES_DIRECTOR_ROLE, SALES_MANAGER_ROLE } from "./lead.constants";

const manager = { code: SALES_MANAGER_ROLE, permission: LEAD_PERMISSION.MANAGE_OWN };
const director = { code: SALES_DIRECTOR_ROLE, permission: LEAD_PERMISSION.CONFIRM_PREPAYMENT };
const accountant = { code: ACCOUNTANT_ROLE, permission: LEAD_PERMISSION.REGISTER_PAYMENT };
const priceApprover = { code: SALES_DIRECTOR_ROLE, permission: LEAD_PERMISSION.APPROVE_PRICE_CHANGE };
const companyPriceApprover = { code: COMPANY_DIRECTOR_ROLE, permission: LEAD_PERMISSION.APPROVE_COMPANY_PRICE_CHANGE };

const roles = {
  COMPANY: [{ code: COMPANY_DIRECTOR_ROLE, permission: LEAD_PERMISSION.SIGN_COMPANY_CONTRACT }],
  CLIENT: [manager],
  REGISTER_PAYMENT: [manager, accountant],
  READ_PAYMENT: [manager, accountant, director],
  CONFIRM_PAYMENT: [director],
  REGISTER_REFUND: [{ code: ACCOUNTANT_ROLE, permission: LEAD_PERMISSION.REGISTER_REFUND }],
  APPROVE_COMPANY_REFUND: [{ code: COMPANY_DIRECTOR_ROLE, permission: LEAD_PERMISSION.APPROVE_COMPANY_REFUND }],
  CONFIRM_REFUND: [{ code: SALES_DIRECTOR_ROLE, permission: LEAD_PERMISSION.CONFIRM_REFUND }],
  READ_REFUND: [manager, accountant, director, { code: COMPANY_DIRECTOR_ROLE, permission: LEAD_PERMISSION.APPROVE_COMPANY_REFUND }],
  REQUEST_PRICE_CHANGE: [manager],
  APPROVE_COMPANY_PRICE_CHANGE: [companyPriceApprover],
  APPROVE_PRICE_CHANGE: [priceApprover],
  READ_PRICE_CHANGES: [manager, priceApprover, companyPriceApprover],
};

type CommercialOperation = keyof typeof roles;

export async function salesCommercialActor(tx: Prisma.TransactionClient, actorId: number, operation: CommercialOperation) {
  const actor = await tx.user.findFirst({
    where: {
      id: actorId,
      deletedAt: null,
      role: {
        deletedAt: null,
        OR: roles[operation].map(({ code, permission }) => ({ code, permissions: { some: { code: permission, deletedAt: null } } })),
      },
    },
    select: { role: { select: { code: true } } },
  });
  if (!actor) throw new ForbiddenException("Sales commercial permission required");
  return actor.role.code;
}

export async function salesCommercialLead(tx: Prisma.TransactionClient, actorId: number, leadId: number, operation: CommercialOperation) {
  const role = await salesCommercialActor(tx, actorId, operation);
  const lead = await tx.lead.findFirst({
    where: { id: leadId, deletedAt: null, ...(role === SALES_MANAGER_ROLE && { assignedSalesManagerId: actorId }) },
    include: { contractDraft: true, contract: true },
  });
  if (!lead) throw new NotFoundException("Deal not found");
  return lead;
}
