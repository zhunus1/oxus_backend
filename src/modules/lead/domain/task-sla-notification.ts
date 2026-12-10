import { loadPaymentControl, nextPaymentTask } from "./sales-payment-control";
import type { NotificationLog, Prisma } from "generated/prisma/client";
import { activeSalesManager, PAYMENT_CONTROL_TASK_PREFIX, salesSlaDirector, SALES_MANAGER_ROLE } from "./lead.constants";
import { LEAD_BRIEF_OVERDUE, LEAD_RESPONSIBLE_ASSIGNED, LEAD_TASK_OVERDUE, LEAD_TASK_REMINDER } from "./notification-payload";

export function recordInitialAssignment(tx: Prisma.TransactionClient, leadId: number, managerId: number, activityId: number, at: Date) {
  return tx.notificationLog.create({
    data: {
      leadId,
      userId: managerId,
      channel: "IN_APP",
      type: LEAD_RESPONSIBLE_ASSIGNED,
      status: "PENDING",
      content: "",
      scheduledFor: at,
      deliveryKey: `${LEAD_RESPONSIBLE_ASSIGNED}:${activityId}`,
      metadata: { params: { leadId } },
    },
  });
}

/** Revalidate the current task before delivery and record a missed-brief escalation in the same transaction. */
export async function validateTaskAlert(tx: Prisma.TransactionClient, pending: NotificationLog, now: Date) {
  if (!pending.taskId || !pending.leadId) return { deliver: false, escalations: [] };
  const task = await tx.leadTask.findFirst({
    where: {
      id: pending.taskId,
      leadId: pending.leadId,
      assigneeId: pending.userId,
      completedAt: null,
      cancelledAt: null,
      lead: { deletedAt: null, status: { not: "REJECTED" } },
    },
    select: {
      id: true,
      leadId: true,
      dueAt: true,
      automationKey: true,
      reminderOffsets: true,
      lead: { select: { assignedSalesManagerId: true, assignedExpertUserId: true } },
      assignee: { select: { deletedAt: true, role: { select: { code: true, deletedAt: true } } } },
      expertCall: {
        select: {
          id: true,
          expertUserId: true,
          status: true,
          outcome: true,
          endTime: true,
          completedAt: true,
          briefs: { take: 1, select: { revision: true } },
        },
      },
    },
  });
  if (!task) return { deliver: false, escalations: [] };
  if (pending.type === LEAD_TASK_REMINDER) {
    const metadata = pending.metadata as { params?: { offset?: number; dueAt?: string } } | null;
    const offset = metadata?.params?.offset;
    if (
      task.automationKey !== null ||
      typeof offset !== "number" ||
      offset <= 0 ||
      !task.reminderOffsets.includes(offset) ||
      metadata?.params?.dueAt !== task.dueAt.toISOString() ||
      +pending.scheduledFor !== +task.dueAt - offset * 60_000 ||
      now >= task.dueAt
    ) {
      return { deliver: false, escalations: [] };
    }
  }

  if (task.automationKey?.startsWith(PAYMENT_CONTROL_TASK_PREFIX)) {
    const next = nextPaymentTask(await loadPaymentControl(tx, task.leadId, now));
    if (!next || task.automationKey.split(":")[1] !== next.installmentId || +task.dueAt !== +next.overdueFrom) return { deliver: false, escalations: [] };
    const manager = await tx.user.findFirst({ where: { id: pending.userId, ...activeSalesManager }, select: { id: true } });
    if (!manager) return { deliver: false, escalations: [] };
  }
  const call = task.expertCall;
  const callTask = task.automationKey?.startsWith("CALL:");
  const brief = callTask && task.automationKey?.endsWith(":BRIEF");
  const meeting = callTask && task.automationKey?.endsWith(":MEETING");
  if (brief && (!call || call.status !== "COMPLETED" || call.outcome !== "FOLLOW_UP" || !call.completedAt || call.completedAt > now || call.briefs.length))
    return { deliver: false, escalations: [] };
  if (meeting && (!call || !["REQUESTED", "CONFIRMED"].includes(call.status))) return { deliver: false, escalations: [] };
  const overdue = pending.type === LEAD_TASK_OVERDUE;
  const dueAt = meeting && call ? call.endTime : task.dueAt;
  if (overdue && (+dueAt !== +pending.scheduledFor || dueAt > now)) return { deliver: false, escalations: [] };

  const role = task.assignee?.role;
  const canReceive =
    !!task.assignee &&
    !task.assignee.deletedAt &&
    !role?.deletedAt &&
    ((role?.code === SALES_MANAGER_ROLE && task.lead.assignedSalesManagerId === pending.userId) ||
      (role?.code === "EXPERT" && (brief || meeting ? call?.expertUserId === pending.userId : task.lead.assignedExpertUserId === pending.userId)));

  const escalations = overdue && brief && call ? await recordBriefEscalation(tx, { leadId: task.leadId, taskId: task.id, callId: call.id, dueAt }, now) : [];
  return { deliver: canReceive, escalations };
}

export async function recordBriefEscalation(tx: Prisma.TransactionClient, escalation: { leadId: number; taskId: number | null; callId: number; dueAt: Date }, now: Date) {
  const { leadId, taskId, callId, dueAt } = escalation;
  const lead = await tx.lead.findFirst({
    where: { id: leadId, deletedAt: null, assignedSalesManagerId: { not: null }, status: { not: "REJECTED" } },
    select: { id: true },
  });
  if (!lead) return [];
  const directors = await tx.user.findMany({ where: salesSlaDirector, select: { id: true } });
  if (!directors.length) return [];
  return tx.notificationLog.createManyAndReturn({
    data: directors.map(({ id }) => ({
      leadId,
      taskId,
      userId: id,
      type: LEAD_BRIEF_OVERDUE,
      channel: "IN_APP",
      status: "SENT",
      content: "",
      scheduledFor: dueAt,
      sentAt: now,
      deliveryKey: `${LEAD_BRIEF_OVERDUE}:${callId}:${id}`,
      metadata: { params: { leadId, taskId, callId, dueAt: dueAt.toISOString() } },
    })),
    skipDuplicates: true,
  });
}

export async function validatePaymentEscalation(tx: Prisma.TransactionClient, pending: NotificationLog, now: Date) {
  if (!pending.taskId || !pending.leadId) return false;
  const [director, task, control] = await Promise.all([
    tx.user.findFirst({ where: { id: pending.userId, ...salesSlaDirector }, select: { id: true } }),
    tx.leadTask.findFirst({
      where: { id: pending.taskId, leadId: pending.leadId, completedAt: null, cancelledAt: null, automationKey: { startsWith: PAYMENT_CONTROL_TASK_PREFIX } },
      select: { assigneeId: true, automationKey: true, dueAt: true },
    }),
    loadPaymentControl(tx, pending.leadId, now),
  ]);
  const next = nextPaymentTask(control);
  return !!(
    director &&
    task &&
    next?.overdue &&
    task.assigneeId === control?.lead.assignedSalesManagerId &&
    task.automationKey?.split(":")[1] === next.installmentId &&
    +task.dueAt === +next.overdueFrom
  );
}
