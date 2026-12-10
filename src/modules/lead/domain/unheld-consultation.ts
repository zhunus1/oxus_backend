import { ConflictException } from "@nestjs/common";
import type { LeadExpertCall, Prisma } from "generated/prisma/client";
import type { UnheldConsultationOutcome } from "../api/dto/sales/deal-actions.dto";
import { cancelConsultationWork } from "./consultation-tasks";

export function noShowDeadline(startTime: Date) {
  return new Date(+startTime + 10 * 60_000);
}

export function assertUnheldConsultation(call: Pick<LeadExpertCall, "status" | "startTime">, outcome: UnheldConsultationOutcome, now: Date) {
  if (call.status !== "REQUESTED" && call.status !== "CONFIRMED") throw new ConflictException("The consultation already has an outcome");
  if (outcome === "NO_SHOW" && (call.status !== "CONFIRMED" || call.startTime > now)) {
    throw new ConflictException("Confirm the consultation and wait for its scheduled start before recording a no-show");
  }
}

export async function closeUnheldConsultation(
  tx: Prisma.TransactionClient,
  call: Pick<LeadExpertCall, "id" | "leadId" | "meetingId">,
  outcome: UnheldConsultationOutcome,
  reason: string | null,
  now: Date,
  questionnaire?: Prisma.LeadExpertCallUpdateInput["questionnaire"],
) {
  const updated = await tx.leadExpertCall.update({
    where: { id: call.id },
    data: { status: outcome === "CANCELLED" ? "CANCELLED" : "COMPLETED", outcome, completedAt: now, responseComment: reason, questionnaire },
  });
  if (call.meetingId) await tx.meeting.update({ where: { id: call.meetingId }, data: { status: "CANCELLED" } });
  await cancelConsultationWork(tx, call.leadId, [call.id], now);
  return updated;
}
