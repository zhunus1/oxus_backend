import { Injectable, NotFoundException, ConflictException } from "@nestjs/common";
import { Cron } from "@nestjs/schedule";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { z } from "zod";
import { PrismaService } from "src/database/prisma.service";
import { Actor, permissions, requireRight } from "./task-access";
import { fileInfo } from "./task-read.service";
import { fingerprint, upload } from "./task-input";
import { TaskObjectStorage } from "./task-object-storage";
import { cleanupUploadDirectory } from "./task-upload-directory";
import { validateFile } from "./task-file-format";

@Injectable()
export class TaskFilesService {
  constructor(
    private db: PrismaService,
    private store: TaskObjectStorage,
  ) {}
  async upload(actor: Actor, input: z.infer<typeof upload>, file: Express.Multer.File) {
    if (input.taskId) {
      const task = await this.db.crmTask.findUnique({ where: { id: input.taskId }, include: { assignees: true } });
      if (!task) throw new NotFoundException();
      if (input.context === "task") requireRight(permissions(task, actor).edit);
    }
    const name = await validateFile(file);
    const digest = createHash("sha256");
    for await (const chunk of createReadStream(file.path)) digest.update(chunk);
    const hash = fingerprint([name, file.mimetype, input, digest.digest("hex")]);
    const id = randomUUID();
    const expiresAt = new Date(Date.now() + 86400000);
    const reservation = await this.db.crmTaskFile.createMany({
      data: {
        id,
        uploaderId: actor.id,
        requestId: input.requestId,
        requestHash: hash,
        name,
        mime: file.mimetype,
        size: file.size,
        state: "pending",
        context: input.context,
        intendedTaskId: input.taskId,
        expiresAt,
      },
      skipDuplicates: true,
    });
    if (!reservation.count) {
      const record = await this.db.crmTaskFile.findUnique({ where: { uploaderId_requestId: { uploaderId: actor.id, requestId: input.requestId } } });
      if (!record) throw new ConflictException("Upload expired; retry");
      if (record.requestHash !== hash || !["ready", "bound"].includes(record.state) || (record.expiresAt && record.expiresAt <= new Date()))
        throw new ConflictException("Upload not reusable");
      return { id: record.id, name, size: file.size, mime: file.mimetype, expiresAt: record.expiresAt };
    }
    try {
      await this.store.put(id, file);
      await this.db.crmTaskFile.update({ where: { id, state: "pending" }, data: { state: "ready" } });
    } catch (error) {
      await this.db.crmTaskFile.updateMany({ where: { id, state: "pending" }, data: { state: "cleaning", expiresAt: new Date() } });
      throw error;
    }
    return { id, name, size: file.size, mime: file.mimetype, expiresAt };
  }
  async abandon(actor: Actor, id: string) {
    const result = await this.db.crmTaskFile.updateMany({ where: { id, uploaderId: actor.id, state: "ready" }, data: { state: "cleaning", expiresAt: new Date() } });
    if (!result.count) throw new NotFoundException();
  }
  @Cron("*/5 * * * *", { waitForCompletion: true })
  async cleanup() {
    const now = new Date();
    await cleanupUploadDirectory(now);
    const expired = await this.db.crmTaskFile.findMany({ where: { expiresAt: { lte: now } }, take: 100, orderBy: { expiresAt: "asc" }, select: { id: true } });
    for (const { id } of expired) {
      const result = await this.db.crmTaskFile.updateMany({
        where: { id, expiresAt: { lte: now }, state: { in: ["pending", "ready", "cleaning"] } },
        data: { state: "cleaning", expiresAt: new Date(Date.now() + 300000) },
      });
      if (!result.count) continue;
      await this.store.deletePrivateDocument("tasks/" + id);
      await this.db.crmTaskFile.deleteMany({ where: { id, state: "cleaning" } });
    }
  }
  async content(taskId: number, id: string) {
    const file = await this.db.crmTaskFile.findFirst({ where: { id, taskId, state: "bound" }, select: fileInfo });
    if (!file) throw new NotFoundException();
    return { file, stream: await this.store.download(file) };
  }
}
