import { assertContractAccess } from "src/modules/contract/domain/contract-access";
import { salesTimeline } from "./sales-timeline";
import type { SalesTimelineQueryDto } from "../api/dto/sales/sales-timeline.dto";
import { acceptedContractOfferActivity, findRecordedContractOffer } from "../domain/sales-contract-preparation";
import { confirmedLeadReceipt } from "../domain/sales-payment-receipts";
import { isDeepStrictEqual } from "node:util";
import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from "@nestjs/common";
import { LeadCallbackReason, LeadCallbackStatus, LeadExpertCallStatus, LeadStatus, MeetingStatus, Prisma, type Lead, type LeadTask } from "generated/prisma/client";
import { pageBounds } from "src/common/dto/page-query.dto";
import { PrismaService } from "src/database/prisma.service";
import type { ChangeSalesStageDto } from "../api/dto/sales/change-sales-stage.dto";
import type { AcceptSalesOfferDto } from "../api/dto/sales/accept-sales-offer.dto";
import type { SalesLeadFiltersDto, SalesLeadQueryDto } from "../api/dto/sales/sales-lead-query.dto";
import type { SalesTasksQueryDto } from "../api/dto/sales/sales-task.dto";
import type { UpdateSalesLeadDto } from "../api/dto/sales/update-sales-lead.dto";
import { leadTransaction } from "../domain/lead-transaction";
import { leadStatusUpdate } from "../domain/lead-status";
import {
  DEFAULT_TASK_REMINDER_OFFSETS,
  PAYMENT_CONTROL_TASK_PREFIX,
  LEAD_ACTIVITY,
  LEAD_PERMISSION,
  REPEAT_INQUIRY_SCHEMA_VERSION,
  SALES_DIRECTOR_ROLE,
  COMPANY_DIRECTOR_ROLE,
  SALES_MANAGER_ROLE,
} from "../domain/lead.constants";
import { assertNoAnswerClosure } from "../domain/no-answer-cycle";
import { LEAD_WAZZUP_INBOUND } from "../domain/notification-payload";
import { assertDealNotPaused, endPauseForClosedDeal, PAUSE_RETURN_PREFIX } from "../domain/deal-pause";
import { assertContactAllowed, isContactRestricted } from "../domain/sales-contact-restriction";
import { normalizePhoneNumber } from "../domain/phone-number";
import { firstContactDueAt, FIRST_CONTACT_TASK } from "../domain/first-contact-task";
import { recordInitialAssignment } from "../domain/task-sla-notification";
import { salesCountryIds, salesQueuePreview } from "../domain/sales-lead-display";
import { assertSalesStageFields, completedCalls, recordSalesStageChange } from "../domain/sales-stage-transition";
import { cancelConsultationWork, isSalesOutreachTask, salesOutreachTaskWhere } from "../domain/consultation-tasks";
import { countryRows, presentDeal, dealNameSelect, dealPageDisplay, latestDisplaySubmission, questionnaireRows, type Country, type QuestionnaireRow } from "./sales-deal-display";
import { matchingSalesLeads } from "./sales-lead-filters";

const salesManagerSelect = {
  id: true,
  firstname: true,
  lastname: true,
} as const;

const salesLeadListInclude = {
  source: { select: { id: true, code: true, name: true } },
  originSource: { select: { id: true, code: true, name: true } },
  assignedSalesManager: { select: { ...salesManagerSelect, avatarUrl: true } },
  callbacks: {
    orderBy: [{ createdAt: "desc" as const }, { id: "desc" as const }],
    take: 1,
  },
  expertCalls: {
    orderBy: [{ createdAt: "desc" as const }, { id: "desc" as const }],
    take: 1,
    include: {
      expertUser: { select: salesManagerSelect },
    },
  },
  submissions: {
    ...latestDisplaySubmission,
    select: { id: true, metrics: true, receivedAt: true },
  },
} satisfies Prisma.LeadInclude;

const salesLeadDetailInclude = {
  ...salesLeadListInclude,
  createdByUser: { select: salesManagerSelect },
  tasks: {
    where: { automationKey: FIRST_CONTACT_TASK },
    select: { id: true, title: true, assigneeId: true, dueAt: true, completedAt: true },
  },
  submissions: {
    orderBy: [{ receivedAt: "desc" as const }, { id: "desc" as const }],
    include: { source: { select: { id: true, code: true, name: true } } },
  },
} satisfies Prisma.LeadInclude;

const taskOrder = [{ dueAt: "asc" }, { id: "asc" }] satisfies Prisma.LeadTaskOrderByWithRelationInput[];

function ownedLeadDetailInclude(managerId?: number) {
  return {
    ...salesLeadDetailInclude,
    callbacks: { orderBy: [{ createdAt: "desc" }, { id: "desc" }] },
    expertCalls: { ...salesLeadListInclude.expertCalls, take: undefined },
    tasks: { where: { assigneeId: managerId, cancelledAt: null }, orderBy: taskOrder },
  } satisfies Prisma.LeadInclude;
}

const taskLeadSelect = {
  ...dealNameSelect,
  status: true,
  salesStage: true,
  branchCode: true,
} satisfies Prisma.LeadSelect;

const queuePreviewSelect = { id: true, status: true, createdAt: true } as const;

const availableSalesPool = {
  assignedSalesManagerId: null,
  status: LeadStatus.NEW,
  AND: [{ OR: [{ inquiryType: null }, { inquiryType: { not: "SCHOOL_BASE" } }] }, { OR: [{ salesStage: null }, { salesStage: { not: "SCHOOL_BASE" } }] }],
} satisfies Prisma.LeadWhereInput;

const managerVisibleDeals = { OR: [{ assignedSalesManagerId: { not: null } }, availableSalesPool] } satisfies Prisma.LeadWhereInput;

type TaskSummaryRow = {
  leadId: number;
  completed: number;
  total: number;
  actionId?: number;
  actionKind?: "TASK" | "CALLBACK" | "CONSULTATION";
  actionTitle?: string;
  actionDueAt?: Date;
} & ({ taskId: number; title: string; dueAt: Date } | { taskId: null; title: null; dueAt: null });
type TaskEdit = { title?: string; dueAt?: Date; completed?: boolean; reminderOffsets?: number[] };

function taskProgress(summary?: { completed: number; total: number }) {
  return { completed: summary?.completed ?? 0, total: summary?.total ?? 0 };
}

function taskSnapshot(task: Pick<LeadTask, "title" | "dueAt" | "completedAt" | "reminderOffsets">) {
  return { title: task.title, dueAt: task.dueAt.toISOString(), completedAt: task.completedAt?.toISOString() ?? null, reminderOffsets: task.reminderOffsets };
}

const editableFields = {
  dealName: "dealName",
  firstName: "firstName",
  lastName: "lastName",
  phone: "phoneNumber",
  email: "email",
  role: "role",
  studyAbroadPlan: "studyAbroadPlan",
  source: "sourceId",
  originalSourceText: "originalSourceText",
  sourceDetails: "sourceDetails",
  utmTags: "utmTags",
  displayName: "displayName",
  studentName: "studentName",
  city: "cityOverride",
  grade: "gradeOverride",
  targetCountryIds: "targetCountriesOverride",
  branchCode: "branchCode",
  inquiryType: "inquiryType",
  contactChannel: "contactChannel",
  schoolName: "schoolName",
  admissionYear: "admissionYear",
  decisionParticipants: "decisionParticipants",
  familyInterestConfirmed: "familyInterestConfirmed",
  inquiryRequest: "inquiryRequest",
  qualification: "qualification",
} as const satisfies Record<keyof UpdateSalesLeadDto, keyof Lead>;

