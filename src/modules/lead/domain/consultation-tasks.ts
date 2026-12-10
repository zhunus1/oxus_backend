import type { LeadExpertCall, Prisma } from "generated/prisma/client";
import { loadStaffCalendar } from "src/common/calendar/staff-calendar.repository";
import { addSalesWorkingMinutes, salesWorkDate } from "./first-contact-deadline";
import { LEAD_CALL_NOTIFICATION_TYPES } from "./lead-call-notifications";
import { CONTACT_FOLLOW_UP_PREFIX, isContactRestricted, isLeadContactRestricted } from "./sales-contact-restriction";
import { FIRST_CONTACT_TASK } from "./first-contact-task";

export const CONSULTATION_CONFIRMATION_REMINDER = "LEAD_CONSULTATION_CONFIRMATION_REMINDER";
export const CONSULTATION_BRIEF_SLA_MINUTES = 15;

type Call = Pick<LeadExpertCall, "id" | "leadId" | "scheduleVersion" | "startTime" | "expertUserId" | "salesManagerId">;
const salesTaskTitles = {
  CONFIRM_DAY_BEFORE: "Подтвердить консультацию за день",
  CONFIRM_TWO_HOURS_BEFORE: "Подтвердить консультацию за два часа",
  CONFIRM_NOW: "Подтвердить консультацию сегодня",
  FOLLOW_UP: "Связаться с семьёй после консультации",
  REBOOK: "Связаться с семьёй и согласовать новое время консультации",
};
const titles = {
  ...salesTaskTitles,
  MEETING: "Провести консультацию",
  BRIEF: "Подготовить бриф по консультации",
};
type TaskKind = keyof typeof titles;
export const SALES_CONSULTATION_TASK_KINDS = Object.keys(salesTaskTitles);

export function isSalesOutreachTask({ contactTask, automationKey }: { contactTask: boolean; automationKey: string | null }) {
  return (
    contactTask ||
    automationKey === FIRST_CONTACT_TASK ||
    !!automationKey?.startsWith(CONTACT_FOLLOW_UP_PREFIX) ||
    (!!automationKey?.startsWith("CALL:") && SALES_CONSULTATION_TASK_KINDS.some(kind => automationKey.endsWith(`:${kind}`)))
  );
}

export const salesOutreachTaskWhere = {
  OR: [
    { contactTask: true },
    { automationKey: FIRST_CONTACT_TASK },
    { automationKey: { startsWith: CONTACT_FOLLOW_UP_PREFIX } },
    ...SALES_CONSULTATION_TASK_KINDS.map(kind => ({ automationKey: { startsWith: "CALL:", endsWith: `:${kind}` } })),
  ],
} satisfies Prisma.LeadTaskWhereInput;

export const ordinaryOutreachTaskWhere = {
  OR: [
    { contactTask: true },
    { automationKey: FIRST_CONTACT_TASK },
    { automationKey: { startsWith: CONTACT_FOLLOW_UP_PREFIX } },
    ...["FOLLOW_UP", "REBOOK"].map(kind => ({ automationKey: { startsWith: "CALL:", endsWith: `:${kind}` } })),
  ],
} satisfies Prisma.LeadTaskWhereInput;

function taskData(call: Pick<Call, "id" | "leadId" | "scheduleVersion">, kind: TaskKind, dueAt: Date, assigneeId: number) {
  return { leadId: call.leadId, expertCallId: call.id, assigneeId, title: titles[kind], dueAt, automationKey: taskKey(call, kind) };
}

