import { CanActivate, ExecutionContext, ForbiddenException, Injectable, NotFoundException, BadRequestException } from "@nestjs/common";
import { Prisma } from "generated/prisma/client";
import { PrismaService } from "src/database/prisma.service";
import {
  ACCOUNTANT_ROLE,
  COMPANY_DIRECTOR_ROLE,
  CONTRACT_PREPARER_ROLE,
  SALES_DIRECTOR_ROLE,
  SALES_MANAGER_ROLE,
  LEAD_PERMISSION as grant,
} from "src/modules/lead/domain/lead.constants";
import type { UserRequest } from "src/modules/admin/auth/api/dtos/user-request";

function roleWithGrant(code: string, ...permissions: string[]): Prisma.RoleWhereInput {
  return { code, permissions: { some: { code: { in: permissions }, deletedAt: null } } };
}

export const staff: Prisma.UserWhereInput = {
  deletedAt: null,
  role: {
    deletedAt: null,
    code: { notIn: ["STUDENT", "SCHOOLBOY"] },
    OR: [
      { code: "ADMIN" },
      { permissions: { some: { code: "VIEW_CRM", deletedAt: null } } },
      roleWithGrant(
        SALES_MANAGER_ROLE,
        grant.READ_UNASSIGNED,
        grant.CREATE,
        grant.ACCEPT,
        grant.MANAGE_OWN,
        grant.READ_EXPERT_SLOTS,
        grant.READ_NOTIFICATIONS,
        grant.READ_REPORTS,
        grant.REASSIGN,
      ),
      roleWithGrant(
        SALES_DIRECTOR_ROLE,
        grant.READ_SLA,
        grant.MANAGE_CALENDAR,
        grant.READ_REPORTS,
        grant.REASSIGN,
        grant.CONFIRM_PREPAYMENT,
        grant.APPROVE_SUPPORT_HANDOFF,
        grant.CORRECT_CONSULTATION,
        grant.ASSIGN_CONTRACT_PREPARER,
        grant.APPROVE_PRICE_CHANGE,
        grant.CONFIRM_REFUND,
        grant.ASSIGN_SCHOOL_BASE,
        grant.IMPORT_SCHOOL_BASE,
      ),
      roleWithGrant(COMPANY_DIRECTOR_ROLE, grant.SIGN_COMPANY_CONTRACT, grant.READ_REPORTS, grant.APPROVE_COMPANY_PRICE_CHANGE, grant.APPROVE_COMPANY_REFUND),
      roleWithGrant(CONTRACT_PREPARER_ROLE, grant.PREPARE_ASSIGNED_CONTRACT),
      roleWithGrant(ACCOUNTANT_ROLE, grant.REGISTER_PAYMENT, grant.REGISTER_REFUND),
      roleWithGrant("EXPERT", grant.RESPOND_EXPERT_CALL),
    ],
  },
};
export const member = { id: true, firstname: true, lastname: true, email: true, avatarUrl: true } as const;
export type Actor = { id: number; roleCode: string };
export const isAdmin = (actor: Actor) => actor.roleCode === "ADMIN";
export function permissions(task: { creatorId: number; assignees: { userId: number }[] }, actor: Actor) {
  const admin = isAdmin(actor),
    assigned = task.assignees.some(a => a.userId === actor.id),
    owner = task.creatorId === actor.id;
  return { edit: admin || owner || assigned, assign: admin || owner, schedule: admin || assigned, claim: task.assignees.length === 0 };
}
export function requireRight(value: boolean) {
  if (!value) throw new ForbiddenException("Operation not permitted for this task");
}
@Injectable()
export class TaskStaffGuard implements CanActivate {
  constructor(private db: PrismaService) {}
  async canActivate(ctx: ExecutionContext) {
    const { user } = ctx.switchToHttp().getRequest<UserRequest>();
    return !!(await this.db.user.findFirst({ where: { ...staff, id: user.id }, select: { id: true } }));
  }
}
export async function checkMembers(tx: Prisma.TransactionClient, ids: number[]) {
  const unique = [...new Set(ids)];
  if (unique.length && (await tx.user.count({ where: { ...staff, id: { in: unique } } })) !== unique.length) throw new BadRequestException("Unknown or inactive CRM member");
}
export async function lockTask(tx: Prisma.TransactionClient, id: number) {
  const found = await tx.crmTask.findUnique({ where: { id }, select: { parentId: true } });
  if (!found) throw new NotFoundException("Task not found");
  const root = found.parentId ?? id;
  await tx.$queryRaw`SELECT id FROM "CrmTask" WHERE id=${root} FOR UPDATE`;
  return tx.crmTask.findUniqueOrThrow({ where: { id }, include: { assignees: true } });
}
