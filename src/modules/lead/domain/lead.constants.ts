import type { LeadContactChannel, Prisma } from "generated/prisma/client";

export const LEAD_SOURCE = {
  LEGACY_CONTACT_FORM: "legacy-contact-form",
  LANDING_CALCULATOR: "landing-calculator",
  OFFICE_MANUAL: "office-manual",
  EXPRESS: "express",
  WHATSAPP: "whatsapp",
  PHONE_CALL: "phone-call",
  SCHOOL_BASE: "school-base",
} as const;

export const SALES_DESIGN_LEAD_SOURCES = [
  { code: LEAD_SOURCE.SCHOOL_BASE, name: "Школьная база" },
  { code: "instagram", name: "Instagram" },
  { code: LEAD_SOURCE.PHONE_CALL, name: "Звонок" },
  { code: "web-form", name: "Заявки с формы" },
  { code: "email", name: "Электронная почта" },
  { code: "website", name: "Веб-сайт" },
  { code: "advertising", name: "Реклама" },
  { code: "existing-customer", name: "Существующий клиент" },
  { code: "referral", name: "По рекомендации" },
  { code: "exhibition", name: "Выставка" },
  { code: "crm-form", name: "CRM-форма" },
  { code: "callback", name: "Обратный звонок" },
  { code: "sales-generator", name: "Генератор продаж" },
  { code: "online-store", name: "Интернет-магазин" },
  { code: "other", name: "Другое" },
  { code: "online-booking", name: "Онлайн-запись" },
] as const;

export const SALES_CONTACT_CHANNEL_NAMES = {
  PHONE: "Звонок",
  WHATSAPP: "WhatsApp",
  EMAIL: "Электронная почта",
  IN_PERSON: "Лично",
  OTHER: "Другое",
} satisfies Record<LeadContactChannel, string>;

export const REPEAT_INQUIRY_SCHEMA_VERSION = "office-manual-repeat-v1";
export const SALES_OFFICE_CODES = ["almaty", "shymkent"] as const;

export const PRIMARY_LEAD_SUBMISSIONS = { OR: [{ schemaVersion: null }, { schemaVersion: { not: REPEAT_INQUIRY_SCHEMA_VERSION } }] };

export const LEAD_ACTIVITY = {
  CREATED: "LEAD_CREATED",
  DETAILS_UPDATED: "LEAD_DETAILS_UPDATED",
  ACCEPTED: "LEAD_ACCEPTED",
  SALES_STAGE_CHANGED: "LEAD_SALES_STAGE_CHANGED",
  REPEAT_INQUIRY: "LEAD_REPEAT_INQUIRY",
  TASK_CREATED: "LEAD_TASK_CREATED",
  TASK_UPDATED: "LEAD_TASK_UPDATED",
  TASK_DELETED: "LEAD_TASK_DELETED",
  CALLBACK_SCHEDULED: "CALLBACK_SCHEDULED",
  CALLBACK_UPDATED: "CALLBACK_UPDATED",
  EXPERT_CALL_REQUESTED: "EXPERT_CALL_REQUESTED",
  EXPERT_CALL_UPDATED: "EXPERT_CALL_UPDATED",
  EXPERT_CALL_CANCELLED: "EXPERT_CALL_CANCELLED",
  EXPERT_CALL_CONFIRMED: "EXPERT_CALL_CONFIRMED",
  EXPERT_CALL_DECLINED: "EXPERT_CALL_DECLINED",
  CONSULTATION_OUTCOME_CORRECTED: "LEAD_CONSULTATION_OUTCOME_CORRECTED",
  CONTRACT_PREPARER_ASSIGNED: "CONTRACT_PREPARER_ASSIGNED",
  RESPONSIBLE_CHANGED: "LEAD_RESPONSIBLE_CHANGED",
  REJECTED: "LEAD_REJECTED",
} as const;

