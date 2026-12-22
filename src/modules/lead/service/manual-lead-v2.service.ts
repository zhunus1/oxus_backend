import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from "@nestjs/common";
import { leadTransaction } from "../domain/lead-transaction";
import { PrismaService } from "src/database/prisma.service";
import { CreateManualLeadV2Dto, SaveCalculatorAnswersDto } from "../api/dto/sales/sales-v2.dto";
import { LEAD_ACTIVITY, LEAD_PERMISSION, LEAD_SOURCE, REPEAT_INQUIRY_SCHEMA_VERSION, SALES_MANAGER_ROLE } from "../domain/lead.constants";
import { normalizePhoneNumber } from "../domain/phone-number";
import { SalesLeadRepository } from "../repository/sales-lead.repository";
import { LeadIngestionRepository } from "../repository/lead-ingestion.repository";
import { LeadRealtimeGateway } from "../realtime/lead-realtime.gateway";
import { CalculatorQuestionnaireService } from "./calculator-questionnaire.service";
import { readFrontendLeadMetrics } from "../domain/lead-metrics";
import { firstContactDueAt } from "../domain/first-contact-task";
import { recordInitialAssignment } from "../domain/task-sla-notification";
import { isContactRestricted } from "../domain/sales-contact-restriction";
import { assertSalesStageFields, consultationBookingRequired, recordSalesStageChange } from "../domain/sales-stage-transition";
import { defaultDealName } from "../domain/sales-lead-display";

/** Creates manual leads and stores versioned calculator answers separately from common lead fields. */
@Injectable()
export class ManualLeadV2Service {
  constructor(
    private readonly prisma: PrismaService,
    private readonly repo: LeadIngestionRepository,
    private readonly calculator: CalculatorQuestionnaireService,
    private readonly realtime: LeadRealtimeGateway,
    private readonly sales: SalesLeadRepository,
  ) {}

  /** The Lead sequence is shared with every inbound source. Repeated form-open requests reuse the same reservation. */
  reserveNumber(managerId: number, requestId: string) {
    return leadTransaction(this.prisma, async tx => {
      const key = { managerId, requestId: requestId.toLowerCase() };
      const existing = await tx.salesLeadNumberReservation.findUnique({ where: { managerId_requestId: key } });
      if (existing) return { id: existing.id, dealName: defaultDealName(existing.id) };
      const [{ id }] = await tx.$queryRaw<{ id: number }[]>`SELECT nextval(pg_get_serial_sequence('"Lead"', 'id'))::int AS id`;
      await tx.salesLeadNumberReservation.create({ data: { id, ...key } });
      return { id, dealName: defaultDealName(id) };
    });
  }

