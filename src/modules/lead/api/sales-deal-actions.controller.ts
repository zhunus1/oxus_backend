import { Body, Controller, Get, HttpCode, HttpStatus, Param, ParseIntPipe, ParseUUIDPipe, Post, Req, UseGuards } from "@nestjs/common";
import { ApiBearerAuth, ApiOperation, ApiTags } from "@nestjs/swagger";
import type { UserRequest } from "src/modules/admin/auth/api/dtos/user-request";
import { JwtAuthGuard } from "src/modules/admin/auth/rbac/auth.guard";
import { Permissions } from "src/modules/admin/auth/rbac/permissions.decorator";
import { Roles } from "src/modules/admin/auth/rbac/roles.decorator";
import { RolesGuard } from "src/modules/admin/auth/rbac/roles.guard";
import { LEAD_PERMISSION, SALES_MANAGER_ROLE } from "../domain/lead.constants";
import { SalesDealActionsService } from "../service/sales-deal-actions.service";
import { RecordUnheldConsultationDto, ResumeSalesPauseDto, StartSalesPauseDto } from "./dto/sales/deal-actions.dto";

@ApiTags("Sales Leads")
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(SALES_MANAGER_ROLE)
@Permissions(LEAD_PERMISSION.MANAGE_OWN)
@Controller("sales/leads/:id")
export class SalesDealActionsController {
  constructor(private readonly actions: SalesDealActionsService) {}

  @Get("pause")
  @ApiOperation({ summary: "Read the active deal pause and whether its agreed return is overdue" })
  pauseStatus(@Req() req: UserRequest, @Param("id", ParseIntPipe) id: number) {
    return this.actions.pauseStatus(req.user.id, id);
  }

  @Post("pause")
  @ApiOperation({ summary: "Pause ordinary outreach with an agreed reason, return date and return task" })
  pause(@Req() req: UserRequest, @Param("id", ParseIntPipe) id: number, @Body() dto: StartSalesPauseDto) {
    return this.actions.pause(req.user.id, id, dto);
  }

  @Post("pause/:pauseId/resume")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Record the manager's return to work and its next action" })
  resume(@Req() req: UserRequest, @Param("id", ParseIntPipe) id: number, @Param("pauseId", ParseUUIDPipe) pauseId: string, @Body() dto: ResumeSalesPauseDto) {
    return this.actions.resume(req.user.id, id, pauseId, dto);
  }

  @Post("consultations/:callId/outcome")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Record cancellation, rescheduling or a confirmed no-show for a specific consultation" })
  record(@Req() req: UserRequest, @Param("id", ParseIntPipe) id: number, @Param("callId", ParseIntPipe) callId: number, @Body() dto: RecordUnheldConsultationDto) {
    return this.actions.recordOutcome(req.user.id, id, callId, dto);
  }
}
