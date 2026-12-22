import { ForbiddenException, Injectable } from "@nestjs/common";
import type { Prisma } from "generated/prisma/client";
import { BaseRepository } from "src/database/prisma.repository";
import { LeadEntity } from "../api/dto/lead.entity";
import { COMPANY_DIRECTOR_ROLE, LEAD_PERMISSION, LEAD_SOURCE, SALES_DIRECTOR_ROLE, SALES_MANAGER_ROLE } from "../domain/lead.constants";
import { leadTransaction } from "../domain/lead-transaction";

@Injectable()
export class LeadRepository extends BaseRepository {
  private async scope(tx: Prisma.TransactionClient, actorId: number, edit = false): Promise<Prisma.LeadWhereInput> {
    const actor = await tx.user.findFirst({
      where: {
        id: actorId,
        deletedAt: null,
        role: {
          deletedAt: null,
          OR: [
            { code: SALES_MANAGER_ROLE, permissions: { some: { code: edit ? LEAD_PERMISSION.MANAGE_OWN : LEAD_PERMISSION.READ_UNASSIGNED, deletedAt: null } } },
            { code: "EXPERT", permissions: { some: { code: LEAD_PERMISSION.RESPOND_EXPERT_CALL, deletedAt: null } } },
            ...(!edit
              ? [{ code: "ADMIN" }, { code: { in: [SALES_DIRECTOR_ROLE, COMPANY_DIRECTOR_ROLE] }, permissions: { some: { code: LEAD_PERMISSION.READ_REPORTS, deletedAt: null } } }]
              : []),
          ],
        },
      },
      select: { role: { select: { code: true } } },
    });
    if (!actor) throw new ForbiddenException("Legacy inquiry access denied");
    if (actor.role.code === SALES_MANAGER_ROLE) return { assignedSalesManagerId: actorId };
    if (actor.role.code === "EXPERT") return { assignedExpertUserId: actorId };
    return {};
  }

  async findAll(actorId: number): Promise<LeadEntity[]> {
    return leadTransaction(this.prisma, async tx => {
      const scope = await this.scope(tx, actorId);
      const leads = await tx.lead.findMany({
        where: { originSource: { code: LEAD_SOURCE.LEGACY_CONTACT_FORM }, deletedAt: null, ...scope },
        orderBy: { createdAt: "desc" },
        include: { contactedByUser: { select: { id: true, firstname: true, lastname: true } } },
      });
      return leads.map(lead => new LeadEntity(lead));
    });
  }

  async markContacted(id: number, actorId: number): Promise<LeadEntity | null> {
    return leadTransaction(this.prisma, async tx => {
      const scope = await this.scope(tx, actorId, true);
      const existing = await tx.lead.findFirst({
        where: { id, originSource: { code: LEAD_SOURCE.LEGACY_CONTACT_FORM }, deletedAt: null, ...scope },
      });
      if (!existing) return null;
      const nowContacted = !existing.isContacted;
      const lead = await tx.lead.update({
        where: { id },
        data: {
          isContacted: nowContacted,
          contactedAt: nowContacted ? new Date() : null,
          contactedByUserId: nowContacted ? actorId : null,
        },
        include: { contactedByUser: { select: { id: true, firstname: true, lastname: true } } },
      });
      return new LeadEntity(lead);
    });
  }
}
