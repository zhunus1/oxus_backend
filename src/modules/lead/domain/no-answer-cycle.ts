import { ConflictException } from "@nestjs/common";
import type { Lead, LeadContactOutcome, Prisma } from "generated/prisma/client";
import { getLocalDateParts, localDateKey } from "src/common/helpers/timezone";

const beforeConsultation = new Set(["ASSIGNED", "SCHOOL_BASE", "NO_ANSWER", "IN_PROGRESS"]);
const terminatingOutcomes: LeadContactOutcome[] = ["CONTACTED", "CALL_BACK_REQUESTED", "REFUSED"];
const order = [{ occurredAt: "desc" }, { id: "desc" }] satisfies Prisma.LeadContactAttemptOrderByWithRelationInput[];

export async function canUseNoAnswerCycle(tx: Prisma.TransactionClient, lead: Pick<Lead, "id" | "status" | "salesStage" | "contractId" | "activePauseId">) {
  if (lead.activePauseId || !lead.salesStage || !beforeConsultation.has(lead.salesStage) || lead.contractId || !["NEW", "RECALL"].includes(lead.status)) return false;
  return !(await tx.leadExpertCall.findFirst({
    where: { leadId: lead.id, OR: [{ status: { in: ["REQUESTED", "CONFIRMED"] } }, { status: "COMPLETED", outcome: { in: ["FOLLOW_UP", "CONTRACT"] } }] },
    select: { id: true },
  }));
}

/** Counts a set of calls whose local days and local clock times are both distinct. */
function distinctCalls(days: Map<string, Set<number>>) {
  const matchedTimes = new Map<number, string>();
  function assign(day: string, visited: Set<number>): boolean {
    for (const time of days.get(day)!) {
      if (visited.has(time)) continue;
      visited.add(time);
      const prior = matchedTimes.get(time);
      if (prior && !assign(prior, visited)) continue;
      matchedTimes.set(time, day);
      return true;
    }
    return false;
  }
  for (const day of days.keys()) {
    assign(day, new Set());
    if (matchedTimes.size === 3) break;
  }
  return matchedTimes.size;
}

export async function noAnswerCycle(tx: Prisma.TransactionClient, leadId: number) {
  const lastContact = await tx.leadContactAttempt.findFirst({
    where: { leadId, outcome: { in: terminatingOutcomes } },
    orderBy: order,
    select: { id: true, occurredAt: true },
  });
  const evidence = await tx.leadContactAttempt.findMany({
    where: {
      leadId,
      outcome: { in: ["NO_ANSWER", "MESSAGE_SENT", "MESSAGE_CHANNEL_UNAVAILABLE"] },
      ...(lastContact ? { OR: [{ occurredAt: { gt: lastContact.occurredAt } }, { occurredAt: lastContact.occurredAt, id: { gt: lastContact.id } }] } : {}),
    },
    orderBy: order,
    select: { id: true, channel: true, outcome: true, occurredAt: true },
  });
  const calls = evidence.filter(attempt => attempt.channel === "PHONE" && attempt.outcome === "NO_ANSWER");
  const days = new Map<string, Set<number>>();
  for (const call of calls) {
    const local = getLocalDateParts(call.occurredAt, "Asia/Almaty");
    const day = localDateKey(local);
    if (!days.has(day)) days.set(day, new Set());
    days.get(day)!.add(local.minuteOfDay);
  }
  const qualifyingCalls = distinctCalls(days);
  const oldestCall = calls.at(-1);
  const messaging = evidence.find(attempt => attempt.outcome !== "NO_ANSWER" && oldestCall && attempt.occurredAt >= oldestCall.occurredAt);
  return {
    callCount: calls.length,
    distinctDays: days.size,
    qualifyingCalls,
    messaging: messaging?.outcome ?? null,
    readyToClose: qualifyingCalls >= 3 && !!messaging,
  };
}

export function isNoAnswerClosure(reason: string, code?: string) {
  return code === "NO_ANSWER" || /^(?:недозвон|не дозвон|не удалось связаться|нет ответа|no[ _-]?answer)/iu.test(reason.trim());
}

export async function assertNoAnswerClosure(tx: Prisma.TransactionClient, lead: Lead) {
  if (!(await canUseNoAnswerCycle(tx, lead)) || !(await noAnswerCycle(tx, lead.id)).readyToClose) {
    throw new ConflictException({ code: "NO_ANSWER_CYCLE_INCOMPLETE", message: "Review three calls on different days and times and record the messaging outcome before closing" });
  }
}
