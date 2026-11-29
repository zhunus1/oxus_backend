import { Body, Controller, Get, Param, ParseIntPipe, Patch, Query, Req, UseGuards } from "@nestjs/common";
import { ApiBearerAuth, ApiOperation, ApiProperty, ApiTags } from "@nestjs/swagger";
import { IsBoolean } from "class-validator";
import type { UserRequest } from "src/modules/admin/auth/api/dtos/user-request";
import { JwtAuthGuard } from "src/modules/admin/auth/rbac/auth.guard";
import { Permissions } from "src/modules/admin/auth/rbac/permissions.decorator";
import { Roles } from "src/modules/admin/auth/rbac/roles.decorator";
import { RolesGuard } from "src/modules/admin/auth/rbac/roles.guard";
import { LEAD_PERMISSION } from "../domain/lead.constants";
import { SalesLeadService } from "../service/sales-lead.service";
import { SalesTasksQueryDto } from "./dto/sales/sales-task.dto";

class UpdateExpertTaskDto {
  @ApiProperty()
  @IsBoolean()
  completed: boolean;
}

@ApiTags("Expert Leads")
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles("EXPERT")
@Permissions(LEAD_PERMISSION.RESPOND_EXPERT_CALL)
@Controller("expert/leads")
export class ExpertTaskController {
  constructor(private readonly leads: SalesLeadService) {}

  @Get("tasks")
  @ApiOperation({ summary: "List the expert's tasks on assigned leads" })
  list(@Req() req: UserRequest, @Query() query: SalesTasksQueryDto) {
    return this.leads.tasks(req.user.id, query, true);
  }

  @Patch(":id/tasks/:taskId")
  @ApiOperation({ summary: "Update an expert task's completion" })
  update(@Req() req: UserRequest, @Param("id", ParseIntPipe) id: number, @Param("taskId", ParseIntPipe) taskId: number, @Body() dto: UpdateExpertTaskDto) {
    return this.leads.updateTask(req.user.id, id, taskId, dto, true);
  }
}
