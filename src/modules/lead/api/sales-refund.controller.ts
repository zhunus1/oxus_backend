import { Body, Controller, Get, HttpCode, Param, ParseIntPipe, ParseUUIDPipe, Post, Req, UseGuards } from "@nestjs/common";
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from "@nestjs/swagger";
import { salesRefundResponse, salesRefundsResponse } from "src/common/openapi/flow-responses";
import type { UserRequest } from "src/modules/admin/auth/api/dtos/user-request";
import { JwtAuthGuard } from "src/modules/admin/auth/rbac/auth.guard";
import { Roles } from "src/modules/admin/auth/rbac/roles.decorator";
import { RolesGuard } from "src/modules/admin/auth/rbac/roles.guard";
import { ACCOUNTANT_ROLE, COMPANY_DIRECTOR_ROLE, SALES_DIRECTOR_ROLE, SALES_MANAGER_ROLE } from "../domain/lead.constants";
import { SalesRefundService } from "../service/sales-refund.service";
import { RegisterSalesRefundDto } from "./dto/sales/register-sales-refund.dto";

@ApiTags("Sales Payments")
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Controller("sales/leads/:id/refunds")
export class SalesRefundController {
  constructor(private readonly refunds: SalesRefundService) {}

  @Get()
  @Roles(SALES_MANAGER_ROLE, ACCOUNTANT_ROLE, SALES_DIRECTOR_ROLE, COMPANY_DIRECTOR_ROLE)
  @ApiResponse({ status: 200, schema: salesRefundsResponse })
  list(@Req() req: UserRequest, @Param("id", ParseIntPipe) id: number) {
    return this.refunds.list(req.user.id, id);
  }

  @Post()
  @Roles(ACCOUNTANT_ROLE)
  @ApiOperation({ summary: "Record an actual refund from the accounting ledger" })
  @ApiResponse({ status: 201, schema: salesRefundResponse })
  register(@Req() req: UserRequest, @Param("id", ParseIntPipe) id: number, @Body() dto: RegisterSalesRefundDto) {
    return this.refunds.register(req.user.id, id, dto);
  }

  @Post(":refundId/company-approval")
  @Roles(COMPANY_DIRECTOR_ROLE)
  @HttpCode(200)
  @ApiResponse({ status: 200, schema: salesRefundResponse })
  approveCompany(@Req() req: UserRequest, @Param("id", ParseIntPipe) id: number, @Param("refundId", ParseUUIDPipe) refundId: string) {
    return this.refunds.approveCompany(req.user.id, id, refundId);
  }

  @Post(":refundId/confirm")
  @Roles(SALES_DIRECTOR_ROLE)
  @HttpCode(200)
  @ApiResponse({ status: 200, schema: salesRefundResponse })
  confirm(@Req() req: UserRequest, @Param("id", ParseIntPipe) id: number, @Param("refundId", ParseUUIDPipe) refundId: string) {
    return this.refunds.confirm(req.user.id, id, refundId);
  }
}
