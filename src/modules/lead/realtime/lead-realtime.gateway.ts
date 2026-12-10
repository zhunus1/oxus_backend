import { Cron } from "@nestjs/schedule";
import { Logger, OnModuleDestroy } from "@nestjs/common";
import { JwtService } from "@nestjs/jwt";
import { WebSocketGateway, WebSocketServer } from "@nestjs/websockets";
import { Namespace, Socket } from "socket.io";
import { PrismaService } from "src/database/prisma.service";
import { resolveUserIdFromJwtPayload } from "src/modules/admin/auth/jwt-user-id.util";
import { validateCorsOrigin } from "src/configs/cors-origin";
import { LEAD_PERMISSION, SALES_DIRECTOR_ROLE, SALES_MANAGER_ROLE } from "../domain/lead.constants";
import type { NotificationLog } from "generated/prisma/client";
import { LEAD_BRIEF_OVERDUE, LEAD_PAYMENT_OVERDUE, LEAD_RESPONSIBLE_ASSIGNED, LEAD_WAZZUP_INBOUND, notificationPayload } from "../domain/notification-payload";

const UNASSIGNED_ROOM = "sales:unassigned";
const socketAccess = {
  deletedAt: true,
  role: {
    select: { code: true, deletedAt: true, permissions: { where: { deletedAt: null }, select: { code: true } } },
  },
} as const;

function canUseCrmSocket(user: { deletedAt: Date | null; role: { code: string; deletedAt: Date | null; permissions: { code: string }[] } }) {
  if (user.deletedAt || user.role.deletedAt) return false;
  const permissions = user.role.permissions.map(permission => permission.code);
  if (user.role.code === SALES_DIRECTOR_ROLE) return permissions.includes(LEAD_PERMISSION.READ_SLA);
  if (user.role.code === SALES_MANAGER_ROLE) return permissions.includes(LEAD_PERMISSION.READ_UNASSIGNED);
  return user.role.code === "EXPERT" && permissions.includes(LEAD_PERMISSION.RESPOND_EXPERT_CALL);
}

/** Authenticates Sales and Expert sockets and emits CRM changes to role-specific user rooms. */
@WebSocketGateway({
  namespace: "/sales",
  cors: { origin: validateCorsOrigin, credentials: true },
})
export class LeadRealtimeGateway implements OnModuleDestroy {
  private readonly sessions = new Map<string, { client: Socket; expiresAt: number; timer: ReturnType<typeof setTimeout> }>();
  private readonly logger = new Logger(LeadRealtimeGateway.name);

  @WebSocketServer()
  private server: Namespace;

  constructor(
    private readonly jwtService: JwtService,
    private readonly prisma: PrismaService,
  ) {}

  /** Joins the revocation room before reading permissions, closing the block-versus-handshake race. */
  async handleConnection(client: Socket) {
    try {
      const token = this.extractToken(client);
      if (!token) return client.disconnect(true);

      const payload = this.jwtService.verify(token, { secret: process.env.JWT_SECRET });
      const userId = resolveUserIdFromJwtPayload(payload);
      const expiresAt = Number(payload.exp) * 1000;
      if (userId == null || !Number.isFinite(expiresAt) || expiresAt <= Date.now()) return client.disconnect(true);
      await client.join(this.sessionRoom(userId));
      if (!client.connected) return;

      const user = await this.prisma.user.findUnique({
        where: { id: userId },
        select: socketAccess,
      });
      if (!user || !canUseCrmSocket(user)) {
        return client.disconnect(true);
      }

      if (!client.connected || expiresAt <= Date.now()) return client.disconnect(true);
      client.data.userId = userId;
      client.data.roleCode = user.role.code;

      if (user.role.code === SALES_MANAGER_ROLE) {
        await client.join(UNASSIGNED_ROOM);
        if (!client.connected) return;
        await client.join(this.salesManagerRoom(userId));
      } else if (user.role.code === SALES_DIRECTOR_ROLE) {
        await client.join(this.directorRoom(userId));
      } else {
        await client.join(this.expertRoom(userId));
      }
      if (!client.connected) return;
      const timer = setTimeout(() => client.disconnect(true), Math.min(expiresAt - Date.now(), 2_147_483_647));
      timer.unref();
      this.sessions.set(client.id, { client, expiresAt, timer });
    } catch (error) {
      this.logger.warn(`Rejected WebSocket connection: ${error instanceof Error ? error.message : String(error)}`);
      client.disconnect(true);
    }
  }

  /** Removes the local expiry timer and session when a socket disconnects. */
  handleDisconnect(client: Socket) {
    const session = this.sessions.get(client.id);
    if (session) clearTimeout(session.timer);
    this.sessions.delete(client.id);
  }

  /** Revokes this user's CRM sockets on every server connected through the Redis adapter. */
  revokeUser(userId: number) {
    this.server?.in(this.sessionRoom(userId)).disconnectSockets(true);
  }

