import { Controller, Get, Query, Req, UseGuards } from "@nestjs/common";
import { ApiBearerAuth, ApiOperation, ApiTags } from "@nestjs/swagger";
import { PageQueryDto } from "src/common/dto/page-query.dto";
import type { UserRequest } from "src/modules/admin/auth/api/dtos/user-request";
import { JwtAuthGuard } from "src/modules/admin/auth/rbac/auth.guard";
import { Permissions } from "src/modules/admin/auth/rbac/permissions.decorator";
import { Roles } from "src/modules/admin/auth/rbac/roles.decorator";
import { RolesGuard } from "src/modules/admin/auth/rbac/roles.guard";
import { LEAD_PERMISSION, SALES_DIRECTOR_ROLE } from "../domain/lead.constants";
import { SalesSlaService } from "../service/sales-sla.service";

@ApiTags("Sales SLA")
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(SALES_DIRECTOR_ROLE)
@Permissions(LEAD_PERMISSION.READ_SLA)
@Controller("sales/sla")
export class SalesSlaController {
  constructor(private readonly sla: SalesSlaService) {}

  @Get("missing-next-actions")
  @ApiOperation({ summary: "List issued active deals without a dated action for the owner" })
  missing(@Req() req: UserRequest, @Query() query: PageQueryDto) {
    return this.sla.missingNextActions(req.user.id, query);
  }

  @Get("overdue-tasks")
  @ApiOperation({ summary: "List outstanding tasks past their SLA deadline" })
  tasks(@Req() req: UserRequest, @Query() query: PageQueryDto) {
    return this.sla.overdueTasks(req.user.id, query);
  }

  @Get("overdue-payments")
  @ApiOperation({ summary: "List deals with overdue payments under Sales supervision" })
  payments(@Req() req: UserRequest, @Query() query: PageQueryDto) {
    return this.sla.overduePayments(req.user.id, query);
  }

  @Get("overdue-briefs")
  @ApiOperation({ summary: "List held consultations with a missing brief and an elapsed deadline" })
  briefs(@Req() req: UserRequest, @Query() query: PageQueryDto) {
    return this.sla.overdueBriefs(req.user.id, query);
  }
}