  /** Creates a deal or records a repeat inquiry on the existing sale. */
  async create(managerId: number, dto: CreateManualLeadV2Dto) {
    const phoneNumber = dto.phone == null ? undefined : normalizePhoneNumber(dto.phone);
    const email = dto.email?.trim().toLowerCase();
    if (phoneNumber === null || (!phoneNumber && !email)) throw new BadRequestException("Provide a valid phone or email");
    const stage = dto.salesStage ?? "UNPROCESSED";
    if (stage === "CONSULTATION_SCHEDULED") throw consultationBookingRequired();
    const isSchoolLead = dto.inquiryType === "SCHOOL_BASE" || (dto.inquiryType === undefined && stage === "SCHOOL_BASE");
    if (isSchoolLead && (!dto.schoolName || !(dto.studentName || dto.studentId || (dto.role === "student" && dto.name)))) {
      throw new BadRequestException("School base requires the school and the student's name or ID");
    }
    if (dto.nextAction && stage === "CLOSED_LOST") throw new BadRequestException("An archived deal cannot have an initial action");
    const consultationDate = dto.consultationDate ? new Date(dto.consultationDate) : null;
    if (dto.source && (dto.source === LEAD_SOURCE.SCHOOL_BASE) !== isSchoolLead)
      throw new BadRequestException("The school-base source and SCHOOL_BASE stage must be used together");
    const sourceCode = dto.source ?? (isSchoolLead ? LEAD_SOURCE.SCHOOL_BASE : LEAD_SOURCE.OFFICE_MANUAL);
    const action = dto.nextAction && { title: dto.nextAction.title, dueAt: new Date(dto.nextAction.dueAt) };
    if (action && !(action.dueAt.getTime() > Date.now())) throw new BadRequestException("The next action must have a future deadline");

    const metrics = readFrontendLeadMetrics(dto);
    const wantsQuestionnaire = dto.answers != null || dto.quizVersion != null || metrics !== undefined;
    const hasFullContact = (dto.name || dto.firstName) && phoneNumber && email;
    if (wantsQuestionnaire && (!dto.role || !dto.locale)) throw new BadRequestException("Calculator answers require a role and locale");
    const questionnaire =
      (wantsQuestionnaire || hasFullContact) && dto.role && dto.locale
        ? this.calculator.calculate({ ...dto, role: dto.role, locale: dto.locale, answers: dto.answers ?? [] }, metrics)
        : undefined;
    const contactName = [dto.firstName, dto.lastName].filter(Boolean).join(" ").trim() || dto.name?.trim();
    const normalized = {
      displayName: contactName || undefined,
      firstName: dto.firstName ?? undefined,
      lastName: dto.lastName ?? undefined,
      phoneNumber,
      email,
      role: dto.role ?? undefined,
      preferredLanguage: dto.locale ?? undefined,
    };
    const source = await this.activeSource(sourceCode);
    const params = {
      sourceId: source.id,
      sourceCode: source.code,
      createdByUserId: managerId,
      rawPayload: JSON.parse(JSON.stringify(dto)),
      mapping: {
        normalized,
        normalizedPayload: { ...normalized, questionnaire, studentName: dto.studentName, schoolName: dto.schoolName, contactChannel: dto.contactChannel },
        metrics: questionnaire?.metrics,
        schemaVersion: "office-manual-v2",
        calculatorVersion: questionnaire?.version,
      },
    };
    const result = await leadTransaction(this.prisma, async tx => {
      if (dto.targetCountryIds?.length && (await tx.country.count({ where: { id: { in: dto.targetCountryIds } } })) !== dto.targetCountryIds.length) {
        throw new BadRequestException("Unknown country IDs");
      }
      const canAssign = await tx.user.findFirst({
        where: { id: managerId, deletedAt: null, role: { code: SALES_MANAGER_ROLE, deletedAt: null, permissions: { some: { code: LEAD_PERMISSION.ACCEPT, deletedAt: null } } } },
        select: { id: true },
      });
      if (!canAssign) throw new ForbiddenException("Lead assignment permission required");

      const reservationId = dto.reservedLeadId ?? undefined;
      if (reservationId !== undefined) {
        const reservation = await tx.salesLeadNumberReservation.findFirst({ where: { id: reservationId, managerId } });
        if (!reservation) throw new ConflictException("Invalid deal number reservation");
        if (reservation.consumedLeadId !== null) {
          const existing = await tx.lead.findFirst({ where: { id: reservation.consumedLeadId, deletedAt: null }, select: { id: true, assignedSalesManagerId: true } });
          if (!existing) throw new ConflictException("This deal number has already been used");
          return { lead: existing, created: false as const };
        }
      }
      const { studentId, admissionYear, serviceCode } = dto;
      const student = studentId
        ? await tx.user.findFirst({
            where: { id: studentId, deletedAt: null, role: { code: { in: ["STUDENT", "SCHOOLBOY"] }, deletedAt: null } },
            select: { firstname: true, lastname: true },
          })
        : null;
      if (studentId && !student) throw new BadRequestException("Unknown student");
      if (studentId && admissionYear && serviceCode) {
        const existing = await tx.lead.findUnique({
          where: { studentId_admissionYear_serviceCode: { studentId, admissionYear, serviceCode } },
          select: { id: true, assignedSalesManagerId: true, deletedAt: true },
        });
        if (existing) {
          if (existing.deletedAt) throw new ConflictException("This inquiry requires manual review");
          const submission = await this.repo.appendSubmission(tx, existing.id, {
            ...params,
            mapping: { ...params.mapping, schemaVersion: REPEAT_INQUIRY_SCHEMA_VERSION },
          });
          await tx.leadActivity.create({
            data: { leadId: existing.id, actorUserId: managerId, type: LEAD_ACTIVITY.REPEAT_INQUIRY, metadata: { submissionId: submission.id } },
          });
          if (reservationId !== undefined) await tx.salesLeadNumberReservation.update({ where: { id: reservationId }, data: { consumedLeadId: existing.id } });
          return { lead: existing, created: false as const };
        }
      }

      const assignedAt = new Date();
      const lead = await this.repo.createLeadWithSubmission(
        {
          ...params,
          workflow: {
            id: reservationId,
            salesStage: stage,
            consultationDate,
            ...(stage === "CLOSED_LOST" ? { status: "REJECTED" as const, rejectedAt: assignedAt } : {}),
            assignedSalesManagerId: managerId,
            acceptedAt: assignedAt,
            studentId,
            admissionYear,
            serviceCode,
            studentName: dto.studentName ?? (student ? `${student.firstname} ${student.lastname}`.trim() || null : null),
            schoolName: dto.schoolName,
            inquiryType: dto.inquiryType ?? (isSchoolLead ? "SCHOOL_BASE" : "INBOUND"),
            contactChannel: dto.contactChannel,
            dealName: reservationId !== undefined && dto.dealName === defaultDealName(reservationId) ? null : dto.dealName,
            cityOverride: dto.city,
            gradeOverride: dto.grade,
            targetCountriesOverride: dto.targetCountryIds ?? undefined,
            studyAbroadPlan: dto.studyAbroadPlan,
            originalSourceText: dto.originalSourceText,
            sourceDetails: dto.sourceDetails,
            utmTags: dto.utmTags,
            sourceId: source.id,
            branchCode: dto.branchCode,
            familyInterestConfirmed: dto.familyInterestConfirmed,
            inquiryRequest: dto.request,
            decisionParticipants: dto.decisionParticipants,
            qualification: dto.qualification,
          },
        },
        tx,
      );
      const card = await this.sales.findCreatedDetail(lead.id, managerId, tx);
      if (stage !== "UNPROCESSED" && stage !== "ASSIGNED") {
        assertSalesStageFields(card, stage);
      }
      const restricted = await isContactRestricted(tx, lead);
      const task = !restricted && action ? await tx.leadTask.create({ data: { leadId: lead.id, assigneeId: managerId, contactTask: true, ...action } }) : null;
      const dueAt = !restricted && !action && stage !== "CLOSED_LOST" ? await firstContactDueAt(tx, managerId, assignedAt) : null;
      const activity = await tx.leadActivity.create({
        data: {
          leadId: lead.id,
          actorUserId: managerId,
          type: LEAD_ACTIVITY.ACCEPTED,
          metadata: { managerId, salesStage: stage, taskId: task?.id ?? null, firstContactDueAt: dueAt?.toISOString() ?? null },
        },
        select: { id: true },
      });
      if (stage === "CLOSED_LOST") await tx.leadActivity.create({ data: { leadId: lead.id, actorUserId: managerId, type: LEAD_ACTIVITY.REJECTED, metadata: { reason: null } } });
      if (stage !== "UNPROCESSED") await recordSalesStageChange(tx, { id: lead.id, salesStage: "UNPROCESSED" }, managerId, stage, undefined, { manual: true });
      await recordInitialAssignment(tx, lead.id, managerId, activity.id, assignedAt);
      if (reservationId !== undefined) await tx.salesLeadNumberReservation.update({ where: { id: reservationId }, data: { consumedLeadId: lead.id } });
      return { lead: task ? await this.sales.findCreatedDetail(lead.id, managerId, tx) : card, created: true as const };
    });
    if (result.created && stage === "UNPROCESSED") this.realtime.emitLeadCreated(result.lead);
    if (result.lead.assignedSalesManagerId) {
      this.realtime.emitLeadUpdated(result.lead.assignedSalesManagerId, { id: result.lead.id });
    } else if (result.created) {
      this.realtime.emitLeadCreated(result.lead);
    }
    return result;
  }

