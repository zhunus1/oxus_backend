import type { ApiResponseSchemaHost } from "@nestjs/swagger";
type SchemaObject = ApiResponseSchemaHost["schema"];
import { ContractStatus, LeadContactChannel, LeadInquiryType, LeadStudyAbroadPlan, ProcessStep, SalesQualification, SalesStage, SubscriptionTier } from "generated/prisma/enums";
import { USER_JOURNEY_EVENT_TYPES } from "src/modules/user-journey/user-journey.constants";

const str: SchemaObject = { type: "string" };
const num: SchemaObject = { type: "number" };
const integer: SchemaObject = { type: "integer" };
const bool: SchemaObject = { type: "boolean" };
const date: SchemaObject = { type: "string", format: "date-time" };
const nullable = (schema: SchemaObject): SchemaObject => ({ ...schema, nullable: true });
const array = (items: SchemaObject): SchemaObject => ({ type: "array", items });
const object = (properties: Record<string, SchemaObject>, required = Object.keys(properties)): SchemaObject => ({ type: "object", properties, required });
const json: SchemaObject = { type: "object", additionalProperties: true, nullable: true };
const person = object({ id: integer, firstname: str, lastname: str, email: str });
const page = { total: integer, page: integer, limit: integer, totalPages: integer };
const legacyPage = { total: integer, page: integer, totalPages: integer };

