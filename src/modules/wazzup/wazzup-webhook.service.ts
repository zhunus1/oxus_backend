import { createHash, timingSafeEqual } from "node:crypto";
import { Injectable, Logger, ServiceUnavailableException, UnauthorizedException } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import type { Prisma } from "generated/prisma/client";
import { PrismaService } from "src/database/prisma.service";
import { LEAD_ACTIVITY, LEAD_SOURCE } from "../lead/domain/lead.constants";
import { leadTransaction } from "../lead/domain/lead-transaction";
import { isContactRestricted } from "../lead/domain/sales-contact-restriction";
import { LeadRealtimeGateway } from "../lead/realtime/lead-realtime.gateway";
import { WazzupClient } from "./wazzup.client";
import { wazzupContact, wazzupNotifications, wazzupNotificationTargets } from "./wazzup-contact";
import { type WazzupMessagePayload, wazzupMessages } from "./wazzup-webhook.payload";

function secretMatches(value: unknown, expected: string) {
  if (typeof value !== "string") return false;
  const digest = (secret: string) => createHash("sha256").update(secret).digest();
  return timingSafeEqual(digest(value), digest(expected));
}

@Injectable()
export class WazzupWebhookService {
  private readonly logger = new Logger(WazzupWebhookService.name);

  constructor(
    private readonly config: ConfigService,
    private readonly client: WazzupClient,
    private readonly prisma: PrismaService,
    private readonly realtime: LeadRealtimeGateway,
  ) {}

  async receive(authorization: string | undefined, token: unknown, body: unknown) {
    this.client.assertConfigured();
    const crmKey = this.config.get<string>("WAZZUP_WEBHOOK_CRM_KEY", "").trim();
    const urlToken = this.config.get<string>("WAZZUP_WEBHOOK_URL_TOKEN", "").trim();
    if (!crmKey && urlToken.length < 32) throw new ServiceUnavailableException("Wazzup webhook is not configured");

    const authenticated = crmKey ? secretMatches(authorization, `Bearer ${crmKey}`) : secretMatches(token, urlToken);
    if (!authenticated) throw new UnauthorizedException("Invalid Wazzup webhook credentials");

    const channelId = this.config.get<string>("WAZZUP_CHANNEL_ID", "").trim().toLowerCase();
    const messages = wazzupMessages(body, channelId);
    if (!messages.length) return;

    let created: { id: number }[];
    try {
      created = await leadTransaction(this.prisma, async tx => {
        const inquiries: { id: number }[] = [];
        for (const message of messages) {
          const inquiry = await this.recordMessage(tx, message);
          if (inquiry) inquiries.push(inquiry);
        }
        return inquiries;
      });
    } catch {
      this.logger.warn("Wazzup webhook transaction failed");
      throw new ServiceUnavailableException("Wazzup webhook could not be processed");
    }
    for (const inquiry of created) this.realtime.emitLeadCreated(inquiry);
  }

  private async recordMessage(tx: Prisma.TransactionClient, message: WazzupMessagePayload) {
    const { messageId, phoneNumber } = message;
    if (await tx.wazzupInboundMessage.findUnique({ where: { messageId }, select: { messageId: true } })) return;

    // Echoes belong to contact history, but never create incoming inquiries or alerts.
    if (message.direction === "OUTBOUND") {
      await tx.wazzupInboundMessage.create({ data: message });
      return;
    }

    const contact = await wazzupContact(tx, phoneNumber);
    const isKnown =
      contact.isKnown ||
      !!(await tx.wazzupInboundMessage.findFirst({ where: { phoneNumber, direction: "INBOUND" }, select: { messageId: true } })) ||
      (await isContactRestricted(tx, { phoneNumber }));

    await tx.wazzupInboundMessage.create({ data: message });

    if (isKnown) {
      const targets = await wazzupNotificationTargets(tx, contact);
      if (targets.length) await tx.notificationLog.createMany({ data: wazzupNotifications(messageId, targets) });
      return;
    }

    const source = await tx.leadSource.findUniqueOrThrow({ where: { code: LEAD_SOURCE.WHATSAPP }, select: { id: true } });
    return tx.lead.create({
      data: {
        phoneNumber,
        originSourceId: source.id,
        inquiryType: "INBOUND",
        salesStage: "UNPROCESSED",
        contactChannel: "WHATSAPP",
        activities: { create: { type: LEAD_ACTIVITY.CREATED, metadata: { source: LEAD_SOURCE.WHATSAPP } } },
      },
      select: { id: true },
    });
  }
}
