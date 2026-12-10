import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from "@nestjs/common";
import { createHash } from "node:crypto";
import { Prisma, type SchoolLeadImportOutcome } from "generated/prisma/client";
import { pageBounds, type PageQueryDto } from "src/common/dto/page-query.dto";
import { PrismaService } from "src/database/prisma.service";
import {
  SCHOOL_IMPORT_MAX_ROWS,
  type ResolveSchoolLeadReviewDto,
  type SchoolLeadImportDto,
  type SchoolLeadImportRowDto,
  type SchoolLeadReviewQueryDto,
} from "../api/dto/sales/school-lead-import.dto";
import { LEAD_PERMISSION, LEAD_SOURCE, SALES_DIRECTOR_ROLE } from "../domain/lead.constants";
import { leadTransaction } from "../domain/lead-transaction";
import { normalizePhoneNumber } from "../domain/phone-number";
import { LeadIngestionRepository } from "../repository/lead-ingestion.repository";

const batchSelect = {
  id: true,
  schoolCode: true,
  schoolName: true,
  externalBatchId: true,
  createdAt: true,
  createdById: true,
  createdCount: true,
  linkedCount: true,
  reviewCount: true,
  source: { select: { id: true, code: true, name: true } },
} satisfies Prisma.SchoolLeadImportBatchSelect;
type Batch = Prisma.SchoolLeadImportBatchGetPayload<{ select: typeof batchSelect }>;

const importLeadSelect = {
  id: true,
  status: true,
  salesStage: true,
  inquiryType: true,
  assignedSalesManagerId: true,
  deletedAt: true,
  studentId: true,
  studentName: true,
  schoolName: true,
  displayName: true,
  role: true,
  phoneNumber: true,
  email: true,
  cityOverride: true,
  gradeOverride: true,
  admissionYear: true,
  serviceCode: true,
} satisfies Prisma.LeadSelect;
type ImportLead = Prisma.LeadGetPayload<{ select: typeof importLeadSelect }>;

type ImportRow = ReturnType<typeof normalizeRow>;
type SalePeriod = { admissionYear?: number | null; serviceCode?: string | null };
type RowIdentity = SalePeriod & {
  batchId: string;
  externalRowId: string;
  externalStudentId: string | null;
  leadId: number | null;
  data: Prisma.JsonValue;
  resolution?: Prisma.JsonValue;
};
type Resolution = {
  action: ResolveSchoolLeadReviewDto["action"];
  note: string;
  resolvedById: number;
  resolvedAt: string;
  batchId: string;
  externalRowId: string;
  leadId: number;
  studentId: number | null;
  schoolStudentId: string | null;
  admissionYear: number;
  serviceCode: string;
};
type ImportMatch = { lead: ImportLead | null; reason: string | null; resolution?: Resolution };

const reviewBatchSelect = { id: true, schoolCode: true, schoolName: true, externalBatchId: true, source: batchSelect.source } satisfies Prisma.SchoolLeadImportBatchSelect;
const reviewRowSelect = {
  externalRowId: true,
  lineNumber: true,
  leadId: true,
  outcome: true,
  reason: true,
  data: true,
  resolution: true,
  batch: { select: reviewBatchSelect },
} satisfies Prisma.SchoolLeadImportRowSelect;

function normalizeRow(row: SchoolLeadImportRowDto) {
  const phoneNumber = row.phone == null ? null : normalizePhoneNumber(row.phone);
  if (row.phone != null && !phoneNumber) {
    throw new BadRequestException({ statusCode: 400, error: "Bad Request", message: "Invalid school contact phone", externalRowId: row.externalRowId });
  }
  return {
    externalRowId: row.externalRowId,
    externalStudentId: row.externalStudentId ?? null,
    studentId: row.studentId ?? null,
    studentName: row.studentName,
    contactName: row.contactName ?? null,
    contactRole: row.contactRole ?? null,
    phoneNumber,
    email: row.email?.toLowerCase() ?? null,
    city: row.city ?? null,
    grade: row.grade ?? null,
    admissionYear: row.admissionYear ?? null,
    serviceCode: row.serviceCode ?? null,
  };
}