export const installmentResponse = object({
  id: str,
  contractId: str,
  number: integer,
  amount: { type: "string", description: "Decimal serialized as a string in contract responses" },
  dueDate: date,
  paidAt: nullable(date),
  confirmedAt: nullable(date),
  confirmedByUserId: nullable(integer),
});
export const contractResponse = object(
  {
    id: str,
    studentId: integer,
    contractNumber: str,
    status: { type: "string", enum: Object.values(ContractStatus) },
    subscriptionTier: { type: "string", enum: Object.values(SubscriptionTier) },
    price: num,
    currency: str,
    paymentType: { type: "string", enum: ["FULL", "INSTALLMENT"], nullable: true },
    installmentCount: nullable(integer),
    manualConfirmedAt: nullable(date),
    supportStartedAt: nullable(date),
    supportApprovedByUserId: nullable(integer),
    studentSignedAt: nullable(date),
    expertSignedAt: nullable(date),
    paidAt: nullable(date),
    signedByUserId: nullable(integer),
    scanFileKey: nullable(str),
    partyDetails: json,
    createdAt: date,
    updatedAt: date,
    installments: array(installmentResponse),
  },
  ["id", "studentId", "status", "subscriptionTier", "price", "currency"],
);
export const contractListResponse = object({ data: array(contractResponse), ...page });
export const draftResponse = object({
  leadId: integer,
  data: { type: "object", additionalProperties: true, description: "Prepared identity, parent identity and validated commercial terms" },
  signedAt: nullable(date),
  createdAt: date,
  updatedAt: date,
});
const leadResponse = object({ id: integer, status: str, contractId: nullable(str), statusChangedAt: date }, ["id", "status", "contractId"]);
export const leadDetailResponse = object({
  ...(leadResponse.properties as Record<string, SchemaObject>),
  contract: nullable(contractResponse),
  contractDraft: nullable(draftResponse),
});
const uuid: SchemaObject = { type: "string", format: "uuid" };
const salesSignature = object({
  fileId: uuid,
  party: { type: "string", enum: ["COMPANY", "CLIENT"] },
  actorId: integer,
  method: { type: "string", enum: ["IN_OFFICE", "APPROVED_REMOTE"] },
  evidenceReference: str,
  signedAt: date,
  recordedAt: date,
});
export const salesContractSignatureResponse = object({ leadId: integer, signature: salesSignature, contractId: nullable(uuid) });
export const salesContractSignaturesResponse = object({ leadId: integer, signatures: array(salesSignature), contractId: nullable(uuid) });
export const salesPaymentReceiptResponse = object({
  id: uuid,
  leadId: integer,
  reference: str,
  amount: { type: "string", description: "Decimal amount in the deal currency" },
  currency: str,
  paidAt: date,
  registeredAt: date,
  registeredById: integer,
  confirmedAt: nullable(date),
  confirmedById: nullable(integer),
});
const decimalMoney: SchemaObject = { type: "string", description: "Exact decimal amount in the deal currency" };
const paymentScheduleLine = object({
  installmentId: uuid,
  number: integer,
  dueDate: { type: "string", format: "date" },
  overdueFrom: date,
  plannedAmount: decimalMoney,
  paid: decimalMoney,
  amount: decimalMoney,
  overdue: bool,
});
const dealFinancial = object({
  currency: str,
  price: decimalMoney,
  grossPaidAmount: decimalMoney,
  refundedAmount: decimalMoney,
  netPaidAmount: decimalMoney,
  remainingAmount: decimalMoney,
  paymentPercent: nullable(decimalMoney),
  paymentRequirementMet: bool,
  paymentStatus: { type: "string", enum: ["UNPAID", "PARTIALLY_PAID", "PAID", "REVIEW_REQUIRED"] },
  firstPaidAt: nullable(date),
  scheduleStatus: { type: "string", enum: ["VERIFIED", "MISSING", "PENDING_SIGNATURE", "REVIEW_REQUIRED"] },
  schedule: array(paymentScheduleLine),
  nextPayment: nullable(paymentScheduleLine),
  overdueAmount: decimalMoney,
});
export const contractPriceChangeResponse = object({
  id: uuid,
  leadId: integer,
  offerActivityId: integer,
  priorRevision: integer,
  appliedRevision: nullable(integer),
  previousPrice: decimalMoney,
  newPrice: decimalMoney,
  currency: str,
  reason: str,
  requestedAt: date,
  requestedById: integer,
  companyApprovedAt: nullable(date),
  companyApprovedById: nullable(integer),
  approvedAt: nullable(date),
  approvedById: nullable(integer),
  familyAgreement: nullable(str),
  appliedAt: nullable(date),
  appliedById: nullable(integer),
});
export const contractPriceChangesResponse = object({ leadId: integer, changes: array(contractPriceChangeResponse) });
export const salesPaymentsResponse = object({
  leadId: integer,
  receipts: array(salesPaymentReceiptResponse),
  installments: array(installmentResponse),
  financial: nullable(dealFinancial),
  reviewRequired: nullable(str),
});
export const salesRefundResponse = object({
  id: uuid,
  leadId: integer,
  receiptId: nullable(uuid),
  installmentId: nullable(uuid),
  reference: str,
  amount: decimalMoney,
  currency: str,
  reason: str,
  evidenceReference: str,
  refundedAt: date,
  registeredAt: date,
  registeredById: integer,
  companyApprovedAt: nullable(date),
  companyApprovedById: nullable(integer),
  confirmedAt: nullable(date),
  confirmedById: nullable(integer),
});
export const salesRefundsResponse = object({ leadId: integer, refunds: array(salesRefundResponse) });
export const scheduleResponse = object({
  paymentType: str,
  installmentCount: integer,
  price: num,
  currency: str,
  installments: array(object({ number: integer, amount: { type: "string" }, dueDate: date })),
});
export const manualConflictResponse = object(
  {
    statusCode: { type: "integer", example: 409 },
    message: str,
    code: {
      type: "string",
      description: "Present for machine-readable conflicts; other business conflicts may contain message only",
      enum: [
        "HISTORICAL_BENEFITS_REVIEW_REQUIRED",
        "EXISTING_STUDENT_CONFIRMATION_REQUIRED",
        "MANUAL_SIGNATURE_REQUIRED",
        "LEAD_CONSULTATION_NOT_RECORDED",
        "LEAD_CONTRACT_PREPARER_REQUIRED",
        "LEAD_CONTRACT_FILE_APPROVAL_REQUIRED",
      ],
    },
    contractId: str,
  },
  ["message"],
);
export const onlineSigningConflict = object({ code: { type: "string", enum: ["MANUAL_SIGNATURE_REQUIRED"] }, message: str });

