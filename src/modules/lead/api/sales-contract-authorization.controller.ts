import { salesContractSignatureResponse, salesContractSignaturesResponse, salesPaymentReceiptResponse, salesPaymentsResponse } from "src/common/openapi/flow-responses";
import { Body, Controller, Get, HttpCode, Param, ParseIntPipe, ParseUUIDPipe, Post, Req, Res, UseGuards } from "@nestjs/common";
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from "@nestjs/swagger";
import type { Response } from "express";
import type { UserRequest } from "src/modules/admin/auth/api/dtos/user-request";
import { JwtAuthGuard } from "src/modules/admin/auth/rbac/auth.guard";
import { Roles } from "src/modules/admin/auth/rbac/roles.decorator";
import { RolesGuard } from "src/modules/admin/auth/rbac/roles.guard";
import { streamDocumentResponse } from "src/modules/document/api/document-stream-response";
import { ACCOUNTANT_ROLE, COMPANY_DIRECTOR_ROLE, SALES_DIRECTOR_ROLE, SALES_MANAGER_ROLE } from "../domain/lead.constants";
import { LeadContractService } from "../service/lead-contract.service";
import { SalesContractFileService } from "../service/sales-contract-file.service";
import { SalesPaymentService } from "../service/sales-payment.service";
import { RegisterSalesPaymentDto, SalesContractSignatureDto } from "./dto/sales/sales-contract-authorization.dto";

@ApiTags("Sales Contracts")
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Controller("sales/leads/:id/contract")
export class SalesContractAuthorizationController {
  constructor(
    private readonly contracts: LeadContractService,
    private readonly files: SalesContractFileService,
  ) {}

  @Get("approved-file")
  @Roles(COMPANY_DIRECTOR_ROLE)
  approval(@Req() req: UserRequest, @Param("id", ParseIntPipe) id: number) {
    return this.files.companyApproval(req.user.id, id);
  }

  @Get("approved-file/content")
  @Roles(COMPANY_DIRECTOR_ROLE)
  download(@Req() req: UserRequest, @Res() res: Response, @Param("id", ParseIntPipe) id: number) {
    return streamDocumentResponse(req, res, id, signal => this.files.read(req.user.id, id, "COMPANY", signal));
  }

  @Get("signatures")
  @Roles(SALES_MANAGER_ROLE, COMPANY_DIRECTOR_ROLE)
  @ApiResponse({ status: 200, schema: salesContractSignaturesResponse })
  signatures(@Req() req: UserRequest, @Param("id", ParseIntPipe) id: number) {
    return this.contracts.signatures(req.user.id, id, req.user.roleCode === COMPANY_DIRECTOR_ROLE ? "COMPANY" : "CLIENT");
  }

  @ApiResponse({ status: 201, schema: salesContractSignatureResponse })
  @Post("company-signature")
  @Roles(COMPANY_DIRECTOR_ROLE)
  @ApiOperation({ summary: "Record the company director's signature of the current approved PDF" })
  companySignature(@Req() req: UserRequest, @Param("id", ParseIntPipe) id: number, @Body() dto: SalesContractSignatureDto) {
    return this.contracts.sign(req.user.id, id, "COMPANY", dto);
  }

  @ApiResponse({ status: 201, schema: salesContractSignatureResponse })
  @Post("client-signature")
  @Roles(SALES_MANAGER_ROLE)
  @ApiOperation({ summary: "Record the family's documented signature of the current approved PDF" })
  clientSignature(@Req() req: UserRequest, @Param("id", ParseIntPipe) id: number, @Body() dto: SalesContractSignatureDto) {
    return this.contracts.sign(req.user.id, id, "CLIENT", dto);
  }
}

@ApiTags("Sales Payments")
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Controller("sales/leads/:id/payments")
export class SalesPaymentController {
  constructor(private readonly payments: SalesPaymentService) {}

  @ApiResponse({ status: 200, schema: salesPaymentsResponse })
  @Get()
  @Roles(SALES_MANAGER_ROLE, ACCOUNTANT_ROLE, SALES_DIRECTOR_ROLE)
  list(@Req() req: UserRequest, @Param("id", ParseIntPipe) id: number) {
    return this.payments.list(req.user.id, id);
  }

  @ApiResponse({ status: 201, schema: salesPaymentReceiptResponse })
  @Post()
  @Roles(SALES_MANAGER_ROLE, ACCOUNTANT_ROLE)
  register(@Req() req: UserRequest, @Param("id", ParseIntPipe) id: number, @Body() dto: RegisterSalesPaymentDto) {
    return this.payments.register(req.user.id, id, dto);
  }

  @ApiResponse({ status: 200, schema: salesPaymentReceiptResponse })
  @Post(":receiptId/confirm")
  @Roles(SALES_DIRECTOR_ROLE)
  @HttpCode(200)
  confirm(@Req() req: UserRequest, @Param("id", ParseIntPipe) id: number, @Param("receiptId", ParseUUIDPipe) receiptId: string) {
    return this.payments.confirm(req.user.id, id, receiptId);
  }
}