function nextDealAction(lead: Prisma.LeadGetPayload<{ include: ReturnType<typeof ownedLeadDetailInclude> }>) {
  if (lead.assignedSalesManagerId === null) return null;
  const calls = lead.expertCalls.filter(
    call => call.salesManagerId === lead.assignedSalesManagerId && (call.status === "CONFIRMED" || (call.status === "REQUESTED" && !call.shortNotice)),
  );
  const actions: { kind: "TASK" | "CALLBACK" | "CONSULTATION"; id: number; title: string; dueAt: Date }[] = [
    ...lead.tasks
      .filter(
        task =>
          task.assigneeId === lead.assignedSalesManagerId &&
          task.completedAt === null &&
          task.cancelledAt === null &&
          !(task.automationKey?.endsWith(":MEETING") && calls.some(call => call.id === task.expertCallId)),
      )
      .map(task => ({ kind: "TASK" as const, id: task.id, title: task.title, dueAt: task.dueAt })),
    ...lead.callbacks
      .filter(callback => callback.status === "SCHEDULED" && callback.salesManagerId === lead.assignedSalesManagerId)
      .map(callback => ({ kind: "CALLBACK" as const, id: callback.id, title: "Перезвон", dueAt: callback.scheduledFor })),
    ...calls.map(call => ({ kind: "CONSULTATION" as const, id: call.id, title: "Консультация", dueAt: call.startTime })),
  ];
  return actions.sort((a, b) => +a.dueAt - +b.dueAt || a.kind.localeCompare(b.kind) || a.id - b.id)[0] ?? null;
}

function ownedLeadDetail(
  lead: Prisma.LeadGetPayload<{ include: ReturnType<typeof ownedLeadDetailInclude> }>,
  questionnaire?: QuestionnaireRow,
  countries: Map<number, Country> = new Map(),
) {
  const tasks = lead.tasks.filter(task => task.assigneeId !== null && task.assigneeId === lead.assignedSalesManagerId);
  const next = tasks.find(task => task.completedAt === null);
  return presentDeal(
    {
      ...lead,
      tasks,
      submissions: lead.submissions.filter(submission => submission.schemaVersion !== REPEAT_INQUIRY_SCHEMA_VERSION),
      repeatInquiries: lead.submissions.filter(submission => submission.schemaVersion === REPEAT_INQUIRY_SCHEMA_VERSION),
      nextAction: nextDealAction(lead),
      nextTask: next ? { id: next.id, title: next.title, dueAt: next.dueAt } : null,
      taskProgress: { total: tasks.length, completed: tasks.filter(task => task.completedAt !== null).length },
    },
    questionnaire,
    countries,
  );
}

function latestQuestionnaireIds(lead: { submissions: { id: number; schemaVersion: string | null }[] }) {
  const submission = lead.submissions.find(item => item.schemaVersion !== REPEAT_INQUIRY_SCHEMA_VERSION);
  return submission ? [submission.id] : [];
}

/** Persists Sales lead transitions atomically and scopes reads to manager visibility. */
@Injectable()
export class SalesLeadRepository {
  constructor(private readonly prisma: PrismaService) {}

