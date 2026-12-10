import { ForbiddenException, Injectable, NotFoundException } from "@nestjs/common";
import type { Prisma, WazzupInboundMessage } from "generated/prisma/client";
import { pageBounds, type PageQueryDto } from "src/common/dto/page-query.dto";
import { PrismaService } from "src/database/prisma.service";
import { leadTransaction } from "../lead/domain/lead-transaction";
import { normalizePhoneNumber } from "../lead/domain/phone-number";
import { SALES_MANAGER_ROLE } from "../lead/domain/lead.constants";
import { wazzupContact, wazzupCustomerRoles, wazzupDealDirectorReader, wazzupSalesDirector, wazzupSalesManager } from "./wazzup-contact";

/** Only the documented content-addressed Wazzup store URLs, never signed/private query links. */
function publicContentUri(value: string | null): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    if (
      url.protocol !== "https:" ||
      url.hostname !== "store.wazzup24.com" ||
      url.port ||
      url.username ||
      url.password ||
      url.hash ||
      !/^\/[a-f0-9]{40}\/?$/i.test(url.pathname) ||
      [...url.searchParams.keys()].some(key => key !== "filename") ||
      url.searchParams.getAll("filename").length > 1
    )
      return null;
    const filename = url.searchParams.get("filename");
    if (filename !== null && (!filename || filename.length > 255 || /[\\/]/.test(filename) || /\p{Cc}/u.test(filename))) return null;
    return url.href;
  } catch {
    return null;
  }
}

export function wazzupMessagePayload(message: WazzupInboundMessage) {
  const contentUri = publicContentUri(message.contentUri);
  const attachment =
    message.contentUri || ["image", "audio", "video", "document"].includes(message.type)
      ? { type: message.type, url: contentUri, fileName: contentUri ? new URL(contentUri).searchParams.get("filename") : null }
      : null;
  return {
    messageId: message.messageId,
    channelId: message.channelId,
    chatType: "whatsapp",
    phoneNumber: message.phoneNumber,
    direction: message.direction,
    occurredAt: message.occurredAt,
    receivedAt: message.receivedAt,
    type: message.type,
    text: message.text,
    senderId: message.senderId,
    senderName: message.senderName,
    sentFromApp: message.sentFromApp,
    contentUri,
    attachment,
  };
}

async function wazzupLeadHistoryPhones(tx: Prisma.TransactionClient, userId: number, leadId: number) {
  const actor = await tx.user.findFirst({
    where: { id: userId, OR: [wazzupSalesManager, wazzupDealDirectorReader] },
    select: { role: { select: { code: true } } },
  });
  if (!actor) throw new ForbiddenException("Wazzup history access denied");
  const readAll = actor.role.code !== SALES_MANAGER_ROLE;

  const lead = await tx.lead.findFirst({
    where: { id: leadId, deletedAt: null, ...(!readAll && { assignedSalesManagerId: userId, acceptedAt: { not: null } }) },
    select: {
      phoneNumber: true,
      student: { select: { phoneNumber: true, deletedAt: true, role: { select: { code: true, deletedAt: true } } } },
    },
  });
  if (!lead) throw new NotFoundException("Lead not found");
  const phones = new Set<string>();
  const student = lead.student;
  const studentPhone = student && !student.deletedAt && !student.role.deletedAt && wazzupCustomerRoles.includes(student.role.code) ? student.phoneNumber : null;
  for (const value of [lead.phoneNumber, studentPhone]) {
    const phoneNumber = value && normalizePhoneNumber(value);
    if (phoneNumber) phones.add(phoneNumber);
  }

  const allowed: string[] = [];
  for (const phone of phones) {
    if (readAll || (await wazzupContact(tx, phone)).owner === userId) allowed.push(phone);
  }
  if (phones.size > 0 && !allowed.length) throw new NotFoundException("Wazzup history not available");
  return allowed;
}

/** A deal reader can still see deal-bound events when shared family history is unavailable. */
export async function visibleDealHistoryPhones(tx: Prisma.TransactionClient, userId: number, leadId: number): Promise<string[]> {
  try {
    return await wazzupLeadHistoryPhones(tx, userId, leadId);
  } catch (error) {
    if (error instanceof ForbiddenException || error instanceof NotFoundException) return [];
    throw error;
  }
}

@Injectable()
export class WazzupInboxService {
  constructor(private readonly prisma: PrismaService) {}

  directorInbox(userId: number, query: PageQueryDto) {
    return leadTransaction(this.prisma, async tx => {
      const director = await tx.user.findFirst({ where: { id: userId, ...wazzupSalesDirector }, select: { id: true } });
      if (!director) throw new ForbiddenException("Wazzup inbox access denied");
      return this.messages(tx, {}, query);
    });
  }

  forLead(userId: number, leadId: number, query: PageQueryDto) {
    return leadTransaction(this.prisma, async tx => {
      const allowed = await wazzupLeadHistoryPhones(tx, userId, leadId);
      return this.messages(tx, { phoneNumber: { in: allowed } }, query);
    });
  }

  private async messages(tx: Prisma.TransactionClient, where: Prisma.WazzupInboundMessageWhereInput, query: PageQueryDto) {
    const { page, limit, skip } = pageBounds(query);
    const data = await tx.wazzupInboundMessage.findMany({
      where,
      skip,
      take: limit,
      orderBy: [{ occurredAt: "desc" }, { messageId: "desc" }],
    });
    const total = await tx.wazzupInboundMessage.count({ where });
    return { data: data.map(wazzupMessagePayload), meta: { page, limit, total, totalPages: Math.ceil(total / limit) } };
  }
}