export const LEAD_PERMISSION = {
  READ_UNASSIGNED: "SALES_LEADS_READ_UNASSIGNED",
  CREATE: "SALES_LEADS_CREATE",
  ACCEPT: "SALES_LEADS_ACCEPT",
  MANAGE_OWN: "SALES_LEADS_MANAGE_OWN",
  CONFIRM_PREPAYMENT: "SALES_LEADS_CONFIRM_PREPAYMENT",
  APPROVE_SUPPORT_HANDOFF: "SALES_LEADS_APPROVE_SUPPORT_HANDOFF",
  CORRECT_CONSULTATION: "SALES_LEADS_CORRECT_CONSULTATION",
  ASSIGN_CONTRACT_PREPARER: "SALES_LEADS_ASSIGN_CONTRACT_PREPARER",
  IMPORT_SCHOOL_BASE: "SALES_LEADS_IMPORT_SCHOOL_BASE",
  ASSIGN_SCHOOL_BASE: "SALES_LEADS_ASSIGN_SCHOOL_BASE",
  REASSIGN: "SALES_LEADS_REASSIGN",
  PREPARE_ASSIGNED_CONTRACT: "SALES_LEADS_PREPARE_ASSIGNED_CONTRACT",
  SIGN_COMPANY_CONTRACT: "SALES_LEADS_SIGN_COMPANY_CONTRACT",
  REGISTER_PAYMENT: "SALES_LEADS_REGISTER_PAYMENT",
  REGISTER_REFUND: "SALES_LEADS_REGISTER_REFUND",
  APPROVE_COMPANY_REFUND: "SALES_LEADS_APPROVE_COMPANY_REFUND",
  CONFIRM_REFUND: "SALES_LEADS_CONFIRM_REFUND",
  APPROVE_COMPANY_PRICE_CHANGE: "SALES_LEADS_APPROVE_COMPANY_PRICE_CHANGE",
  APPROVE_PRICE_CHANGE: "SALES_LEADS_APPROVE_PRICE_CHANGE",
  READ_EXPERT_SLOTS: "SALES_EXPERTS_READ_SLOTS",
  MANAGE_CALENDAR: "SALES_CALENDAR_MANAGE",
  READ_SLA: "SALES_SLA_REVIEW",
  READ_REPORTS: "SALES_REPORTS_READ",
  READ_NOTIFICATIONS: "SALES_NOTIFICATIONS_READ",
  RESPOND_EXPERT_CALL: "EXPERT_LEAD_CALLS_RESPOND",
} as const;

export const SALES_MANAGER_ROLE = "SALES_MANAGER";
export const SALES_DIRECTOR_ROLE = "SALES_DIRECTOR";
export const CONTRACT_PREPARER_ROLE = "CONTRACT_PREPARER";
export const COMPANY_DIRECTOR_ROLE = "COMPANY_DIRECTOR";
export const ACCOUNTANT_ROLE = "ACCOUNTANT";
export const SALES_HANDOFF_MATERIALS_TASK = "SUPPORT_HANDOFF:MATERIALS:";

export const PAYMENT_CONTROL_TASK_PREFIX = "PAYMENT_CONTROL:";

export const salesSlaDirector = {
  deletedAt: null,
  role: {
    code: SALES_DIRECTOR_ROLE,
    deletedAt: null,
    permissions: { some: { code: LEAD_PERMISSION.READ_SLA, deletedAt: null } },
  },
} satisfies Prisma.UserWhereInput;

export const activeSalesManager = {
  deletedAt: null,
  role: {
    code: SALES_MANAGER_ROLE,
    deletedAt: null,
    AND: [LEAD_PERMISSION.READ_UNASSIGNED, LEAD_PERMISSION.MANAGE_OWN].map(code => ({ permissions: { some: { code, deletedAt: null } } })),
  },
} satisfies Prisma.UserWhereInput;

// Keep this below Express' default 100 KiB JSON parser limit so callers receive
// our domain error before the framework rejects the request body.
export const LEAD_SUBMISSION_MAX_BYTES = 96 * 1024;

export const SALES_TASK_REMINDER_OFFSETS = [0, 15, 30, 60, 120, 1440] as const;
export const DEFAULT_TASK_REMINDER_OFFSETS = [0, 15];
