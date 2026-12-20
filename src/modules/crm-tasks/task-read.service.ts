import { Injectable, NotFoundException } from "@nestjs/common";
import { CrmTaskStatus, Prisma } from "generated/prisma/client";
import { PrismaService } from "src/database/prisma.service";
import { Actor, member, permissions, staff } from "./task-access";

function literalSearch(q?: string) {
  return q?.trim().replace(/[\\%_]/g, "\\$&");
}
export type Paging = { page: number; limit: number };
export function windowOf({ page, limit }: Paging) {
  return { skip: (page - 1) * limit, take: limit };
}
export const fileInfo = { id: true, name: true, mime: true, size: true, commentId: true, createdAt: true } as const;
const cardInclude = {
  creator: { select: member },
  assignees: { select: { userId: true, user: { select: member } }, orderBy: { userId: "asc" } },
  _count: { select: { children: true, comments: true, files: true } },
} satisfies Prisma.CrmTaskInclude;
const almaty = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Asia/Almaty",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});
export function overdue(dueDate: Date | null, dueMinute: number | null, now = new Date()) {
  if (!dueDate) return false;
  const parts = Object.fromEntries(almaty.formatToParts(now).map(p => [p.type, p.value]));
  const day = parts.year + "-" + parts.month + "-" + parts.day,
    due = dueDate.toISOString().slice(0, 10);
  if (day !== due) return day > due;
  if (dueMinute === null) return false;
  return (+parts.hour * 3600 + +parts.minute * 60 + +parts.second) * 1000 + now.getUTCMilliseconds() > dueMinute * 60000;
}
async function cards(tx: Prisma.TransactionClient, where: Prisma.CrmTaskWhereInput, paging: Paging, actor: Actor) {
  const rows = await tx.crmTask.findMany({ where, omit: { requestId: true, requestHash: true }, include: cardInclude, ...windowOf(paging), orderBy: { id: "desc" } });
  const ids = rows.map(r => r.id);
  const progress = ids.length
    ? await tx.$queryRaw<{ taskId: number; total: number; done: number }[]>`
    SELECT c."taskId", count(i.id)::int total, count(i.id) FILTER(WHERE i.done)::int done
    FROM "CrmTaskChecklist" c JOIN "CrmTaskItem" i ON i."checklistId"=c.id
    WHERE c."taskId" IN (${Prisma.join(ids)}) GROUP BY c."taskId"`
    : [];
  const counts = new Map(progress.map(p => [p.taskId, { total: p.total, done: p.done }]));
  return rows.map(({ _count, assignees, startDate, dueDate, ...row }) => ({
    ...row,
    startDate: startDate?.toISOString().slice(0, 10) ?? null,
    dueDate: dueDate?.toISOString().slice(0, 10) ?? null,
    assignees: assignees.map(a => a.user),
    counts: _count,
    checklistProgress: counts.get(row.id) ?? { total: 0, done: 0 },
    overdue: overdue(dueDate, row.dueMinute),
    allowedActions: permissions({ ...row, assignees }, actor),
  }));
}
export async function unfinished(tx: Prisma.TransactionClient, taskId: number) {
  const subtasks = await tx.crmTask.findMany({
    where: { parentId: taskId, status: { notIn: ["DONE", "FAILED"] } },
    select: { id: true, title: true, status: true },
    orderBy: { id: "asc" },
  });
  const items = await tx.crmTaskItem.findMany({
    where: { checklist: { taskId }, done: false },
    select: { id: true, title: true, checklistId: true, checklist: { select: { title: true } } },
    orderBy: { id: "asc" },
  });
  return { total: subtasks.length + items.length, subtasks, items };
}
@Injectable()
export class TaskReadService {
  constructor(private db: PrismaService) {}
  board(actor: Actor, input: Paging & { q?: string; status?: CrmTaskStatus }) {
    const q = literalSearch(input.q);
    const filter: Prisma.CrmTaskWhereInput = q
      ? { OR: [{ title: { contains: q, mode: "insensitive" } }, { description: { contains: q, mode: "insensitive" } }] }
      : { parentId: null };
    return this.db.$transaction(
      async tx => {
        const totals = await tx.crmTask.groupBy({ by: ["status"], where: { ...filter, status: input.status }, _count: { _all: true } });
        const columns: { status: CrmTaskStatus; total: number; items: Awaited<ReturnType<typeof cards>>; page: number; limit: number }[] = [];
        for (const status of input.status ? [input.status] : Object.values(CrmTaskStatus)) {
          const total = totals.find(t => t.status === status)?._count._all ?? 0;
          columns.push({
            status,
            total,
            items: windowOf(input).skip < total ? await cards(tx, { ...filter, status }, input, actor) : [],
            page: input.page,
            limit: input.limit,
          });
        }
        return { columns };
      },
      { isolationLevel: "RepeatableRead" },
    );
  }
  async detail(actor: Actor, id: number) {
    const [row] = await this.db.$transaction(tx => cards(tx, { id }, { page: 1, limit: 1 }, actor), { isolationLevel: "RepeatableRead" });
    if (!row) throw new NotFoundException();
    return row;
  }
  async members(input: Paging & { q?: string }) {
    const q = literalSearch(input.q);
    const contains = (word: string) => ({ contains: word, mode: "insensitive" as const });
    const nameWords = q?.split(/\s+/).map(word => ({ OR: [{ firstname: contains(word) }, { lastname: contains(word) }] }));
    const where: Prisma.UserWhereInput = q ? { AND: [staff, { OR: [{ email: contains(q) }, { AND: nameWords }] }] } : staff;
    const [total, items] = await this.db.$transaction([
      this.db.user.count({ where }),
      this.db.user.findMany({ where, select: member, orderBy: [{ firstname: "asc" }, { id: "asc" }], ...windowOf(input) }),
    ]);
    return { ...input, total, items };
  }
  async children(actor: Actor, id: number, p: Paging) {
    return this.db.$transaction(
      async tx => {
        await this.exists(id, tx);
        return cards(tx, { parentId: id }, p, actor);
      },
      { isolationLevel: "RepeatableRead" },
    );
  }
  private async exists(id: number, tx: Prisma.TransactionClient = this.db) {
    if (!(await tx.crmTask.count({ where: { id } }))) throw new NotFoundException();
  }
  async lists(taskId: number, p: Paging) {
    await this.exists(taskId);
    return this.db.$queryRaw<{ id: number; title: string; taskId: number; total: number; done: number }[]>`
      SELECT c.id,c.title,c."taskId",count(i.id)::int total,count(i.id) FILTER (WHERE i.done)::int done
      FROM (SELECT id,title,"taskId" FROM "CrmTaskChecklist" WHERE "taskId"=${taskId} ORDER BY id LIMIT ${p.limit} OFFSET ${windowOf(p).skip}) c
      LEFT JOIN "CrmTaskItem" i ON i."checklistId"=c.id GROUP BY c.id,c.title,c."taskId" ORDER BY c.id`;
  }
  async items(taskId: number, checklistId: number, p: Paging) {
    if (!(await this.db.crmTaskChecklist.count({ where: { taskId, id: checklistId } }))) throw new NotFoundException();
    return this.db.crmTaskItem.findMany({ where: { checklistId }, orderBy: { id: "asc" }, ...windowOf(p) });
  }
  async files(taskId: number, p: Paging) {
    await this.exists(taskId);
    return this.db.crmTaskFile.findMany({ where: { taskId, state: "bound" }, select: fileInfo, orderBy: [{ createdAt: "desc" }, { id: "desc" }], ...windowOf(p) });
  }
  async completion(id: number) {
    return this.db.$transaction(
      async tx => {
        const t = await tx.crmTask.findUnique({ where: { id }, select: { version: true } });
        if (!t) throw new NotFoundException();
        return { ...t, ...(await unfinished(tx, id)) };
      },
      { isolationLevel: "RepeatableRead" },
    );
  }
}