function sameName(left: string | null | undefined, right: string) {
  const normalized = (name: string) => name.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
  return Boolean(left && normalized(left) === normalized(right));
}

function compatiblePeriod(left: SalePeriod, right: SalePeriod) {
  return (
    (left.admissionYear == null || right.admissionYear == null || left.admissionYear === right.admissionYear) &&
    (left.serviceCode == null || right.serviceCode == null || left.serviceCode === right.serviceCode)
  );
}

function exactPeriod(left: SalePeriod, right: SalePeriod) {
  return left.admissionYear != null && left.serviceCode != null && left.admissionYear === right.admissionYear && left.serviceCode === right.serviceCode;
}

function confirmedSchoolId(identity: RowIdentity) {
  return identity.resolution ? (identity.resolution as Resolution).schoolStudentId : identity.externalStudentId;
}

function confirmedPeriod(identity: RowIdentity): SalePeriod {
  return (identity.resolution as Resolution | null) ?? identity;
}

function schoolStudentMatches(row: ImportRow, identities: RowIdentity[]) {
  return row.externalStudentId === null
    ? []
    : identities.filter(identity => confirmedSchoolId(identity) === row.externalStudentId && compatiblePeriod(row, confirmedPeriod(identity)));
}

function reviewedIdentity(row: ImportRow, identities: RowIdentity[]) {
  return identities.find(identity => {
    if (!identity.resolution || identity.externalRowId !== row.externalRowId || identity.admissionYear !== row.admissionYear || identity.serviceCode !== row.serviceCode)
      return false;
    const original = identity.data as ImportRow;
    return (
      original.externalStudentId === row.externalStudentId &&
      original.studentId === row.studentId &&
      (row.externalStudentId !== null || row.studentId !== null || sameName(original.studentName, row.studentName))
    );
  });
}

function sameContact(row: ImportRow, lead: ImportLead) {
  return (row.phoneNumber !== null && row.phoneNumber === lead.phoneNumber) || (row.email !== null && row.email === lead.email?.toLowerCase());
}

function sameDecision(dto: ResolveSchoolLeadReviewDto, row: ImportRow, resolution: Resolution) {
  return (
    dto.action === resolution.action &&
    row.studentId === resolution.studentId &&
    exactPeriod(row, resolution) &&
    (dto.action !== "LINK_EXISTING" || dto.leadId === resolution.leadId)
  );
}

function uniqueValues<T>(values: (T | null)[]) {
  return [...new Set(values.filter((value): value is T => value !== null))];
}

function presentBatch({ createdCount, linkedCount, reviewCount, ...batch }: Batch) {
  return { ...batch, totals: { created: createdCount, linked: linkedCount, reviewRequired: reviewCount } };
}

