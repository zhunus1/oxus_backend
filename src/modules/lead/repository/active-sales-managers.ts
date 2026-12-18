import type { Prisma } from "generated/prisma/client";
import { pageBounds, type PageQueryDto } from "src/common/dto/page-query.dto";
import { activeSalesManager } from "../domain/lead.constants";

export async function listActiveSalesManagers(tx: Prisma.TransactionClient, query: PageQueryDto) {
  const { page, limit, skip } = pageBounds(query);
  const data = await tx.user.findMany({
    where: activeSalesManager,
    select: { id: true, firstname: true, lastname: true },
    orderBy: [{ lastname: "asc" }, { id: "asc" }],
    skip,
    take: limit,
  });
  const total = await tx.user.count({ where: activeSalesManager });
  return { data, meta: { page, limit, total, totalPages: Math.ceil(total / limit) } };
}
