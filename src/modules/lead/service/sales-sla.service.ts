import { ForbiddenException, Injectable } from "@nestjs/common";
import { Prisma } from "generated/prisma/client";
import { pageBounds, type PageQueryDto } from "src/common/dto/page-query.dto";
import { PrismaService } from "src/database/prisma.service";
import { PAYMENT_CONTROL_TASK_PREFIX, salesSlaDirector } from "../domain/lead.constants";
import { CONSULTATION_BRIEF_SLA_MINUTES } from "../domain/consultation-tasks";

const issuedDeal = Prisma.sql`
  l."deletedAt" IS NULL AND l."assignedSalesManagerId" IS NOT NULL AND l."status" <> 'REJECTED'
  AND l."salesStage" IS DISTINCT FROM 'CLOSED_LOST'
`;

@Injectable()
export class SalesSlaService {
  constructor(private readonly prisma: PrismaService) {}

  missingNextActions(actorId: number, query: PageQueryDto) {
    const now = new Date();
    return this.list(
      actorId,
      query,
      Prisma.sql`
      SELECT l.id, l.id AS "leadId", l."assignedSalesManagerId" AS "managerId", l."salesStage", l."createdAt"
      FROM "Lead" l
      WHERE ${issuedDeal}
        AND (l."status" <> 'CONVERTED' OR EXISTS (
          SELECT 1 FROM "Contract" c
          LEFT JOIN LATERAL (
            SELECT SUM(r.amount) AS amount FROM "LeadPaymentRefund" r
            WHERE r."leadId" = l.id AND r.currency = c.currency
              AND r."confirmedById" IS NOT NULL AND r."confirmedAt" <= ${now} AND r."refundedAt" <= ${now}
          ) refunds ON TRUE
          WHERE c.id = l."contractId" AND (
            c."supportStartedAt" IS NULL
            OR (refunds.amount IS NULL AND c.status <> 'PAID' AND (
              EXISTS (SELECT 1 FROM "ContractInstallment" i WHERE i."contractId" = c.id AND i.amount > 0 AND (i."paidAt" IS NULL OR i."confirmedAt" IS NULL))
              OR EXISTS (SELECT 1 FROM "LeadPaymentReceipt" r WHERE r."leadId" = l.id AND r."confirmedAt" IS NOT NULL)
            ))
            OR (refunds.amount > 0 AND c.price::numeric >
              COALESCE((SELECT SUM(r.amount) FROM "LeadPaymentReceipt" r
                WHERE r."leadId" = l.id AND r.currency = c.currency AND r."confirmedById" IS NOT NULL AND r."confirmedAt" <= ${now} AND r."paidAt" <= ${now}), 0)
              + COALESCE((SELECT SUM(i.amount) FROM "ContractInstallment" i
                WHERE i."contractId" = c.id AND i.amount > 0 AND i."confirmedByUserId" IS NOT NULL AND i."confirmedAt" <= ${now} AND i."paidAt" <= ${now}), 0)
              - refunds.amount)
          )
        ))
        AND NOT EXISTS (
          SELECT 1 FROM "LeadTask" t WHERE t."leadId" = l.id AND t."assigneeId" = l."assignedSalesManagerId"
            AND t."completedAt" IS NULL AND t."cancelledAt" IS NULL
        )
        AND NOT EXISTS (
          SELECT 1 FROM "LeadCallback" c WHERE c."leadId" = l.id AND c."salesManagerId" = l."assignedSalesManagerId" AND c."status" = 'SCHEDULED'
        )
        AND NOT EXISTS (
          SELECT 1 FROM "LeadExpertCall" c WHERE c."leadId" = l.id AND c."endTime" > ${now}
            AND (c."status" = 'CONFIRMED' OR (c."status" = 'REQUESTED' AND NOT c."shortNotice"))
        )
    `,
      Prisma.sql`"createdAt" ASC, id ASC`,
    );
  }

