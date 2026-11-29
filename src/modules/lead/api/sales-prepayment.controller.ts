import { Body, Controller, Get, Param, ParseIntPipe, Post, Req, UseGuards } from "@nestjs/common";
import { ApiBearerAuth, ApiOperation, ApiProperty, ApiTags } from "@nestjs/swagger";
import { IsUUID } from "class-validator";
import type { UserRequest } from "src/modules/admin/auth/api/dtos/user-request";
import { JwtAuthGuard } from "src/modules/admin/auth/rbac/auth.guard";
import { Permissions } from "src/modules/admin/auth/rbac/permissions.decorator";
import { Roles } from "src/modules/admin/auth/rbac/roles.decorator";
import { RolesGuard } from "src/modules/admin/auth/rbac/roles.guard";
import { LEAD_PERMISSION, SALES_DIRECTOR_ROLE } from "../domain/lead.constants";
import { SalesLeadService } from "../service/sales-lead.service";

class ConfirmSalesPrepaymentDto {
  @ApiProperty({ format: "uuid", description: "ID of the deal's first recorded positive contract receipt" })
  @IsUUID()
  installmentId: string;
}

@ApiTags("Sales Leads")
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(SALES_DIRECTOR_ROLE)
@Permissions(LEAD_PERMISSION.CONFIRM_PREPAYMENT)
@Controller("sales/leads")
export class SalesPrepaymentController {
  constructor(private readonly leads: SalesLeadService) {}

  @Get(":id/prepayment")
  @ApiOperation({ summary: "Read the first recorded receipt available for Sales approval" })
  prepayment(@Req() req: UserRequest, @Param("id", ParseIntPipe) id: number) {
    return this.leads.prepayment(req.user.id, id);
  }

  @Post(":id/prepayment/confirm")
  @ApiOperation({ summary: "Approve the recorded first receipt for the Sales pipeline" })
  confirm(@Req() req: UserRequest, @Param("id", ParseIntPipe) id: number, @Body() dto: ConfirmSalesPrepaymentDto) {
    return this.leads.confirmPrepayment(req.user.id, id, dto.installmentId);
  }
}
