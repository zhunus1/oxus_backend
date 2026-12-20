import { OnModuleDestroy } from "@nestjs/common";
import { Cron } from "@nestjs/schedule";
import { JwtService } from "@nestjs/jwt";
import { WebSocketGateway, WebSocketServer } from "@nestjs/websockets";
import type { Namespace, Socket } from "socket.io";
import { PrismaService } from "src/database/prisma.service";
import { validateCorsOrigin } from "src/configs/cors-origin";
import { resolveUserIdFromJwtPayload } from "src/modules/admin/auth/jwt-user-id.util";
import { staff } from "./task-access";
import { Paging, windowOf } from "./task-read.service";

const publicNotice = { id: true, kind: true, taskId: true, commentId: true, createdAt: true } as const;
@WebSocketGateway({ namespace: "/crm-tasks", cors: { origin: validateCorsOrigin, credentials: true } })
export class TaskNotifications implements OnModuleDestroy {
  @WebSocketServer() private server: Namespace;
  private timers = new Map<Socket, NodeJS.Timeout>();
  constructor(
    private db: PrismaService,
    private jwt: JwtService,
  ) {}
  async handleConnection(client: Socket) {
    try {
      const headers = client.handshake.headers;
      const cookie = headers.cookie
        ?.split(";")
        .map(c => c.trim())
        .find(c => c.startsWith("accessToken="))
        ?.slice(12);
      const token = client.handshake.auth?.token ?? headers.authorization ?? (cookie && decodeURIComponent(cookie));
      if (typeof token !== "string") return client.disconnect(true);
      const payload = this.jwt.verify(token.replace(/^Bearer\s+/i, ""), { secret: process.env.JWT_SECRET });
      const userId = resolveUserIdFromJwtPayload(payload);
      if (!userId || !(await this.db.user.count({ where: { ...staff, id: userId } }))) return client.disconnect(true);
      const remaining = Number(payload.exp) * 1000 - Date.now();
      if (!Number.isFinite(remaining) || remaining <= 0 || !client.connected) return client.disconnect(true);
      const timer = setTimeout(() => client.disconnect(true), Math.min(remaining, 2147483647));
      timer.unref();
      this.timers.set(client, timer);
      await client.join("tasks:" + userId);
      client.emit("task.ready");
    } catch {
      client.disconnect(true);
    }
  }
  handleDisconnect(client: Socket) {
    clearTimeout(this.timers.get(client));
    this.timers.delete(client);
  }
  onModuleDestroy() {
    for (const [client, timer] of this.timers) {
      clearTimeout(timer);
      client.disconnect(true);
    }
    this.timers.clear();
  }
  list(userId: number, p: Paging & { beforeId?: number }) {
    return this.db.crmTaskNotice.findMany({ where: { userId, id: { lt: p.beforeId } }, select: publicNotice, orderBy: { id: "desc" }, ...windowOf(p) });
  }
  // Only committed notices can be selected by this independent transaction. Redis fans out across instances.
  @Cron("* * * * * *", { waitForCompletion: true })
  async publish() {
    if (!this.server) return;
    await this.db.$transaction(async tx => {
      const batch = await tx.$queryRaw<{ id: number }[]>`SELECT id FROM "CrmTaskNotice" WHERE "publishedAt" IS NULL ORDER BY id LIMIT 100 FOR UPDATE SKIP LOCKED`;
      if (!batch.length) return;
      const ids = batch.map(r => r.id);
      const rows = await tx.crmTaskNotice.findMany({ where: { id: { in: ids }, user: staff }, select: { ...publicNotice, userId: true }, orderBy: { id: "asc" } });
      for (const { userId, ...notice } of rows) this.server.to("tasks:" + userId).emit("task.notification", notice);
      await tx.crmTaskNotice.updateMany({ where: { id: { in: ids } }, data: { publishedAt: new Date() } });
    });
  }
}