@Injectable()
export class SchoolLeadImportService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly ingestion: LeadIngestionRepository,
  ) {}

  list(actorId: number, query: PageQueryDto) {
    const { page, limit, skip } = pageBounds(query);
    return this.prisma.$transaction(
      async tx => {
        await this.requireDirector(tx, actorId);
        const batches = await tx.schoolLeadImportBatch.findMany({ select: batchSelect, orderBy: [{ createdAt: "desc" }, { id: "desc" }], skip, take: limit });
        const total = await tx.schoolLeadImportBatch.count();
        return { data: batches.map(presentBatch), meta: { page, limit, total, totalPages: Math.ceil(total / limit) } };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
  }

  detail(actorId: number, id: string) {
    return this.prisma.$transaction(
      async tx => {
        await this.requireDirector(tx, actorId);
        return this.batchDetails(tx, id, true);
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
  }

  reviews(actorId: number, query: SchoolLeadReviewQueryDto) {
    const { page, limit, skip } = pageBounds(query);
    return this.prisma.$transaction(
      async tx => {
        await this.requireDirector(tx, actorId);
        const where = { outcome: "REVIEW_REQUIRED", batchId: query.batchId } satisfies Prisma.SchoolLeadImportRowWhereInput;
        const [data, total] = await Promise.all([
          tx.schoolLeadImportRow.findMany({
            where,
            skip,
            take: limit,
            orderBy: [{ batch: { createdAt: "asc" } }, { batchId: "asc" }, { lineNumber: "asc" }, { externalRowId: "asc" }],
            select: { batch: { select: reviewBatchSelect }, externalRowId: true, lineNumber: true, reason: true },
          }),
          tx.schoolLeadImportRow.count({ where }),
        ]);
        return { data, meta: { page, limit, total, totalPages: Math.ceil(total / limit) } };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
  }

  review(actorId: number, batchId: string, externalRowId: string) {
    return this.prisma.$transaction(
      async tx => {
        await this.requireDirector(tx, actorId);
        const review = await this.reviewRow(tx, batchId, externalRowId);
        const row = review.data as ImportRow;
        const { identities, leads } = await this.loadMatches(tx, review.batch.source.id, review.batch.schoolCode, [row]);
        const candidates = [...leads.values()]
          .sort((a, b) => a.id - b.id)
          .map(lead => ({
            leadId: lead.id,
            studentId: lead.studentId,
            studentName: lead.studentName,
            schoolName: lead.schoolName,
            admissionYear: lead.admissionYear,
            serviceCode: lead.serviceCode,
            salesStage: lead.salesStage,
            status: lead.status,
            assignedSalesManagerId: lead.assignedSalesManagerId,
            archived: lead.deletedAt !== null,
            evidence: [
              ...(identities.some(identity => identity.leadId === lead.id && identity.externalRowId === externalRowId) ? ["EXTERNAL_ROW_ID"] : []),
              ...(row.externalStudentId && identities.some(identity => identity.leadId === lead.id && confirmedSchoolId(identity) === row.externalStudentId)
                ? ["SCHOOL_STUDENT_ID"]
                : []),
              ...(row.studentId !== null && row.studentId === lead.studentId ? ["STUDENT_ACCOUNT"] : []),
              ...(sameContact(row, lead) ? ["SHARED_CONTACT"] : []),
            ],
          }));
        const relatedRows = identities.map(({ batchId, externalRowId, externalStudentId, leadId, admissionYear, serviceCode }) => ({
          batchId,
          externalRowId,
          externalStudentId,
          leadId,
          admissionYear,
          serviceCode,
        }));
        return { ...review, candidates, relatedRows };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
  }

  resolve(actorId: number, batchId: string, externalRowId: string, dto: ResolveSchoolLeadReviewDto) {
    if (dto.action === "CREATE_SEPARATE" && dto.leadId !== undefined) throw new BadRequestException("A deal ID is only allowed when linking an existing deal");
    return leadTransaction(this.prisma, async tx => {
      await this.requireDirector(tx, actorId);
      const review = await this.reviewRow(tx, batchId, externalRowId);
      const original = review.data as ImportRow;
      if (
        (original.admissionYear !== null && dto.admissionYear !== undefined && dto.admissionYear !== original.admissionYear) ||
        (original.serviceCode !== null && dto.serviceCode !== undefined && dto.serviceCode !== original.serviceCode)
      ) {
        throw new ConflictException("Submit a corrected school row if its admission year or service is wrong");
      }
      const row = {
        ...original,
        studentId: dto.studentId ?? original.studentId,
        admissionYear: original.admissionYear ?? dto.admissionYear ?? null,
        serviceCode: original.serviceCode ?? dto.serviceCode ?? null,
      };
      if (review.resolution) {
        const prior = review.resolution as Resolution;
        if (!sameDecision(dto, row, prior) || dto.note !== prior.note) throw new ConflictException("This row already has a different resolution");
        return review;
      }
      if (row.admissionYear == null || row.serviceCode == null || (row.studentId === null && row.externalStudentId === null)) {
        throw new ConflictException("A verified student identifier, admission year and service are required");
      }

      const sourceId = review.batch.source.id;
      const { identities, leads, students } = await this.loadMatches(tx, sourceId, review.batch.schoolCode, [original, row]);
      if (row.studentId !== null && !students.has(row.studentId)) throw new ConflictException("Confirm a current OXUS student account");
      const reviewed = reviewedIdentity(original, identities);
      if (reviewed) {
        const prior = reviewed.resolution as Resolution;
        if (reviewed.leadId === null || !sameDecision(dto, row, prior)) throw new ConflictException("This identity already has a different resolution");
        return this.recordResolution(tx, batchId, externalRowId, reviewed.leadId, "LINKED", prior);
      }

      const schoolMatches = schoolStudentMatches(row, identities);
      const accountMatches = row.studentId === null ? [] : [...leads.values()].filter(lead => lead.studentId === row.studentId && compatiblePeriod(row, lead));
      let leadId: number;
      let outcome: "LINKED" | "CREATED";
      if (dto.action === "LINK_EXISTING") {
        const target = dto.leadId === undefined ? undefined : leads.get(dto.leadId);
        const matchesAccount = target && target.studentId !== null && target.studentId === row.studentId && exactPeriod(row, target);
        const matchesSchool =
          target && compatiblePeriod(row, target) && schoolMatches.some(identity => identity.leadId === target.id && exactPeriod(row, confirmedPeriod(identity)));
        if (!target || (!matchesAccount && !matchesSchool) || (row.studentId !== null && target.studentId !== null && row.studentId !== target.studentId)) {
          throw new ConflictException("The selected deal must match the confirmed student, admission year and service independently of parent contacts");
        }
        leadId = target.id;
        outcome = "LINKED";
      } else {
        if (accountMatches.length || schoolMatches.length) throw new ConflictException("A deal already matches or may match this student and sale period");
        const lead = await this.createLead(tx, actorId, sourceId, review.batch.schoolName, batchId, row);
        leadId = lead.id;
        outcome = "CREATED";
      }
      const resolution: Resolution = {
        action: dto.action,
        note: dto.note,
        resolvedById: actorId,
        resolvedAt: new Date().toISOString(),
        batchId,
        externalRowId,
        leadId,
        studentId: row.studentId,
        schoolStudentId: schoolMatches.every(identity => identity.leadId === leadId) ? row.externalStudentId : null,
        admissionYear: row.admissionYear,
        serviceCode: row.serviceCode,
      };
      await tx.leadActivity.create({ data: { leadId, actorUserId: actorId, type: "SCHOOL_IMPORT_REVIEW_RESOLVED", metadata: resolution } });
      return this.recordResolution(tx, batchId, externalRowId, leadId, outcome, resolution);
    });
  }

  async import(actorId: number, dto: SchoolLeadImportDto) {
    if (dto.rows.length < 1 || dto.rows.length > SCHOOL_IMPORT_MAX_ROWS) throw new BadRequestException("Invalid school batch row count");
    const rows = dto.rows.map(normalizeRow);
    if (new Set(rows.map(row => row.externalRowId)).size !== rows.length) throw new BadRequestException("School row identifiers must be unique within a batch");

    const ordered = [...rows].sort((left, right) => (left.externalRowId < right.externalRowId ? -1 : 1));
    const inputHash = createHash("sha256")
      .update(JSON.stringify({ schoolName: dto.schoolName, rows: ordered }))
      .digest("hex");
    return leadTransaction(this.prisma, async tx => {
      await this.requireDirector(tx, actorId);
      const source = await tx.leadSource.findUnique({ where: { code: LEAD_SOURCE.SCHOOL_BASE }, select: { id: true, isActive: true } });
      if (!source?.isActive) throw new ConflictException("The school lead source is not active");
      const batchKey = { sourceId: source.id, schoolCode: dto.schoolCode, externalBatchId: dto.externalBatchId };
      const previous = await tx.schoolLeadImportBatch.findUnique({ where: { sourceId_schoolCode_externalBatchId: batchKey }, select: { id: true, inputHash: true } });
      if (previous) {
        if (previous.inputHash !== inputHash) throw new ConflictException("This school batch ID already identifies a different import");
        return this.batchDetails(tx, previous.id);
      }
      const batch = await tx.schoolLeadImportBatch.create({
        data: { ...batchKey, schoolName: dto.schoolName, createdById: actorId, inputHash },
        select: { id: true },
      });
      const { identities, leads, students } = await this.loadMatches(tx, source.id, dto.schoolCode, rows);
      const imported: Prisma.SchoolLeadImportRowCreateManyInput[] = [];
      const links: Prisma.LeadActivityCreateManyInput[] = [];
      const counts = { createdCount: 0, linkedCount: 0, reviewCount: 0 };
      for (const [index, row] of rows.entries()) {
        const match = this.importMatch(row, identities, leads, students);
        let lead = match.lead;
        let outcome: SchoolLeadImportOutcome = "REVIEW_REQUIRED";
        if (match.reason) {
          counts.reviewCount++;
        } else if (lead) {
          outcome = "LINKED";
          counts.linkedCount++;
          if (!match.resolution) lead = await this.fillUnassignedSchoolLead(tx, lead, dto.schoolName, row);
          links.push({ leadId: lead.id, actorUserId: actorId, type: "SCHOOL_IMPORT_LINKED", metadata: { batchId: batch.id, externalRowId: row.externalRowId } });
        } else {
          outcome = "CREATED";
          counts.createdCount++;
          lead = await this.createLead(tx, actorId, source.id, dto.schoolName, batch.id, row);
        }

        const receipt = {
          batchId: batch.id,
          externalRowId: row.externalRowId,
          lineNumber: index + 1,
          externalStudentId: row.externalStudentId,
          admissionYear: row.admissionYear,
          serviceCode: row.serviceCode,
          data: row,
          leadId: lead?.id ?? null,
          outcome,
          reason: match.reason,
          ...(match.resolution ? { resolution: match.resolution } : {}),
        };
        imported.push(receipt);
        if (lead) {
          leads.set(lead.id, lead);
          identities.push(receipt);
        }
      }
      await tx.schoolLeadImportRow.createMany({ data: imported });
      if (links.length) await tx.leadActivity.createMany({ data: links });
      await tx.schoolLeadImportBatch.update({ where: { id: batch.id }, data: counts });
      return this.batchDetails(tx, batch.id);
    });
  }

  private importMatch(row: ImportRow, identities: RowIdentity[], leads: Map<number, ImportLead>, students: Set<number>): ImportMatch {
    const prior = reviewedIdentity(row, identities);
    if (prior) {
      const lead = prior.leadId === null ? undefined : leads.get(prior.leadId);
      if (!lead) return { lead: null, reason: "ARCHIVED_MATCH" };
      const resolution = prior.resolution as Resolution;
      if (!compatiblePeriod(resolution, lead) || (resolution.studentId !== null && lead.studentId !== null && resolution.studentId !== lead.studentId)) {
        return { lead: null, reason: "CONFLICTING_IDENTITY" };
      }
      return { lead, reason: null, resolution };
    }
    if (row.studentId !== null && !students.has(row.studentId)) return { lead: null, reason: "UNKNOWN_STUDENT" };
    return this.match(row, identities, leads);
  }

  private async loadMatches(tx: Prisma.TransactionClient, sourceId: number, schoolCode: string, rows: ImportRow[]) {
    const schoolStudentIds = uniqueValues(rows.map(row => row.externalStudentId));
    const accountIds = uniqueValues(rows.map(row => row.studentId));
    const identities: RowIdentity[] = await tx.schoolLeadImportRow.findMany({
      where: {
        batch: { sourceId, schoolCode },
        outcome: { in: ["CREATED", "LINKED"] },
        OR: [{ externalRowId: { in: rows.map(row => row.externalRowId) } }, { externalStudentId: { in: schoolStudentIds } }],
      },
      select: { batchId: true, externalRowId: true, externalStudentId: true, admissionYear: true, serviceCode: true, leadId: true, data: true, resolution: true },
    });
    const [leads, students] = await Promise.all([
      tx.lead.findMany({
        where: {
          OR: [
            { id: { in: uniqueValues(identities.map(row => row.leadId)) } },
            { studentId: { in: accountIds } },
            { phoneNumber: { in: uniqueValues(rows.map(row => row.phoneNumber)) } },
            { email: { in: uniqueValues(rows.map(row => row.email)), mode: "insensitive" } },
          ],
        },
        select: importLeadSelect,
      }),
      tx.user.findMany({
        where: { id: { in: accountIds }, deletedAt: null, role: { code: { in: ["STUDENT", "SCHOOLBOY"] }, deletedAt: null } },
        select: { id: true },
      }),
    ]);
    return { identities, leads: new Map(leads.map(lead => [lead.id, lead])), students: new Set(students.map(student => student.id)) };
  }

  private match(row: ImportRow, identities: RowIdentity[], leads: Map<number, ImportLead>): ImportMatch {
    // A manually resolved reuse of a row ID must not shadow an earlier valid owner of that ID.
    const byRow = identities.filter(identity => !identity.resolution && identity.externalRowId === row.externalRowId);
    for (const identity of byRow) {
      const earlier = identity.data as Partial<ImportRow>;
      const sameSchoolStudent = row.externalStudentId !== null && row.externalStudentId === identity.externalStudentId;
      const sameAccount = row.studentId !== null && (row.studentId === earlier.studentId || row.studentId === leads.get(identity.leadId ?? 0)?.studentId);
      if (
        !compatiblePeriod(row, identity) ||
        (row.externalStudentId && identity.externalStudentId && !sameSchoolStudent) ||
        (row.studentId && earlier.studentId && row.studentId !== earlier.studentId) ||
        (!sameSchoolStudent && !sameAccount && !sameName(earlier.studentName, row.studentName))
      )
        return { lead: null, reason: "CONFLICTING_IDENTITY" };
    }
    const sameSchoolStudent = schoolStudentMatches(row, identities);
    const sameAccount = row.studentId === null ? [] : [...leads.values()].filter(lead => lead.studentId === row.studentId && compatiblePeriod(row, lead));
    const matches = [
      ...byRow.map(identity => identity.leadId),
      ...sameSchoolStudent.filter(identity => exactPeriod(row, confirmedPeriod(identity))).map(identity => identity.leadId),
      ...sameAccount.filter(lead => exactPeriod(row, lead)).map(lead => lead.id),
    ];
    const ids = uniqueValues(matches);
    if (matches.includes(null)) return { lead: null, reason: "ARCHIVED_MATCH" };
    if (ids.length > 1) return { lead: null, reason: "CONFLICTING_IDENTITY" };

    const possibleIds = [...sameSchoolStudent.map(identity => identity.leadId), ...sameAccount.map(lead => lead.id)];
    if (possibleIds.some(id => id !== ids[0])) return { lead: null, reason: "AMBIGUOUS_IDENTITY" };
    if (ids.length) {
      const match = leads.get(ids[0]);
      if (!match || match.deletedAt) return { lead: null, reason: "ARCHIVED_MATCH" };
      if (!compatiblePeriod(row, match) || (row.studentId && match.studentId && row.studentId !== match.studentId)) return { lead: null, reason: "CONFLICTING_IDENTITY" };
      return { lead: match, reason: null };
    }

    // Shared contacts never establish student identity, even if the names look the same.
    const possibleContact = [...leads.values()].some(
      lead =>
        sameContact(row, lead) &&
        (!row.studentId || !lead.studentId || row.studentId === lead.studentId) &&
        sameName(lead.studentName ?? (lead.role === "student" ? lead.displayName : null), row.studentName) &&
        compatiblePeriod(row, lead),
    );
    return { lead: null, reason: possibleContact ? "AMBIGUOUS_IDENTITY" : null };
  }

  private createLead(tx: Prisma.TransactionClient, actorId: number, sourceId: number, schoolName: string, batchId: string, row: ImportRow) {
    const normalized = {
      displayName: row.contactName ?? (row.contactRole === "student" ? row.studentName : undefined),
      phoneNumber: row.phoneNumber ?? undefined,
      email: row.email ?? undefined,
      role: row.contactRole ?? undefined,
    };
    return this.ingestion.createLeadWithSubmission(
      {
        sourceId,
        sourceCode: LEAD_SOURCE.SCHOOL_BASE,
        createdByUserId: actorId,
        rawPayload: { ...row, schoolName, batchId },
        mapping: { normalized, normalizedPayload: { ...row, schoolName, batchId }, schemaVersion: "school-base-import-v1" },
        workflow: {
          salesStage: "SCHOOL_BASE",
          inquiryType: "SCHOOL_BASE",
          studentId: row.studentId,
          studentName: row.studentName,
          schoolName,
          admissionYear: row.admissionYear,
          serviceCode: row.serviceCode,
          cityOverride: row.city,
          gradeOverride: row.grade,
        },
      },
      tx,
    );
  }

  private fillUnassignedSchoolLead(tx: Prisma.TransactionClient, lead: ImportLead, schoolName: string, row: ImportRow) {
    if (lead.inquiryType !== "SCHOOL_BASE" || lead.salesStage !== "SCHOOL_BASE" || lead.status !== "NEW" || lead.assignedSalesManagerId) return lead;
    const contactMatches =
      (!lead.role || !row.contactRole || lead.role === row.contactRole) &&
      (!lead.phoneNumber || !row.phoneNumber || lead.phoneNumber === row.phoneNumber) &&
      (!lead.email || !row.email || lead.email.toLowerCase() === row.email) &&
      (!lead.displayName || !row.contactName || sameName(lead.displayName, row.contactName));
    const values = {
      ...(contactMatches
        ? {
            phoneNumber: row.phoneNumber,
            email: row.email,
            displayName: row.contactName ?? (row.contactRole === "student" ? row.studentName : null),
            role: row.contactRole,
          }
        : {}),
      schoolName,
      studentName: row.studentName,
      gradeOverride: row.grade,
      cityOverride: row.city,
      studentId: row.studentId,
      admissionYear: row.admissionYear,
      serviceCode: row.serviceCode,
    };
    const data = Object.fromEntries(Object.entries(values).filter(([field, value]) => value != null && lead[field as keyof typeof values] == null));
    if (!Object.keys(data).length) return lead;
    return tx.lead.update({ where: { id: lead.id }, data, select: importLeadSelect });
  }

  private async batchDetails(tx: Prisma.TransactionClient, id: string, includeReviewData = false) {
    const batch = await tx.schoolLeadImportBatch.findUnique({
      where: { id },
      select: {
        ...batchSelect,
        rows: { orderBy: { lineNumber: "asc" }, select: { externalRowId: true, lineNumber: true, leadId: true, outcome: true, reason: true, data: true, resolution: true } },
      },
    });
    if (!batch) throw new NotFoundException("School import batch not found");
    const { rows, ...details } = batch;
    return {
      ...presentBatch(details),
      rows: rows.map(({ data, ...row }) => (includeReviewData && row.outcome === "REVIEW_REQUIRED" ? { ...row, data } : row)),
    };
  }

  private async reviewRow(tx: Prisma.TransactionClient, batchId: string, externalRowId: string) {
    const row = await tx.schoolLeadImportRow.findUnique({ where: { batchId_externalRowId: { batchId, externalRowId }, reason: { not: null } }, select: reviewRowSelect });
    if (!row) throw new NotFoundException("School import review not found");
    return row;
  }

  private async recordResolution(tx: Prisma.TransactionClient, batchId: string, externalRowId: string, leadId: number, outcome: "LINKED" | "CREATED", resolution: Resolution) {
    await tx.schoolLeadImportRow.update({
      where: { batchId_externalRowId: { batchId, externalRowId }, outcome: "REVIEW_REQUIRED" },
      data: { leadId, outcome, resolution },
    });
    await tx.schoolLeadImportBatch.update({
      where: { id: batchId },
      data: { reviewCount: { decrement: 1 }, [outcome === "CREATED" ? "createdCount" : "linkedCount"]: { increment: 1 } },
    });
    return this.reviewRow(tx, batchId, externalRowId);
  }

  private async requireDirector(tx: Prisma.TransactionClient, actorId: number) {
    const actor = await tx.user.findFirst({
      where: {
        id: actorId,
        deletedAt: null,
        role: { code: SALES_DIRECTOR_ROLE, deletedAt: null, permissions: { some: { code: LEAD_PERMISSION.IMPORT_SCHOOL_BASE, deletedAt: null } } },
      },
      select: { id: true },
    });
    if (!actor) throw new ForbiddenException("School import permission required");
  }
}
