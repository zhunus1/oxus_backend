import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { PrismaService } from "src/database/prisma.service";
import { normalizePhoneNumber } from "src/modules/lead/domain/phone-number";
import { LEAD_PERMISSION } from "src/modules/lead/domain/lead.constants";
import { assertContactAllowed, contactKeys, restrictedKeys } from "src/modules/lead/domain/sales-contact-restriction";
import { WazzupClient } from "./wazzup.client";
import type { WazzupContact, WazzupIframeRequest } from "./wazzup.client";
import { WazzupAccessService } from "./wazzup-access.service";

// Bound database work and contact synchronization before issuing a session.
const MAX_SALES_CHATS = 1000;

@Injectable()
export class WazzupService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly client: WazzupClient,
    private readonly config: ConfigService,
    private readonly access: WazzupAccessService,
  ) {}

  async channels(actorId: number) {
    const actor = await this.actor(actorId);
    if (!actor.isAdmin) throw new ForbiddenException("Only administrators can list Wazzup channels");
    return this.client.channels();
  }

  async globalIframe(actorId: number) {
    const actor = await this.actor(actorId);
    if (actor.isAdmin) return this.issue(actorId, actor.isAdmin, { user: actor.user, scope: "global" });
    const leads = await this.prisma.lead.findMany({
      where: { assignedSalesManagerId: actorId, acceptedAt: { not: null }, deletedAt: null, phoneNumber: { not: null } },
      select: { id: true, phoneNumber: true, email: true, displayName: true },
      orderBy: { id: "asc" },
      take: MAX_SALES_CHATS + 1,
    });
    if (leads.length > MAX_SALES_CHATS) {
      throw new ConflictException({ code: "WAZZUP_CHAT_LIMIT", message: "Too many leads for one chat window; open a lead card" });
    }
    const restrictions = await restrictedKeys(this.prisma, leads);
    const allowed = leads.filter(lead => !contactKeys(lead).some(key => restrictions.has(key)));
    const contacts = allowed.flatMap(lead => {
      const contact = this.contact(lead, actor.user.id);
      return contact ? [contact] : [];
    });
    if (!contacts.length) throw new ConflictException({ code: "WAZZUP_NO_CHATS", message: "No assigned leads with valid phone numbers" });
    // Wazzup enforces employee roles and contact ownership only in global scope.
    return this.issue(actorId, actor.isAdmin, { user: actor.user, scope: "global" }, contacts, allowed);
  }

  async leadIframe(actorId: number, leadId: number) {
    const actor = await this.actor(actorId);
    if (!Number.isInteger(leadId) || leadId <= 0 || leadId > 2_147_483_647) throw new BadRequestException("Invalid lead ID");
    const lead = await this.prisma.lead.findFirst({
      where: { id: leadId, deletedAt: null, ...(actor.isAdmin ? {} : { assignedSalesManagerId: actorId, acceptedAt: { not: null } }) },
      select: { id: true, phoneNumber: true, email: true, displayName: true },
    });
    if (!lead) throw new NotFoundException("Lead not found");
    await assertContactAllowed(this.prisma, lead);
    const contact = this.contact(lead, actor.user.id);
    if (!contact) throw new BadRequestException({ code: "WAZZUP_INVALID_PHONE", message: "Lead must have a valid phone number" });
    const chat = { ...contact.contactData[0], name: contact.name };
    const channelId = this.config.get<string>("WAZZUP_CHANNEL_ID", "").trim();
    return this.issue(
      actorId,
      actor.isAdmin,
      {
        user: actor.user,
        scope: "global",
        activeChat: { chatType: "whatsapp", chatId: chat.chatId, ...(channelId ? { channelId } : {}) },
      },
      actor.isAdmin ? [] : [contact],
      [lead],
    );
  }

  private async issue(actorId: number, isAdmin: boolean, payload: WazzupIframeRequest, contacts: WazzupContact[] = [], leads: { id: number; phoneNumber: string | null }[] = []) {
    const revalidate = async () => {
      const currentActor = await this.actor(actorId);
      if (currentActor.isAdmin !== isAdmin) throw new ForbiddenException("Wazzup access changed; reopen the chat window");
      if (isAdmin && (await this.prisma.salesContactRestriction.findFirst({ select: { contactKey: true } }))) {
        // Even the admin card issues a global provider session, which cannot exclude prohibited recipients.
        throw new ConflictException({ code: "CONTACT_RESTRICTED", message: "Global provider access cannot enforce contact restrictions" });
      }
      if (!leads.length) return;
      const current = await this.prisma.lead.findMany({
        where: { id: { in: leads.map(lead => lead.id) }, deletedAt: null, ...(isAdmin ? {} : { assignedSalesManagerId: actorId, acceptedAt: { not: null } }) },
        select: { id: true, phoneNumber: true, email: true },
      });
      const phones = new Map(current.map(lead => [lead.id, this.phone(lead.phoneNumber)]));
      if (leads.some(lead => !phones.has(lead.id) || phones.get(lead.id) !== this.phone(lead.phoneNumber))) {
        throw new ConflictException({ code: "WAZZUP_ACCESS_CHANGED", message: "Lead access or phone changed; reopen the chat window" });
      }
      if ((await restrictedKeys(this.prisma, current)).size) {
        throw new ConflictException({ code: "CONTACT_RESTRICTED", message: "A contact requested no further outreach" });
      }
    };
    return this.access.withGrant(actorId, async (providerId, validateGeneration) => {
      const validate = async () => {
        await revalidate();
        await validateGeneration();
      };
      await validate();
      const session = { ...payload, user: { ...payload.user, id: providerId } };
      const ownedContacts = contacts.map(contact => ({ ...contact, responsibleUserId: providerId }));
      const result = await this.client.iframe(session, ownedContacts, validate);
      await validate();
      return result;
    });
  }

  private phone(value: string | null): string | null {
    const phone = value && normalizePhoneNumber(value);
    return phone && /^\+[1-9]\d{7,14}$/.test(phone) ? phone : null;
  }

  private contact(lead: { id: number; phoneNumber: string | null; displayName: string | null }, responsibleUserId: string): WazzupContact | null {
    const phone = this.phone(lead.phoneNumber);
    if (!phone) return null;
    const chatId = phone.slice(1);
    const name = lead.displayName?.trim().slice(0, 200) || chatId;
    return { id: `lead-${lead.id}`, responsibleUserId, name, contactData: [{ chatType: "whatsapp", chatId }] };
  }

  private async actor(actorId: number) {
    const user = await this.prisma.user.findUnique({
      where: { id: actorId },
      select: {
        id: true,
        firstname: true,
        lastname: true,
        deletedAt: true,
        role: { select: { code: true, deletedAt: true, permissions: { where: { deletedAt: null }, select: { code: true } } } },
      },
    });
    if (!user || user.deletedAt || user.role.deletedAt || !["ADMIN", "SALES_MANAGER"].includes(user.role.code)) throw new ForbiddenException("Wazzup access denied");
    const isAdmin = user.role.code === "ADMIN";
    if (!isAdmin && !user.role.permissions.some(permission => permission.code === LEAD_PERMISSION.MANAGE_OWN)) throw new ForbiddenException("Lead management permission required");
    return { isAdmin, user: { id: String(user.id), name: `${user.firstname} ${user.lastname}`.trim().slice(0, 150) || String(user.id) } };
  }
}
