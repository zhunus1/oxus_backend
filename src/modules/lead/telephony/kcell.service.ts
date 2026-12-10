import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException, ServiceUnavailableException, UnauthorizedException } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { createHash, timingSafeEqual } from "node:crypto";
import type { Prisma } from "generated/prisma/client";
import { PrismaService } from "src/database/prisma.service";
import { SalesLeadRepository } from "../repository/sales-lead.repository";
import { leadTransaction } from "../domain/lead-transaction";
import { assertContactAllowed } from "../domain/sales-contact-restriction";
import { assertDealNotPaused } from "../domain/deal-pause";
import { normalizePhoneNumber } from "../domain/phone-number";
import { LeadRealtimeGateway } from "../realtime/lead-realtime.gateway";
import { wazzupContact } from "../../wazzup/wazzup-contact";
import { visibleDealHistoryPhones } from "../../wazzup/wazzup-inbox.service";
import { KcellClient } from "./kcell.client";
import { type KcellFact, parseKcellCallback, record } from "./kcell.payload";

const journal = { entityType: "SalesCallRequest", action: "KCELL_CALL_REQUEST" };
const rank: Record<string, number> = { INCOMING: 1, OUTGOING: 1, TRANSFERRED: 2, ACCEPTED: 3, CANCELLED: 2, COMPLETED: 4 };
export async function readableKcellCall(tx: Prisma.TransactionClient, userId: number, leadId: number, id: number) {
  const phones = await visibleDealHistoryPhones(tx, userId, leadId);
  const call = await tx.salesPhoneCall.findFirst({ where: { id, OR: [{ leadId }, { leadId: null, phoneNumber: { in: phones } }] } });
  if (!call) throw new NotFoundException("Call not found");
  return call;
}
@Injectable()
export class KcellService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly client: KcellClient,
    private readonly sales: SalesLeadRepository,
    private readonly realtime: LeadRealtimeGateway,
  ) {}
  private mapping() {
    let value: unknown;
    try {
      value = JSON.parse(this.config.get<string>("KCELL_USER_MAP", "{}") || "{}");
    } catch {
      throw new ServiceUnavailableException("Invalid Kcell employee configuration");
    }
    if (
      !value ||
      typeof value !== "object" ||
      Array.isArray(value) ||
      !Object.entries(value).every(([id, v]) => /^\d+$/.test(id) && typeof v === "string" && /^[^\s\p{Cc}]{1,128}$/u.test(v)) ||
      new Set(Object.values(value)).size !== Object.values(value).length
    )
      throw new ServiceUnavailableException("Invalid Kcell employee configuration");
    return value as Record<string, string>;
  }
  private async writeAccess(tx: Prisma.TransactionClient, userId: number, leadId: number) {
    const actor = await tx.user.findFirst({
      where: { id: userId, deletedAt: null, role: { code: "SALES_MANAGER", deletedAt: null, permissions: { some: { code: "SALES_LEADS_MANAGE_OWN", deletedAt: null } } } },
      select: { id: true },
    });
    if (!actor) throw new ForbiddenException("Sales call permission required");
    const lead = await tx.lead.findFirst({ where: { id: leadId, assignedSalesManagerId: userId, acceptedAt: { not: null }, deletedAt: null } });
    if (!lead) throw new NotFoundException("Lead not found");
    if (lead.status === "REJECTED") throw new ConflictException("A closed deal cannot initiate outreach");
    assertDealNotPaused(lead);
    await assertContactAllowed(tx, lead);
    const phoneNumber = lead.phoneNumber && normalizePhoneNumber(lead.phoneNumber);
    if (!phoneNumber) throw new BadRequestException("A valid primary contact phone is required");
    const pbxUser = this.mapping()[userId];
    if (!pbxUser) throw new ConflictException({ code: "KCELL_EMPLOYEE_NOT_MAPPED", message: "Employee PBX identity is not configured" });
    return { phoneNumber, pbxUser };
  }
  async initiate(userId: number, leadId: number, requestId: string, redialId?: number) {
    this.client.assertConfigured();
    requestId = requestId.toLowerCase();
    if (redialId) await this.readCall(userId, leadId, redialId);
    const intent = await leadTransaction(this.prisma, async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`KCELL_REQUEST:${userId}`},0))`;
      const contact = await this.writeAccess(tx, userId, leadId);
      const previous = await tx.auditLog.findFirst({ where: { ...journal, userId, details: { path: ["requestId"], equals: requestId } }, orderBy: { id: "asc" } });
      if (previous) {
        const detail = record(previous.details);
        if (previous.entityId !== leadId || detail.redialId !== (redialId ?? null)) throw new ConflictException("Request ID belongs to another call request");
        return { row: previous, contact, fresh: false };
      }
      const outstanding = await tx.auditLog.findFirst({
        where: { ...journal, userId, entityId: leadId, OR: [{ details: { path: ["state"], equals: "INITIATING" } }, { details: { path: ["state"], equals: "UNKNOWN" } }] },
        select: { id: true },
      });
      if (outstanding) throw new ConflictException({ code: "KCELL_CALL_REQUIRES_VERIFICATION", message: "An earlier call request requires PBX verification before another call" });
      const row = await tx.auditLog.create({ data: { ...journal, userId, entityId: leadId, details: { requestId, redialId: redialId ?? null, ...contact, state: "INITIATING" } } });
      return { row, contact, fresh: true };
    });
    if (!intent.fresh) return this.requestPayload(intent.row.details);
    // Reserve durably before provider I/O; revalidate the actual recipient immediately before dispatch.
    try {
      const current = await leadTransaction(this.prisma, tx => this.writeAccess(tx, userId, leadId));
      if (current.phoneNumber !== intent.contact.phoneNumber || current.pbxUser !== intent.contact.pbxUser)
        throw new ConflictException("Contact changed; prepare a new call request");
    } catch (error) {
      await this.prisma.auditLog.update({ where: { id: intent.row.id }, data: { details: { ...record(intent.row.details), state: "FAILED" } } });
      throw error;
    }
    let providerCallId: string;
    try {
      providerCallId = await this.client.makeCall(intent.contact.phoneNumber, intent.contact.pbxUser);
    } catch {
      const details = { ...record(intent.row.details), state: "UNKNOWN" };
      await this.prisma.auditLog.update({ where: { id: intent.row.id }, data: { details: details } });
      return this.requestPayload(details);
    }
    const result = await leadTransaction(this.prisma, async tx => {
      const existing = await tx.salesPhoneCall.findUnique({ where: { providerCallId } });
      if (existing && (existing.phoneNumber !== intent.contact.phoneNumber || existing.direction !== "OUTBOUND" || (existing.leadId !== null && existing.leadId !== leadId)))
        throw new ConflictException("Provider call identity conflicts with stored facts");
      const call = await tx.salesPhoneCall.upsert({
        where: { providerCallId },
        create: { providerCallId, leadId, phoneNumber: intent.contact.phoneNumber, direction: "OUTBOUND", pbxUser: intent.contact.pbxUser, employeeId: userId },
        update: { leadId },
      });
      const details = { ...record(intent.row.details), state: "REQUESTED", providerCallId, callId: call.id };
      await tx.auditLog.update({ where: { id: intent.row.id }, data: { details: details } });
      return this.requestPayload(details);
    });
    this.realtime.emitLeadUpdated(userId, { id: leadId });
    return result;
  }
  private requestPayload(value: unknown) {
    const d = record(value);
    return {
      requestId: d.requestId,
      state: d.state,
      callId: d.callId ?? null,
      providerCallId: d.providerCallId ?? null,
      requiresVerification: d.state === "UNKNOWN" || d.state === "INITIATING",
    };
  }
  async receive(body: unknown) {
    this.client.assertConfigured();
    const row = record(body),
      secret = this.config.get<string>("KCELL_CRM_TOKEN", "");
    const digest = (s: string) => createHash("sha256").update(s).digest();
    if (secret.length < 32) throw new ServiceUnavailableException("Kcell callback authentication is not configured");
    if (typeof row.crm_token !== "string" || !timingSafeEqual(digest(row.crm_token), digest(secret))) throw new UnauthorizedException("Invalid Kcell callback credentials");
    if (row.cmd === "contact" || row.cmd === "rating") return {}; // No routing or rating features were requested.
    const fact = parseKcellCallback(row);
    const call = await this.store(fact);
    // history/json supplies talk duration (callback duration denotes overall call duration).
    if (fact.finalSource || fact.lastEvent === "COMPLETED") {
      const canonical = await this.client.history(fact.providerCallId);
      if (canonical) await this.store(canonical);
    }
    if (call.leadId) {
      const lead = await this.prisma.lead.findUnique({ where: { id: call.leadId }, select: { assignedSalesManagerId: true } });
      if (lead?.assignedSalesManagerId) this.realtime.emitLeadUpdated(lead.assignedSalesManagerId, { id: call.leadId });
    } else {
      const contact = await leadTransaction(this.prisma, tx => wazzupContact(tx, call.phoneNumber));
      if (contact.owner !== null && contact.leadId !== null) this.realtime.emitLeadUpdated(contact.owner, { id: contact.leadId });
    }
    return {};
  }
  async store(fact: KcellFact) {
    return leadTransaction(this.prisma, async tx => {
      const old = await tx.salesPhoneCall.findUnique({ where: { providerCallId: fact.providerCallId } });
      if (old && (old.phoneNumber !== fact.phoneNumber || old.direction !== fact.direction)) throw new ConflictException("Provider call identity conflicts with stored facts");
      const userId = Object.entries(this.mapping()).find(([, login]) => login === fact.pbxUser)?.[0];
      const employee = userId ? await tx.user.findUnique({ where: { id: Number(userId) }, select: { id: true } }) : null;
      let data: Prisma.SalesPhoneCallUncheckedUpdateInput = {};
      const authoritative = fact.finalSource === "HISTORY_API" || !old?.result;
      if (fact.finalSource && authoritative) {
        data = {
          startedAt: old?.startedAt ?? fact.startedAt,
          result: fact.result,
          pbxUser: fact.pbxUser,
          employeeId: employee?.id ?? null,
          employeeName: fact.employeeName,
          extension: fact.extension ?? (fact.pbxUser && old?.pbxUser !== fact.pbxUser ? null : (old?.extension ?? null)),
          waitSeconds: fact.waitSeconds,
          finalSource: fact.finalSource,
        };
      } else if (!old?.result && fact.lastEvent && (rank[fact.lastEvent] ?? 0) >= (rank[old?.lastEvent ?? ""] ?? 0)) {
        data = {
          lastEvent: fact.lastEvent,
          pbxUser: fact.pbxUser,
          extension: fact.extension ?? (fact.pbxUser && old?.pbxUser !== fact.pbxUser ? null : (old?.extension ?? null)),
          employeeId: employee?.id ?? null,
        };
      }
      if (fact.totalDurationSeconds !== null && old?.totalDurationSeconds == null) data.totalDurationSeconds = fact.totalDurationSeconds;
      if (fact.durationSeconds !== null && authoritative) data.durationSeconds = fact.durationSeconds;
      if (fact.recordingUrl && (!old?.recordingUrl || fact.finalSource === "HISTORY_API")) data.recordingUrl = fact.recordingUrl;
      if (old) return tx.salesPhoneCall.update({ where: { id: old.id }, data });
      return tx.salesPhoneCall.create({ data: { ...fact, employeeId: employee?.id ?? null } });
    });
  }
  async readCall(userId: number, leadId: number, id: number) {
    return leadTransaction(this.prisma, async tx => {
      const access = await this.sales.assertActivityReadAccess(userId, leadId, tx);
      if (access.expert) throw new ForbiddenException("Call recordings are not available to experts");
      return readableKcellCall(tx, userId, leadId, id);
    });
  }
  async recording(userId: number, leadId: number, id: number, range: string | undefined, signal: AbortSignal) {
    let call = await this.readCall(userId, leadId, id);
    if (!call.recordingUrl || call.result !== "SUCCESS") {
      const fresh = await this.client.history(call.providerCallId);
      if (fresh) call = await this.store(fresh);
    }
    if (!call.recordingUrl || call.result !== "SUCCESS") throw new NotFoundException({ code: "KCELL_RECORDING_NOT_AVAILABLE", message: "Recording is not available" });
    let result: Awaited<ReturnType<KcellClient["recording"]>>;
    try {
      result = await this.client.recording(call.recordingUrl, range, signal);
    } catch (error) {
      if (!(error instanceof NotFoundException)) throw error;
      const fresh = await this.client.history(call.providerCallId);
      if (!fresh?.recordingUrl || fresh.result !== "SUCCESS" || fresh.recordingUrl === call.recordingUrl) throw error;
      call = await this.store(fresh);
      result = await this.client.recording(fresh.recordingUrl, range, signal);
    }
    try {
      await this.readCall(userId, leadId, id);
      if (result.stream.destroyed || result.stream.errored) throw new ServiceUnavailableException("Recording is unavailable");
      return result;
    } catch (error) {
      result.stream.destroy();
      throw error;
    }
  }
}
