import "reflect-metadata";
import type { LeadExpertCall, Prisma } from "generated/prisma/client";
import { lockExpertBookings } from "src/common/database/expert-booking-lock";
import { PrismaService } from "src/database/prisma.service";
import { consultationWork } from "src/modules/lead/domain/consultation-tasks";
import { expertReservedUntil, SALES_RESERVATION_MS } from "src/modules/lead/domain/lead-booking";
import { leadCallEmail, LEAD_CALL_REMINDER_MS } from "src/modules/lead/domain/lead-call-notifications";
import { overlappingLeadCalls } from "src/modules/lead/domain/lead-call-reservation";
import { LEAD_ACTIVITY } from "src/modules/lead/domain/lead.constants";
import { leadTransaction } from "src/modules/lead/domain/lead-transaction";
import { LEAD_TASK_OVERDUE } from "src/modules/lead/domain/notification-payload";
import { isContactRestricted } from "src/modules/lead/domain/sales-contact-restriction";

const active = { status: { in: ["REQUESTED", "CONFIRMED"] }, lead: { deletedAt: null } } satisfies Prisma.LeadExpertCallWhereInput;

async function findConflicts(tx: Prisma.TransactionClient, call: LeadExpertCall, until: Date, now: Date) {
  // Check the proposed 75 minutes of every eligible neighbour, even before its turn.
  const calls = await tx.leadExpertCall.findMany({
    where: {
      expertUserId: call.expertUserId,
      id: { not: call.id },
      OR: [overlappingLeadCalls(call.startTime, until), { ...active, startTime: { gt: new Date(Math.max(+now, +call.startTime - SALES_RESERVATION_MS)), lt: until } }],
    },
    select: { id: true },
    orderBy: { id: "asc" },
  });
  const consultations = await tx.consultation.findMany({
    where: { consultant: { userId: call.expertUserId }, status: { not: "CANCELLED" }, startTime: { lt: until }, endTime: { gt: call.startTime } },
    select: { id: true },
    orderBy: { id: "asc" },
  });
  return [...calls.map(({ id }) => ({ source: "LeadExpertCall", id })), ...consultations.map(({ id }) => ({ source: "Consultation", id }))];
}

async function scheduledAt(tx: Prisma.TransactionClient, call: LeadExpertCall) {
  if (call.scheduleVersion === 1) return call.createdAt;
  // The same activity type is also recorded for a simple comment edit.
  const [revision] = await tx.$queryRaw<{ createdAt: Date }[]>`
    SELECT "createdAt" FROM "LeadActivity"
    WHERE "leadId" = ${call.leadId} AND type = ${LEAD_ACTIVITY.EXPERT_CALL_UPDATED}
      AND metadata @> ${JSON.stringify({ callId: call.id, expertUserId: call.expertUserId, startTime: call.startTime.toISOString(), endTime: call.endTime.toISOString() })}::jsonb
      AND (metadata->'previousStartTime', metadata->'previousEndTime', metadata->'previousExpertUserId')
        IS DISTINCT FROM (metadata->'startTime', metadata->'endTime', metadata->'expertUserId')
    ORDER BY "createdAt" DESC, id DESC LIMIT 1`;
  return revision?.createdAt ?? null;
}

