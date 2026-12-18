import { Injectable } from "@nestjs/common";
import { Prisma } from "generated/prisma/client";
import { PrismaService } from "src/database/prisma.service";
import { LeadSourceMapping } from "../domain/lead-source-adapter";
import { LEAD_ACTIVITY } from "../domain/lead.constants";

const ingestionLeadInclude = {
  originSource: true,
  submissions: { orderBy: { receivedAt: "desc" as const } },
} as const;

type LeadSubmissionInput = { sourceId: number; mapping: LeadSourceMapping; rawPayload: Prisma.InputJsonObject };

type LeadCreationInput = LeadSubmissionInput & {
  sourceCode: string;
  createdByUserId?: number;
  workflow?: Pick<
    Prisma.LeadUncheckedCreateInput,
    | "id"
    | "status"
    | "rejectedAt"
    | "consultationDate"
    | "salesStage"
    | "assignedSalesManagerId"
    | "acceptedAt"
    | "studentId"
    | "studentName"
    | "schoolName"
    | "admissionYear"
    | "serviceCode"
    | "inquiryType"
    | "contactChannel"
    | "familyInterestConfirmed"
    | "inquiryRequest"
    | "decisionParticipants"
    | "branchCode"
    | "cityOverride"
    | "gradeOverride"
    | "qualification"
    | "dealName"
    | "studyAbroadPlan"
    | "originalSourceText"
    | "sourceDetails"
    | "utmTags"
    | "sourceId"
    | "targetCountriesOverride"
  >;
};

function submissionData({ sourceId, mapping, rawPayload }: LeadSubmissionInput) {
  return {
    sourceId,
    externalSubmissionId: mapping.externalSubmissionId,
    schemaVersion: mapping.schemaVersion,
    calculatorVersion: mapping.calculatorVersion,
    rawPayload,
    normalizedPayload: mapping.normalizedPayload,
    metrics: mapping.metrics,
    submittedAt: mapping.submittedAt,
  };
}

@Injectable()
export class LeadIngestionRepository {
  constructor(private readonly prisma: PrismaService) {}

  findSourceByCode(code: string) {
    return this.prisma.leadSource.findUnique({ where: { code } });
  }

  countCountries(ids: number[]) {
    return this.prisma.country.count({ where: { id: { in: ids } } });
  }

  findByExternalSubmission(sourceId: number, externalSubmissionId: string) {
    return this.prisma.leadSubmission.findUnique({
      where: { sourceId_externalSubmissionId: { sourceId, externalSubmissionId } },
      include: { lead: { include: ingestionLeadInclude } },
    });
  }

  createLeadWithSubmission(params: LeadCreationInput, tx?: Prisma.TransactionClient) {
    const { sourceId, sourceCode, mapping, createdByUserId, workflow } = params;

    const create = (client: Prisma.TransactionClient) =>
      client.lead.create({
        data: {
          ...mapping.normalized,
          salesStage: "UNPROCESSED",
          inquiryType: "INBOUND",
          originSourceId: sourceId,
          sourceId,
          createdByUserId,
          ...workflow,
          submissions: { create: submissionData(params) },
          activities: {
            create: {
              actorUserId: createdByUserId,
              type: LEAD_ACTIVITY.CREATED,
              metadata: { source: sourceCode },
            },
          },
        },
        include: ingestionLeadInclude,
      });
    return tx ? create(tx) : this.prisma.$transaction(create);
  }

  appendSubmission(tx: Prisma.TransactionClient, leadId: number, params: LeadSubmissionInput) {
    return tx.leadSubmission.create({ data: { leadId, ...submissionData(params) } });
  }

  isUniqueConstraintError(error: unknown): boolean {
    return typeof error === "object" && error !== null && "code" in error && (error as { code?: string }).code === "P2002";
  }
}
