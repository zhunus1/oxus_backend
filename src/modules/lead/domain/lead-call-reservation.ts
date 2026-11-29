import type { Prisma } from "generated/prisma/client";

/** Legacy calls occupy their saved interval. A held v2 call keeps its remaining brief reservation. */
export function overlappingLeadCalls(start: Date, end: Date): Prisma.LeadExpertCallWhereInput {
  return {
    startTime: { lt: end },
    OR: [
      { status: { in: ["REQUESTED", "CONFIRMED"] }, endTime: { gt: start } },
      { status: { in: ["REQUESTED", "CONFIRMED"] }, reservedUntil: { gt: start } },
      { status: "COMPLETED", outcome: "FOLLOW_UP", reservedUntil: { gt: start } },
    ],
  };
}
