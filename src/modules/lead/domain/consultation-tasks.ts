import type { LeadExpertCall, Prisma } from "generated/prisma/client";
import { addSalesWorkingMinutes, salesWorkDate } from "./first-contact-deadline";
import { LEAD_CALL_NOTIFICATION_TYPES } from "./lead-call-notifications";

export const CONSULTATION_CONFIRMATION_REMINDER = "LEAD_CONSULTATION_CONFIRMATION_REMINDER";

type Call = Pick<LeadExpertCall, "id" | "leadId" | "scheduleVersion" | "startTime" | "expertUserId" | "salesManagerId">;
const titles = {
  CONFIRM_DAY_BEFORE: "Подтвердить консультацию за день",
  CONFIRM_TWO_HOURS_BEFORE: "Подтвердить консультацию за два часа",
  CONFIRM_NOW: "Подтвердить консультацию сегодня",
  MEETING: "Провести консультацию",
  BRIEF: "Подготовить бриф по консультации",
  FOLLOW_UP: "Связаться с семьёй после консультации",
};
type TaskKind = keyof typeof titles;

function taskData(call: Call, kind: TaskKind, dueAt: Date, assigneeId: number) {
  return { leadId: call.leadId, expertCallId: call.id, assigneeId, title: titles[kind], dueAt, automationKey: `CALL:${call.id}:${call.scheduleVersion}:${kind}` };
}

export function consultationConfirmations(startsAt: Date, now: Date) {
  const dayBefore = new Date(startsAt.getTime() - 24 * 60 * 60_000);
  const twoHoursBefore = new Date(startsAt.getTime() - 2 * 60 * 60_000);
  const result: { kind: "CONFIRM_DAY_BEFORE" | "CONFIRM_TWO_HOURS_BEFORE" | "CONFIRM_NOW"; dueAt: Date }[] = [];
  if (startsAt <= now) return result;
  if (dayBefore >= now) result.push({ kind: "CONFIRM_DAY_BEFORE", dueAt: dayBefore });
  if (+salesWorkDate(startsAt) === +salesWorkDate(now)) result.push({ kind: "CONFIRM_NOW", dueAt: now });
  if (twoHoursBefore >= now) result.push({ kind: "CONFIRM_TWO_HOURS_BEFORE", dueAt: twoHoursBefore });
  return result;
}

/** The booking and its work items commit together; scheduleVersion identifies a revision of the same call. */
export async function scheduleConsultationTasks(tx: Prisma.TransactionClient, call: Call, now = new Date()) {
  const reminders = consultationConfirmations(call.startTime, now).map(({ kind, dueAt }) => ({ kind, task: taskData(call, kind, dueAt, call.salesManagerId) }));
  await tx.leadTask.createMany({ data: [...reminders.map(({ task }) => task), taskData(call, "MEETING", call.startTime, call.expertUserId)], skipDuplicates: true });
  if (!reminders.length) return;
  await tx.notificationLog.createMany({
    data: reminders.map(({ kind, task }) => ({
      userId: task.assigneeId,
      leadId: call.leadId,
      channel: "IN_APP",
      type: CONSULTATION_CONFIRMATION_REMINDER,
      status: "PENDING",
      content: "",
      scheduledFor: task.dueAt,
      deliveryKey: `${task.automationKey}:REMINDER`,
      metadata: { callId: call.id, automationKey: task.automationKey, params: { kind, startTime: call.startTime.toISOString() } },
    })),
    skipDuplicates: true,
  });
}

/** Keeps completed work and cancels stale work and unsent deliveries for the selected calls. */
export async function cancelConsultationWork(tx: Prisma.TransactionClient, leadId: number, callIds: number[], at: Date, keepTaskKeys: string[] = []) {
  if (!callIds.length) return;
  await tx.leadTask.updateMany({
    where: { leadId, expertCallId: { in: callIds }, completedAt: null, cancelledAt: null, ...(keepTaskKeys.length ? { automationKey: { notIn: keepTaskKeys } } : {}) },
    data: { cancelledAt: at },
  });
  await tx.notificationLog.updateMany({
    where: {
      leadId,
      type: { in: [...LEAD_CALL_NOTIFICATION_TYPES, CONSULTATION_CONFIRMATION_REMINDER] },
      status: { in: ["PENDING", "SENDING"] },
      OR: callIds.map(callId => ({ metadata: { path: ["callId"], equals: callId } })),
    },
    data: { status: "CANCELLED", deliveryLeaseUntil: null },
  });
}

export async function completeConsultationWork(tx: Prisma.TransactionClient, call: Call, completedAt: Date, managerId: number, nextActionAt?: Date) {
  await tx.leadTask.updateMany({
    where: { expertCallId: call.id, automationKey: taskData(call, "MEETING", completedAt, call.expertUserId).automationKey, completedAt: null, cancelledAt: null },
    data: { completedAt },
  });
  const dueAt =
    nextActionAt ?? addSalesWorkingMinutes(completedAt, 120, await tx.salesWorkdayOverride.findMany({ where: { managerId, date: { gte: salesWorkDate(completedAt) } } }));
  const tasks = [taskData(call, "BRIEF", new Date(completedAt.getTime() + 15 * 60_000), call.expertUserId), taskData(call, "FOLLOW_UP", dueAt, managerId)];
  await cancelConsultationWork(
    tx,
    call.leadId,
    [call.id],
    completedAt,
    tasks.map(task => task.automationKey),
  );
  await tx.leadTask.createMany({ data: tasks, skipDuplicates: true });
}
