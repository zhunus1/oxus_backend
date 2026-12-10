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
import { assignFirstContactTask } from "../domain/first-contact-task";
import { recordInitialAssignment } from "../domain/task-sla-notification";
import { isContactRestricted } from "../domain/sales-contact-restriction";
import { hasWorkingQualification } from "../domain/sales-stage-transition";

function initialStage(dto: CreateManualLeadV2Dto) {
  const stage = dto.salesStage ?? "UNPROCESSED";
  switch (stage) {
    case "UNPROCESSED":
    case "ASSIGNED":
      break;
    case "SCHOOL_BASE":
      if (!dto.schoolName || !(dto.studentName || dto.studentId || (dto.role === "student" && dto.name))) {
        throw new BadRequestException("School base requires the school and the student's name or ID");
      }
      break;
    case "IN_PROGRESS":
      if (!hasWorkingQualification({ ...dto, inquiryRequest: dto.request }) || !dto.nextAction) {
        throw new BadRequestException("In-progress deals require confirmed family interest, a request, qualification and the next action");
      }
      break;
    default:
      throw new BadRequestException("Create the deal in an earlier stage and record the event required for this stage");
  }
  if (dto.nextAction && stage !== "IN_PROGRESS") throw new BadRequestException("An initial next action is supported only in IN_PROGRESS");
  return stage;
}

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

  /** Creates a deal or records a repeat inquiry on the existing sale. */
  async create(managerId: number, dto: CreateManualLeadV2Dto) {
    const phoneNumber = dto.phone == null ? undefined : normalizePhoneNumber(dto.phone);
    const email = dto.email?.trim().toLowerCase();
    if (phoneNumber === null || (!phoneNumber && !email)) throw new BadRequestException("Provide a valid phone or email");
    const stage = initialStage(dto);
    const isSchoolLead = stage === "SCHOOL_BASE";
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
      if (stage !== "UNPROCESSED") {
        const canAssign = await tx.user.findFirst({
          where: { id: managerId, deletedAt: null, role: { code: SALES_MANAGER_ROLE, deletedAt: null, permissions: { some: { code: LEAD_PERMISSION.ACCEPT, deletedAt: null } } } },
          select: { id: true },
        });
        if (!canAssign) throw new ForbiddenException("Lead assignment permission required");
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
          return { lead: existing, created: false as const };
        }
      }

      const assignedAt = stage === "UNPROCESSED" ? null : new Date();
      const lead = await this.repo.createLeadWithSubmission(
        {
          ...params,
          workflow: {
            salesStage: stage,
            assignedSalesManagerId: assignedAt ? managerId : null,
            acceptedAt: assignedAt,
            studentId,
            admissionYear,
            serviceCode,
            studentName: dto.studentName ?? (student ? `${student.firstname} ${student.lastname}`.trim() || null : null),
            schoolName: dto.schoolName,
            inquiryType: dto.inquiryType ?? (isSchoolLead ? "SCHOOL_BASE" : "INBOUND"),
            contactChannel: dto.contactChannel,
            dealName: dto.dealName,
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
      if (assignedAt) {
        const task = (await isContactRestricted(tx, lead))
          ? null
          : action
            ? await tx.leadTask.create({ data: { leadId: lead.id, assigneeId: managerId, contactTask: true, ...action } })
            : await assignFirstContactTask(tx, lead.id, managerId, assignedAt);
        const activity = await tx.leadActivity.create({
          data: { leadId: lead.id, actorUserId: managerId, type: LEAD_ACTIVITY.ACCEPTED, metadata: { salesStage: stage, taskId: task?.id ?? null } },
          select: { id: true },
        });
        await recordInitialAssignment(tx, lead.id, managerId, activity.id, assignedAt);
      }
      const card = assignedAt ? await this.sales.findCreatedDetail(lead.id, managerId, tx) : lead;
      return { lead: card, created: true as const };
    });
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