function taskKey(call: Pick<Call, "id" | "scheduleVersion">, kind: TaskKind) {
  return `CALL:${call.id}:${call.scheduleVersion}:${kind}`;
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

/** Describes work for this booking revision, independently of its persistence. */
export function consultationWork(call: Call, plannedAt: Date, outreachAllowed: boolean) {
  const confirmations = outreachAllowed ? consultationConfirmations(call.startTime, plannedAt) : [];
  const reminders = confirmations.map(({ kind, dueAt }) => {
    const task = taskData(call, kind, dueAt, call.salesManagerId);
    return {
      task,
      notice: {
        userId: task.assigneeId,
        leadId: call.leadId,
        channel: "IN_APP",
        type: CONSULTATION_CONFIRMATION_REMINDER,
        status: "PENDING",
        content: "",
        scheduledFor: dueAt,
        deliveryKey: `${task.automationKey}:REMINDER`,
        metadata: { callId: call.id, automationKey: task.automationKey, params: { kind, startTime: call.startTime.toISOString() } },
      },
    };
  });
  return { meeting: taskData(call, "MEETING", call.startTime, call.expertUserId), reminders };
}

/** The booking and its work items commit together; scheduleVersion identifies a revision of the same call. */
export async function scheduleConsultationTasks(tx: Prisma.TransactionClient, call: Call, now = new Date()) {
  await tx.leadTask.updateMany({
    where: { leadId: call.leadId, automationKey: { endsWith: ":REBOOK" }, completedAt: null, cancelledAt: null },
    data: { completedAt: now },
  });
  const { meeting, reminders } = consultationWork(call, now, !(await isLeadContactRestricted(tx, call.leadId)));
  await tx.leadTask.createMany({ data: [...reminders.map(({ task }) => task), meeting], skipDuplicates: true });
  if (reminders.length) await tx.notificationLog.createMany({ data: reminders.map(({ notice }) => notice), skipDuplicates: true });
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

export function consultationBriefKey(call: Pick<Call, "id" | "scheduleVersion">) {
  return taskKey(call, "BRIEF");
}

export function consultationBriefDeadline(heldAt: Date) {
  return new Date(heldAt.getTime() + CONSULTATION_BRIEF_SLA_MINUTES * 60_000);
}

export async function completeConsultationWork(tx: Prisma.TransactionClient, call: Call, completedAt: Date, managerId: number, nextActionAt?: Date, heldAt = completedAt) {
  await tx.leadTask.updateMany({
    where: { expertCallId: call.id, automationKey: taskData(call, "MEETING", completedAt, call.expertUserId).automationKey, completedAt: null, cancelledAt: null },
    data: { completedAt },
  });
  const tasks = [taskData(call, "BRIEF", consultationBriefDeadline(heldAt), call.expertUserId)];
  if (!(await suspendOrdinaryContact(tx, call.leadId))) {
    const dueAt = nextActionAt ?? addSalesWorkingMinutes(heldAt, 120, await loadStaffCalendar(tx, managerId, "SALES_MANAGER", { gte: salesWorkDate(heldAt) }));
    tasks.push(taskData(call, "FOLLOW_UP", dueAt, managerId));
  }
  await cancelConsultationWork(
    tx,
    call.leadId,
    [call.id],
    completedAt,
    tasks.map(task => task.automationKey),
  );
  await tx.leadTask.createMany({ data: tasks, skipDuplicates: true });
}

export async function scheduleConsultationRebooking(
  tx: Prisma.TransactionClient,
  call: Pick<Call, "id" | "leadId" | "scheduleVersion">,
  managerId: number,
  dueAt: Date,
  noShow = false,
) {
  if (await suspendOrdinaryContact(tx, call.leadId)) return;
  const task = taskData(call, "REBOOK", dueAt, managerId);
  if (noShow) task.title = "Связаться с семьёй после неявки и согласовать следующий шаг";
  await tx.leadTask.createMany({ data: [task], skipDuplicates: true });
}

async function suspendOrdinaryContact(tx: Prisma.TransactionClient, leadId: number) {
  const lead = await tx.lead.findUnique({ where: { id: leadId }, select: { activePauseId: true, phoneNumber: true, email: true } });
  return !!lead && (!!lead.activePauseId || (await isContactRestricted(tx, lead)));
}