  overdueTasks(actorId: number, query: PageQueryDto) {
    const now = new Date();
    return this.list(
      actorId,
      query,
      Prisma.sql`
      SELECT t.id, t."leadId", l."assignedSalesManagerId" AS "managerId", t."assigneeId", t.title, t."automationKey", deadline."dueAt", 'TASK' AS kind
      FROM "LeadTask" t JOIN "Lead" l ON l.id = t."leadId"
      CROSS JOIN LATERAL (SELECT COALESCE(sales_task_alert_due(t), t."dueAt") AS "dueAt") deadline
      WHERE ${issuedDeal}
        AND t."dueAt" <= ${now} AND deadline."dueAt" <= ${now}
        AND t."completedAt" IS NULL AND t."cancelledAt" IS NULL
        AND (COALESCE(t."automationKey", '') NOT LIKE 'CALL:%:BRIEF' OR EXISTS (
          SELECT 1 FROM "LeadExpertCall" held WHERE held.id = t."expertCallId" AND held."status" = 'COMPLETED'
            AND held."outcome" = 'FOLLOW_UP' AND held."completedAt" <= ${now}
            AND NOT EXISTS (SELECT 1 FROM "LeadConsultationBrief" b WHERE b."callId" = held.id)
        ))
        AND (t."assigneeId" IN (l."assignedSalesManagerId", l."assignedExpertUserId") OR EXISTS (
          SELECT 1 FROM "LeadExpertCall" call WHERE call.id = t."expertCallId" AND call."expertUserId" = t."assigneeId"
            AND (t."automationKey" LIKE 'CALL:%:BRIEF' OR t."automationKey" LIKE 'CALL:%:MEETING')
        ))
      UNION ALL
      SELECT c.id, c."leadId", l."assignedSalesManagerId" AS "managerId", c."salesManagerId" AS "assigneeId", 'Перезвон' AS title,
        NULL::text AS "automationKey", c."scheduledFor" AS "dueAt", 'CALLBACK' AS kind
      FROM "LeadCallback" c JOIN "Lead" l ON l.id = c."leadId"
      WHERE ${issuedDeal} AND c."salesManagerId" = l."assignedSalesManagerId"
        AND c."status" = 'SCHEDULED' AND c."scheduledFor" <= ${now}
    `,
      Prisma.sql`"dueAt" ASC, kind ASC, id ASC`,
    );
  }

  overduePayments(actorId: number, query: PageQueryDto) {
    return this.list(
      actorId,
      query,
      Prisma.sql`
      SELECT t.id AS "taskId", l.id AS "leadId", l."assignedSalesManagerId" AS "managerId", t."dueAt" AS "overdueFrom"
      FROM "LeadTask" t JOIN "Lead" l ON l.id = t."leadId"
      WHERE ${issuedDeal} AND t."automationKey" LIKE ${PAYMENT_CONTROL_TASK_PREFIX + "%"}
        AND t."assigneeId" = l."assignedSalesManagerId" AND t."dueAt" <= ${new Date()}
        AND t."completedAt" IS NULL AND t."cancelledAt" IS NULL
    `,
      Prisma.sql`"overdueFrom" ASC, "taskId" ASC`,
    );
  }

  overdueBriefs(actorId: number, query: PageQueryDto) {
    const now = new Date();
    return this.list(
      actorId,
      query,
      Prisma.sql`
      SELECT c.id, c."leadId", l."assignedSalesManagerId" AS "managerId", c."expertUserId", task.id AS "taskId", deadline."dueAt"
      FROM "LeadExpertCall" c JOIN "Lead" l ON l.id = c."leadId"
      LEFT JOIN "LeadTask" task ON task."leadId" = l.id AND task."expertCallId" = c.id
        AND task."automationKey" = concat('CALL:', c.id, ':', c."scheduleVersion", ':BRIEF')
      CROSS JOIN LATERAL (
        SELECT COALESCE(task."dueAt", COALESCE(c."heldAt", c."completedAt") + (${CONSULTATION_BRIEF_SLA_MINUTES}::int * INTERVAL '1 minute')) AS "dueAt"
      ) deadline
      WHERE ${issuedDeal}
        AND c."status" = 'COMPLETED' AND c."outcome" = 'FOLLOW_UP' AND c."startTime" <= ${now} AND c."completedAt" <= ${now}
        AND deadline."dueAt" <= ${now}
        AND NOT EXISTS (SELECT 1 FROM "LeadConsultationBrief" b WHERE b."callId" = c.id)
    `,
      Prisma.sql`"dueAt" ASC, id ASC`,
    );
  }

  private list(actorId: number, query: PageQueryDto, rows: Prisma.Sql, order: Prisma.Sql) {
    const { page, limit, skip } = pageBounds(query);
    return this.prisma.$transaction(
      async tx => {
        const actor = await tx.user.findFirst({ where: { id: actorId, ...salesSlaDirector }, select: { id: true } });
        if (!actor) throw new ForbiddenException("Sales SLA permission required");
        const data = await tx.$queryRaw`SELECT * FROM (${rows}) matched ORDER BY ${order} LIMIT ${limit} OFFSET ${skip}`;
        const [{ total }] = await tx.$queryRaw<{ total: number }[]>`SELECT COUNT(*)::int AS total FROM (${rows}) matched`;
        return { data, meta: { page, limit, total, totalPages: Math.ceil(total / limit) } };
      },
      { isolationLevel: "RepeatableRead" },
    );
  }
}
