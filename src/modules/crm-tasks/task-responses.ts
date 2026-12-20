// HTTP response schemas for the frontend; dates are serialized by Nest.
import { ApiResponse } from "@nestjs/swagger";
import { CrmTaskStatus } from "generated/prisma/client";
import { z } from "zod";
import { id, priority } from "./task-input";
const instant = z.iso.datetime();
const person = z.object({ id, firstname: z.string(), lastname: z.string(), email: z.string(), avatarUrl: z.string().nullable() });
const referencedUsers = z.array(person.pick({ id: true, firstname: true, lastname: true }));
const status = z.enum(CrmTaskStatus);
const count = z.number().int().nonnegative();
const card = z.object({
  id,
  parentId: id.nullable(),
  creatorId: id,
  creator: person,
  title: z.string(),
  description: z.string().nullable(),
  status,
  priority,
  startDate: z.iso.date().nullable(),
  startMinute: count.nullable(),
  dueDate: z.iso.date().nullable(),
  dueMinute: count.nullable(),
  createdAt: instant,
  updatedAt: instant,
  version: id,
  assignees: z.array(person),
  overdue: z.boolean(),
  counts: z.object({ files: count, comments: count, children: count }),
  checklistProgress: z.object({ total: count, done: count }),
  allowedActions: z.object({ edit: z.boolean(), assign: z.boolean(), schedule: z.boolean(), claim: z.boolean() }),
});
const attachment = z.object({ id: z.uuid(), name: z.string(), mime: z.string(), size: count, commentId: id.nullable(), createdAt: instant });
const segment = z.discriminatedUnion("type", [z.object({ type: z.literal("text"), text: z.string() }), z.object({ type: z.literal("mention"), userId: id })]);
const comment = z.object({
  kind: z.literal("comment"),
  id,
  taskId: id,
  parentId: id.nullable(),
  authorId: id,
  author: person,
  createdAt: instant,
  content: z.array(segment),
  referencedUsers,
  giphyId: z.string().nullable(),
  files: z.array(attachment),
  replyCount: count,
  replyAuthors: z.array(person.omit({ email: true }).extend({ parentId: id })),
  reactions: z.array(z.object({ userId: id, emoji: z.string() })),
});
const event = z.object({
  kind: z.literal("event"),
  id,
  action: z.string(),
  details: z.record(z.string(), z.unknown()).nullable(),
  createdAt: instant,
  user: person,
  referencedUsers,
});
const summary = z.object({ id, title: z.string() });
export const response = {
  card,
  children: z.array(card),
  board: z.object({ columns: z.array(z.object({ status, total: count, page: id, limit: id, items: z.array(card) })) }),
  members: z.object({ page: id, limit: id, total: count, q: z.string().optional(), items: z.array(person) }),
  notices: z.array(z.object({ id, taskId: id, kind: z.enum(["assigned", "mention", "reply"]), commentId: id.nullable(), createdAt: instant })),
  gif: z.object({ id: z.string(), available: z.boolean(), url: z.string().nullable() }),
  completion: z.object({
    version: id,
    total: count,
    subtasks: z.array(summary.extend({ status })),
    items: z.array(summary.extend({ checklistId: id, checklist: z.object({ title: z.string() }) })),
  }),
  lists: z.array(summary.extend({ taskId: id, total: count, done: count })),
  items: z.array(summary.extend({ checklistId: id, assigneeId: id.nullable(), done: z.boolean() })),
  timeline: z.object({ items: z.array(z.union([event, comment])), nextBefore: z.string().nullable() }),
  replies: z.array(comment),
  commentId: z.object({ id }),
  reaction: z.object({ commentId: id, emoji: z.string().nullable() }),
  files: z.array(attachment),
  upload: attachment.omit({ commentId: true, createdAt: true }).extend({ expiresAt: instant.nullable() }),
};
export function returns(schema: z.ZodType, code = 200) {
  return ApiResponse({
    status: code,
    schema: z.toJSONSchema(schema, { target: "openapi-3.0", unrepresentable: "any" }) as Extract<Parameters<typeof ApiResponse>[0], { schema: unknown }>["schema"],
  });
}
