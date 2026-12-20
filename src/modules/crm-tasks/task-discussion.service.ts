import { Injectable, ConflictException, NotFoundException, BadRequestException } from "@nestjs/common";
import { z } from "zod";
import { Prisma } from "generated/prisma/client";
import { PrismaService } from "src/database/prisma.service";
import { Actor, checkMembers, member } from "./task-access";
import { fileInfo, Paging, windowOf } from "./task-read.service";
import { MessageInput, fingerprint, id, parse } from "./task-input";

type HistoryEntry = { kind: "comment"; content: Prisma.JsonValue } | { kind: "event"; action: string; details: Prisma.JsonValue };

function referencedIds(entry: HistoryEntry): number[] {
  if (entry.kind === "event" && entry.action !== "assigned" && entry.action !== "unassigned") return [];
  const values = entry.kind === "event" ? [entry.details] : entry.content;
  if (!Array.isArray(values)) return [];
  const ids = new Set<number>();
  for (const value of values) {
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    if (entry.kind === "comment" && value.type !== "mention") continue;
    const result = id.safeParse(value.userId);
    if (result.success) ids.add(result.data);
  }
  return [...ids];
}

async function withReferencedUsers<T extends HistoryEntry>(tx: Prisma.TransactionClient, entries: T[]) {
  const idsByEntry = entries.map(referencedIds);
  const ids = [...new Set(idsByEntry.flat())];
  const users = ids.length ? await tx.user.findMany({ where: { id: { in: ids } }, select: { id: true, firstname: true, lastname: true } }) : [];
  const byId = new Map(users.map(user => [user.id, user]));
  return entries.map((entry, index) => ({ ...entry, referencedUsers: idsByEntry[index].flatMap(id => byId.get(id) ?? []) }));
}