  /** Paginates visible leads with deterministic latest snapshots and safe contact or ID search. */
  async list(managerId: number, query: SalesLeadQueryDto) {
    const readAll = await this.authorizeRead(managerId);
    const [{ ids, total }] = await this.prisma.$queryRaw<{ ids: number[]; total: number }[]>(Prisma.sql`
      ${matchingSalesLeads(query, false, readAll)}
      SELECT (SELECT ARRAY(SELECT id FROM matched ORDER BY "createdAt" DESC, id DESC LIMIT ${query.limit} OFFSET ${(query.page - 1) * query.limit})) AS ids,
        COUNT(*)::int AS total FROM matched
    `);
    if (!ids.length) return { data: [], total };
    const data = await this.prisma.lead.findMany({
      where: {
        id: { in: ids },
        deletedAt: null,
        ...(readAll ? {} : managerVisibleDeals),
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      include: salesLeadListInclude,
    });

    const fullCards = readAll ? data : data.filter(lead => lead.assignedSalesManagerId !== null);
    const [display, taskSummaries] = await Promise.all([
      dealPageDisplay(this.prisma, fullCards),
      this.taskSummaries(
        managerId,
        fullCards.map(lead => lead.id),
        this.prisma,
        "dealOwner",
      ),
    ]);
    return {
      data: data.map(lead => {
        if (!readAll && lead.assignedSalesManagerId === null) return salesQueuePreview(lead);
        const tasks = taskSummaries.get(lead.id);
        return {
          ...display.get(lead.id)!,
          nextAction: tasks?.actionId != null ? { kind: tasks.actionKind, id: tasks.actionId, title: tasks.actionTitle, dueAt: tasks.actionDueAt } : null,
          nextTask: tasks?.taskId != null ? { id: tasks.taskId, title: tasks.title, dueAt: tasks.dueAt } : null,
          taskProgress: taskProgress(tasks),
        };
      }),
      total,
    };
  }

  async listTasks(managerId: number, query: SalesTasksQueryDto, dueAt: { gte?: Date; lt?: Date }, expert = false) {
    const { page, limit, skip } = pageBounds(query);
    const where: Prisma.LeadTaskWhereInput = {
      assigneeId: managerId,
      cancelledAt: null,
      lead: expert ? { deletedAt: null } : { assignedSalesManagerId: managerId, deletedAt: null },
      ...(expert
        ? {
            OR: [{ lead: { assignedExpertUserId: managerId } }, { automationKey: { startsWith: "CALL:", endsWith: ":BRIEF" }, expertCall: { expertUserId: managerId } }],
          }
        : {}),
      dueAt,
      completedAt: query.completed === undefined ? undefined : query.completed ? { not: null } : null,
    };
    return this.prisma.$transaction(
      async tx => {
        const tasks = await tx.leadTask.findMany({ where, orderBy: taskOrder, skip, take: limit, include: { lead: { select: taskLeadSelect } } });
        const total = await tx.leadTask.count({ where });
        const leads = [...new Map(tasks.map(task => [task.leadId, task.lead] as const)).values()];
        const display = await dealPageDisplay(tx, leads);
        const summaries = await this.taskSummaries(
          managerId,
          leads.map(lead => lead.id),
          tx,
          expert ? "expert" : "manager",
        );
        return {
          data: tasks.map(({ lead, ...task }) => {
            const { city, dealName } = display.get(lead.id)!;
            const { id, displayName, studentName, role, status, salesStage, branchCode } = lead;
            return { ...task, lead: { id, displayName, studentName, role, status, salesStage, branchCode, city, title: dealName, taskProgress: taskProgress(summaries.get(id)) } };
          }),
          meta: { page, limit, total, totalPages: Math.ceil(total / limit) },
        };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
  }

  createTask(leadId: number, managerId: number, values: { title: string; dueAt: Date; reminderOffsets?: number[]; requestId?: string }, purpose?: "CONTACT" | "INTERNAL") {
    return leadTransaction(this.prisma, async tx => {
      const lead = await tx.lead.findFirst({
        where: { id: leadId, assignedSalesManagerId: managerId, deletedAt: null },
        select: { id: true, phoneNumber: true, email: true, activePauseId: true },
      });
      if (!lead) throw new NotFoundException("Lead not found");
      const requestId = values.requestId?.toLowerCase();
      const request = {
        actorId: managerId,
        title: values.title,
        dueAt: values.dueAt.toISOString(),
        reminderOffsets: values.reminderOffsets ?? DEFAULT_TASK_REMINDER_OFFSETS,
        purpose: purpose ?? null,
      };
      if (requestId) {
        const existing = await tx.leadTask.findUnique({ where: { leadId_requestId: { leadId, requestId } } });
        if (existing) {
          const activity = await tx.leadActivity.findFirst({
            where: { leadId, type: LEAD_ACTIVITY.TASK_CREATED, metadata: { path: ["taskId"], equals: existing.id } },
            select: { metadata: true },
          });
          if (!isDeepStrictEqual((activity?.metadata as { request?: unknown } | null)?.request, request))
            throw new ConflictException("This request ID was used for another task request");
          return existing;
        }
      }
      if (purpose !== "INTERNAL") {
        assertDealNotPaused(lead);
        await assertContactAllowed(tx, lead);
      }
      const task = await tx.leadTask.create({
        data: { leadId, assigneeId: managerId, ...values, requestId, reminderOffsets: request.reminderOffsets, ...(purpose === "CONTACT" ? { contactTask: true } : {}) },
      });
      await tx.leadActivity.create({
        data: { leadId, actorUserId: managerId, type: LEAD_ACTIVITY.TASK_CREATED, metadata: { taskId: task.id, requestId, request, ...taskSnapshot(task) } },
      });
      return task;
    });
  }

  updateTask(leadId: number, managerId: number, taskId: number, edit: TaskEdit, expert = false) {
    return leadTransaction(this.prisma, async tx => {
      const task = await this.requireOwnedTask(tx, leadId, managerId, taskId, expert);
      if (task.automationKey?.startsWith("CALL:") && task.automationKey.endsWith(":BRIEF") && edit.completed !== undefined) {
        throw new ConflictException("The brief task is completed by submitting the consultation brief");
      }
      if (task.automationKey?.startsWith(PAUSE_RETURN_PREFIX) && edit.completed !== undefined) {
        throw new ConflictException("Record the return through the deal resume workflow");
      }
      if (task.automationKey?.startsWith(PAYMENT_CONTROL_TASK_PREFIX) && edit.completed !== undefined) {
        throw new ConflictException("Record the contact outcome separately; verified payments close the payment task");
      }
      const title = edit.title ?? task.title;
      const dueAt = edit.dueAt ?? task.dueAt;
      const remindersChanged = edit.reminderOffsets !== undefined && !isDeepStrictEqual(edit.reminderOffsets, task.reminderOffsets);
      if (task.automationKey !== null && edit.reminderOffsets !== undefined) throw new ConflictException("Automatic task reminders are managed by the workflow");
      const changedDetails = title !== task.title || dueAt.getTime() !== task.dueAt.getTime();
      if (task.automationKey !== null && changedDetails) throw new ConflictException("The title and deadline of an automatic task are managed by the workflow");

      const completedAt = edit.completed === undefined ? task.completedAt : edit.completed ? (task.completedAt ?? new Date()) : null;
      if (!changedDetails && !remindersChanged && completedAt === task.completedAt) return { task, changed: false };
      if (!expert && isSalesOutreachTask(task) && (changedDetails || completedAt === null)) {
        const lead = await tx.lead.findUniqueOrThrow({ where: { id: leadId }, select: { phoneNumber: true, email: true, activePauseId: true } });
        assertDealNotPaused(lead);
        await assertContactAllowed(tx, lead);
      }
      const updated = await tx.leadTask.update({ where: { id: taskId }, data: { title, dueAt, completedAt, reminderOffsets: edit.reminderOffsets } });
      if (completedAt && task.automationKey?.startsWith("CALL:") && /:CONFIRM_(DAY_BEFORE|TWO_HOURS_BEFORE|NOW)$/.test(task.automationKey)) {
        await tx.notificationLog.updateMany({
          where: { leadId, deliveryKey: `${task.automationKey}:REMINDER`, status: "PENDING" },
          data: { status: "CANCELLED" },
        });
      }
      await tx.leadActivity.create({
        data: { leadId, actorUserId: managerId, type: LEAD_ACTIVITY.TASK_UPDATED, metadata: { taskId, before: taskSnapshot(task), after: taskSnapshot(updated) } },
      });
      return { task: updated, changed: true };
    });
  }

  removeTask(leadId: number, managerId: number, taskId: number) {
    return leadTransaction(this.prisma, async tx => {
      const task = await this.requireOwnedTask(tx, leadId, managerId, taskId);
      if (task.automationKey !== null && task.automationKey !== FIRST_CONTACT_TASK) throw new ConflictException("Automatic tasks are managed by the workflow");
      await tx.leadTask.update({ where: { id: taskId }, data: { cancelledAt: new Date() } });
      await tx.leadActivity.create({
        data: { leadId, actorUserId: managerId, type: LEAD_ACTIVITY.TASK_DELETED, metadata: { taskId, ...taskSnapshot(task) } },
      });
    });
  }

  private async requireOwnedTask(tx: Prisma.TransactionClient, leadId: number, managerId: number, taskId: number, expert = false) {
    const task = await tx.leadTask.findFirst({
      where: {
        id: taskId,
        leadId,
        assigneeId: managerId,
        cancelledAt: null,
        lead: { ...(expert ? { assignedExpertUserId: managerId } : { assignedSalesManagerId: managerId }), deletedAt: null },
      },
    });
    if (!task) throw new NotFoundException("Task not found");
    return task;
  }

  async cities(managerId: number, query: SalesLeadFiltersDto) {
    await this.authorizeRead(managerId);
    return this.prisma.$queryRaw<{ city: string; count: number }[]>(Prisma.sql`
      ${matchingSalesLeads(query, true)}
      SELECT min(city) AS city, count(*)::int AS count
      FROM matched WHERE city IS NOT NULL
      GROUP BY lower(city COLLATE "und-x-icu")
      ORDER BY count DESC, min(city) COLLATE "und-x-icu"
    `);
  }

  /** Deal cards summarize the owner's work. Personal task lists summarize the requesting user's work. */
  private async taskSummaries(managerId: number, leadIds: number[], db: Pick<Prisma.TransactionClient, "$queryRaw">, scope: "dealOwner" | "expert" | "manager") {
    if (!leadIds.length) return new Map<number, TaskSummaryRow>();
    const expertAccess =
      scope === "expert"
        ? Prisma.sql`AND (
      lead."assignedExpertUserId" = ${managerId} OR (
        task."automationKey" LIKE 'CALL:%:BRIEF' AND EXISTS (
          SELECT 1 FROM public."LeadExpertCall" call WHERE call.id = task."expertCallId" AND call."expertUserId" = ${managerId}
        )
      )
    )`
        : Prisma.empty;
    const salesAccess = scope === "manager" ? Prisma.sql`AND lead."assignedSalesManagerId" = ${managerId}` : Prisma.empty;
    const assignee = scope === "dealOwner" ? Prisma.sql`lead."assignedSalesManagerId"` : Prisma.sql`${managerId}`;
    const rows = await db.$queryRaw<TaskSummaryRow[]>(Prisma.sql`
      SELECT lead.id AS "leadId", counts.completed, counts.total, next_task.id AS "taskId", next_task.title, next_task."dueAt",
        next_action.id AS "actionId", next_action.kind AS "actionKind", next_action.title AS "actionTitle", next_action."dueAt" AS "actionDueAt"
      FROM public."Lead" lead
      CROSS JOIN LATERAL (
        SELECT COUNT(*)::int AS total, (COUNT(*) FILTER (WHERE task."completedAt" IS NOT NULL))::int AS completed
        FROM public."LeadTask" task
        WHERE task."leadId" = lead.id AND task."assigneeId" = ${assignee} AND task."cancelledAt" IS NULL ${expertAccess}
      ) counts
      LEFT JOIN LATERAL (
        SELECT task.id, task.title, task."dueAt"
        FROM public."LeadTask" task
        WHERE task."leadId" = lead.id AND task."assigneeId" = ${assignee} AND task."completedAt" IS NULL AND task."cancelledAt" IS NULL ${expertAccess}
        ORDER BY task."dueAt", task.id
        LIMIT 1
      ) next_task ON true
      LEFT JOIN LATERAL (
        SELECT * FROM (
          SELECT task.id, 'TASK' AS kind, task.title, task."dueAt"
          FROM "LeadTask" task WHERE task."leadId" = lead.id AND task."assigneeId" = ${assignee}
            AND task."completedAt" IS NULL AND task."cancelledAt" IS NULL ${expertAccess}
            AND NOT (COALESCE(task."automationKey", '') LIKE 'CALL:%:MEETING' AND EXISTS (
              SELECT 1 FROM "LeadExpertCall" c WHERE c.id=task."expertCallId" AND c."salesManagerId"=${assignee}
                AND (c.status='CONFIRMED' OR (c.status='REQUESTED' AND NOT c."shortNotice"))
            ))
          UNION ALL
          SELECT c.id, 'CALLBACK', 'Перезвон', c."scheduledFor" FROM "LeadCallback" c
          WHERE c."leadId"=lead.id AND c."salesManagerId"=${assignee} AND c.status='SCHEDULED'
          UNION ALL
          SELECT c.id, 'CONSULTATION', 'Консультация', c."startTime" FROM "LeadExpertCall" c
          WHERE c."leadId"=lead.id AND c."salesManagerId"=${assignee}
            AND (c.status='CONFIRMED' OR (c.status='REQUESTED' AND NOT c."shortNotice"))
        ) actions ORDER BY "dueAt", kind, id LIMIT 1
      ) next_action ON true
      WHERE lead.id IN (${Prisma.join(leadIds)}) ${salesAccess} AND lead."deletedAt" IS NULL
    `);
    return new Map(rows.map(row => [row.leadId, row]));
  }

  /** Counts lead statuses in one query. */
  async summary(managerId: number) {
    await this.authorizeRead(managerId);
    const statuses = [
      LeadStatus.NEW,
      LeadStatus.CALL_SCHEDULED,
      LeadStatus.RECALL,
      LeadStatus.REJECTED,
      LeadStatus.OFFICE_INVITED,
      LeadStatus.CONTRACT_PENDING,
      LeadStatus.CONVERTED,
    ];
    const counts = await this.prisma.lead.groupBy({
      by: ["status"],
      where: { deletedAt: null, ...managerVisibleDeals },
      _count: { _all: true },
    });
    const summary = Object.fromEntries(statuses.map(status => [status, 0])) as Record<LeadStatus, number>;
    for (const row of counts) summary[row.status] = row._count._all;
    return summary;
  }

  private async authorizeRead(actorId: number, db: Prisma.TransactionClient = this.prisma) {
    const actor = await db.user.findFirst({
      where: {
        id: actorId,
        deletedAt: null,
        role: {
          deletedAt: null,
          OR: [
            { code: SALES_MANAGER_ROLE, permissions: { some: { code: LEAD_PERMISSION.READ_UNASSIGNED, deletedAt: null } } },
            { code: { in: [SALES_DIRECTOR_ROLE, COMPANY_DIRECTOR_ROLE] }, permissions: { some: { code: LEAD_PERMISSION.READ_REPORTS, deletedAt: null } } },
          ],
        },
      },
      select: { role: { select: { code: true } } },
    });
    if (!actor) throw new ForbiddenException("Sales deal read permission required");
    return actor.role.code !== SALES_MANAGER_ROLE;
  }

  private async card(lead: Parameters<typeof ownedLeadDetail>[0], db: Prisma.TransactionClient, questionnaire?: QuestionnaireRow) {
    const countries = await countryRows(db, salesCountryIds(lead.targetCountriesOverride ?? questionnaire?.countries));
    return ownedLeadDetail(lead, questionnaire, countries);
  }

  /** Loads the same card within creation's transaction, without requiring a separate read grant. */
  async findCreatedDetail(leadId: number, managerId: number, db: Prisma.TransactionClient) {
    const lead = await db.lead.findFirstOrThrow({ where: { id: leadId, assignedSalesManagerId: managerId, deletedAt: null }, include: ownedLeadDetailInclude(managerId) });
    const [questionnaire] = await questionnaireRows(db, latestQuestionnaireIds(lead));
    return this.card(lead, db, questionnaire);
  }

  /** Managers can read any assigned deal. Directors can also read full unassigned cards. */
  async findVisibleDetail(leadId: number, managerId: number) {
    const readAll = await this.authorizeRead(managerId);
    const lead = await this.prisma.lead.findFirst({
      where: { id: leadId, ...(readAll ? {} : { assignedSalesManagerId: { not: null } }), deletedAt: null },
      include: ownedLeadDetailInclude(),
    });
    if (!lead) return null;
    const [questionnaire] = await questionnaireRows(this.prisma, latestQuestionnaireIds(lead));
    return this.card(lead, this.prisma, questionnaire);
  }

  async updateDetails(leadId: number, managerId: number, dto: UpdateSalesLeadDto) {
    return leadTransaction(this.prisma, async tx => {
      const include = ownedLeadDetailInclude(managerId);
      const lead = await tx.lead.findFirst({ where: { id: leadId, assignedSalesManagerId: managerId, deletedAt: null }, include });
      if (!lead) throw new NotFoundException("Lead not found");
      const values = { ...dto };
      if (dto.phone !== undefined && dto.phone !== null) {
        const phone = normalizePhoneNumber(dto.phone);
        if (!phone) throw new BadRequestException("Provide a valid phone");
        values.phone = phone;
      }
      if (dto.email) values.email = dto.email.trim().toLowerCase();
      if (
        (dto.phone !== undefined || dto.email !== undefined) &&
        !(values.phone === undefined ? lead.phoneNumber : values.phone) &&
        !(values.email === undefined ? lead.email : values.email)
      ) {
        throw new BadRequestException("Provide a valid phone or email");
      }
      if (dto.firstName !== undefined || dto.lastName !== undefined) {
        values.displayName =
          [dto.firstName === undefined ? lead.firstName : dto.firstName, dto.lastName === undefined ? lead.lastName : dto.lastName].filter(Boolean).join(" ") || null;
      }
      let sourceId = lead.sourceId;
      if (dto.source !== undefined) {
        if (dto.source === null) sourceId = lead.originSourceId;
        else {
          const source = await tx.leadSource.findUnique({ where: { code: dto.source } });
          if (!source?.isActive) throw new BadRequestException("Lead source is not active");
          sourceId = source.id;
        }
      }
      if (
        dto.targetCountryIds?.length &&
        (dto.targetCountryIds.length > 1 || (await tx.country.count({ where: { id: { in: dto.targetCountryIds } } })) !== dto.targetCountryIds.length)
      ) {
        throw new BadRequestException("Select one existing country");
      }
      const keys = (Object.keys(editableFields) as (keyof UpdateSalesLeadDto)[]).filter(
        key => values[key] !== undefined && !isDeepStrictEqual(key === "source" ? sourceId : values[key], lead[editableFields[key]]),
      );
      const [questionnaire] = await questionnaireRows(tx, latestQuestionnaireIds(lead));
      const before = await this.card(lead, tx, questionnaire);
      if (!keys.length) return { lead: before, changed: false };
      const data = Object.fromEntries(
        keys.map(key => [editableFields[key], key === "source" ? sourceId : key === "targetCountryIds" && values[key] === null ? Prisma.DbNull : values[key]]),
      );
      const updated = await tx.lead.update({ where: { id: leadId }, data, include });
      const after = await this.card(updated, tx, questionnaire);
      const value = (card: typeof before, key: keyof UpdateSalesLeadDto) => (key === "phone" ? card.phoneNumber : card[key]);
      await tx.leadActivity.create({
        data: {
          leadId,
          actorUserId: managerId,
          type: LEAD_ACTIVITY.DETAILS_UPDATED,
          metadata: { changes: Object.fromEntries(keys.map(key => [key, { from: value(before, key), to: value(after, key) }])) },
        },
      });
      return { lead: after, changed: true };
    });
  }

  changeStage(leadId: number, managerId: number, dto: ChangeSalesStageDto) {
    return leadTransaction(this.prisma, async tx => {
      const include = ownedLeadDetailInclude(managerId);
      const existing = await tx.lead.findFirst({ where: { id: leadId, assignedSalesManagerId: managerId, deletedAt: null }, include });
      if (!existing) throw new NotFoundException("Lead not found");
      const { salesStage, expectedStage } = dto;
      const [questionnaire] = await questionnaireRows(tx, latestQuestionnaireIds(existing));
      if (existing.salesStage === salesStage) {
        if (salesStage === "CONSULTATION_SCHEDULED" && dto.consultationDate && new Date(dto.consultationDate).getTime() !== existing.consultationDate?.getTime()) {
          if (expectedStage !== undefined && expectedStage !== existing.salesStage) throw new ConflictException("The deal changed stage. Refresh and retry.");
          const consultationDate = new Date(dto.consultationDate);
          const updated = await tx.lead.update({ where: { id: leadId }, data: { consultationDate } });
          await tx.leadActivity.create({
            data: {
              leadId,
              actorUserId: managerId,
              type: LEAD_ACTIVITY.DETAILS_UPDATED,
              metadata: { changes: { consultationDate: { from: existing.consultationDate?.toISOString() ?? null, to: consultationDate.toISOString() } } },
            },
          });
          return { lead: await this.card({ ...existing, ...updated }, tx, questionnaire), changed: true, cancelledExpertCalls: [] };
        }
        return { lead: await this.card(existing, tx, questionnaire), changed: false, cancelledExpertCalls: [] };
      }
      if (expectedStage !== undefined && expectedStage !== existing.salesStage) throw new ConflictException("The deal changed stage. Refresh and retry.");

      const reason = dto.reason?.trim();
      if (salesStage === "CLOSED_LOST") {
        const closed = await this.rejectOwned(tx, existing, managerId, reason, dto.closeReasonCode);
        return { ...closed, lead: await this.card(closed.lead, tx, questionnaire), changed: true };
      }

      const booking = existing.expertCalls.find(call => call.status === "CONFIRMED" || (call.status === "REQUESTED" && !call.shortNotice));
      const consultationDate = dto.consultationDate ? new Date(dto.consultationDate) : (booking?.startTime ?? existing.consultationDate);
      const card = await this.card(existing, tx, questionnaire);
      assertSalesStageFields(card, salesStage, reason, consultationDate);
      const reopening = existing.salesStage === "CLOSED_LOST" || existing.status === LeadStatus.REJECTED;
      const reopenedStatus = booking
        ? booking.format === "OFFICE"
          ? LeadStatus.OFFICE_INVITED
          : LeadStatus.CALL_SCHEDULED
        : existing.expertCalls.some(call => call.status === "COMPLETED" && call.outcome === "FOLLOW_UP")
          ? LeadStatus.RECALL
          : LeadStatus.NEW;
      const updated = await tx.lead.update({
        where: { id: leadId },
        data: {
          salesStage,
          ...(salesStage === "CONSULTATION_SCHEDULED" ? { consultationDate } : {}),
          ...(reopening ? { rejectedAt: null, rejectionReason: null } : {}),
          ...(existing.status === LeadStatus.REJECTED ? leadStatusUpdate(existing.status, reopenedStatus) : {}),
        },
      });
      await recordSalesStageChange(tx, existing, managerId, salesStage, reason, {
        manual: true,
        ...(salesStage === "CONSULTATION_SCHEDULED" && consultationDate ? { consultationDate: consultationDate.toISOString() } : {}),
      });
      return { lead: await this.card({ ...existing, ...updated }, tx, questionnaire), changed: true, cancelledExpertCalls: [] };
    });
  }

  acceptOffer(leadId: number, managerId: number, dto: AcceptSalesOfferDto, dueAt: Date) {
    const offer = { packageName: dto.packageName, amount: dto.amount, currency: dto.currency, nextStep: dto.nextStep, nextActionAt: dueAt.toISOString() };
    return leadTransaction(this.prisma, async tx => {
      const lead = await tx.lead.findFirst({ where: { id: leadId, assignedSalesManagerId: managerId, deletedAt: null } });
      if (!lead) throw new NotFoundException("Lead not found");
      const current = await findRecordedContractOffer(tx, leadId);
      if (current && (current.amount !== offer.amount || current.currency !== offer.currency)) {
        throw new ConflictException("Use the approved contract price-change workflow");
      }
      if (current) {
        const accepted = await tx.leadActivity.findFirst({
          where: { leadId, ...acceptedContractOfferActivity },
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          select: { metadata: true },
        });
        const evidence = (accepted?.metadata as { evidence?: { offer?: object } } | null)?.evidence;
        const effective = evidence?.offer && { ...evidence.offer, amount: current?.amount, currency: current?.currency };
        if (isDeepStrictEqual(effective, offer)) return { lead: { id: lead.id, salesStage: lead.salesStage }, changed: false };
        const previousAmount = (evidence?.offer as { amount?: number } | undefined)?.amount;
        if (lead.salesStage !== "CONSULTATION_COMPLETED" && (!current.priceChangeId || previousAmount === current.amount)) {
          throw new ConflictException("Another offer is already recorded as agreed for this deal");
        }
      }
      if (lead.salesStage === "CLOSED_LOST" || lead.contractId || lead.status === "CONVERTED" || lead.status === "REJECTED")
        throw new ConflictException("A held consultation and an active unsigned deal are required before agreeing an offer");
      if (
        current &&
        (lead.legacyPrepaymentMarker ||
          (await tx.leadContractDraft.findFirst({ where: { leadId, signedAt: { not: null } }, select: { leadId: true } })) ||
          (await tx.leadPaymentReceipt.findFirst({ where: { leadId, ...confirmedLeadReceipt(new Date()), amount: { gt: 0 } }, select: { id: true } })))
      ) {
        throw new ConflictException("A signed contract or recorded payment prevents revising the agreed offer");
      }
      if (dueAt <= new Date()) throw new BadRequestException("The agreed next action must have a future deadline");
      const call = await tx.leadExpertCall.findFirst({
        where: { leadId, ...completedCalls(new Date()) },
        orderBy: [{ completedAt: "desc" }, { id: "desc" }],
        select: { id: true },
      });
      if (!call) throw new ConflictException("A held consultation is required before agreeing an offer");
      const taskDetails = { leadId, assigneeId: managerId, title: offer.nextStep, dueAt };
      const task =
        lead.activePauseId || (await isContactRestricted(tx, lead))
          ? null
          : ((await tx.leadTask.findFirst({ where: { ...taskDetails, completedAt: null, cancelledAt: null }, orderBy: { id: "asc" } })) ??
            (await tx.leadTask.create({ data: { ...taskDetails, contactTask: true } })));
      const updated = await tx.lead.update({ where: { id: leadId }, data: { salesStage: "POTENTIAL_CLIENT" }, select: { id: true, salesStage: true } });
      await recordSalesStageChange(tx, lead, managerId, "POTENTIAL_CLIENT", "OFFER_ACCEPTED", { offer, callId: call.id, taskId: task?.id ?? null });
      return { lead: updated, changed: true };
    });
  }

  confirmPrepayment(leadId: number, actorId: number, installmentId: string) {
    return leadTransaction(this.prisma, async tx => {
      const { lead, receipt } = await this.recordedPrepayment(tx, leadId, actorId);
      if (receipt.installmentId !== installmentId) throw new ConflictException("Select the first recorded positive receipt for this deal");
      if (lead.salesStage === "PREPAYMENT_RECEIVED") return { managerId: lead.assignedSalesManagerId, changed: false };
      await tx.lead.update({ where: { id: leadId }, data: { salesStage: "PREPAYMENT_RECEIVED" } });
      await recordSalesStageChange(tx, lead, actorId, "PREPAYMENT_RECEIVED", "PREPAYMENT_CONFIRMED", receipt);
      return { managerId: lead.assignedSalesManagerId, changed: true };
    });
  }

  prepayment(leadId: number, actorId: number) {
    return leadTransaction(this.prisma, async tx => {
      const { lead, receipt } = await this.recordedPrepayment(tx, leadId, actorId);
      return { id: leadId, salesStage: lead.salesStage, ...receipt };
    });
  }

  private async recordedPrepayment(tx: Prisma.TransactionClient, leadId: number, actorId: number) {
    const director = await tx.user.findFirst({
      where: {
        id: actorId,
        deletedAt: null,
        role: { code: SALES_DIRECTOR_ROLE, deletedAt: null, permissions: { some: { code: LEAD_PERMISSION.CONFIRM_PREPAYMENT, deletedAt: null } } },
      },
      select: { id: true },
    });
    if (!director) throw new ForbiddenException("Sales prepayment confirmation permission required");
    const lead = await tx.lead.findFirst({
      where: { id: leadId, deletedAt: null },
      select: { id: true, salesStage: true, status: true, assignedSalesManagerId: true, contract: { select: { id: true, currency: true } } },
    });
    if (!lead) throw new NotFoundException("Lead not found");
    if (lead.salesStage === "CLOSED_LOST" || lead.status === LeadStatus.REJECTED) throw new ConflictException("The deal needs an eligible contract receipt");
    const now = new Date();
    const [verified, recorded] = await Promise.all([
      tx.leadPaymentReceipt.findFirst({
        where: { leadId, ...confirmedLeadReceipt(now), ...(lead.contract && { currency: lead.contract.currency }) },
        orderBy: [{ paidAt: "asc" }, { id: "asc" }],
        select: { id: true, amount: true, currency: true, paidAt: true, registeredById: true },
      }),
      lead.contract &&
        tx.contractInstallment.findFirst({
          where: { contractId: lead.contract.id, amount: { gt: 0 }, paidAt: { lte: now }, confirmedAt: { lte: now }, confirmedByUserId: { not: null } },
          orderBy: [{ paidAt: "asc" }, { number: "asc" }],
          select: { id: true, paidAt: true, amount: true, confirmedByUserId: true },
        }),
    ]);
    if (verified && (!recorded?.paidAt || verified.paidAt < recorded.paidAt)) {
      return {
        lead,
        receipt: {
          contractId: lead.contract?.id ?? null,
          installmentId: verified.id,
          amount: verified.amount.toString(),
          currency: verified.currency,
          paidAt: verified.paidAt.toISOString(),
          receiptRecordedByUserId: verified.registeredById,
        },
      };
    }
    if (!lead.contract || !recorded?.paidAt) throw new ConflictException("The deal has no recorded positive receipt");
    return {
      lead,
      receipt: {
        contractId: lead.contract.id,
        installmentId: recorded.id,
        amount: recorded.amount.toString(),
        currency: lead.contract.currency,
        paidAt: recorded.paidAt.toISOString(),
        receiptRecordedByUserId: recorded.confirmedByUserId,
      },
    };
  }

  async findUnassignedPreview(leadId: number) {
    const lead = await this.prisma.lead.findFirst({
      where: { id: leadId, deletedAt: null, ...availableSalesPool },
      select: queuePreviewSelect,
    });
    return lead ? salesQueuePreview(lead) : null;
  }

  /** Checks ownership using only the lead ID, without loading questionnaire history. */
  findOwnedById(leadId: number, managerId: number) {
    return this.prisma.lead.findFirst({
      where: { id: leadId, assignedSalesManagerId: managerId, deletedAt: null },
      select: { id: true },
    });
  }

  /** Claims a pooled lead and records the initial assignment and stage change atomically. */
  async accept(leadId: number, managerId: number) {
    return leadTransaction(this.prisma, async tx => {
      const available = { id: leadId, deletedAt: null, ...availableSalesPool };
      const lead = await tx.lead.findFirst({ where: available, select: { acceptedAt: true, phoneNumber: true, email: true, salesStage: true } });
      if (!lead) return null;

      const claimedAt = new Date();
      const result = await tx.lead.updateMany({
        where: { ...available, acceptedAt: lead.acceptedAt },
        data: { assignedSalesManagerId: managerId, acceptedAt: lead.acceptedAt ?? claimedAt, salesStage: "ASSIGNED" },
      });

      if (result.count !== 1) return null;

      const dueAt = (await isContactRestricted(tx, lead)) ? null : await firstContactDueAt(tx, managerId, claimedAt);
      const activity = await tx.leadActivity.create({
        data: {
          leadId,
          actorUserId: managerId,
          type: LEAD_ACTIVITY.ACCEPTED,
          metadata: { managerId, salesStage: "ASSIGNED", taskId: null, firstContactDueAt: dueAt?.toISOString() ?? null },
        },
        select: { id: true },
      });
      await recordSalesStageChange(tx, { id: leadId, salesStage: lead.salesStage ?? "UNPROCESSED" }, managerId, "ASSIGNED");
      await recordInitialAssignment(tx, leadId, managerId, activity.id, claimedAt);

      const updated = await tx.lead.findUniqueOrThrow({ where: { id: leadId }, include: ownedLeadDetailInclude(managerId) });
      const [questionnaire] = await questionnaireRows(tx, latestQuestionnaireIds(updated));
      return this.card(updated, tx, questionnaire);
    });
  }

  /** Replaces the standalone callback and its reminder without changing the consultation. */
  async createCallback(leadId: number, managerId: number, scheduledFor: Date, comment?: string, reason?: LeadCallbackReason, requestId?: string) {
    return leadTransaction(this.prisma, async tx => {
      const owned = await this.requireMutableOwned(tx, leadId, managerId);
      requestId = requestId?.toLowerCase();
      const request = { actorId: managerId, scheduledFor: scheduledFor.toISOString(), comment: comment ?? null, reason: reason ?? null };
      if (requestId) {
        const callback = await tx.leadCallback.findUnique({ where: { leadId_requestId: { leadId, requestId } } });
        if (callback) {
          const activity = await tx.leadActivity.findFirst({
            where: { leadId, type: LEAD_ACTIVITY.CALLBACK_SCHEDULED, metadata: { path: ["callbackId"], equals: callback.id } },
            select: { metadata: true },
          });
          if (!isDeepStrictEqual((activity?.metadata as { request?: unknown } | null)?.request, request))
            throw new ConflictException("This request ID was used for another callback request");
          const lead = await tx.lead.findUniqueOrThrow({ where: { id: leadId }, include: ownedLeadDetailInclude(managerId) });
          return { lead: await this.card(lead, tx, (await questionnaireRows(tx, latestQuestionnaireIds(lead)))[0]), callback, notification: null };
        }
        if (scheduledFor <= new Date()) throw new BadRequestException("scheduledFor must be a future date");
      }
      if (owned.salesStage === "CLOSED_LOST" || owned.status === LeadStatus.REJECTED) throw new ConflictException("Reopen the deal before scheduling a callback");
      assertDealNotPaused(owned);
      await assertContactAllowed(tx, owned);
      const callbackReason = reason ?? owned.callbackReason;
      await tx.leadCallback.updateMany({
        where: { leadId, status: LeadCallbackStatus.SCHEDULED },
        data: { status: LeadCallbackStatus.CANCELLED, cancelledAt: new Date() },
      });
      await tx.notificationLog.updateMany({
        where: { leadId, userId: managerId, type: "LEAD_CALLBACK_REMINDER", status: "PENDING" },
        data: { status: "CANCELLED" },
      });

      const callback = await tx.leadCallback.create({
        data: { leadId, salesManagerId: managerId, scheduledFor, comment, reason: callbackReason, requestId },
      });
      const notification = await tx.notificationLog.create({
        data: {
          userId: managerId,
          leadId,
          channel: "IN_APP",
          type: "LEAD_CALLBACK_REMINDER",
          status: "PENDING",
          content: "",
          metadata: { callbackId: callback.id, params: { leadName: owned.displayName ?? null } },
          scheduledFor,
        },
      });
      const lead = await tx.lead.update({
        where: { id: leadId },
        data: {
          ...(["CALL_SCHEDULED", "OFFICE_INVITED"].includes(owned.status) ? {} : leadStatusUpdate(owned.status, LeadStatus.RECALL)),
          callbackReason,
          rejectedAt: null,
          rejectionReason: null,
        },
        include: ownedLeadDetailInclude(managerId),
      });
      await tx.leadActivity.create({
        data: {
          leadId,
          actorUserId: managerId,
          type: LEAD_ACTIVITY.CALLBACK_SCHEDULED,
          metadata: { callbackId: callback.id, scheduledFor: scheduledFor.toISOString(), requestId, request },
        },
      });

      return { lead: await this.card(lead, tx, (await questionnaireRows(tx, latestQuestionnaireIds(lead)))[0]), callback, notification };
    });
  }

  /** Edits an active callback; comment and reason changes preserve the existing reminder. */
  async updateCallback(
    callbackId: number,
    leadId: number,
    managerId: number,
    data: { scheduledFor?: Date; status?: LeadCallbackStatus; comment?: string; reason?: LeadCallbackReason },
  ) {
    return leadTransaction(this.prisma, async tx => {
      const owned = await this.requireMutableOwned(tx, leadId, managerId);
      if (data.status !== "CANCELLED") {
        assertDealNotPaused(owned);
        await assertContactAllowed(tx, owned);
      }
      const existing = await tx.leadCallback.findFirst({
        where: { id: callbackId, leadId, salesManagerId: managerId },
      });
      if (!existing) return { kind: "not_found" as const };
      if (existing.status !== LeadCallbackStatus.SCHEDULED) {
        return { kind: "not_editable" as const };
      }

      const status = data.status ?? existing.status;
      const scheduledFor = data.scheduledFor ?? existing.scheduledFor;
      const callback = await tx.leadCallback.update({
        where: { id: callbackId },
        data: {
          scheduledFor,
          comment: data.comment,
          ...(data.reason !== undefined ? { reason: data.reason } : {}),
          status,
          completedAt: status === LeadCallbackStatus.COMPLETED ? new Date() : null,
          cancelledAt: status === LeadCallbackStatus.CANCELLED ? new Date() : null,
        },
      });

      const reminderChanged = status !== LeadCallbackStatus.SCHEDULED || scheduledFor.getTime() !== existing.scheduledFor.getTime();
      if (reminderChanged)
        await tx.notificationLog.updateMany({
          where: { leadId, userId: managerId, type: "LEAD_CALLBACK_REMINDER", status: "PENDING" },
          data: { status: "CANCELLED" },
        });

      const notification =
        reminderChanged && status === LeadCallbackStatus.SCHEDULED
          ? await tx.notificationLog.create({
              data: {
                userId: managerId,
                leadId,
                channel: "IN_APP",
                type: "LEAD_CALLBACK_REMINDER",
                status: "PENDING",
                content: "",
                metadata: { callbackId, params: { leadName: owned.displayName ?? null } },
                scheduledFor,
              },
            })
          : null;

      await tx.leadActivity.create({
        data: {
          leadId,
          actorUserId: managerId,
          type: LEAD_ACTIVITY.CALLBACK_UPDATED,
          metadata: { callbackId, status, scheduledFor: scheduledFor.toISOString(), ...(data.reason !== undefined ? { reason: data.reason } : {}) },
        },
      });

      const lead =
        status === LeadCallbackStatus.SCHEDULED && data.reason === undefined
          ? await tx.lead.findUniqueOrThrow({ where: { id: leadId }, include: ownedLeadDetailInclude(managerId) })
          : await tx.lead.update({
              where: { id: leadId },
              data: {
                ...(status !== LeadCallbackStatus.SCHEDULED && !["CALL_SCHEDULED", "OFFICE_INVITED"].includes(owned.status)
                  ? leadStatusUpdate(owned.status, owned.assignedExpertUserId ? LeadStatus.RECALL : LeadStatus.NEW)
                  : {}),
                ...(data.reason !== undefined ? { callbackReason: data.reason } : {}),
              },
              include: ownedLeadDetailInclude(managerId),
            });

      return { kind: "updated" as const, callback, notification, lead };
    });
  }

  /** Closes an owned lead and cancels its active consultations, callbacks, and pending workflow reminders. */
  async reject(leadId: number, managerId: number, reason?: string, closeReasonCode?: "NO_ANSWER") {
    return leadTransaction(this.prisma, async tx => {
      const owned = await tx.lead.findFirst({ where: { id: leadId, assignedSalesManagerId: managerId, deletedAt: null } });
      if (!owned) throw new NotFoundException("Lead not found");
      return this.rejectOwned(tx, owned, managerId, reason, closeReasonCode);
    });
  }

  private async rejectOwned(tx: Prisma.TransactionClient, owned: Lead, managerId: number, reason?: string, closeReasonCode?: "NO_ANSWER") {
    const leadId = owned.id;
    if (owned.salesStage === "CLOSED_LOST" && (reason === undefined || owned.rejectionReason === reason)) {
      const lead = await tx.lead.findUniqueOrThrow({ where: { id: leadId }, include: ownedLeadDetailInclude(managerId) });
      return { lead, cancelledExpertCalls: [] };
    }
    if (closeReasonCode === "NO_ANSWER") await assertNoAnswerClosure(tx, owned);
    await endPauseForClosedDeal(tx, owned, managerId, new Date());
    await tx.leadTask.updateMany({
      where: {
        leadId,
        completedAt: null,
        cancelledAt: null,
        OR: [{ assigneeId: managerId }, salesOutreachTaskWhere],
      },
      data: { cancelledAt: new Date() },
    });
    await tx.leadCallback.updateMany({
      where: { leadId, status: LeadCallbackStatus.SCHEDULED },
      data: { status: LeadCallbackStatus.CANCELLED, cancelledAt: new Date() },
    });
    const cancelledExpertCalls = await this.cancelActiveExpertCalls(tx, leadId, managerId, "LEAD_REJECTED");
    await tx.notificationLog.updateMany({ where: { leadId, status: "PENDING", type: { not: LEAD_WAZZUP_INBOUND } }, data: { status: "CANCELLED" } });
    const lead = await tx.lead.update({
      where: { id: leadId },
      data: {
        ...(!owned.contractId && !["CONTRACT_PENDING", "CONVERTED"].includes(owned.status) ? leadStatusUpdate(owned.status, LeadStatus.REJECTED) : {}),
        salesStage: "CLOSED_LOST",
        consultationDate: null,
        activePauseId: null,
        rejectedAt: owned.rejectedAt ?? new Date(),
        rejectionReason: reason ?? null,
      },
      include: ownedLeadDetailInclude(managerId),
    });
    await tx.leadActivity.create({ data: { leadId, actorUserId: managerId, type: LEAD_ACTIVITY.REJECTED, metadata: { reason: reason ?? null } } });
    if (owned.salesStage !== "CLOSED_LOST") await recordSalesStageChange(tx, owned, managerId, "CLOSED_LOST", reason);
    return { lead, cancelledExpertCalls };
  }

  /** Rechecks ownership inside the transaction and prevents changes after contract preparation. */
  private async requireMutableOwned(tx: Prisma.TransactionClient, leadId: number, managerId: number) {
    const lead = await tx.lead.findFirst({ where: { id: leadId, assignedSalesManagerId: managerId, deletedAt: null } });
    if (!lead) throw new NotFoundException("Lead not found");
    if (lead.contractId || ["CONTRACT_PENDING", "CONVERTED"].includes(lead.status)) throw new ConflictException("Lead is already in the contract process");
    return lead;
  }

  /** Cancels active lead calls and linked meetings, recording an activity for each call. */
  private async cancelActiveExpertCalls(tx: Prisma.TransactionClient, leadId: number, actorUserId: number, reason: string) {
    const activeCalls = await tx.leadExpertCall.findMany({
      where: { leadId, status: { in: [LeadExpertCallStatus.REQUESTED, LeadExpertCallStatus.CONFIRMED] } },
      select: { id: true, expertUserId: true, meetingId: true },
    });
    if (activeCalls.length === 0) return activeCalls;

    const callIds = activeCalls.map(call => call.id);
    await tx.leadExpertCall.updateMany({
      where: { id: { in: callIds } },
      data: { status: LeadExpertCallStatus.CANCELLED },
    });
    await cancelConsultationWork(tx, leadId, callIds, new Date());

    const meetingIds = activeCalls.flatMap(call => (call.meetingId ? [call.meetingId] : []));
    if (meetingIds.length) {
      await tx.meeting.updateMany({ where: { id: { in: meetingIds } }, data: { status: MeetingStatus.CANCELLED } });
    }

    await tx.leadActivity.createMany({
      data: activeCalls.map(call => ({
        leadId,
        actorUserId,
        type: LEAD_ACTIVITY.EXPERT_CALL_CANCELLED,
        metadata: { callId: call.id, reason },
      })),
    });
    return activeCalls;
  }

  /** Reuse Sales read grants, with the existing assigned-expert/contract rules for shared materials. */
  async assertActivityReadAccess(actorId: number, leadId: number, db: Prisma.TransactionClient = this.prisma) {
    return this.activityAccess(actorId, leadId, db, "protected");
  }

  private async activityAccess(actorId: number, leadId: number, db: Prisma.TransactionClient, purpose: "timeline" | "protected") {
    const expert = await db.user.findFirst({
      where: { id: actorId, deletedAt: null, role: { code: "EXPERT", deletedAt: null, permissions: { some: { code: LEAD_PERMISSION.RESPOND_EXPERT_CALL, deletedAt: null } } } },
      select: { id: true },
    });
    const readAll = expert ? false : await this.authorizeRead(actorId, db);
    const lead = await db.lead.findFirst({
      where: {
        id: leadId,
        deletedAt: null,
        ...(expert ? { assignedExpertUserId: actorId } : readAll ? {} : { assignedSalesManagerId: purpose === "timeline" ? { not: null } : actorId }),
      },
      select: { assignedSalesManagerId: true, contractId: true },
    });
    if (!lead) throw new NotFoundException("Lead not found");
    if (expert && lead.contractId) await assertContractAccess(db, lead.contractId, actorId);
    return { expert: !!expert, colleague: !expert && !readAll && lead.assignedSalesManagerId !== actorId };
  }

  timeline(actorId: number, leadId: number, query: SalesTimelineQueryDto) {
    return leadTransaction(this.prisma, async tx => {
      const access = await this.activityAccess(actorId, leadId, tx, "timeline");
      return salesTimeline(tx, actorId, leadId, access, query);
    });
  }

  /** Lists enabled lead sources for Sales filtering and manual entry. */
  sources() {
    return this.prisma.leadSource.findMany({ where: { isActive: true }, orderBy: { name: "asc" } });
  }
}

export { salesLeadDetailInclude, salesLeadListInclude, salesManagerSelect };
