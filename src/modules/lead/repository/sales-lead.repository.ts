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
import { LEAD_ACTIVITY, LEAD_PERMISSION, PRIMARY_LEAD_SUBMISSIONS, REPEAT_INQUIRY_SCHEMA_VERSION, SALES_DIRECTOR_ROLE } from "../domain/lead.constants";
import { leadGradeFromAnswer } from "../domain/lead-city";
import { assignFirstContactTask, FIRST_CONTACT_TASK } from "../domain/first-contact-task";
import { salesLeadTitle, salesQueuePreview } from "../domain/sales-lead-display";
import { completedCalls, consultationOutcomeStage, recordSalesStageChange, salesStageEvidence } from "../domain/sales-stage-transition";
import { cancelConsultationWork } from "../domain/consultation-tasks";
import { cityAnswerJoin, gradeAnswer, matchingSalesLeads, questionnaireCity, snapshotLocale } from "./sales-lead-filters";

const salesManagerSelect = {
  id: true,
  firstname: true,
  lastname: true,
} as const;

const salesLeadListInclude = {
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
    where: PRIMARY_LEAD_SUBMISSIONS,
    orderBy: [{ receivedAt: "desc" as const }, { id: "desc" as const }],
    take: 1,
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

function ownedLeadDetailInclude(managerId: number) {
  return {
    ...salesLeadDetailInclude,
    tasks: { where: { assigneeId: managerId, cancelledAt: null }, orderBy: taskOrder },
  } satisfies Prisma.LeadInclude;
}

const taskLeadSelect = {
  id: true,
  displayName: true,
  studentName: true,
  role: true,
  cityOverride: true,
  status: true,
  salesStage: true,
  branchCode: true,
  submissions: { ...salesLeadListInclude.submissions, select: { id: true } },
} satisfies Prisma.LeadSelect;

const queuePreviewSelect = { id: true, status: true, createdAt: true } as const;

const withoutOpenMigrationReview = { NOT: { migrationReview: { is: { resolvedAt: null } } } } satisfies Prisma.LeadWhereInput;
const availableSalesPool = {
  assignedSalesManagerId: null,
  status: LeadStatus.NEW,
  ...withoutOpenMigrationReview,
  AND: [{ OR: [{ inquiryType: null }, { inquiryType: { not: "SCHOOL_BASE" } }] }, { OR: [{ salesStage: null }, { salesStage: { not: "SCHOOL_BASE" } }] }],
} satisfies Prisma.LeadWhereInput;

type TaskSummaryRow = { leadId: number; completed: number; total: number } & ({ taskId: number; title: string; dueAt: Date } | { taskId: null; title: null; dueAt: null });
type QuestionnaireRow = { id: number; city: string | null; locale: string | null; grade: Prisma.JsonValue; gradeAnswer: Prisma.JsonValue; countries: Prisma.JsonValue };
type TaskEdit = { title?: string; dueAt?: Date; completed?: boolean };

function taskProgress(summary?: { completed: number; total: number }) {
  return { completed: summary?.completed ?? 0, total: summary?.total ?? 0 };
}

function taskSnapshot(task: Pick<LeadTask, "title" | "dueAt" | "completedAt">) {
  return { title: task.title, dueAt: task.dueAt.toISOString(), completedAt: task.completedAt?.toISOString() ?? null };
}

const editableFields = {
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
  familyInterestConfirmed: "familyInterestConfirmed",
  inquiryRequest: "inquiryRequest",
  qualification: "qualification",
} as const satisfies Record<keyof UpdateSalesLeadDto, keyof Lead>;

function presentDeal<T extends Lead>(lead: T, questionnaire?: QuestionnaireRow) {
  const { cityOverride, gradeOverride, targetCountriesOverride, ...data } = lead;
  const city = cityOverride ?? questionnaire?.city ?? null;
  const grade = gradeOverride ?? (questionnaire ? leadGradeFromAnswer(questionnaire.grade, questionnaire.gradeAnswer, questionnaire.locale) : null);
  const countries = targetCountriesOverride ?? questionnaire?.countries;
  const targetCountryIds = Array.isArray(countries) ? countries.filter((id): id is number => typeof id === "number" && Number.isInteger(id) && id > 0) : [];
  return { ...data, city, grade, targetCountryIds, title: salesLeadTitle(lead, city) };
}

function ownedLeadDetail(lead: Prisma.LeadGetPayload<{ include: ReturnType<typeof ownedLeadDetailInclude> }>, questionnaire?: QuestionnaireRow) {
  const next = lead.tasks.find(task => task.completedAt === null);
  return presentDeal(
    {
      ...lead,
      submissions: lead.submissions.filter(submission => submission.schemaVersion !== REPEAT_INQUIRY_SCHEMA_VERSION),
      repeatInquiries: lead.submissions.filter(submission => submission.schemaVersion === REPEAT_INQUIRY_SCHEMA_VERSION),
      nextTask: next ? { id: next.id, title: next.title, dueAt: next.dueAt } : null,
      taskProgress: { total: lead.tasks.length, completed: lead.tasks.filter(task => task.completedAt !== null).length },
    },
    questionnaire,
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
    const [{ ids, total }] = await this.prisma.$queryRaw<{ ids: number[]; total: number }[]>(Prisma.sql`
      ${matchingSalesLeads(managerId, query)}
      SELECT (SELECT ARRAY(SELECT id FROM matched ORDER BY "createdAt" DESC, id DESC LIMIT ${query.limit} OFFSET ${(query.page - 1) * query.limit})) AS ids,
        COUNT(*)::int AS total FROM matched
    `);
    if (!ids.length) return { data: [], total };
    const data = await this.prisma.lead.findMany({
      where: { id: { in: ids }, deletedAt: null, OR: [{ assignedSalesManagerId: managerId }, availableSalesPool], ...(query.salesStage ? withoutOpenMigrationReview : {}) },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      include: salesLeadListInclude,
    });

    const owned = data.filter(lead => lead.assignedSalesManagerId === managerId);
    const submissionIds = owned.flatMap(lead => lead.submissions.map(submission => submission.id));
    const [questionnaires, taskSummaries] = await Promise.all([
      this.questionnaireRows(this.prisma, submissionIds),
      this.taskSummaries(
        managerId,
        owned.map(lead => lead.id),
      ),
    ]);
    const snapshots = new Map(questionnaires.map(row => [row.id, row] as const));
    return {
      data: data.map(lead => {
        if (lead.assignedSalesManagerId !== managerId) return salesQueuePreview(lead);
        const tasks = taskSummaries.get(lead.id);
        return {
          ...presentDeal(lead, snapshots.get(lead.submissions[0]?.id)),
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
      lead: { ...(expert ? { assignedExpertUserId: managerId } : { assignedSalesManagerId: managerId }), deletedAt: null },
      dueAt,
      completedAt: query.completed === undefined ? undefined : query.completed ? { not: null } : null,
    };
    return this.prisma.$transaction(
      async tx => {
        const tasks = await tx.leadTask.findMany({ where, orderBy: taskOrder, skip, take: limit, include: { lead: { select: taskLeadSelect } } });
        const total = await tx.leadTask.count({ where });
        const leads = [...new Map(tasks.map(task => [task.leadId, task.lead] as const)).values()];
        const questionnaires = await this.questionnaireRows(
          tx,
          leads.flatMap(lead => lead.submissions.map(submission => submission.id)),
        );
        const summaries = await this.taskSummaries(
          managerId,
          leads.map(lead => lead.id),
          tx,
          expert,
        );
        const cities = new Map(questionnaires.map(row => [row.id, row.city] as const));
        return {
          data: tasks.map(({ lead, ...task }) => {
            const { cityOverride, submissions, ...deal } = lead;
            const city = cityOverride ?? cities.get(submissions[0]?.id) ?? null;
            return { ...task, lead: { ...deal, city, title: salesLeadTitle(lead, city), taskProgress: taskProgress(summaries.get(lead.id)) } };
          }),
          meta: { page, limit, total, totalPages: Math.ceil(total / limit) },
        };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
  }

  createTask(leadId: number, managerId: number, values: { title: string; dueAt: Date }) {
    return leadTransaction(this.prisma, async tx => {
      const lead = await tx.lead.findFirst({ where: { id: leadId, assignedSalesManagerId: managerId, deletedAt: null }, select: { id: true } });
      if (!lead) throw new NotFoundException("Lead not found");
      const task = await tx.leadTask.create({ data: { leadId, assigneeId: managerId, ...values } });
      await tx.leadActivity.create({
        data: { leadId, actorUserId: managerId, type: LEAD_ACTIVITY.TASK_CREATED, metadata: { taskId: task.id, ...taskSnapshot(task) } },
      });
      return task;
    });
  }

  updateTask(leadId: number, managerId: number, taskId: number, edit: TaskEdit, expert = false) {
    return leadTransaction(this.prisma, async tx => {
      const task = await this.requireOwnedTask(tx, leadId, managerId, taskId, expert);
      const title = edit.title ?? task.title;
      const dueAt = edit.dueAt ?? task.dueAt;
      const changedDetails = title !== task.title || dueAt.getTime() !== task.dueAt.getTime();
      if (task.automationKey !== null && changedDetails) throw new ConflictException("The title and deadline of an automatic task are managed by the workflow");

      const completedAt = edit.completed === undefined ? task.completedAt : edit.completed ? (task.completedAt ?? new Date()) : null;
      if (!changedDetails && completedAt === task.completedAt) return { task, changed: false };
      const updated = await tx.leadTask.update({ where: { id: taskId }, data: { title, dueAt, completedAt } });
      await tx.leadActivity.create({
        data: { leadId, actorUserId: managerId, type: LEAD_ACTIVITY.TASK_UPDATED, metadata: { taskId, before: taskSnapshot(task), after: taskSnapshot(updated) } },
      });
      return { task: updated, changed: true };
    });
  }

  removeTask(leadId: number, managerId: number, taskId: number) {
    return leadTransaction(this.prisma, async tx => {
      const task = await this.requireOwnedTask(tx, leadId, managerId, taskId);
      if (task.automationKey !== null) throw new ConflictException("Automatic tasks are managed by the workflow");
      await tx.leadTask.delete({ where: { id: taskId } });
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

  cities(managerId: number, query: SalesLeadFiltersDto) {
    return this.prisma.$queryRaw<{ city: string; count: number }[]>(Prisma.sql`
      ${matchingSalesLeads(managerId, query, true)}
      SELECT min(city) AS city, count(*)::int AS count
      FROM matched WHERE city IS NOT NULL
      GROUP BY lower(city COLLATE "und-x-icu")
      ORDER BY count DESC, min(city) COLLATE "und-x-icu"
    `);
  }

  /** Fetches only fields used by Sales from the selected snapshots. */
  private async questionnaireRows(db: Pick<Prisma.TransactionClient, "$queryRaw">, submissionIds: number[]): Promise<QuestionnaireRow[]> {
    if (!submissionIds.length) return [];
    return db.$queryRaw<QuestionnaireRow[]>(Prisma.sql`
      SELECT submission.id, ${questionnaireCity()} AS city, ${snapshotLocale()} AS locale,
        ${gradeAnswer()} AS "gradeAnswer",
        COALESCE(submission."normalizedPayload" -> 'grade', submission."rawPayload" -> 'grade') AS grade,
        COALESCE(submission."normalizedPayload" -> 'countryIds', submission."rawPayload" -> 'countryIds') AS countries
      FROM public."LeadSubmission" AS submission ${cityAnswerJoin()}
      WHERE submission.id IN (${Prisma.join(submissionIds)})
    `);
  }

  /** Reads only the next task and counts for owned leads on the current page. */
  private async taskSummaries(managerId: number, leadIds: number[], db: Pick<Prisma.TransactionClient, "$queryRaw"> = this.prisma, expert = false) {
    if (!leadIds.length) return new Map<number, TaskSummaryRow>();
    const rows = await db.$queryRaw<TaskSummaryRow[]>(Prisma.sql`
      SELECT lead.id AS "leadId", counts.completed, counts.total, next_task.id AS "taskId", next_task.title, next_task."dueAt"
      FROM public."Lead" lead
      CROSS JOIN LATERAL (
        SELECT COUNT(*)::int AS total, (COUNT(*) FILTER (WHERE task."completedAt" IS NOT NULL))::int AS completed
        FROM public."LeadTask" task
        WHERE task."leadId" = lead.id AND task."assigneeId" = ${managerId} AND task."cancelledAt" IS NULL
      ) counts
      LEFT JOIN LATERAL (
        SELECT task.id, task.title, task."dueAt"
        FROM public."LeadTask" task
        WHERE task."leadId" = lead.id AND task."assigneeId" = ${managerId} AND task."completedAt" IS NULL AND task."cancelledAt" IS NULL
        ORDER BY task."dueAt", task.id
        LIMIT 1
      ) next_task ON true
      WHERE lead.id IN (${Prisma.join(leadIds)}) AND ${expert ? Prisma.sql`lead."assignedExpertUserId"` : Prisma.sql`lead."assignedSalesManagerId"`} = ${managerId} AND lead."deletedAt" IS NULL
    `);
    return new Map(rows.map(row => [row.leadId, row]));
  }

  /** Counts lead statuses in one query, excluding deals still awaiting migration review. */
  async summary(managerId: number) {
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
      where: {
        deletedAt: null,
        OR: [{ assignedSalesManagerId: managerId }, availableSalesPool],
        ...withoutOpenMigrationReview,
      },
      _count: { _all: true },
    });
    const summary = Object.fromEntries(statuses.map(status => [status, 0])) as Record<LeadStatus, number>;
    for (const row of counts) summary[row.status] = row._count._all;
    return summary;
  }

  /** Loads the full card only for its current owner. */
  async findOwnedDetail(leadId: number, managerId: number) {
    const lead = await this.prisma.lead.findFirst({
      where: { id: leadId, assignedSalesManagerId: managerId, deletedAt: null },
      include: ownedLeadDetailInclude(managerId),
    });
    if (!lead) return null;
    const [questionnaire] = await this.questionnaireRows(this.prisma, latestQuestionnaireIds(lead));
    return ownedLeadDetail(lead, questionnaire);
  }

  async updateDetails(leadId: number, managerId: number, dto: UpdateSalesLeadDto) {
    return leadTransaction(this.prisma, async tx => {
      const lead = await tx.lead.findFirst({ where: { id: leadId, assignedSalesManagerId: managerId, deletedAt: null }, include: ownedLeadDetailInclude(managerId) });
      if (!lead) throw new NotFoundException("Lead not found");
      const keys = (Object.keys(editableFields) as (keyof UpdateSalesLeadDto)[]).filter(key => dto[key] !== undefined && !isDeepStrictEqual(dto[key], lead[editableFields[key]]));
      const [questionnaire] = await this.questionnaireRows(tx, latestQuestionnaireIds(lead));
      const before = ownedLeadDetail(lead, questionnaire);
      if (!keys.length) return { lead: before, changed: false };

      if (dto.targetCountryIds?.length && (await tx.country.count({ where: { id: { in: dto.targetCountryIds } } })) !== dto.targetCountryIds.length) {
        throw new BadRequestException("Unknown country IDs");
      }
      const data = Object.fromEntries(keys.map(key => [editableFields[key], key === "targetCountryIds" && dto[key] === null ? Prisma.DbNull : dto[key]]));
      const updated = await tx.lead.update({ where: { id: leadId }, data });
      const after = ownedLeadDetail({ ...lead, ...updated }, questionnaire);
      await tx.leadActivity.create({
        data: {
          leadId,
          actorUserId: managerId,
          type: LEAD_ACTIVITY.DETAILS_UPDATED,
          metadata: { changes: Object.fromEntries(keys.map(key => [key, { from: before[key], to: after[key] }])) },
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
      const [questionnaire] = await this.questionnaireRows(tx, latestQuestionnaireIds(existing));
      if (existing.salesStage === salesStage) return { lead: ownedLeadDetail(existing, questionnaire), changed: false, cancelledExpertCalls: [] };
      if (expectedStage !== undefined && expectedStage !== existing.salesStage) throw new ConflictException("The deal changed stage. Refresh and retry.");

      const reason = dto.reason?.trim();
      const evidence = await salesStageEvidence(tx, existing, managerId, salesStage, reason);
      if (salesStage === "CLOSED_LOST") {
        const closed = await this.rejectOwned(tx, existing, managerId, reason!);
        return { ...closed, lead: ownedLeadDetail(closed.lead, questionnaire), changed: true };
      }

      const reopenedStatus =
        salesStage === "CONSULTATION_COMPLETED"
          ? LeadStatus.RECALL
          : salesStage === "CONSULTATION_SCHEDULED"
            ? evidence.format === "OFFICE"
              ? LeadStatus.OFFICE_INVITED
              : LeadStatus.CALL_SCHEDULED
            : LeadStatus.NEW;
      const updated = await tx.lead.update({
        where: { id: leadId },
        data: {
          salesStage,
          ...(existing.status === LeadStatus.REJECTED ? { ...leadStatusUpdate(existing.status, reopenedStatus), rejectedAt: null, rejectionReason: null } : {}),
        },
      });
      await recordSalesStageChange(tx, existing, managerId, salesStage, reason, evidence);
      return { lead: ownedLeadDetail({ ...existing, ...updated }, questionnaire), changed: true, cancelledExpertCalls: [] };
    });
  }

  acceptOffer(leadId: number, managerId: number, dto: AcceptSalesOfferDto, dueAt: Date) {
    const offer = { packageName: dto.packageName, amount: dto.amount, currency: dto.currency, nextStep: dto.nextStep, nextActionAt: dueAt.toISOString() };
    return leadTransaction(this.prisma, async tx => {
      const lead = await tx.lead.findFirst({ where: { id: leadId, assignedSalesManagerId: managerId, deletedAt: null } });
      if (!lead) throw new NotFoundException("Lead not found");
      if (lead.salesStage === "POTENTIAL_CLIENT") {
        const accepted = await tx.leadActivity.findFirst({
          where: { leadId, type: LEAD_ACTIVITY.SALES_STAGE_CHANGED, metadata: { path: ["to"], equals: "POTENTIAL_CLIENT" } },
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          select: { metadata: true },
        });
        const evidence = (accepted?.metadata as { evidence?: { offer?: object } } | null)?.evidence;
        if (!isDeepStrictEqual(evidence?.offer, offer)) throw new ConflictException("Another offer is already recorded as agreed for this deal");
        return { lead: { id: lead.id, salesStage: lead.salesStage }, changed: false };
      }
      if (lead.salesStage !== "CONSULTATION_COMPLETED" || lead.status === "CONVERTED" || lead.status === "REJECTED")
        throw new ConflictException("A held consultation is required before agreeing an offer");
      if (dueAt <= new Date()) throw new BadRequestException("The agreed next action must have a future deadline");
      const call = await tx.leadExpertCall.findFirst({
        where: { leadId, ...completedCalls(new Date()) },
        orderBy: [{ completedAt: "desc" }, { id: "desc" }],
        select: { id: true },
      });
      if (!call) throw new ConflictException("A held consultation is required before agreeing an offer");
      const taskDetails = { leadId, assigneeId: managerId, title: offer.nextStep, dueAt };
      const task =
        (await tx.leadTask.findFirst({ where: { ...taskDetails, completedAt: null, cancelledAt: null }, orderBy: { id: "asc" } })) ??
        (await tx.leadTask.create({ data: taskDetails }));
      const updated = await tx.lead.update({ where: { id: leadId }, data: { salesStage: "POTENTIAL_CLIENT" }, select: { id: true, salesStage: true } });
      await recordSalesStageChange(tx, lead, managerId, "POTENTIAL_CLIENT", "OFFER_ACCEPTED", { offer, callId: call.id, taskId: task.id });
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
    if (!lead.contract || lead.salesStage === "CLOSED_LOST" || lead.status === LeadStatus.REJECTED) throw new ConflictException("The deal needs an eligible contract receipt");
    const recorded = await tx.contractInstallment.findFirst({
      where: { contractId: lead.contract.id, amount: { gt: 0 }, paidAt: { lte: new Date() }, confirmedAt: { not: null }, confirmedByUserId: { not: null } },
      orderBy: [{ paidAt: "asc" }, { number: "asc" }],
      select: { id: true, paidAt: true, amount: true, confirmedByUserId: true },
    });
    if (!recorded?.paidAt) throw new ConflictException("The deal has no recorded positive receipt");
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

  /** Claims the lead, records the transition and assigns its first contact task in one transaction. */
  async accept(leadId: number, managerId: number) {
    return this.prisma.$transaction(async tx => {
      const available = { id: leadId, deletedAt: null, ...availableSalesPool };
      const lead = await tx.lead.findFirst({ where: available, select: { acceptedAt: true } });
      if (!lead) return null;

      const claimedAt = new Date();
      const result = await tx.lead.updateMany({
        where: { ...available, acceptedAt: lead.acceptedAt },
        data: { assignedSalesManagerId: managerId, acceptedAt: lead.acceptedAt ?? claimedAt, salesStage: "ASSIGNED" },
      });

      if (result.count !== 1) return null;

      const task = await assignFirstContactTask(tx, leadId, managerId, claimedAt);
      await tx.leadActivity.create({
        data: { leadId, actorUserId: managerId, type: LEAD_ACTIVITY.ACCEPTED, metadata: { salesStage: "ASSIGNED", taskId: task.id } },
      });

      const updated = await tx.lead.findUniqueOrThrow({ where: { id: leadId }, include: ownedLeadDetailInclude(managerId) });
      const [questionnaire] = await this.questionnaireRows(tx, latestQuestionnaireIds(updated));
      return ownedLeadDetail(updated, questionnaire);
    });
  }

  /** Schedules a callback and reminder while cancelling previous callbacks and consultations atomically. */
  async createCallback(leadId: number, managerId: number, scheduledFor: Date, comment?: string, reason?: LeadCallbackReason) {
    return leadTransaction(this.prisma, async tx => {
      const owned = await this.requireMutableOwned(tx, leadId, managerId);
      const callbackReason = reason ?? owned.callbackReason;
      const cancelledExpertCalls = await this.cancelActiveExpertCalls(tx, leadId, managerId, "CALLBACK_SCHEDULED");
      await tx.leadCallback.updateMany({
        where: { leadId, status: LeadCallbackStatus.SCHEDULED },
        data: { status: LeadCallbackStatus.CANCELLED, cancelledAt: new Date() },
      });
      await tx.notificationLog.updateMany({
        where: { leadId, userId: managerId, type: "LEAD_CALLBACK_REMINDER", status: "PENDING" },
        data: { status: "CANCELLED" },
      });

      const callback = await tx.leadCallback.create({
        data: { leadId, salesManagerId: managerId, scheduledFor, comment, reason: callbackReason },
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
          ...leadStatusUpdate(owned.status, LeadStatus.RECALL),
          callbackReason,
          rejectedAt: null,
          rejectionReason: null,
          ...(cancelledExpertCalls[0] ? await consultationOutcomeStage(tx, owned, managerId, "CALLBACK_SCHEDULED", cancelledExpertCalls[0].id) : {}),
        },
        include: ownedLeadDetailInclude(managerId),
      });
      await tx.leadActivity.create({
        data: {
          leadId,
          actorUserId: managerId,
          type: LEAD_ACTIVITY.CALLBACK_SCHEDULED,
          metadata: { callbackId: callback.id, scheduledFor: scheduledFor.toISOString() },
        },
      });

      return { lead, callback, notification, cancelledExpertCalls };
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
                ...(status !== LeadCallbackStatus.SCHEDULED ? leadStatusUpdate(owned.status, owned.assignedExpertUserId ? LeadStatus.RECALL : LeadStatus.NEW) : {}),
                ...(data.reason !== undefined ? { callbackReason: data.reason } : {}),
              },
              include: ownedLeadDetailInclude(managerId),
            });

      return { kind: "updated" as const, callback, notification, lead };
    });
  }

  /** Closes an owned lead and cancels its active consultations, callbacks, and pending notifications. */
  async reject(leadId: number, managerId: number, reason: string) {
    return leadTransaction(this.prisma, async tx => {
      const owned = await this.requireMutableOwned(tx, leadId, managerId);
      if (owned.salesStage === "PREPAYMENT_RECEIVED") throw new ConflictException("A paid deal cannot be closed without a sale");
      return this.rejectOwned(tx, owned, managerId, reason);
    });
  }

  private async rejectOwned(tx: Prisma.TransactionClient, owned: Lead, managerId: number, reason: string) {
    const leadId = owned.id;
    await tx.leadCallback.updateMany({
      where: { leadId, status: LeadCallbackStatus.SCHEDULED },
      data: { status: LeadCallbackStatus.CANCELLED, cancelledAt: new Date() },
    });
    const cancelledExpertCalls = await this.cancelActiveExpertCalls(tx, leadId, managerId, "LEAD_REJECTED");
    await tx.notificationLog.updateMany({ where: { leadId, status: "PENDING" }, data: { status: "CANCELLED" } });
    const lead = await tx.lead.update({
      where: { id: leadId },
      data: { ...leadStatusUpdate(owned.status, LeadStatus.REJECTED), salesStage: "CLOSED_LOST", rejectedAt: owned.rejectedAt ?? new Date(), rejectionReason: reason },
      include: ownedLeadDetailInclude(managerId),
    });
    await tx.leadActivity.create({ data: { leadId, actorUserId: managerId, type: LEAD_ACTIVITY.REJECTED, metadata: { reason } } });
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

  /** Returns ordered activity history after the service has checked access to the lead. */
  activities(leadId: number) {
    return this.prisma.leadActivity.findMany({
      where: { leadId },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      include: { actorUser: { select: salesManagerSelect } },
    });
  }

  /** Lists enabled lead sources for Sales filtering and manual entry. */
  sources() {
    return this.prisma.leadSource.findMany({ where: { isActive: true }, orderBy: { name: "asc" } });
  }
}

export { salesLeadDetailInclude, salesLeadListInclude, salesManagerSelect };
