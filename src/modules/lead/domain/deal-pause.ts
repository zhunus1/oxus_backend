import { ConflictException } from "@nestjs/common";
import type { Prisma } from "generated/prisma/client";

export const PAUSE_RETURN_PREFIX = "PAUSE_RETURN:";
export const PAUSE_NEXT_PREFIX = "PAUSE_NEXT:";
export const PAUSE_RETURN_NOTIFICATION = "LEAD_PAUSE_RETURN_DUE";

export function assertDealNotPaused(lead: { activePauseId?: string | null }) {
  if (lead.activePauseId) throw new ConflictException({ code: "DEAL_PAUSED", message: "Resume the deal before scheduling ordinary outreach" });
}

export function closePauseWork(tx: Prisma.TransactionClient, leadId: number, pauseId: string, now: Date, completed: boolean) {
  return Promise.all([
    tx.leadTask.updateMany({
      where: { leadId, automationKey: PAUSE_RETURN_PREFIX + pauseId, completedAt: null, cancelledAt: null },
      data: completed ? { completedAt: now } : { cancelledAt: now },
    }),
    tx.notificationLog.updateMany({ where: { deliveryKey: PAUSE_RETURN_PREFIX + pauseId, status: "PENDING" }, data: { status: "CANCELLED" } }),
  ]);
}

export async function endPauseForClosedDeal(tx: Prisma.TransactionClient, lead: { id: number; activePauseId: string | null }, actorId: number, now: Date) {
  if (!lead.activePauseId) return;
  await tx.salesLeadPause.update({ where: { id: lead.activePauseId }, data: { endedAt: now, endedById: actorId } });
  await closePauseWork(tx, lead.id, lead.activePauseId, now, false);
}
