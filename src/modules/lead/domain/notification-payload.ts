import type { NotificationLog, Prisma } from "generated/prisma/client";

export const LEAD_RESPONSIBLE_ASSIGNED = "LEAD_RESPONSIBLE_ASSIGNED";
export const LEAD_TASK_ASSIGNED = "LEAD_TASK_ASSIGNED";
export const LEAD_TASK_REMINDER = "LEAD_TASK_REMINDER";
export const LEAD_TASK_OVERDUE = "LEAD_TASK_OVERDUE";
export const LEAD_BRIEF_OVERDUE = "LEAD_BRIEF_OVERDUE";

export const LEAD_PAYMENT_OVERDUE = "LEAD_PAYMENT_OVERDUE";
export const LEAD_WAZZUP_INBOUND = "LEAD_WAZZUP_INBOUND";

export function isTaskSlaNotification(type: string) {
  return type === LEAD_TASK_REMINDER || type === LEAD_TASK_ASSIGNED || type === LEAD_TASK_OVERDUE || type === LEAD_BRIEF_OVERDUE || type === LEAD_PAYMENT_OVERDUE;
}

/** Exposes language-independent notifications through HTTP and realtime, including legacy records. */
export function notificationPayload<
  T extends Pick<NotificationLog, "type" | "metadata"> & { content?: string; taskId?: number | null; leadId?: number | null; deliveryKey?: string | null },
>(notification: T, includeDetails = true): Omit<T, "content" | "taskId"> & { params: Prisma.JsonObject | null } {
  const payload = { ...notification, metadata: includeDetails ? notification.metadata : null };
  delete payload.content;
  delete payload.taskId;
  if (!includeDetails && (isTaskSlaNotification(notification.type) || notification.type === LEAD_WAZZUP_INBOUND)) {
    payload.leadId = null;
    payload.deliveryKey = null;
  }
  const metadata = payload.metadata;
  const params = metadata && typeof metadata === "object" && !Array.isArray(metadata) ? metadata.params : null;
  return {
    ...payload,
    // Missing historical snapshots require a generic localized message on the client.
    params: params && typeof params === "object" && !Array.isArray(params) ? params : notification.type === "LEAD_EXPERT_CALL_REQUEST" ? {} : null,
  };
}
