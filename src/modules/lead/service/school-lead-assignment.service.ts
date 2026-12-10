import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from "@nestjs/common";
import { Prisma, type NotificationLog } from "generated/prisma/client";
import { pageBounds, type PageQueryDto } from "src/common/dto/page-query.dto";
import { PrismaService } from "src/database/prisma.service";
import type { AssignSchoolLeadsDto } from "../api/dto/sales/assign-school-leads.dto";
import { SCHOOL_IMPORT_MAX_ROWS } from "../api/dto/sales/school-lead-import.dto";
import { isSalesWorkingTime, salesWorkDate } from "../domain/first-contact-deadline";
import { loadStaffCalendar } from "src/common/calendar/staff-calendar.repository";
import { FIRST_CONTACT_TASK, firstContactTaskData } from "../domain/first-contact-task";
import { activeSalesManager, LEAD_PERMISSION, SALES_DIRECTOR_ROLE } from "../domain/lead.constants";
import { leadTransaction } from "../domain/lead-transaction";
import { contactKeys, restrictedKeys } from "../domain/sales-contact-restriction";
import { LeadRealtimeGateway } from "../realtime/lead-realtime.gateway";

const assignmentSelect = {
  leadId: true,
  batchId: true,
  externalRowId: true,
  managerId: true,
  assignedById: true,
  taskId: true,
  assignedAt: true,
  firstContactDueAt: true,
} satisfies Prisma.SchoolLeadAssignmentSelect;
type Assignment = Prisma.SchoolLeadAssignmentGetPayload<{ select: typeof assignmentSelect }>;

const availableSchoolLead = {
  status: "NEW",
  salesStage: "SCHOOL_BASE",
  inquiryType: "SCHOOL_BASE",
  deletedAt: null,
  assignedSalesManagerId: null,
  assignedExpertUserId: null,
  acceptedAt: null,
  contractId: null,
  contractDraft: null,
  schoolAssignment: null,
  OR: [{ familyInterestConfirmed: null }, { familyInterestConfirmed: false }],
  tasks: { none: { automationKey: FIRST_CONTACT_TASK } },
} satisfies Prisma.LeadWhereInput;

const batchRowSelect = {
  externalRowId: true,
  leadId: true,
  outcome: true,
  lead: {
    select: { id: true, phoneNumber: true, email: true, assignedSalesManagerId: true, schoolAssignment: { select: assignmentSelect } },
  },
} satisfies Prisma.SchoolLeadImportRowSelect;
type BatchRow = Prisma.SchoolLeadImportRowGetPayload<{ select: typeof batchRowSelect }>;
type PendingSchoolLead = { leadId: number; externalRowId: string; firstContactDueAt: Date; hasContact: boolean };

