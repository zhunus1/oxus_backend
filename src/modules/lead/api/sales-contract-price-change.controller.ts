import { Body, Controller, Get, HttpCode, Param, ParseIntPipe, ParseUUIDPipe, Post, Req, UseGuards } from "@nestjs/common";
import { ApiBearerAuth, ApiResponse, ApiTags } from "@nestjs/swagger";
import { contractPriceChangeResponse, contractPriceChangesResponse } from "src/common/openapi/flow-responses";
import type { UserRequest } from "src/modules/admin/auth/api/dtos/user-request";
import { JwtAuthGuard } from "src/modules/admin/auth/rbac/auth.guard";
import { Roles } from "src/modules/admin/auth/rbac/roles.decorator";
import { RolesGuard } from "src/modules/admin/auth/rbac/roles.guard";
import { COMPANY_DIRECTOR_ROLE, SALES_DIRECTOR_ROLE, SALES_MANAGER_ROLE } from "../domain/lead.constants";
import { SalesContractPriceChangeService } from "../service/sales-contract-price-change.service";
import { AcceptContractPriceChangeDto, RequestContractPriceChangeDto } from "./dto/sales/contract-price-change.dto";

@ApiTags("Sales Contracts")
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Controller("sales/leads/:id/contract/price-changes")
export class SalesContractPriceChangeController {
  constructor(private readonly prices: SalesContractPriceChangeService) {}

  @Get()
  @Roles(SALES_MANAGER_ROLE, SALES_DIRECTOR_ROLE, COMPANY_DIRECTOR_ROLE)
  @ApiResponse({ status: 200, schema: contractPriceChangesResponse })
  list(@Req() req: UserRequest, @Param("id", ParseIntPipe) id: number) {
    return this.prices.list(req.user.id, id);
  }

  @Post()
  @Roles(SALES_MANAGER_ROLE)
  @ApiResponse({ status: 201, schema: contractPriceChangeResponse })
  request(@Req() req: UserRequest, @Param("id", ParseIntPipe) id: number, @Body() dto: RequestContractPriceChangeDto) {
    return this.prices.request(req.user.id, id, dto);
  }

  @Post(":requestId/company-approval")
  @Roles(COMPANY_DIRECTOR_ROLE)
  @HttpCode(200)
  @ApiResponse({ status: 200, schema: contractPriceChangeResponse })
  companyApproval(@Req() req: UserRequest, @Param("id", ParseIntPipe) id: number, @Param("requestId", ParseUUIDPipe) requestId: string) {
    return this.prices.approve(req.user.id, id, requestId, "COMPANY");
  }

  @Post(":requestId/approve")
  @Roles(SALES_DIRECTOR_ROLE)
  @HttpCode(200)
  @ApiResponse({ status: 200, schema: contractPriceChangeResponse })
  approve(@Req() req: UserRequest, @Param("id", ParseIntPipe) id: number, @Param("requestId", ParseUUIDPipe) requestId: string) {
    return this.prices.approve(req.user.id, id, requestId, "SALES");
  }

  @Post(":requestId/family-acceptance")
  @Roles(SALES_MANAGER_ROLE)
  @HttpCode(200)
  @ApiResponse({ status: 200, schema: contractPriceChangeResponse })
  accept(@Req() req: UserRequest, @Param("id", ParseIntPipe) id: number, @Param("requestId", ParseUUIDPipe) requestId: string, @Body() dto: AcceptContractPriceChangeDto) {
    return this.prices.acceptByFamily(req.user.id, id, requestId, dto.familyAgreement);
  }
}
