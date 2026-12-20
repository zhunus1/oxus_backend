import { BadRequestException } from "@nestjs/common";
import { ApiBody } from "@nestjs/swagger";
import { createHash } from "node:crypto";
import { z } from "zod";
import { CrmTaskPriority, CrmTaskStatus } from "generated/prisma/client";

type SchemaObject = Extract<Parameters<typeof ApiBody>[0], { schema: unknown }>["schema"];

export const id = z.number().int().positive().max(2147483647);
// OpenAPI 3.0 also checks enum membership when nullable is true.
export const priority = z
  .enum(CrmTaskPriority)
  .nullable()
  .meta({ enum: [...Object.values(CrmTaskPriority), null] });
const title = z.string().trim().min(1).max(500);
const ids = z
  .array(id)
  .max(100)
  .refine(a => new Set(a).size === a.length, "Duplicate member");
const minute = z.number().int().min(0).max(1439).nullable();
const moment = z.strictObject({ date: z.iso.date(), minute: minute.optional() }).nullable();
const dates = z
  .strictObject({ start: moment, due: moment })
  .refine(
    ({ start, due }) => !start || !due || start.date < due.date || (start.date === due.date && (start.minute == null || due.minute == null || start.minute <= due.minute)),
    "Invalid date range",
  );
const fields = {
  title,
  description: z.string().max(20000).nullable(),
  status: z.enum(CrmTaskStatus),
  priority,
  dates,
  assigneeIds: ids,
};
const fileIds = z
  .array(z.uuid())
  .max(20)
  .refine(a => new Set(a).size === a.length, "Duplicate upload");
export const giphyId = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
export const message = z
  .strictObject({
    requestId: z.uuid(),
    parentId: id.optional(),
    content: z
      .array(
        z.discriminatedUnion("type", [z.strictObject({ type: z.literal("text"), text: z.string().min(1).max(8000) }), z.strictObject({ type: z.literal("mention"), userId: id })]),
      )
      .max(100)
      .default([]),
    giphyId: giphyId.optional(),
    fileIds: fileIds.default([]),
  })
  .refine(m => m.giphyId || m.fileIds.length || m.content.some(c => c.type === "mention" || c.text.trim()), "Empty comment");
export type MessageInput = z.infer<typeof message>;
export const item = z.strictObject({ title, assigneeId: id.nullable().optional() });
export const checklist = z.strictObject({ title, items: z.array(item).max(100).default([]) });
export const child = z.strictObject(fields).partial().required({ title: true });
export const createTask = child.extend({
  requestId: z.uuid(),
  subtasks: z.array(child).max(100).default([]),
  checklists: z.array(checklist).max(100).default([]),
  fileIds: fileIds.default([]),
  initialComments: z.array(message).max(50).default([]),
});
export function hasCompletionEdits(input: { subtasks?: unknown[]; checklists?: unknown[]; addItems?: unknown[]; updateItems?: unknown[] }) {
  return Boolean(input.subtasks?.length || input.checklists?.length || input.addItems?.length || input.updateItems?.length);
}
export const patchTask = z
  .strictObject(fields)
  .partial()
  .extend({
    expectedVersion: id,
    completion: z.enum(["parent", "all"]).optional(),
    subtasks: z.array(child).max(100).optional(),
    checklists: z.array(checklist).max(100).optional(),
    addItems: z
      .array(item.extend({ checklistId: id }))
      .max(100)
      .optional(),
    updateItems: z
      .array(
        item
          .partial()
          .extend({ id, done: z.boolean().optional() })
          .refine(change => Object.keys(change).length > 1, "Missing item change"),
      )
      .min(1)
      .max(100)
      .optional(),
    fileIds: fileIds.optional(),
  })
  .refine(input => input.completion !== "all" || !hasCompletionEdits(input), "Save child changes before confirming completion")
  .refine(input => Object.keys(input).some(key => key !== "expectedVersion" && key !== "completion"), "Missing change");
export type PatchInput = z.infer<typeof patchTask>;
export type ChildInput = z.infer<typeof child>;
export const page = z.strictObject({ page: z.coerce.number().int().min(1).max(100000).default(1), limit: z.coerce.number().int().min(1).max(100).default(30) });
export const noticePage = page
  .extend({ beforeId: z.coerce.number().pipe(id).optional() })
  .refine(input => input.beforeId === undefined || input.page === 1, "Use beforeId without a page offset");
export const timelinePage = page.pick({ limit: true }).extend({ before: z.string().max(160).optional() });
export const search = page.extend({ q: z.string().trim().max(200).optional() });
export const board = search.extend({ status: z.enum(CrmTaskStatus).optional() });
export const reaction = z.strictObject({ emoji: z.string().trim().min(1).max(32).nullable() });
export const upload = z.strictObject({ requestId: z.uuid(), context: z.enum(["task", "comment"]), taskId: z.coerce.number().pipe(id).optional() });

export function parse<S extends z.ZodType>(schema: S, value: unknown): z.output<S> {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new BadRequestException(parsed.error.issues.map(i => i.path.join(".") + ": " + i.message));
  return parsed.data;
}
export function bodySchema(schema: z.ZodType) {
  return ApiBody({ schema: z.toJSONSchema(schema, { target: "openapi-3.0", io: "input" }) as SchemaObject });
}
export function fingerprint(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