const currencyAmounts = { currency: str, totalSignedAmount: num, totalPaidAmount: num, signedUnpaidAmount: num };
const money = {
  currency: nullable(str),
  totalSignedAmount: nullable(num),
  totalPaidAmount: nullable(num),
  signedUnpaidAmount: nullable(num),
  byCurrency: array(object(currencyAmounts)),
};
export const financeCashFlowResponse = object({
  byCurrency: array(object({ currency: str, grossPaidAmount: decimalMoney, refundedAmount: decimalMoney, netPaidAmount: decimalMoney })),
});
export const financeContractResponse = object({
  id: str,
  contractNumber: str,
  student: person,
  expert: nullable(person),
  amount: num,
  paidAmount: num,
  grossPaidAmount: num,
  refundedAmount: num,
  remainingAmount: num,
  currency: str,
  subscriptionTier: str,
  status: { type: "string", enum: Object.values(ContractStatus) },
  studentSignedAt: nullable(date),
  expertSignedAt: nullable(date),
  paidAt: nullable(date),
  createdAt: date,
});
export const financeListResponse = object({ data: array(financeContractResponse), ...legacyPage });
export const financeSummaryResponse = object({
  ...money,
  totalSignedContracts: integer,
  paidContractsCount: integer,
  totalContracts: integer,
  expertsWithContracts: integer,
  countByStatus: { type: "object", additionalProperties: integer },
  expertOptions: array(person),
  earningsByExpert: array(object({ ...(person.properties as Record<string, SchemaObject>), ...money, contractCount: integer, paidContractCount: integer })),
});
export const earningsResponse = object({
  expert: person,
  totals: object({
    allContracts: integer,
    currency: nullable(str),
    paidAmount: nullable(num),
    signedUnpaidAmount: nullable(num),
    byCurrency: array(object({ currency: str, paidAmount: num, signedUnpaidAmount: num })),
  }),
  contracts: array(financeContractResponse),
  ...page,
});
const event = object({
  id: integer,
  eventType: { type: "string", description: `Known event types: ${USER_JOURNEY_EVENT_TYPES.join(", ")}. Historical/custom event types may also occur.` },
  eventData: json,
  createdAt: { ...date, description: "Storage timestamp" },
  occurredAt: { ...date, description: "Business event timestamp; legacy null falls back to createdAt" },
});
export const analyticsEventsResponse = object({
  data: array(object({ ...(event.properties as Record<string, SchemaObject>), studentId: integer, studentName: str })),
  ...legacyPage,
});
export const journeyResponse = object({
  studentId: integer,
  studentName: str,
  currentStep: { type: "string", enum: Object.values(ProcessStep) },
  registeredAt: date,
  events: array(event),
  stageDurations: array(object({ stage: str, labelRu: str, durationMs: nullable(num), durationDays: nullable(num) })),
});
export const analyticsSummaryResponse = object({
  totalStudents: integer,
  averageDaysToProgramSelection: nullable(num),
  averageDaysToPayment: nullable(num),
  conversionToPaymentPercent: num,
  lostLeads: { ...integer, description: "Same registration cohort; age >= 7 days, DISCOVERY + NONE, no confirmed payment/conversion evidence" },
  paymentsCompletedCount: integer,
});
export const funnelResponse = array(object({ stage: str, count: integer, conversionRate: num }, ["stage", "count"]));

export const scanUploadResponse = object({ contractId: str, hasScan: bool });
export const scanRequest = object({
  file: { type: "string", format: "binary", description: "PDF, JPEG or PNG, maximum 10485760 bytes (10 MiB); detected content must match MIME" },
});
export const freedomCallbackBody: SchemaObject = {
  type: "object",
  additionalProperties: { oneOf: [{ type: "string" }, { type: "number" }] },
  description:
    "Provider scalar payload: preserve every raw signed field, including extensions. No DTO coercion. bankcard requires pg_captured=1. Authenticated by provider signature, not bearer.",
  properties: Object.fromEntries(
    ["pg_order_id", "pg_payment_id", "pg_amount", "pg_currency", "pg_result", "pg_payment_method", "pg_testing_mode", "pg_captured", "pg_merchant_id", "pg_salt", "pg_sig"].map(
      key => [key, str],
    ),
  ),
  required: ["pg_order_id", "pg_payment_id", "pg_amount", "pg_currency", "pg_result", "pg_payment_method", "pg_testing_mode", "pg_salt", "pg_sig"],
};

export const salesTaskResponse = object({
  id: integer,
  leadId: integer,
  assigneeId: nullable(integer),
  requestId: nullable(uuid),
  title: str,
  dueAt: date,
  completedAt: nullable(date),
  cancelledAt: nullable(date),
  createdAt: date,
  updatedAt: date,
  automationKey: nullable(str),
  contactTask: bool,
  expertCallId: nullable(integer),
  reminderOffsets: { type: "array", items: integer, description: "Selected minutes before deadline. Legacy and system tasks keep [] and their existing regulatory delivery." },
});
const salesNextActionResponse = nullable(object({ kind: { type: "string", enum: ["TASK", "CALLBACK", "CONSULTATION"] }, id: integer, title: str, dueAt: date }));

