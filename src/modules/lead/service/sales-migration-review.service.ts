import { BadRequestException, ConflictException, Injectable, NotFoundException } from "@nestjs/common";
import type { Prisma, SalesStage } from "generated/prisma/client";
import { pageBounds, type PageQueryDto } from "src/common/dto/page-query.dto";
import { PrismaService } from "src/database/prisma.service";
import { LEAD_PERMISSION, SALES_DIRECTOR_ROLE, SALES_MANAGER_ROLE } from "../domain/lead.constants";
import { salesLeadTitle } from "../domain/sales-lead-display";
import { leadTransaction } from "../domain/lead-transaction";
import { LeadRealtimeGateway } from "../realtime/lead-realtime.gateway";

type Actor = { id: number; roleCode?: string };
type Classification = { stage: SalesStage | null; reason: string | null };

const reviewInclude = {
  lead: { select: { id: true, status: true, salesStage: true, displayName: true, studentName: true, role: true, assignedSalesManagerId: true, assignedExpertUserId: true } },
} satisfies Prisma.SalesMigrationReviewInclude;

function visibleReviews(actor: Actor): Prisma.SalesMigrationReviewWhereInput {
  return { lead: { deletedAt: null }, ...(actor.roleCode === SALES_DIRECTOR_ROLE ? {} : { assignedToId: actor.id }) };
}

function presentReview(review: Prisma.SalesMigrationReviewGetPayload<{ include: typeof reviewInclude }>) {
  const { lead, ...data } = review;
  return {
    ...data,
    lead: {
      id: lead.id,
      title: salesLeadTitle(lead),
      status: lead.status,
      salesStage: lead.salesStage,
      assignedSalesManagerId: lead.assignedSalesManagerId,
      assignedExpertUserId: lead.assignedExpertUserId,
    },
  };
}

@Injectable()
export class SalesMigrationReviewService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly realtime: LeadRealtimeGateway,
  ) {}

  list(actor: Actor, query: PageQueryDto & { status?: "OPEN" | "RESOLVED" }) {
    const { page, limit, skip } = pageBounds(query);
    const where = { ...visibleReviews(actor), resolvedAt: query.status === "RESOLVED" ? { not: null } : null };
    return this.prisma.$transaction(
      async tx => {
        const rows = await tx.salesMigrationReview.findMany({ where, skip, take: limit, orderBy: { leadId: "asc" }, include: reviewInclude });
        const total = await tx.salesMigrationReview.count({ where });
        return { data: rows.map(presentReview), meta: { page, limit, total, totalPages: Math.ceil(total / limit) } };
      },
      { isolationLevel: "RepeatableRead" },
    );
  }

  detail(actor: Actor, leadId: number) {
    return this.prisma.$transaction(
      async tx => {
        const review = await this.findReview(tx, leadId, visibleReviews(actor));
        return { ...presentReview(review), classification: await this.classification(tx, leadId) };
      },
      { isolationLevel: "RepeatableRead" },
    );
  }

  assign(actorId: number, leadId: number, reviewerId: number) {
    return leadTransaction(this.prisma, async tx => {
      const review = await this.findReview(tx, leadId, { lead: { deletedAt: null } });
      if (review.resolvedAt) throw new ConflictException("This migration review has already been resolved");
      const reviewer = await tx.user.findFirst({
        where: {
          id: reviewerId,
          deletedAt: null,
          role: { code: { in: [SALES_MANAGER_ROLE, SALES_DIRECTOR_ROLE] }, deletedAt: null, permissions: { some: { code: LEAD_PERMISSION.REVIEW_MIGRATION, deletedAt: null } } },
        },
        select: { id: true },
      });
      if (!reviewer) throw new BadRequestException("Select an active Sales reviewer with migration review permission");
      if (review.assignedToId === reviewer.id) return presentReview(review);
      const assigned = await tx.salesMigrationReview.update({ where: { leadId }, data: { assignedToId: reviewer.id }, include: reviewInclude });
      await tx.leadActivity.create({ data: { leadId, actorUserId: actorId, type: "SALES_MIGRATION_REVIEW_ASSIGNED", metadata: { from: review.assignedToId, to: reviewer.id } } });
      return presentReview(assigned);
    });
  }

  async resolve(actor: Actor, leadId: number, decision: { salesStage: SalesStage; note: string }) {
    const result = await leadTransaction(this.prisma, async tx => {
      const review = await this.findReview(tx, leadId, visibleReviews(actor));
      if (review.resolvedAt) {
        if (review.resolvedStage !== decision.salesStage) throw new ConflictException("This migration review was resolved with another stage");
        return { review, changed: false };
      }
      const classification = await this.classification(tx, leadId);
      if (classification.stage !== decision.salesStage)
        throw new ConflictException({
          statusCode: 409,
          error: "Conflict",
          code: "SALES_MIGRATION_STAGE_UNVERIFIED",
          message: "Recorded evidence does not support the requested stage",
          classification,
        });
      await tx.lead.update({ where: { id: leadId }, data: { salesStage: decision.salesStage } });
      const resolved = await tx.salesMigrationReview.update({
        where: { leadId },
        data: { resolvedAt: new Date(), resolvedById: actor.id, resolvedStage: decision.salesStage, resolutionNote: decision.note },
        include: reviewInclude,
      });
      await tx.leadActivity.create({
        data: {
          leadId,
          actorUserId: actor.id,
          type: "SALES_MIGRATION_REVIEW_RESOLVED",
          metadata: { from: review.lead.salesStage, to: decision.salesStage, originalStatus: review.originalStatus },
        },
      });
      return { review: resolved, changed: true };
    });
    if (result.changed && result.review.lead.assignedSalesManagerId) this.realtime.emitLeadUpdated(result.review.lead.assignedSalesManagerId, { id: leadId });
    if (result.changed && result.review.lead.assignedExpertUserId) this.realtime.emitExpertLeadUpdated(result.review.lead.assignedExpertUserId, leadId);
    return presentReview(result.review);
  }

  private async findReview(tx: Prisma.TransactionClient, leadId: number, where: Prisma.SalesMigrationReviewWhereInput) {
    const review = await tx.salesMigrationReview.findFirst({ where: { ...where, leadId }, include: reviewInclude });
    if (!review) throw new NotFoundException("Migration review not found");
    return review;
  }

  private async classification(tx: Prisma.TransactionClient, leadId: number) {
    const [classification] = await tx.$queryRaw<
      Classification[]
    >`SELECT * FROM public.sales_historical_lead_stage(CAST(${leadId} AS integer), CURRENT_TIMESTAMP AT TIME ZONE 'UTC')`;
    if (!classification) throw new NotFoundException("Lead not found");
    return classification;
  }
}
