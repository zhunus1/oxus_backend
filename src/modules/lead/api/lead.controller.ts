import { Body, Controller, Get, HttpCode, HttpStatus, Param, ParseIntPipe, Patch, Post, Req, UseGuards } from "@nestjs/common";
import { ApiBody, ApiOperation, ApiResponse, ApiTags } from "@nestjs/swagger";
import { LeadService } from "../service/lead.service";
import { CreateLeadDto } from "./dto/create-lead.dto";
import { LeadEntity } from "./dto/lead.entity";
import { Public } from "src/modules/admin/auth/rbac/public.decorator";
import { JwtAuthGuard } from "src/modules/admin/auth/rbac/auth.guard";
import { RolesGuard } from "src/modules/admin/auth/rbac/roles.guard";
import { Roles } from "src/modules/admin/auth/rbac/roles.decorator";
import { Permissions } from "src/modules/admin/auth/rbac/permissions.decorator";
import { COMPANY_DIRECTOR_ROLE, LEAD_PERMISSION, SALES_DIRECTOR_ROLE, SALES_MANAGER_ROLE } from "../domain/lead.constants";
import type { UserRequest } from "src/modules/admin/auth/api/dtos/user-request";

@ApiTags("Leads")
@Controller("leads")
export class LeadController {
  constructor(private readonly service: LeadService) {}

  @Public()
  @Post()
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: "Submit a pre-login lead (contact form)" })
  @ApiBody({ type: CreateLeadDto })
  @ApiResponse({ status: 201, description: "Lead created successfully" })
  async create(@Body() dto: CreateLeadDto): Promise<LeadEntity> {
    return this.service.create(dto);
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles("EXPERT", SALES_MANAGER_ROLE, SALES_DIRECTOR_ROLE, COMPANY_DIRECTOR_ROLE)
  @Permissions(LEAD_PERMISSION.READ_UNASSIGNED, LEAD_PERMISSION.RESPOND_EXPERT_CALL, LEAD_PERMISSION.READ_REPORTS)
  @Get()
  @ApiOperation({ summary: "List legacy inquiries accessible to the current commercial user" })
  @ApiResponse({ status: 200, description: "List of all leads" })
  async findAll(@Req() req: UserRequest): Promise<LeadEntity[]> {
    return this.service.findAll(req.user.id);
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles("EXPERT", SALES_MANAGER_ROLE)
  @Permissions(LEAD_PERMISSION.MANAGE_OWN, LEAD_PERMISSION.RESPOND_EXPERT_CALL)
  @Patch(":id/contact")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Toggle contacted status for a lead" })
  @ApiResponse({ status: 200, description: "Lead contact status toggled" })
  async markContacted(@Param("id", ParseIntPipe) id: number, @Req() req: UserRequest): Promise<LeadEntity> {
    return this.service.markContacted(id, req.user.id);
  }
}