@Injectable()
export class SchoolLeadAssignmentService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly realtime: LeadRealtimeGateway,
  ) {}

  managers(actorId: number, query: PageQueryDto) {
    const { page, limit, skip } = pageBounds(query);
    return this.prisma.$transaction(
      async tx => {
        await this.requireDirector(tx, actorId);
        const data = await tx.user.findMany({
          where: activeSalesManager,
          select: { id: true, firstname: true, lastname: true },
          orderBy: [{ lastname: "asc" }, { id: "asc" }],
          skip,
          take: limit,
        });
        const total = await tx.user.count({ where: activeSalesManager });
        return { data, meta: { page, limit, total, totalPages: Math.ceil(total / limit) } };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
  }

  status(actorId: number, batchId: string) {
    return this.prisma.$transaction(
      async tx => {
        await this.requireDirector(tx, actorId);
        const { rows } = await this.batchRows(tx, batchId);
        const ids = [...new Set(rows.flatMap(row => (row.leadId && row.outcome !== "REVIEW_REQUIRED" ? [row.leadId] : [])))];
        const available = ids.length ? await tx.lead.findMany({ where: { id: { in: ids }, ...availableSchoolLead }, select: { id: true } }) : [];
        const eligible = new Set(available.map(lead => lead.id));
        return {
          batchId,
          rows: rows.map(row => ({
            externalRowId: row.externalRowId,
            leadId: row.leadId,
            assignable: row.outcome !== "REVIEW_REQUIRED" && row.leadId !== null && eligible.has(row.leadId),
            currentManagerId: row.lead?.assignedSalesManagerId ?? null,
            assignment: row.lead?.schoolAssignment ?? null,
          })),
        };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
  }

  async assign(actorId: number, batchId: string, dto: AssignSchoolLeadsDto) {
    const requested = new Map(dto.rows.map(row => [row.externalRowId, new Date(row.firstContactAt)]));
    if (!requested.size || requested.size !== dto.rows.length || requested.size > SCHOOL_IMPORT_MAX_ROWS || [...requested.values()].some(at => !Number.isFinite(+at)))
      throw new BadRequestException("Provide distinct school row identifiers and valid first-action times");

    const result = await leadTransaction(this.prisma, async tx => {
      await this.requireDirector(tx, actorId);
      const { batch, rows } = await this.batchRows(tx, batchId, [...requested.keys()]);
      if (rows.length !== requested.size) throw new BadRequestException("All requested rows must belong to this school batch");
      const assigned = new Map<number, Assignment>();
      const pending = new Map<number, PendingSchoolLead>();
      for (const row of rows) {
        const lead = row.lead;
        if (!lead || row.outcome === "REVIEW_REQUIRED") throw this.unavailable(row.externalRowId);
        const firstContactDueAt = requested.get(row.externalRowId)!;
        const prior = lead.schoolAssignment;
        if (prior) {
          if (prior.managerId !== dto.managerId || +prior.firstContactDueAt !== +firstContactDueAt) throw this.unavailable(row.externalRowId);
          assigned.set(lead.id, prior);
          continue;
        }
        const planned = pending.get(lead.id);
        if (planned && +planned.firstContactDueAt !== +firstContactDueAt) throw new BadRequestException("Rows linked to the same deal must have the same first-action time");
        if (!planned) {
          pending.set(lead.id, {
            leadId: lead.id,
            externalRowId: row.externalRowId,
            firstContactDueAt,
            hasContact: Boolean(lead.phoneNumber || lead.email),
          });
        }
      }
      let notification: NotificationLog | null = null;
      if (pending.size) {
        const allocations = await this.issue(tx, actorId, batchId, dto.managerId, [...pending.values()]);
        for (const assignment of allocations) assigned.set(assignment.leadId, assignment);
        const now = new Date();
        notification = await tx.notificationLog.create({
          data: {
            userId: dto.managerId,
            type: "LEAD_SCHOOL_BATCH_ASSIGNED",
            channel: "IN_APP",
            status: "SENT",
            content: "",
            scheduledFor: now,
            sentAt: now,
            metadata: { batchId, params: { batchId, schoolName: batch.schoolName, count: allocations.length } },
          },
        });
      }
      return {
        notification,
        response: {
          batchId,
          assignedCount: assigned.size,
          rows: rows.map(row => {
            const { externalRowId: originalRowId, ...assignment } = assigned.get(row.leadId!)!;
            return { ...assignment, externalRowId: row.externalRowId, originalRowId };
          }),
        },
      };
    });
    if (result.notification) this.realtime.emitNotification(dto.managerId, result.notification);
    return result.response;
  }

  private async issue(tx: Prisma.TransactionClient, actorId: number, batchId: string, managerId: number, pending: PendingSchoolLead[]) {
    const manager = await tx.user.findFirst({ where: { ...activeSalesManager, id: managerId }, select: { id: true } });
    if (!manager) throw new BadRequestException("Select an active Sales manager with access to owned deals and tasks");
    const dates = [...new Set(pending.map(row => +salesWorkDate(row.firstContactDueAt)))].map(value => new Date(value));
    const workdays = await loadStaffCalendar(tx, managerId, "SALES_MANAGER", { in: dates });
    const assignedAt = new Date();
    for (const item of pending) {
      if (item.firstContactDueAt <= assignedAt || !isSalesWorkingTime(item.firstContactDueAt, workdays)) {
        throw new BadRequestException({
          statusCode: 400,
          error: "Bad Request",
          message: "First action must be in the manager's future working hours",
          externalRowId: item.externalRowId,
        });
      }
    }
    const leadIds = pending.map(item => item.leadId);
    const eligible = await tx.lead.findMany({ where: { id: { in: leadIds }, ...availableSchoolLead }, select: { id: true, phoneNumber: true, email: true } });
    const ids = new Set(eligible.map(lead => lead.id));
    const unavailable = pending.find(item => !ids.has(item.leadId));
    if (unavailable) throw this.unavailable(unavailable.externalRowId);
    const updated = await tx.lead.updateMany({
      where: { id: { in: leadIds }, ...availableSchoolLead },
      data: { assignedSalesManagerId: managerId, acceptedAt: assignedAt },
    });
    if (updated.count !== pending.length) throw new ConflictException("School deal ownership changed. Refresh and retry.");
    const restrictions = await restrictedKeys(tx, eligible);
    const restrictedLeadIds = new Set(eligible.filter(lead => contactKeys(lead).some(key => restrictions.has(key))).map(lead => lead.id));
    const taskData = pending
      .filter(row => !restrictedLeadIds.has(row.leadId))
      .map(({ leadId, firstContactDueAt, hasContact }) => firstContactTaskData(leadId, managerId, firstContactDueAt, hasContact ? undefined : "Уточнить контакт семьи"));
    const tasks = taskData.length
      ? await tx.leadTask.createManyAndReturn({
          data: taskData,
          select: { id: true, leadId: true },
        })
      : [];
    const byLead = new Map(tasks.map(task => [task.leadId, task.id]));
    const assignments = await tx.schoolLeadAssignment.createManyAndReturn({
      data: pending.map(({ leadId, externalRowId, firstContactDueAt }) => ({
        leadId,
        externalRowId,
        firstContactDueAt,
        batchId,
        managerId,
        assignedById: actorId,
        taskId: byLead.get(leadId) ?? null,
        assignedAt,
      })),
      select: assignmentSelect,
    });
    await tx.leadActivity.createMany({
      data: assignments.map(assignment => ({
        leadId: assignment.leadId,
        actorUserId: actorId,
        type: "SCHOOL_BATCH_ASSIGNED",
        metadata: {
          batchId,
          externalRowId: assignment.externalRowId,
          managerId,
          taskId: assignment.taskId,
          assignedAt: assignedAt.toISOString(),
          firstContactDueAt: assignment.firstContactDueAt.toISOString(),
        },
      })),
    });
    return assignments;
  }

  private async batchRows(tx: Prisma.TransactionClient, batchId: string, externalRowIds?: string[]) {
    const batch = await tx.schoolLeadImportBatch.findUnique({ where: { id: batchId }, select: { schoolName: true } });
    if (!batch) throw new NotFoundException("School import batch not found");
    const rows: BatchRow[] = await tx.schoolLeadImportRow.findMany({
      where: { batchId, ...(externalRowIds ? { externalRowId: { in: externalRowIds } } : {}) },
      orderBy: { lineNumber: "asc" },
      select: batchRowSelect,
    });
    return { batch, rows };
  }

  private unavailable(externalRowId: string) {
    return new ConflictException({
      statusCode: 409,
      error: "Conflict",
      code: "SCHOOL_LEAD_NOT_AVAILABLE",
      message: "This school deal is unavailable for the requested assignment",
      externalRowId,
    });
  }

  private async requireDirector(tx: Prisma.TransactionClient, actorId: number) {
    const actor = await tx.user.findFirst({
      where: {
        id: actorId,
        deletedAt: null,
        role: { code: SALES_DIRECTOR_ROLE, deletedAt: null, permissions: { some: { code: LEAD_PERMISSION.ASSIGN_SCHOOL_BASE, deletedAt: null } } },
      },
      select: { id: true },
    });
    if (!actor) throw new ForbiddenException("School lead assignment permission required");
  }
}