async function missingWork(tx: Prisma.TransactionClient, call: LeadExpertCall & { lead: { status: string; phoneNumber: string | null; email: string | null } }, now: Date) {
  // For a revised booking whose original planning time is unknown, only future timed actions are certain.
  const revisionAt = await scheduledAt(tx, call);
  const plannedAt = call.shortNotice ? call.respondedAt : revisionAt;
  const pendingApproval = call.shortNotice && call.status === "REQUESTED";
  const { meeting, reminders } = consultationWork(call, plannedAt ?? now, !pendingApproval && !(await isContactRestricted(tx, call.lead)));
  const confirmations = reminders.filter(({ task }) => plannedAt !== null || task.dueAt > now);
  const plannedTasks = pendingApproval ? [] : [meeting, ...confirmations.map(({ task }) => task)];
  const existing = await tx.leadTask.findMany({
    where: { leadId: call.leadId, automationKey: { in: plannedTasks.map(task => task.automationKey) } },
    select: { id: true, automationKey: true, completedAt: true, cancelledAt: true, dueAt: true, assigneeId: true },
  });
  const byKey = new Map(existing.map(task => [task.automationKey, task]));
  const tasks = plannedTasks.filter(task => !byKey.has(task.automationKey));
  const notices: Prisma.NotificationLogCreateManyInput[] = [];
  const delivered = await tx.notificationLog.findMany({
    where: { deliveryKey: { in: confirmations.map(({ notice }) => notice.deliveryKey) } },
    select: { deliveryKey: true },
  });
  const recorded = new Set(delivered.map(row => row.deliveryKey));
  for (const { task, notice } of confirmations) {
    const saved = byKey.get(task.automationKey);
    const scheduledFor = saved?.dueAt ?? task.dueAt;
    if (scheduledFor > now && !saved?.completedAt && !saved?.cancelledAt && (!saved || saved.assigneeId === notice.userId) && !recorded.has(notice.deliveryKey)) {
      notices.push({ ...notice, scheduledFor });
    }
  }
  const emailDue = new Date(+call.startTime - LEAD_CALL_REMINDER_MS);
  if (emailDue > now) {
    const email = leadCallEmail(call, "LEAD_EXPERT_CALL_REMINDER", emailDue);
    // Ordinary edits and confirmation can change updatedAt (part of old delivery keys).
    const previous = await tx.notificationLog.findFirst({
      where: {
        leadId: call.leadId,
        userId: email.userId,
        type: email.type,
        channel: email.channel,
        OR: [
          { deliveryKey: email.deliveryKey },
          {
            ...(call.scheduleVersion > 1 && revisionAt ? { createdAt: { gte: revisionAt } } : {}),
            AND: Object.entries(email.metadata).map(([key, value]) => ({ metadata: { path: [key], equals: value } })),
          },
        ],
      },
      select: { id: true },
    });
    if (!previous) notices.push(email);
  }
  // sales_sync_task_alerts creates this end-of-meeting alert on INSERT. Supply it directly only for an already existing task.
  const savedMeeting = byKey.get(meeting.automationKey);
  let triggerNotice: string | undefined;
  if (!pendingApproval && call.lead.status !== "REJECTED" && call.endTime > now) {
    const deliveryKey = meeting.automationKey + ":OVERDUE";
    if (!savedMeeting) triggerNotice = deliveryKey;
    else if (savedMeeting.assigneeId === call.expertUserId && !savedMeeting.completedAt && !savedMeeting.cancelledAt) {
      const identity = { taskId: savedMeeting.id, userId: call.expertUserId, type: LEAD_TASK_OVERDUE, scheduledFor: call.endTime };
      if (!(await tx.notificationLog.findFirst({ where: identity, select: { id: true } }))) {
        notices.push({
          ...identity,
          deliveryKey,
          leadId: call.leadId,
          channel: "IN_APP",
          status: "PENDING",
          content: "",
          metadata: { params: { leadId: call.leadId, taskId: savedMeeting.id } },
        });
      }
    }
  }
  return { tasks, notices, triggerNotice };
}

