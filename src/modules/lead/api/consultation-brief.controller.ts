import { Body, Controller, Get, Param, ParseIntPipe, Put, Query, Req, UseGuards } from "@nestjs/common";
import { ApiBearerAuth, ApiOperation, ApiTags } from "@nestjs/swagger";
import { PageQueryDto } from "src/common/dto/page-query.dto";
import type { UserRequest } from "src/modules/admin/auth/api/dtos/user-request";
import { JwtAuthGuard } from "src/modules/admin/auth/rbac/auth.guard";
import { Permissions } from "src/modules/admin/auth/rbac/permissions.decorator";
import { Roles } from "src/modules/admin/auth/rbac/roles.decorator";
import { RolesGuard } from "src/modules/admin/auth/rbac/roles.guard";
import { LEAD_PERMISSION, SALES_MANAGER_ROLE } from "../domain/lead.constants";
import { ConsultationBriefService } from "../service/consultation-brief.service";
import { SaveConsultationBriefDto } from "./dto/sales/consultation-brief.dto";

@ApiTags("Sales Leads")
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(SALES_MANAGER_ROLE)
@Permissions(LEAD_PERMISSION.MANAGE_OWN)
@Controller("sales/leads/:id")
export class SalesConsultationMaterialsController {
  constructor(private readonly briefs: ConsultationBriefService) {}

  @Get("consultation-materials")
  @ApiOperation({ summary: "List an owned deal's consultations and their brief status" })
  list(@Req() req: UserRequest, @Param("id", ParseIntPipe) id: number, @Query() query: PageQueryDto) {
    return this.briefs.list(req.user.id, id, query);
  }

  @Get("consultations/:callId/materials")
  @ApiOperation({ summary: "Read the consultation materials, brief deadline and revision history on an owned deal" })
  read(@Req() req: UserRequest, @Param("id", ParseIntPipe) id: number, @Param("callId", ParseIntPipe) callId: number, @Query() query: PageQueryDto) {
    return this.briefs.read(req.user.id, id, callId, "MANAGER", query);
  }
}

@ApiTags("Expert Leads")
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles("EXPERT")
@Permissions(LEAD_PERMISSION.RESPOND_EXPERT_CALL)
@Controller("expert/leads/:id/consultations/:callId/brief")
export class ExpertConsultationBriefController {
  constructor(private readonly briefs: ConsultationBriefService) {}

  @Get()
  @ApiOperation({ summary: "Read the assigned consultation and its brief revisions" })
  read(@Req() req: UserRequest, @Param("id", ParseIntPipe) id: number, @Param("callId", ParseIntPipe) callId: number, @Query() query: PageQueryDto) {
    return this.briefs.read(req.user.id, id, callId, "EXPERT", query);
  }

  @Put()
  @ApiOperation({ summary: "Submit or revise the brief for the expert's held consultation" })
  save(@Req() req: UserRequest, @Param("id", ParseIntPipe) id: number, @Param("callId", ParseIntPipe) callId: number, @Body() dto: SaveConsultationBriefDto) {
    return this.briefs.save(req.user.id, id, callId, dto);
  }
}
