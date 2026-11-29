import { Controller, Get, Param, ParseIntPipe, Post, Req, UseGuards } from "@nestjs/common";
import { ApiBearerAuth, ApiOperation, ApiTags } from "@nestjs/swagger";
import type { UserRequest } from "src/modules/admin/auth/api/dtos/user-request";
import { JwtAuthGuard } from "src/modules/admin/auth/rbac/auth.guard";
import { Permissions } from "src/modules/admin/auth/rbac/permissions.decorator";
import { Roles } from "src/modules/admin/auth/rbac/roles.decorator";
import { RolesGuard } from "src/modules/admin/auth/rbac/roles.guard";
import { LEAD_PERMISSION, SALES_DIRECTOR_ROLE } from "../domain/lead.constants";
import { SalesHandoffService } from "../service/sales-handoff.service";

@ApiTags("Sales Leads")
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(SALES_DIRECTOR_ROLE)
@Permissions(LEAD_PERMISSION.APPROVE_SUPPORT_HANDOFF)
@Controller("sales/leads/:id/handoff")
export class SalesHandoffController {
  constructor(private readonly handoff: SalesHandoffService) {}

  @Get()
  @ApiOperation({ summary: "Read signature and payment readiness for starting support" })
  status(@Req() req: UserRequest, @Param("id", ParseIntPipe) id: number) {
    return this.handoff.status(req.user.id, id);
  }

  @Post("approve")
  @ApiOperation({ summary: "Approve and start support for a signed deal with at least half the price received" })
  approve(@Req() req: UserRequest, @Param("id", ParseIntPipe) id: number) {
    return this.handoff.approve(req.user.id, id);
  }
}
