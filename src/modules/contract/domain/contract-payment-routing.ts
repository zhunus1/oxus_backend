import type { Prisma } from "generated/prisma/client";

export const manualReceiptContract = {
  OR: [{ paymentType: { not: null } }, { manualConfirmedAt: { not: null } }, { lead: { isNot: null } }],
} satisfies Prisma.ContractWhereInput;

export const legacyGatewayContract = { paymentType: null, manualConfirmedAt: null, lead: null } satisfies Prisma.ContractWhereInput;
