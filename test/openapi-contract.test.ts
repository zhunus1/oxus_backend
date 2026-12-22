/** Generates the complete document from built production controllers, without external I/O. */
import "reflect-metadata";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readdirSync, writeFileSync } from "node:fs";
import { resolve, join } from "node:path";
import { tmpdir } from "node:os";
import { before, after, test } from "node:test";
import { Test } from "@nestjs/testing";
import { SwaggerModule, DocumentBuilder } from "@nestjs/swagger";

const built = createRequire(resolve("package.json"));
const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap(e => (e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)]));
let app: any, doc: any;
const operation = (path: string, method = "get") => doc.paths[`/api/v1${path}`][method];
const schema = (path: string, method = "get", status = "200") => operation(path, method).responses[status].content["application/json"].schema;
before(async () => {
  const controllers = files(resolve("dist/src"))
    .filter(f => f.endsWith(".controller.js"))
    .flatMap(f => Object.values(built(f)).filter((c: any) => typeof c === "function" && Reflect.hasMetadata("path", c))) as any[];
  const mod = await Test.createTestingModule({ controllers })
    .useMocker(() => ({}))
    .compile();
  app = mod.createNestApplication();
  app.setGlobalPrefix("api/v1");
  doc = SwaggerModule.createDocument(app, new DocumentBuilder().setTitle("Oxus Edu API").setVersion("1.0").addBearerAuth({ name: "Bearer", type: "http" }).build());
  writeFileSync(join(tmpdir(), "oxus-phase4-openapi.json"), JSON.stringify(doc, null, 2));
});
after(async () => {
  await app?.close();
});

test("CRM Tasks priority is optional on write and required but nullable on every card response", () => {
  const base = "/crm/tasks";
  const detail = base + "/{id}";
  const expected = { type: "string", nullable: true, enum: ["URGENT", "HIGH", "NORMAL", "LOW", null] };
  for (const op of [operation(base, "post"), operation(detail, "patch")]) {
    const body = op.requestBody.content["application/json"].schema;
    for (const input of [body, body.properties.subtasks.items]) {
      assert.deepEqual(input.properties.priority, expected);
      assert(!input.required.includes("priority"));
    }
  }
  for (const card of [
    schema(base, "post", "201"),
    schema(detail),
    schema(detail, "patch"),
    schema(detail + "/claim", "post"),
    schema(detail + "/subtasks").items,
    schema(base + "/board").properties.columns.items.properties.items.items,
  ]) {
    assert.deepEqual(card.properties.priority, expected);
    assert(card.required.includes("priority"));
  }
});