  /** Revalidates local sessions in batches; fail closed if access cannot be verified. */
  @Cron("*/30 * * * * *", { waitForCompletion: true })
  async revalidateSessions() {
    const sessions = [...this.sessions.values()];
    for (let index = 0; index < sessions.length; index += 100) {
      const batch = sessions.slice(index, index + 100);
      try {
        const users = await this.prisma.user.findMany({
          where: { id: { in: [...new Set(batch.map(s => s.client.data.userId as number))] } },
          select: { id: true, ...socketAccess },
        });
        const byId = new Map(users.map(user => [user.id, user]));
        for (const session of batch) {
          const user = byId.get(session.client.data.userId);
          if (!user || !canUseCrmSocket(user) || user.role.code !== session.client.data.roleCode || session.expiresAt <= Date.now()) session.client.disconnect(true);
        }
      } catch {
        this.logger.warn("Could not revalidate CRM sessions; disconnecting affected sockets");
        for (const session of batch) session.client.disconnect(true);
      }
    }
  }

  /** Releases session timers during application shutdown. */
  onModuleDestroy() {
    for (const session of this.sessions.values()) {
      clearTimeout(session.timer);
      session.client.disconnect(true);
    }
    this.sessions.clear();
  }

  /** Returns a role-independent room so access changes also revoke handshakes in progress. */
  private sessionRoom(userId: number) {
    return `crm:user:${userId}`;
  }

  emitLeadCreated(lead: { id: number }) {
    this.server?.to(UNASSIGNED_ROOM).emit("lead.created", { id: lead.id });
    this.server?.to(UNASSIGNED_ROOM).emit("lead.summary.updated", { reason: "lead.created" });
  }

  emitLeadAccepted(leadId: number, managerId: number, lead: { id: number }) {
    this.server?.to(UNASSIGNED_ROOM).emit("lead.accepted", { leadId, acceptedByUserId: managerId });
    this.server?.to(this.salesManagerRoom(managerId)).emit("lead.updated", { id: lead.id });
    this.server?.to(UNASSIGNED_ROOM).emit("lead.summary.updated", { reason: "lead.accepted" });
  }

  emitLeadUpdated(managerId: number, lead: { id: number }) {
    // The owner can change between a publisher's commit and dispatch. The client reads current details through REST.
    this.server?.to(this.salesManagerRoom(managerId)).emit("lead.updated", { id: lead.id });
    this.server?.to(this.salesManagerRoom(managerId)).emit("lead.summary.updated", { reason: "lead.updated" });
  }

  emitExpertCallRequested(expertUserId: number, call: unknown) {
    this.server?.to(this.expertRoom(expertUserId)).emit("expert-call.created", call);
  }

  /** Sends card and counter invalidations to one expert without broadcasting questionnaire contents. */
  emitExpertLeadUpdated(expertUserId: number, leadId: number) {
    // Do not broadcast questionnaire or health data. Authorized clients refetch the card.
    this.server?.to(this.expertRoom(expertUserId)).emit("expert-lead.updated", { leadId });
    this.server?.to(this.expertRoom(expertUserId)).emit("expert-lead.summary.updated", { leadId });
  }

  emitExpertCallUpdated(expertUserId: number, managerId: number, call: { id: number; leadId: number }) {
    this.server?.to(this.expertRoom(expertUserId)).emit("expert-call.updated", call);
    this.server?.to(this.salesManagerRoom(managerId)).emit("expert-call.updated", { id: call.id, leadId: call.leadId });
  }

  emitExpertCallRemoved(expertUserId: number, callId: number) {
    this.server?.to(this.expertRoom(expertUserId)).emit("expert-call.removed", { callId });
  }

  emitNotification(userId: number, notification: NotificationLog) {
    const payload = notificationPayload(notification);
    if (notification.type === LEAD_WAZZUP_INBOUND) {
      this.server?.to([this.salesManagerRoom(userId), this.directorRoom(userId)]).emit("notification.created", payload);
      return;
    }
    if (notification.type === LEAD_BRIEF_OVERDUE || notification.type === LEAD_PAYMENT_OVERDUE) {
      this.server?.to(this.directorRoom(userId)).emit("notification.created", payload);
      return;
    }
    const salesDetails = notification.leadId === null || notification.type === LEAD_RESPONSIBLE_ASSIGNED;
    this.server?.to(this.salesManagerRoom(userId)).emit("notification.created", salesDetails ? payload : notificationPayload(notification, false));
    this.server?.to(this.expertRoom(userId)).emit("notification.created", payload);
  }

  private salesManagerRoom(userId: number) {
    return `sales:user:${userId}`;
  }

  private expertRoom(userId: number) {
    return `expert:user:${userId}`;
  }

  private directorRoom(userId: number) {
    return `sales:director:${userId}`;
  }

  private extractToken(client: Socket): string | null {
    const authToken = client.handshake.auth?.token;
    if (typeof authToken === "string" && authToken.trim()) return authToken.replace(/^Bearer\s+/i, "");

    const authorization = client.handshake.headers.authorization;
    if (typeof authorization === "string" && authorization.startsWith("Bearer ")) return authorization.slice(7);

    const cookie = client.handshake.headers.cookie;
    if (!cookie) return null;
    const accessToken = cookie
      .split(";")
      .map(item => item.trim().split("="))
      .find(([name]) => name === "accessToken")?.[1];
    return accessToken ? decodeURIComponent(accessToken) : null;
  }
}