// Sales v2 keeps the automatic heading separate from the editable deal name.
const salesSource = object({ id: integer, code: str, name: str });
export const salesQueueResponse = object({ id: integer, status: str, salesStage: { type: "string", enum: ["UNPROCESSED"] }, title: str, dealName: str, createdAt: date });
export const salesDealResponse: SchemaObject = {
  ...object({
    id: integer,
    status: str,
    salesStage: { type: "string", enum: Object.values(SalesStage), nullable: true },
    consultationDate: nullable(date),
    title: { ...str, description: "Automatic: student name — city — country. Missing any part gives Сделка #ID." },
    dealName: { ...str, description: "Display this name in the deal form and list. A manual name takes precedence over the automatic title." },
    firstName: nullable(str),
    lastName: nullable(str),
    displayName: nullable(str),
    studentName: nullable(str),
    phoneNumber: nullable(str),
    email: nullable(str),
    role: { type: "string", enum: ["parent", "student"], nullable: true },
    city: nullable(str),
    grade: nullable(str),
    branchCode: nullable(str),
    targetCountryIds: { type: "array", items: integer, maxItems: 1 },
    targetCountry: nullable(object({ id: integer, isoCode: str, nameRu: nullable(str), nameEn: nullable(str), nameKk: nullable(str) })),
    studyAbroadPlan: { type: "string", enum: Object.values(LeadStudyAbroadPlan), nullable: true },
    inquiryType: { type: "string", enum: Object.values(LeadInquiryType), nullable: true },
    contactChannel: { type: "string", enum: Object.values(LeadContactChannel), nullable: true },
    source: nullable(salesSource),
    originSource: nullable(salesSource),
    originalSourceText: nullable(str),
    sourceDetails: nullable(str),
    utmTags: nullable(str),
    schoolName: nullable(str),
    admissionYear: nullable(integer),
    familyInterestConfirmed: nullable(bool),
    decisionParticipants: nullable(str),
    inquiryRequest: nullable(str),
    qualification: { type: "string", enum: Object.values(SalesQualification), nullable: true },
    assignedSalesManagerId: nullable(integer),
    assignedSalesManager: nullable(object({ id: integer, firstname: str, lastname: str, avatarUrl: nullable(str) })),
    createdAt: date,
    updatedAt: date,
    submissions: array({ type: "object", additionalProperties: true }),
    nextAction: salesNextActionResponse,
    nextTask: nullable(object({ id: integer, title: str, dueAt: date })),
    taskProgress: object({ total: integer, completed: integer }),
  }),
  additionalProperties: true,
};
export const salesStageConflictResponse: SchemaObject = {
  oneOf: [
    object({ code: { type: "string", enum: ["LEAD_STAGE_FIELDS_REQUIRED"] }, message: str, targetStage: { type: "string", enum: Object.values(SalesStage) }, fields: array(str) }),
    object({ code: { type: "string", enum: ["CONSULTATION_BOOKING_REQUIRED"] }, message: str }),
    object({ code: { type: "string", enum: ["NO_ANSWER_CYCLE_INCOMPLETE"] }, message: str }),
    object({ statusCode: { type: "integer", enum: [409] }, error: str, message: str }),
  ],
};

export const salesVisibleDealResponse: SchemaObject = { oneOf: [salesDealResponse, salesQueueResponse] };
export const responsibleManagersResponse = object({ data: array(object({ id: integer, firstname: str, lastname: str })), meta: object(page) });
export const salesDealListResponse = object({ data: array(salesVisibleDealResponse), meta: object(page) });
export const salesCreateDealResponse: SchemaObject = {
  oneOf: [
    object({ created: { type: "boolean", enum: [true] }, lead: salesVisibleDealResponse }),
    object({ created: { type: "boolean", enum: [false] }, lead: object({ id: integer }) }, ["created"]),
  ],
};

export const salesActivityResponse = object({
  id: integer,
  leadId: integer,
  actorUserId: nullable(integer),
  type: str,
  createdAt: date,
  pinnedAt: nullable(date),
  requestId: nullable(uuid),
  actorUser: nullable(object({ id: integer, firstname: str, lastname: str })),
  metadata: {
    type: "object",
    additionalProperties: true,
    description: "Comment metadata contains immutable text and attachments. Storage keys and request fingerprints are excluded.",
    properties: {
      text: nullable(str),
      attachments: array(object({ id: uuid, originalName: str, sizeBytes: integer, mimeType: str, downloadUrl: str })),
    },
  },
});