test("private documents advertise JWT multipart limits and authenticated binary downloads", () => {
  const upload = operation("/documents", "post");
  const replacement = operation("/documents/{id}/new-version", "patch");
  for (const api of [upload, replacement]) {
    assert(api.security.some((item: any) => Object.hasOwn(item, "bearer")));
    const body = api.requestBody.content["multipart/form-data"].schema;
    assert.equal(body.properties.file.format, "binary");
    assert.match(body.properties.file.description, /50 MiB/);
    for (const status of [400, 401, 403, 404, 413, 503]) assert(api.responses[String(status)]);
  }
  assert(replacement.responses["409"]);
  const download = operation("/documents/{id}/file");
  for (const mime of ["application/pdf", "image/jpeg", "image/png", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"])
    assert.equal(download.responses["200"].content[mime].schema.format, "binary");
  for (const header of ["Content-Disposition", "Content-Type", "Content-Length", "Cache-Control", "X-Content-Type-Options"]) assert(download.responses["200"].headers[header]);
});

test("Document schemas describe exactly eleven required public fields with nullable scalars and exact enums", () => {
  const dto = doc.components.schemas.DocumentEntity;
  const fields = ["id", "title", "fileUrl", "documentType", "version", "status", "feedback", "studentPortraitId", "targetProgramId", "createdAt", "updatedAt"];
  assert.deepEqual(Object.keys(dto.properties).sort(), [...fields].sort());
  assert.deepEqual([...dto.required].sort(), [...fields].sort());
  assert.equal(dto.properties.feedback.type, "string");
  assert.equal(dto.properties.feedback.nullable, true);
  assert.equal(dto.properties.targetProgramId.type, "integer");
  assert.equal(dto.properties.targetProgramId.nullable, true);
  assert.deepEqual(dto.properties.status.enum, ["DRAFT", "REVIEW", "NEEDS_REVISION", "APPROVED"]);
  assert.deepEqual(dto.properties.documentType.enum, [
    "SOP",
    "CV",
    "PASSPORT",
    "TRANSCRIPT",
    "RECOMMENDATION_LETTER",
    "PORTFOLIO",
    "LANGUAGE_CERTIFICATE",
    "OTHER",
    "DIPLOMA",
    "STUDENT_PHOTO",
  ]);
  for (const field of ["id", "version", "studentPortraitId"]) assert.equal(dto.properties[field].type, "integer");
  for (const field of ["title", "fileUrl"]) assert.equal(dto.properties[field].type, "string");
  for (const field of ["createdAt", "updatedAt"]) assert.equal(dto.properties[field].format, "date-time");
});

test("DIPLOMA and STUDENT_PHOTO are accepted and documented across document and program requirement inputs", () => {
  const { plainToInstance } = built("class-transformer");
  const { validateSync } = built("class-validator");
  for (const [path, name, field, values] of [
    ["modules/document/api/dto/create-document.dto", "CreateDocumentDto", "documentType", { title: "Synthetic diploma" }],
    ["modules/document/api/dto/staff-document.dto", "StaffCreateDocumentDto", "documentType", { title: "Synthetic diploma" }],
    ["modules/document/api/dto/staff-document.dto", "StaffDocumentsQueryDto", "documentType", {}],
    ["modules/program-requirement/api/dto/create-program-requirement.dto", "CreateProgramRequirementDto", "type", { title: "Diploma", isRequired: true, sortOrder: 1 }],
    ["modules/program-requirement/api/dto/update-program-requirement.dto", "UpdateProgramRequirementDto", "type", {}],
  ] as const) {
    const dto = built(`./dist/src/${path}.js`)[name];
    for (const type of ["DIPLOMA", "STUDENT_PHOTO", "OTHER"]) assert.deepEqual(validateSync(plainToInstance(dto, { ...values, [field]: type })), []);
    assert(validateSync(plainToInstance(dto, { ...values, [field]: "NOT_A_DOCUMENT_TYPE" })).some((error: any) => error.property === field));
    if (doc.components.schemas[name]) {
      for (const type of ["DIPLOMA", "STUDENT_PHOTO"]) assert(doc.components.schemas[name].properties[field].enum.includes(type));
    }
  }
  for (const path of ["/documents", "/expert/portraits/{portraitId}/documents"]) {
    const type = operation(path, "post").requestBody.content["multipart/form-data"].schema.properties.documentType;
    assert(type.enum.includes("DIPLOMA"));
    assert(type.enum.includes("STUDENT_PHOTO"));
    assert(type.enum.includes("OTHER"));
  }
  assert(doc.components.schemas.ProgramRequirementEntity.properties.type.enum.includes("DIPLOMA"));
});

for (const values of [
  { feedback: null, targetProgramId: null },
  { feedback: "Synthetic feedback", targetProgramId: 301 },
]) {
  test(`actual full Document JSON retains required ${values.feedback === null ? "null" : "scalar"} properties without private fields`, () => {
    const { toPublicDocument } = built("./dist/src/common/serialization/public-document.js");
    const { DocumentEntity } = built("./dist/src/modules/document/api/dto/document.entity.js");
    const record = {
      id: 901,
      title: "Synthetic document",
      fileUrl: "/api/v1/documents/901/file",
      documentType: "PASSPORT",
      version: 1,
      status: "DRAFT",
      ...values,
      studentPortraitId: 101,
      createdAt: new Date("2026-10-10T00:00:00.000Z"),
      updatedAt: new Date("2026-10-10T00:00:00.001Z"),
      fileKey: "documents/synthetic-private-key",
      deletedAt: null,
      operationId: "synthetic-private-operation",
    };
    const out = JSON.parse(JSON.stringify(toPublicDocument(record)));
    assert.deepEqual(out, {
      id: 901,
      title: "Synthetic document",
      fileUrl: "/api/v1/documents/901/file",
      documentType: "PASSPORT",
      version: 1,
      status: "DRAFT",
      ...values,
      studentPortraitId: 101,
      createdAt: "2026-10-10T00:00:00.000Z",
      updatedAt: "2026-10-10T00:00:00.001Z",
    });
    assert.deepEqual(JSON.parse(JSON.stringify(new DocumentEntity(record))), out);
    assert.deepEqual(Object.keys(out).sort(), [...doc.components.schemas.DocumentEntity.required].sort());
  });
}

test("staff numeric inputs have integer bounds and optional target input does not become nullable", () => {
  for (const name of ["StaffDocumentSnapshotDto", "StaffUpdateDocumentDto"]) {
    const dto = doc.components.schemas[name];
    assert.equal(dto.properties.expectedVersion.type, "integer");
    assert.equal(dto.properties.expectedVersion.minimum, 1);
    assert.equal(dto.properties.expectedVersion.maximum, 2147483647);
    assert.ok(dto.required.includes("expectedVersion"));
    assert.ok(dto.required.includes("expectedUpdatedAt"));
  }
  const { StaffCreateDocumentDto, validateStaffDto } = built("./dist/src/modules/document/api/dto/staff-document.dto.js");
  assert.throws(
    () => validateStaffDto(StaffCreateDocumentDto, { title: "Synthetic", documentType: "PASSPORT", targetProgramId: null }),
    (e: any) => e.getStatus() === 400,
  );
  assert.equal(validateStaffDto(StaffCreateDocumentDto, { title: "Synthetic", documentType: "PASSPORT" }).targetProgramId, undefined);
  const create = operation("/expert/portraits/{portraitId}/documents", "post").requestBody.content["multipart/form-data"].schema;
  assert.equal(create.properties.targetProgramId.type, "integer");
  assert.equal(create.properties.targetProgramId.minimum, 1);
  assert.equal(create.properties.targetProgramId.maximum, 2147483647);
  assert.ok(!create.required.includes("targetProgramId"));
  assert.ok(!create.properties.targetProgramId.nullable);
  const target = operation("/expert/portraits/{portraitId}/documents").parameters.find((p: any) => p.name === "targetProgramId");
  assert.equal(target.schema.type, "integer");
  assert.equal(target.schema.minimum, 1);
  assert.equal(target.schema.maximum, 2147483647);
  assert.ok(!target.required && !target.schema.nullable);
});

test("staff and every shared pagination route use scalar integer query parameters with unchanged defaults and bounds", () => {
  const consumers: string[] = [];
  for (const [path, item] of Object.entries(doc.paths) as any) {
    for (const [method, op] of Object.entries(item) as any) {
      const page = op.parameters?.find((p: any) => p.name === "page" && p.in === "query");
      const limit = op.parameters?.find((p: any) => p.name === "limit" && p.in === "query");
      if (!page || !limit) continue;
      // Other independent pagination DTOs keep their own advertised bounds.
      if (!["/api/v1/contracts", "/api/v1/admin/finance/experts/{id}/earnings", "/api/v1/expert/portraits/{portraitId}/documents"].includes(path)) continue;
      consumers.push(`${method} ${path}`);
      for (const [param, value] of [
        [page, 1],
        [limit, 20],
      ]) {
        assert.equal(param.schema.type, "integer");
        assert.equal(param.schema.default, value);
        assert.equal(param.schema.minimum, 1);
        assert.ok(!param.required && !param.schema.$ref && !param.schema.allOf);
      }
      assert.equal(limit.schema.maximum, 100);
    }
  }
  assert.deepEqual(consumers.sort(), ["get /api/v1/contracts", "get /api/v1/admin/finance/experts/{id}/earnings", "get /api/v1/expert/portraits/{portraitId}/documents"].sort());
});

test("exact seven staff routes preserve bearer, bounded integer path IDs and binary/multipart contracts", () => {
  const root = "/api/v1/expert/portraits/{portraitId}/documents";
  const expected = [
    "get " + root,
    "post " + root,
    "get " + root + "/{documentId}",
    "patch " + root + "/{documentId}",
    "delete " + root + "/{documentId}",
    "get " + root + "/{documentId}/file",
    "patch " + root + "/{documentId}/new-version",
  ];
  const actual: string[] = [];
  for (const [path, item] of Object.entries(doc.paths) as any) {
    if (!path.startsWith(root)) continue;
    for (const [method, op] of Object.entries(item) as any) {
      actual.push(`${method} ${path}`);
      assert.ok(op.security?.some((s: any) => "bearer" in s));
      const ids = op.parameters.filter((p: any) => p.in === "path");
      assert.deepEqual(ids.map((p: any) => p.name).sort(), path.includes("{documentId}") ? ["documentId", "portraitId"] : ["portraitId"]);
      for (const param of ids) {
        assert.equal(param.required, true);
        assert.deepEqual(param.schema, { type: "integer", minimum: 1, maximum: 2147483647 });
      }
    }
  }
  assert.deepEqual(actual.sort(), expected.sort());
  const binary = doc.paths[root + "/{documentId}/file"].get;
  for (const mime of ["application/pdf", "image/jpeg", "image/png", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"])
    assert.equal(binary.responses["200"].content[mime].schema.format, "binary");
  assert.deepEqual(binary.responses["200"].headers["Content-Length"].schema, { type: "integer", minimum: 1, maximum: 52428800 });
  for (const header of ["Content-Disposition", "Cache-Control", "X-Content-Type-Options"]) assert.ok(binary.responses["200"].headers[header]);
  const replace = doc.paths[root + "/{documentId}/new-version"].patch;
  assert.deepEqual(replace.requestBody.content["multipart/form-data"].schema.required, ["file", "expectedVersion", "expectedUpdatedAt"]);
  assert.equal(replace.requestBody.content["multipart/form-data"].schema.properties.expectedVersion.type, "integer");
  for (const status of ["400", "401", "403", "404", "409", "413", "503"]) assert.ok(replace.responses[status]);
});

test("student routes retain their original multipart fields, JWT binary contract and no staff snapshot requirement", () => {
  const create = operation("/documents", "post").requestBody.content["multipart/form-data"].schema;
  assert.deepEqual(create.required, ["file", "title", "documentType"]);
  const replace = operation("/documents/{id}/new-version", "patch").requestBody.content["multipart/form-data"].schema;
  assert.deepEqual(replace.required, ["file"]);
  assert.deepEqual(Object.keys(replace.properties), ["file"]);
  assert.ok(operation("/documents/me").security.some((s: any) => "bearer" in s));
  assert.ok(operation("/documents/{id}/file").security.some((s: any) => "bearer" in s));
  assert.ok(!operation("/documents/{id}/file").parameters.some((p: any) => p.name === "portraitId"));
  assert.ok(doc.paths["/api/v1/documents/{id}/submit-for-review"].patch);
  assert.ok(doc.paths["/api/v1/documents/{id}/review"].patch);
});
test("manual lead writes expose optional frontend metrics while preview keeps its server-calculation contract", () => {
  for (const name of ["CreateManualLeadV2Dto", "SaveCalculatorAnswersDto", "ExpressSubmissionDto"]) {
    const dto = doc.components.schemas[name];
    for (const [field, maximum] of Object.entries({ score: 1000, percent: 100, universities: 10000 })) {
      assert.equal(dto.properties[field].type, "integer");
      assert.equal(dto.properties[field].minimum, 0);
      assert.equal(dto.properties[field].maximum, maximum);
      assert.ok(!dto.properties[field].nullable);
      assert.ok(!dto.required?.includes(field));
    }
  }
  const quickCreate = doc.components.schemas.CreateManualLeadV2Dto;
  assert.equal(quickCreate.properties.salesStage.default, "UNPROCESSED");
  assert.deepEqual(quickCreate.properties.salesStage.enum, [
    "UNPROCESSED",
    "ASSIGNED",
    "SCHOOL_BASE",
    "NO_ANSWER",
    "IN_PROGRESS",
    "CONSULTATION_COMPLETED",
    "POTENTIAL_CLIENT",
    "CLOSED_LOST",
    "PREPAYMENT_RECEIVED",
  ]);
  assert.ok(operation("/sales/v2/leads/reserve-number", "post"));
  assert.ok(!quickCreate.required?.includes("reservedLeadId"));
  assert.ok(!quickCreate.required?.includes("phone"));
  assert.ok(!quickCreate.required?.includes("email"));
  assert.match(operation("/sales/v2/leads", "post").description, /together/);
  assert.match(operation("/sales/v2/leads/{id}/questionnaire", "patch").requestBody.content["application/json"].schema.$ref, /SaveCalculatorAnswersDto$/);
  assert.ok(!doc.components.schemas.CalculatorAnswersDto.properties.score);
});

test("Sales documents the city and branch filters and the owned-deal edit", () => {
  for (const path of ["/sales/leads", "/sales/leads/cities"]) {
    const parameters = operation(path).parameters.map((parameter: { name: string }) => parameter.name);
    for (const filter of ["city", "branchCode", "status", "salesStage", "search", "source", "contactChannel"]) assert.ok(parameters.includes(filter));
  }
  const edit = operation("/sales/leads/{id}", "patch");
  assert.match(edit.requestBody.content["application/json"].schema.$ref, /UpdateSalesLeadDto$/);
  const dto = doc.components.schemas.UpdateSalesLeadDto.properties;
  assert.equal(dto.city.nullable, true);
  assert.equal(dto.grade.nullable, true);
  assert.deepEqual(dto.branchCode.enum, ["almaty", "shymkent"]);
  assert.ok(!dto.salesStage);
});

test("profile avatar and Sales catalogs advertise nullable avatars and separate source and channel codes", () => {
  assert.equal(schema("/auth/me").properties.avatarUrl.nullable, true);
  assert.equal(doc.components.schemas.UpdateUserDto.properties.avatarUrl.format, "uri");
  assert.ok(doc.components.schemas.CreateManualLeadV2Dto.properties.source.enum.includes("school-base"));
  assert.ok(doc.components.schemas.CreateManualLeadV2Dto.properties.contactChannel.enum.includes("PHONE"));
  assert.equal(doc.components.schemas.UpdateSalesLeadDto.properties.contactChannel.nullable, true);
  assert.ok(schema("/sales/lead-channels").items.properties.code.enum.includes("WHATSAPP"));
});

test("Sales documents task list filters, manual creation, completion and deletion", () => {
  const parameters = operation("/sales/tasks").parameters.map((parameter: { name: string }) => parameter.name);
  for (const filter of ["dueFrom", "dueTo", "completed", "page", "limit"]) assert.ok(parameters.includes(filter));
  const create = operation("/sales/leads/{id}/tasks", "post");
  const update = operation("/sales/leads/{id}/tasks/{taskId}", "patch");
  assert.match(create.requestBody.content["application/json"].schema.$ref, /CreateSalesTaskDto$/);
  assert.match(update.requestBody.content["application/json"].schema.$ref, /UpdateSalesTaskDto$/);
  assert.deepEqual(doc.components.schemas.CreateSalesTaskDto.required.sort(), ["dueAt", "requestId", "title"]);
  assert.equal(doc.components.schemas.CreateSalesTaskDto.properties.dueAt.format, "date-time");
  assert.equal(doc.components.schemas.UpdateSalesTaskDto.properties.completed.type, "boolean");
  assert.ok(operation("/sales/leads/{id}/tasks/{taskId}", "delete").responses[204]);
});
test("Sales documents the commercial stage move separately from profile edits", () => {
  const move = operation("/sales/leads/{id}/stage", "patch");
  assert.match(move.requestBody.content["application/json"].schema.$ref, /ChangeSalesStageDto$/);
  assert.deepEqual(schema("/sales/leads/{id}/stage", "patch"), schema("/sales/leads/{id}", "patch"));
  const conflicts = schema("/sales/leads/{id}/stage", "patch", "409").oneOf;
  assert.deepEqual(conflicts[0].required, ["code", "message", "targetStage", "fields"]);
  assert.equal(conflicts[0].properties.fields.items.type, "string");
  assert(!JSON.stringify(schema("/sales/leads/{id}/activities")).includes('"required":[]'));
  assert.deepEqual(conflicts[1].properties.code.enum, ["CONSULTATION_BOOKING_REQUIRED"]);
  assert.deepEqual(conflicts[2].properties.code.enum, ["NO_ANSWER_CYCLE_INCOMPLETE"]);
  assert.deepEqual(conflicts[3].properties.statusCode.enum, [409]);
  const dto = doc.components.schemas.ChangeSalesStageDto;
  assert.ok(dto.properties.salesStage.enum.includes("CONSULTATION_SCHEDULED"));
  const stageEvent = schema("/sales/leads/{id}/activities").properties.data.items.oneOf.find((event: any) => event.properties.type.enum.includes("LEAD_SALES_STAGE_CHANGED"));
  assert.deepEqual(stageEvent.properties.entityId.oneOf, [{ type: "integer", nullable: true }, { type: "string" }]);
  assert.equal(stageEvent.properties.data.properties.callId.type, "integer");
  assert.deepEqual(dto.required, ["salesStage"]);
  assert.equal(dto.properties.expectedStage.nullable, true);
  assert.ok(dto.properties.salesStage.enum.includes("IN_PROGRESS"));
  const profile = doc.components.schemas.UpdateSalesLeadDto.properties;
  assert.equal(profile.familyInterestConfirmed.type, "boolean");
  assert.equal(profile.inquiryRequest.type, "string");
  assert.ok(profile.qualification.enum.includes("QUALIFIED"));
});

test("Sales documents agreed offers and the director's receipt approval", () => {
  const offer = operation("/sales/leads/{id}/offer/accept", "post");
  assert.match(offer.requestBody.content["application/json"].schema.$ref, /AcceptSalesOfferDto$/);
  const receipt = operation("/sales/leads/{id}/prepayment");
  const approve = operation("/sales/leads/{id}/prepayment/confirm", "post");
  assert.ok(receipt.security.some((item: object) => Object.hasOwn(item, "bearer")));
  assert.match(approve.requestBody.content["application/json"].schema.$ref, /ConfirmSalesPrepaymentDto$/);
  assert.equal(doc.components.schemas.ConfirmSalesPrepaymentDto.properties.installmentId.format, "uuid");
});

test("Sales documents director handoff and contract activation fields", () => {
  const path = "/sales/leads/{id}/handoff";
  for (const flow of [operation(path), operation(`${path}/approve`, "post")]) assert.ok(flow.security.some((item: object) => Object.hasOwn(item, "bearer")));
  const contract = schema("/expert/leads/{id}").properties.contract.properties;
  assert.ok(contract.supportStartedAt.nullable);
  assert.ok(contract.supportApprovedByUserId.nullable);
});

test("Express public submission documents its student form and idempotency response", () => {
  const op = operation("/public/lead-sources/express/submissions", "post");
  assert.ok(!op.security?.length);
  const dto = doc.components.schemas.ExpressSubmissionDto;
  assert.deepEqual(dto.required.sort(), ["submissionId", "locale", "schoolName", "grade", "firstName", "lastName", "phone", "countryIds", "studyFields"].sort());
  for (const field of ["score", "percent", "universities"]) assert.ok(dto.properties[field]);
  assert.match(op.description, /without recalculation/);
  assert.deepEqual(dto.properties.grade.enum, [9, 10, 11]);
  assert.equal(dto.properties.countryIds.items.type, "integer");
  assert.deepEqual(dto.properties.studyFields.items.enum, ["IT", "ENGINEERING", "BUSINESS", "ECONOMICS", "AVIATION", "MEDICINE", "LAW", "OTHER"]);
  assert.equal(dto.properties.studyFieldsOther.type, "string");
  assert.equal(dto.properties.studyFieldsOther.nullable, true);
  assert.equal(dto.properties.studyFieldsOther.maxLength, 4000);
  assert.equal(schema("/public/lead-sources/express/submissions", "post", "201").properties.created.type, "boolean");
  for (const status of ["400", "404", "413", "429"]) assert.ok(op.responses[status]);
});
test("R05 finance has currency-aware nullable scalars, per-contract currencies and paged earnings", () => {
  const summary = schema("/admin/finance/summary").properties;
  for (const field of ["totalPaidAmount", "totalSignedAmount", "signedUnpaidAmount", "currency"]) assert.equal(summary[field].nullable, true);
  assert.equal(summary.byCurrency.items.properties.currency.type, "string");
  const earnings = schema("/admin/finance/experts/{id}/earnings").properties;
  assert.equal(earnings.totals.properties.paidAmount.nullable, true);
  assert.ok(earnings.totals.properties.byCurrency);
  assert.equal(earnings.contracts.items.properties.currency.type, "string");
  assert.ok(earnings.totalPages);
  assert.ok(schema("/contracts").properties.data.items.properties.status);
});
test("Sales documents independent signatures, receipt operations, and obsolete mutation responses", () => {
  const base = "/sales/leads/{id}";
  for (const party of ["company", "client"]) {
    const signature = `${base}/contract/${party}-signature`;
    assert.match(operation(signature, "post").requestBody.content["application/json"].schema.$ref, /SalesContractSignatureDto$/);
    assert.ok(schema(signature, "post", "201").properties.contractId.nullable);
  }
  assert.match(operation(`${base}/payments`, "post").requestBody.content["application/json"].schema.$ref, /RegisterSalesPaymentDto$/);
  assert.equal(schema(`${base}/payments`).properties.receipts.items.properties.amount.type, "string");
  assert.ok(schema(`${base}/payments/{receiptId}/confirm`, "post", "200").properties.confirmedById);
  assert.ok(operation("/expert/leads/{id}/contract/confirm", "post").responses["403"]);
  assert.ok(operation("/contracts/{id}/confirm-manual", "post").responses["403"]);
});
test("Sales refunds document exact amounts and separate company approval from confirmation", () => {
  const path = "/sales/leads/{id}/refunds";
  assert.match(operation(path, "post").requestBody.content["application/json"].schema.$ref, /RegisterSalesRefundDto$/);
  for (const action of ["company-approval", "confirm"]) {
    assert.ok(schema(`${path}/{refundId}/${action}`, "post", "200").properties.confirmedById.nullable);
  }
  assert.equal(schema("/sales/leads/{id}/payments").properties.financial.properties.netPaidAmount.type, "string");
  assert.equal(schema("/admin/finance/cash-flow").properties.byCurrency.items.properties.refundedAmount.type, "string");
});
test("Sales price changes document exact prices and family acceptance", () => {
  const path = "/sales/leads/{id}/contract/price-changes";
  assert.equal(doc.components.schemas.RequestContractPriceChangeDto.properties.newPrice.type, "string");
  assert.equal(schema(path, "post", "201").properties.previousPrice.type, "string");
  assert.match(operation(`${path}/{requestId}/family-acceptance`, "post").requestBody.content["application/json"].schema.$ref, /AcceptContractPriceChangeDto$/);
  assert.equal(schema("/sales/leads/{id}/payments").properties.financial.properties.paymentPercent.type, "string");
});
test("Sales financial control documents the agreed schedule and the remaining due amount", () => {
  const result = schema("/sales/leads/{id}/payments").properties;
  assert.equal(result.financial.properties.schedule.items.properties.amount.type, "string");
  assert.equal(result.financial.properties.overdueAmount.type, "string");
  assert.ok(result.reviewRequired.nullable);
  assert.ok(doc.components.schemas.PrepareLeadContractDto.properties.paymentSchedule);
  assert.ok(operation("/sales/sla/overdue-payments"));
});
test("manual contract writers advertise a maximum of three total payments", () => {
  for (const name of ["CreateContractForStudentDto", "UpdateContractMetaDto", "PrepareLeadContractDto", "ContractSchedulePreviewDto"]) {
    const count = doc.components.schemas[name].properties.installmentCount;
    assert.equal(count.minimum, 1);
    assert.equal(count.maximum, 3);
    assert.match(count.description, /including the first receipt/);
  }
});
test("R05 analytics describes event/storage times, event types and nullable durations", () => {
  const event = schema("/admin/analytics/events").properties.data.items.properties;
  assert.equal(event.occurredAt.format, "date-time");
  assert.equal(event.createdAt.format, "date-time");
  assert.match(event.eventType.description, /CONTRACT_INSTALLMENT_PAID/);
  const stage = schema("/admin/analytics/student/{id}/journey").properties.stageDurations.items.properties;
  assert.equal(stage.durationMs.nullable, true);
  assert.equal(stage.durationDays.nullable, true);
});
test("R05 all four OTP routes are deprecated and advertise only the manual-signature conflict", () => {
  for (const side of ["expert", "student"])
    for (const action of ["otp", "sign"]) {
      const op = operation(`/contracts/{id}/${action}/${side}`, "post");
      assert.equal(op.deprecated, true);
      assert.ok(!op.responses["200"] && !op.responses["201"]);
      assert.deepEqual(op.responses["409"].content["application/json"].schema.properties.code.enum, ["MANUAL_SIGNATURE_REQUIRED"]);
    }
});
test("R05 scans advertise multipart file, content limits and binary downloads", () => {
  const upload = operation("/contracts/{id}/scan", "post");
  const file = upload.requestBody.content["multipart/form-data"].schema.properties.file;
  assert.equal(file.format, "binary");
  assert.match(file.description, /10485760/);
  assert.match(file.description, /PDF, JPEG or PNG/);
  assert.ok(upload.responses["413"]);
  for (const mime of ["application/pdf", "image/jpeg", "image/png"]) assert.equal(operation("/contracts/{id}/scan").responses["200"].content[mime].schema.format, "binary");
});
test("R05 provider callback documents raw signed form fields and XML, without bearer", () => {
  const op = operation("/payment/freedompay-webhook", "post");
  assert.ok(!op.security?.length);
  assert.ok(op.requestBody.content["application/x-www-form-urlencoded"].schema.properties.pg_sig);
  assert.ok(op.requestBody.content["multipart/form-data"].schema.additionalProperties);
  assert.ok(op.responses["200"].content["application/xml"]);
  assert.ok(!op.responses["200"].content["application/json"]);
});
test("C03 public OpenAPI properties never expose internal contract OTP fields", () => {
  const walk = (value: any) => {
    if (!value || typeof value !== "object") return;
    for (const key of ["studentOtpHash", "studentOtpExpiry", "expertOtpHash", "expertOtpExpiry"]) assert.ok(!Object.hasOwn(value.properties ?? {}, key), key);
    Object.values(value).forEach(walk);
  };
  walk(doc);
});
test("R05 modified protected operations declare bearer and all schema references resolve", () => {
  for (const [path, item] of Object.entries(doc.paths) as any) {
    if (!/^\/api\/v1\/(contracts|expert\/leads|admin\/finance|admin\/analytics)(\/|$)/.test(path)) continue;
    for (const method of ["get", "post", "patch"])
      if (item[method])
        assert.ok(
          item[method].security?.some((s: any) => "bearer" in s),
          `${method} ${path}`,
        );
  }
  const walk = (value: any) => {
    if (!value || typeof value !== "object") return;
    if (value.$ref?.startsWith("#/components/schemas/")) assert.ok(doc.components.schemas[value.$ref.split("/").at(-1)]);
    Object.values(value).forEach(walk);
  };
  walk(doc);
  for (const path of ["/contracts", "/admin/finance/experts/{id}/earnings"]) {
    const limit = operation(path).parameters.find((p: any) => p.name === "limit");
    assert.equal(limit.schema.maximum, 100);
    assert.equal(limit.schema.default, 20);
  }
});

test("Wazzup documents both message directions, safe attachments, actual authors and the existing iframe endpoints", () => {
  for (const path of ["/sales/wazzup/messages", "/sales/leads/{id}/wazzup-messages"]) {
    const response = schema(path);
    assert.equal(response.$ref, "#/components/schemas/WazzupMessagePageDto");
    assert(operation(path).responses["403"]);
  }
  const message = doc.components.schemas.WazzupMessageDto;
  assert.deepEqual(message.properties.direction.enum, ["INBOUND", "OUTBOUND"]);
  for (const field of ["senderId", "senderName", "sentFromApp", "contentUri", "attachment"]) assert(message.properties[field].nullable);
  assert.equal(message.properties.occurredAt.format, "date-time");
  assert.equal(message.properties.channelId.format, "uuid");
  assert.equal(schema("/integrations/wazzup/iframe", "post", "200").properties.url.format, "uri");
  assert.equal(schema("/integrations/wazzup/leads/{id}/iframe", "post", "200").properties.url.format, "uri");
  const webhook = operation("/integrations/wazzup/webhook", "post");
  assert(webhook.requestBody.content["application/json"].schema.properties.messages);
  assert(webhook.responses["401"] && webhook.responses["503"]);
  assert.deepEqual(schema("/integrations/wazzup/webhook", "post").properties.ok.enum, [true]);
});

test("deal timeline declares cursor pagination and discriminated payloads without changing expert activity schemas", () => {
  const response = schema("/sales/leads/{id}/activities");
  assert(response.properties.data.items.oneOf.length >= 8);
  const types = response.properties.data.items.oneOf.flatMap((v: any) => v.properties.type.enum);
  for (const type of [
    "LEAD_COMMENT_CREATED",
    "LEAD_TASK_CREATED",
    "LEAD_TASK_COMPLETED",
    "REMINDER_SENT",
    "WAZZUP_MESSAGE",
    "CONTACT_ATTEMPT",
    "LEAD_SALES_STAGE_CHANGED",
    "LEAD_RESPONSIBLE_CHANGED",
  ])
    assert(types.includes(type));
  assert(response.properties.meta.properties.nextCursor.nullable);
  const responsible = response.properties.data.items.oneOf.find((variant: any) => variant.properties.type.enum.includes("LEAD_RESPONSIBLE_CHANGED"));
  assert(responsible.properties.data.properties.previousManager);
  assert(responsible.properties.data.properties.manager);
  const api = operation("/sales/leads/{id}/activities");
  assert(api.responses["409"]);
  for (const name of ["limit", "cursor"]) assert(api.parameters.some((p: any) => p.name === name));
  assert(!api.parameters.some((p: any) => p.name === "page"));
});

test("Kcell declares safe initiation, redial, authenticated MP3 and form callbacks without provider credentials in timeline output", () => {
  for (const path of ["/sales/leads/{id}/calls", "/sales/leads/{id}/calls/{callId}/redial"]) {
    const api = operation(path, "post");
    assert(api.security.some((s: any) => s.bearer));
    const response = schema(path, "post", "202");
    assert(response.properties.requiresVerification);
    assert(response.properties.callId.nullable);
  }
  const audio = operation("/sales/leads/{id}/calls/{callId}/recording");
  assert.equal(audio.responses["200"].content["audio/mpeg"].schema.format, "binary");
  assert.equal(audio.parameters.find((p: any) => p.in === "query" && p.name === "download").required, false);
  assert.equal(audio.parameters.find((p: any) => p.in === "header" && p.name === "Range").required, false);
  for (const status of [206, 404, 416, 503]) assert(audio.responses[status]);
  const callback = operation("/integrations/kcell/callback", "post");
  assert(callback.requestBody.content["application/x-www-form-urlencoded"].schema.properties.crm_token.writeOnly);
  const phone = schema("/sales/leads/{id}/activities").properties.data.items.oneOf.find((v: any) => v.properties.type.enum.includes("PHONE_CALL"));
  assert(phone.properties.data.properties.recording);
  assert(!phone.properties.data.properties.recordingUrl);
});

test("the public API has no historical Sales classification routes", () => {
  assert.ok(Object.keys(doc.paths).every(path => !path.includes("/sales/migration-reviews")));
});
