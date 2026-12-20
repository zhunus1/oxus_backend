import { BadRequestException, ConflictException, Injectable } from "@nestjs/common";
import { CrmTask, Prisma } from "generated/prisma/client";
import { z } from "zod";
import { PrismaService } from "src/database/prisma.service";
import { AuditLogService } from "src/modules/audit-log/service/audit-log.service";
import { Actor, checkMembers, lockTask, permissions, requireRight } from "./task-access";
import { bindFiles, TaskDiscussionService } from "./task-discussion.service";
import { ChildInput, createTask, fingerprint, hasCompletionEdits, PatchInput } from "./task-input";
import { TaskReadService, unfinished } from "./task-read.service";
type Tx = Prisma.TransactionClient;
type Locked = CrmTask & { assignees: { userId: number }[] };
function fields(input: Partial<ChildInput>) {
  const { title, description, status, priority, dates } = input;
  return {
    title,
    description,
    status,
    priority,
    ...(dates
      ? {
          startDate: dates.start ? new Date(dates.start.date) : null,
          startMinute: dates.start?.minute ?? null,
          dueDate: dates.due ? new Date(dates.due.date) : null,
          dueMinute: dates.due?.minute ?? null,
        }
      : {}),
  };
}
@Injectable()
export class TaskWriteService {
  constructor(
    private db: PrismaService,
    private history: AuditLogService,
    private read: TaskReadService,
    private discussion: TaskDiscussionService,
  ) {}
  private event(tx: Tx, actor: Actor, id: number, action: string, details: Prisma.InputJsonValue = {}) {
    return this.history.log(actor.id, action, "CrmTask", id, details, tx);
  }
  private async assign(tx: Tx, actor: Actor, taskId: number, old: number[], next: number[]) {
    const added = next.filter(n => !old.includes(n)),
      removed = old.filter(n => !next.includes(n));
    await checkMembers(tx, added);
    if (removed.length) await tx.crmTaskAssignee.deleteMany({ where: { taskId, userId: { in: removed } } });
    if (added.length) {
      await tx.crmTaskAssignee.createMany({ data: added.map(userId => ({ taskId, userId })) });
      await tx.crmTaskNotice.createMany({ data: added.map(userId => ({ taskId, userId, kind: "assigned" })) });
    }
    for (const userId of removed) await this.event(tx, actor, taskId, "unassigned", { userId });
    for (const userId of added) await this.event(tx, actor, taskId, "assigned", { userId });
    return added.length > 0 || removed.length > 0;
  }
  private async newTask(tx: Tx, actor: Actor, input: ChildInput, parentId: number | null, retry?: { requestId: string; requestHash: string }) {
    const task = await tx.crmTask.create({ data: { ...fields(input), title: input.title, parentId, creatorId: actor.id, ...retry } });
    await this.event(tx, actor, task.id, "created", {
      status: task.status,
      priority: task.priority,
      startDate: task.startDate?.toISOString().slice(0, 10) ?? null,
      startMinute: task.startMinute,
      dueDate: task.dueDate?.toISOString().slice(0, 10) ?? null,
      dueMinute: task.dueMinute,
    });
    await this.assign(tx, actor, task.id, [], input.assigneeIds ?? []);
    return task;
  }
  private async nested(tx: Tx, actor: Actor, task: CrmTask, input: Pick<PatchInput, "subtasks" | "checklists" | "addItems">) {
    if (task.parentId && input.subtasks?.length) throw new BadRequestException("One level of subtasks supported");
    for (const child of input.subtasks ?? []) {
      const saved = await this.newTask(tx, actor, child, task.id);
      await this.event(tx, actor, task.id, "subtask.added", { id: saved.id, title: saved.title });
    }
    for (const list of input.checklists ?? []) {
      await checkMembers(
        tx,
        list.items.flatMap(i => (i.assigneeId ? [i.assigneeId] : [])),
      );
      const saved = await tx.crmTaskChecklist.create({ data: { taskId: task.id, title: list.title, items: { create: list.items } } });
      await this.event(tx, actor, task.id, "checklist.added", { id: saved.id, title: saved.title });
    }
    const addItems = input.addItems ?? [];
    if (!addItems.length) return;
    const checklistIds = [...new Set(addItems.map(item => item.checklistId))];
    const count = await tx.crmTaskChecklist.count({ where: { id: { in: checklistIds }, taskId: task.id } });
    if (count !== checklistIds.length) throw new BadRequestException("Invalid checklist");
    await checkMembers(
      tx,
      addItems.flatMap(item => (item.assigneeId ? [item.assigneeId] : [])),
    );
    for (const item of addItems) {
      const saved = await tx.crmTaskItem.create({ data: item });
      await this.event(tx, actor, task.id, "item.added", { id: saved.id, title: saved.title });
    }
  }
  async create(actor: Actor, input: z.infer<typeof createTask>) {
    const id = await this.db.$transaction(
      async tx => {
        await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(${actor.id}::int,hashtext(${input.requestId}))`;
        const hash = fingerprint(input);
        const prior = await tx.crmTask.findUnique({ where: { creatorId_requestId: { creatorId: actor.id, requestId: input.requestId } } });
        if (prior) {
          if (prior.requestHash !== hash) throw new ConflictException("Task request ID reused");
          return prior.id;
        }
        const task = await this.newTask(tx, actor, input, null, { requestId: input.requestId, requestHash: hash });
        await this.nested(tx, actor, task, input);
        await this.attach(tx, actor, task.id, input.fileIds, true);
        for (const c of input.initialComments) await this.discussion.write(tx, actor, task.id, c, true);
        return task.id;
      },
      { timeout: 20000 },
    );
    return this.read.detail(actor, id);
  }
  private async attach(tx: Tx, actor: Actor, taskId: number, ids: string[], initial: boolean) {
    if (!ids.length) return;
    await bindFiles(tx, actor.id, taskId, ids, null, initial);
    const files = await tx.crmTaskFile.findMany({ where: { id: { in: ids } }, select: { id: true, name: true }, orderBy: { id: "asc" } });
    for (const file of files) await this.event(tx, actor, taskId, "file.attached", { fileId: file.id, name: file.name });
  }
  private async updateItems(tx: Tx, actor: Actor, task: Locked, updates: NonNullable<PatchInput["updateItems"]>) {
    const rights = permissions(task, actor);
    let changed = false;
    for (const update of updates) {
      const { id, ...data } = update;
      const current = await tx.crmTaskItem.findFirst({ where: { id, checklist: { taskId: task.id } } });
      if (!current) throw new BadRequestException("Invalid checklist item");
      if (data.done !== undefined) requireRight(rights.schedule || current.assigneeId === actor.id);
      if (data.title !== undefined || data.assigneeId !== undefined) requireRight(rights.edit);
      if (data.assigneeId) await checkMembers(tx, [data.assigneeId]);
      const changes = Object.fromEntries(Object.entries(data).filter(([k, v]) => v !== current[k]));
      if (!Object.keys(changes).length) continue;
      await tx.crmTaskItem.update({ where: { id }, data });
      await this.event(tx, actor, task.id, "item.updated", { id, ...changes });
      changed = true;
    }
    return changed;
  }
  private async complete(tx: Tx, actor: Actor, task: Locked, input: PatchInput) {
    if (input.completion === "parent") return;
    const remaining = await unfinished(tx, task.id);
    if (!remaining.total) return;
    if (!input.completion) {
      // The transaction will roll back. Only persisted children belong in a confirmation preview.
      if (hasCompletionEdits(input)) throw new BadRequestException("Save child changes before confirming completion");
      throw new ConflictException({ code: "COMPLETION_CHOICE_REQUIRED", version: task.version, ...remaining });
    }
    const childIds = remaining.subtasks.map(t => t.id);
    if (childIds.length) await tx.crmTask.updateMany({ where: { id: { in: childIds } }, data: { status: "DONE", version: { increment: 1 } } });
    if (remaining.items.length) await tx.crmTaskItem.updateMany({ where: { id: { in: remaining.items.map(i => i.id) } }, data: { done: true } });
    for (const child of remaining.subtasks) await this.event(tx, actor, child.id, "status", { from: child.status, to: "DONE", parentId: task.id });
    await this.event(tx, actor, task.id, "elements.completed", { subtasks: childIds, items: remaining.items.map(i => i.id) });
  }
  async patch(actor: Actor, id: number, input: PatchInput) {
    await this.db.$transaction(
      async tx => {
        const task = await lockTask(tx, id),
          rights = permissions(task, actor);
        if (input.expectedVersion !== task.version) throw new ConflictException("Task version changed");
        if (input.title !== undefined || input.priority !== undefined || input.description !== undefined || input.subtasks || input.checklists || input.addItems || input.fileIds)
          requireRight(rights.edit);
        if (input.dates !== undefined || input.status !== undefined) requireRight(rights.schedule);
        if (input.assigneeIds !== undefined) requireRight(rights.assign);
        if (input.completion && (input.status !== "DONE" || task.status === "DONE")) throw new BadRequestException("Completion choice requires transition to DONE");
        const assignmentsChanged = input.assigneeIds
          ? await this.assign(
              tx,
              actor,
              id,
              task.assignees.map(a => a.userId),
              input.assigneeIds,
            )
          : false;
        await this.nested(tx, actor, task, input);
        const itemsChanged = await this.updateItems(tx, actor, task, input.updateItems ?? []);
        await this.attach(tx, actor, id, input.fileIds ?? [], false);
        if (input.status === "DONE" && task.status !== "DONE") await this.complete(tx, actor, task, input);
        const data = fields(input);
        let fieldsChanged = false;
        for (const [key, value] of Object.entries(data)) {
          if (value === undefined) continue;
          const from = task[key] instanceof Date ? task[key].toISOString().slice(0, 10) : task[key];
          const to = value instanceof Date ? value.toISOString().slice(0, 10) : value;
          if (from === to) continue;
          await this.event(tx, actor, id, key, key === "description" ? {} : { from, to });
          fieldsChanged = true;
        }
        if (!(fieldsChanged || assignmentsChanged || itemsChanged || input.subtasks?.length || input.checklists?.length || input.addItems?.length || input.fileIds?.length)) return;
        await tx.crmTask.update({ where: { id }, data: { ...data, version: { increment: 1 } } });
        if (task.parentId) await tx.crmTask.update({ where: { id: task.parentId }, data: { version: { increment: 1 } } });
      },
      { timeout: 20000 },
    );
    return this.read.detail(actor, id);
  }
  async claim(actor: Actor, id: number) {
    await this.db.$transaction(async tx => {
      const task = await lockTask(tx, id);
      if (task.assignees.length) throw new ConflictException("Task already assigned");
      await this.assign(tx, actor, id, [], [actor.id]);
      await tx.crmTask.updateMany({ where: { id: { in: task.parentId ? [id, task.parentId] : [id] } }, data: { version: { increment: 1 } } });
    });
    return this.read.detail(actor, id);
  }
}