export async function bindFiles(tx: Prisma.TransactionClient, actorId: number, taskId: number, ids: string[], commentId: number | null, initial: boolean) {
  if (!ids.length) return;
  const result = await tx.crmTaskFile.updateMany({
    where: {
      id: { in: ids },
      uploaderId: actorId,
      context: commentId === null ? "task" : "comment",
      intendedTaskId: initial ? null : taskId,
      state: "ready",
      expiresAt: { gt: new Date() },
    },
    data: { state: "bound", expiresAt: null, taskId, commentId },
  });
  if (result.count !== ids.length) throw new ConflictException("Upload expired, bound or unavailable");
}
@Injectable()
export class TaskDiscussionService {
  constructor(private db: PrismaService) {}
  // Serialize retries of the same user operation before looking up the persisted result.
  async write(tx: Prisma.TransactionClient, actor: Actor, taskId: number, input: MessageInput, initial: boolean) {
    await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(${actor.id}::int,hashtext(${input.requestId}))`;
    const hash = fingerprint({ taskId, input });
    const prior = await tx.crmTaskComment.findUnique({ where: { authorId_requestId: { authorId: actor.id, requestId: input.requestId } } });
    if (prior) {
      if (prior.requestHash !== hash) throw new ConflictException("Comment request ID reused");
      return prior.id;
    }
    const task = await tx.crmTask.findUnique({ where: { id: taskId }, select: { id: true } });
    if (!task) throw new NotFoundException();
    const mentions = [...new Set(input.content.flatMap(s => (s.type === "mention" ? [s.userId] : [])))];
    await checkMembers(tx, mentions);
    let replyTo: number | undefined;
    if (input.parentId) {
      const parent = await tx.crmTaskComment.findFirst({ where: { id: input.parentId, taskId, parentId: null } });
      if (!parent) throw new BadRequestException("Invalid discussion parent");
      replyTo = parent.authorId;
    }
    const comment = await tx.crmTaskComment.create({
      data: { taskId, authorId: actor.id, requestId: input.requestId, requestHash: hash, content: input.content, parentId: input.parentId, giphyId: input.giphyId },
    });
    await bindFiles(tx, actor.id, taskId, input.fileIds, comment.id, initial);
    const notices = mentions.map(userId => ({ userId, kind: "mention", taskId, commentId: comment.id }));
    if (replyTo !== undefined) notices.push({ userId: replyTo, kind: "reply", taskId, commentId: comment.id });
    if (notices.length) await tx.crmTaskNotice.createMany({ data: notices });
    return comment.id;
  }
  async post(actor: Actor, id: number, input: MessageInput) {
    return { id: await this.db.$transaction(tx => this.write(tx, actor, id, input, false)) };
  }
  async react(actor: Actor, taskId: number, commentId: number, emoji: string | null) {
    if (!(await this.db.crmTaskComment.count({ where: { taskId, id: commentId } }))) throw new NotFoundException();
    const key = { commentId, userId: actor.id };
    if (emoji === null) await this.db.crmTaskReaction.deleteMany({ where: key });
    else await this.db.crmTaskReaction.upsert({ where: { commentId_userId: key }, create: { ...key, emoji }, update: { emoji } });
    return { commentId, emoji };
  }
  private async messages(tx: Prisma.TransactionClient, ids: number[]) {
    const rows = await tx.crmTaskComment.findMany({
      where: { id: { in: ids } },
      omit: { requestId: true, requestHash: true },
      include: { author: { select: member }, files: { select: fileInfo }, _count: { select: { replies: true } }, reactions: { select: { userId: true, emoji: true } } },
    });
    const people = ids.length
      ? await tx.$queryRaw<{ parentId: number; id: number; firstname: string; lastname: string; avatarUrl: string | null }[]>`
      SELECT threads.id AS "parentId", u.id,u.firstname,u.lastname,u."avatarUrl"
      FROM unnest(ARRAY[${Prisma.join(ids)}]::int[]) AS threads(id)
      CROSS JOIN LATERAL (SELECT DISTINCT c."authorId" FROM "CrmTaskComment" c WHERE c."parentId"=threads.id ORDER BY c."authorId" LIMIT 5) AS authors
      JOIN "User" u ON u.id=authors."authorId" ORDER BY threads.id,u.id`
      : [];
    return rows.map(({ _count, ...m }) => ({
      ...m,
      replyCount: _count.replies,
      replyAuthors: people.filter(p => p.parentId === m.id).slice(0, 5),
      kind: "comment" as const,
    }));
  }
  async replies(taskId: number, parentId: number, p: Paging) {
    if (!(await this.db.crmTaskComment.count({ where: { id: parentId, taskId, parentId: null } }))) throw new NotFoundException();
    const rows = await this.db.crmTaskComment.findMany({ where: { taskId, parentId }, select: { id: true }, orderBy: { id: "asc" }, ...windowOf(p) });
    const replies = (
      await this.messages(
        this.db,
        rows.map(r => r.id),
      )
    ).sort((a, b) => a.id - b.id);
    return withReferencedUsers(this.db, replies);
  }
  async timeline(taskId: number, p: { limit: number; before?: string }) {
    let boundary = Prisma.empty;
    if (p.before) {
      let raw: unknown;
      try {
        raw = JSON.parse(Buffer.from(p.before, "base64url").toString("utf8"));
      } catch {
        throw new BadRequestException("Invalid timeline cursor");
      }
      const cursor = parse(z.strictObject({ taskId: id, id, at: z.iso.datetime(), rank: z.union([z.literal(0), z.literal(1)]) }), raw);
      if (cursor.taskId !== taskId) throw new BadRequestException("Cursor belongs to another task");
      boundary = Prisma.sql`WHERE ("createdAt",rank,id)<(${new Date(cursor.at)},${cursor.rank},${cursor.id})`;
    }
    if (!(await this.db.crmTask.count({ where: { id: taskId } }))) throw new NotFoundException();
    return this.db.$transaction(
      async tx => {
        const slice = await tx.$queryRaw<{ id: number; kind: string; createdAt: Date; rank: number }[]>`SELECT id,kind,"createdAt",rank FROM (
        SELECT id,"createdAt",'event' kind,0 rank FROM "AuditLog" WHERE "entityType"='CrmTask' AND "entityId"=${taskId}
        UNION ALL SELECT id,"createdAt",'comment' kind,1 rank FROM "CrmTaskComment" WHERE "taskId"=${taskId} AND "parentId" IS NULL
      ) feed ${boundary} ORDER BY "createdAt" DESC,rank DESC,id DESC LIMIT ${p.limit + 1}`;
        const rows = slice.slice(0, p.limit);
        const oldest = rows.at(-1);
        const nextBefore =
          slice.length > p.limit && oldest
            ? Buffer.from(JSON.stringify({ taskId, id: oldest.id, rank: oldest.rank, at: oldest.createdAt.toISOString() })).toString("base64url")
            : null;
        const messages = await this.messages(
          tx,
          rows.filter(r => r.kind === "comment").map(r => r.id),
        );
        const events = await tx.auditLog.findMany({
          where: { id: { in: rows.filter(r => r.kind === "event").map(r => r.id) } },
          select: { id: true, action: true, details: true, createdAt: true, user: { select: member } },
        });
        const entries = rows.map(r => (r.kind === "comment" ? messages.find(m => m.id === r.id)! : { kind: "event" as const, ...events.find(e => e.id === r.id)! })).reverse();
        return { items: await withReferencedUsers(tx, entries), nextBefore };
      },
      { isolationLevel: "RepeatableRead" },
    );
  }
}