async function inspect(tx: Prisma.TransactionClient, id: number, apply: boolean) {
  if (apply) {
    const current = await tx.leadExpertCall.findUnique({ where: { id }, select: { expertUserId: true } });
    if (!current) return;
    await lockExpertBookings(tx, current.expertUserId);
    await tx.$queryRaw`SELECT id FROM "LeadExpertCall" WHERE id = ${id} FOR UPDATE`;
  } else {
    await tx.$executeRaw`SET TRANSACTION READ ONLY`;
  }
  const now = new Date();
  const call = await tx.leadExpertCall.findFirst({
    where: { ...active, id, startTime: { gt: now } },
    include: { lead: { select: { status: true, phoneNumber: true, email: true, assignedSalesManagerId: true, assignedExpertUserId: true } } },
  });
  if (!call) return;
  const proposed = new Date(+call.startTime + SALES_RESERVATION_MS);
  const reserve = !call.reservedUntil || call.reservedUntil < proposed;
  const until = new Date(Math.max(+proposed, +(call.reservedUntil ?? call.endTime), +call.endTime));
  const conflicts = await findConflicts(tx, call, until, now);
  const work = await missingWork(tx, call, now);
  const writeTime = new Date();
  if (call.startTime <= writeTime) return;
  const { tasks, triggerNotice } = work;
  const notices = work.notices.filter(notice => new Date(notice.scheduledFor) > writeTime);
  const missing = { reserve, tasks: tasks.map(t => t.automationKey), reminders: [...notices.map(n => n.deliveryKey), ...(triggerNotice ? [triggerNotice] : [])] };
  const base = {
    callId: id,
    leadId: call.leadId,
    expertUserId: call.expertUserId,
    startTime: call.startTime,
    endTime: call.endTime,
    reservedUntil: reserve ? proposed : call.reservedUntil,
    conflicts,
    missing,
  };
  if (conflicts.length) return { ...base, status: "conflict", reason: "Пересечение времени занятости эксперта" };
  if (call.lead.assignedSalesManagerId !== call.salesManagerId || call.lead.assignedExpertUserId !== call.expertUserId)
    return { ...base, status: "review", reason: "Ответственные в сделке и консультации расходятся" };
  if (reserve && expertReservedUntil(call.endTime) > proposed) return { ...base, status: "review", reason: "75 минут недостаточно для сохранённой встречи и резерва под бриф" };
  if (!reserve && !tasks.length && !notices.length) return { ...base, status: "unchanged" };
  if (!apply) return { ...base, status: "planned" };
  if (reserve) await tx.leadExpertCall.update({ where: { id }, data: { reservedUntil: proposed, updatedAt: call.updatedAt } });
  if (tasks.length) await tx.leadTask.createMany({ data: tasks, skipDuplicates: true });
  if (notices.length) await tx.notificationLog.createMany({ data: notices, skipDuplicates: true });
  return { ...base, status: "restored" };
}

async function main() {
  const args = process.argv.slice(2);
  if (!process.env.DATABASE_URL || args.length > 1 || (args.length && !["--dry-run", "--apply"].includes(args[0]))) {
    console.error("Set DATABASE_URL explicitly. Usage: recover-sales-consultations.js [--dry-run|--apply]");
    process.exitCode = 2;
    return;
  }
  const apply = args[0] === "--apply";
  const db = new PrismaService();
  let after = 0;
  const counts: Record<string, number> = {};
  try {
    while (true) {
      const page = await db.leadExpertCall.findMany({
        where: { ...active, id: { gt: after }, startTime: { gt: new Date() } },
        select: { id: true },
        orderBy: { id: "asc" },
        take: 100,
      });
      if (!page.length) break;
      for (const { id } of page) {
        after = id;
        const entry = await leadTransaction(db, tx => inspect(tx, id, apply));
        if (entry) {
          counts[entry.status] = (counts[entry.status] ?? 0) + 1;
          console.log(JSON.stringify(entry));
        }
      }
    }
    console.log(JSON.stringify({ mode: apply ? "apply" : "dry-run", counts }));
  } catch (error) {
    const code = error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : undefined;
    console.error(JSON.stringify({ lastExaminedId: after, code, error: "Recovery interrupted; inspect committed entries and rerun." }));
    process.exitCode = 1;
  } finally {
    await db.$disconnect();
  }
}
main().catch(() => {
  console.error("Could not initialize or close the database connection.");
  process.exitCode = 1;
});