  /** Appends an immutable questionnaire snapshot and synchronizes its language on the owned lead. */
  async saveAnswers(managerId: number, leadId: number, dto: SaveCalculatorAnswersDto) {
    const questionnaire = this.calculator.calculate(dto, readFrontendLeadMetrics(dto));
    const source = await this.activeSource(LEAD_SOURCE.OFFICE_MANUAL);
    const submission = await leadTransaction(this.prisma, async tx => {
      const lead = await tx.lead.findFirst({ where: { id: leadId, assignedSalesManagerId: managerId, deletedAt: null } });
      if (!lead) throw new NotFoundException("Lead not found");
      if (lead.contractId || ["CONTRACT_PENDING", "CONVERTED"].includes(lead.status)) throw new ConflictException("Contract questionnaire is already frozen");
      if (lead.role !== null && lead.role !== dto.role) throw new BadRequestException("Questionnaire role must match lead role");
      const saved = await tx.leadSubmission.create({
        data: {
          leadId,
          sourceId: source.id,
          schemaVersion: "office-manual-v2",
          calculatorVersion: questionnaire.version,
          rawPayload: JSON.parse(JSON.stringify(dto)),
          normalizedPayload: { questionnaire, role: dto.role, preferredLanguage: dto.locale },
          metrics: questionnaire.metrics,
        },
      });
      await tx.leadActivity.create({ data: { leadId, actorUserId: managerId, type: "QUESTIONNAIRE_SAVED", metadata: { submissionId: saved.id } } });
      await tx.lead.update({ where: { id: leadId }, data: { role: dto.role, preferredLanguage: dto.locale } });
      return saved;
    });
    this.realtime.emitLeadUpdated(managerId, { id: leadId });
    return submission;
  }

  private async activeSource(code: string) {
    const source = await this.repo.findSourceByCode(code);
    if (!source?.isActive) throw new BadRequestException("Manual lead source is not active");
    return source;
  }
}
