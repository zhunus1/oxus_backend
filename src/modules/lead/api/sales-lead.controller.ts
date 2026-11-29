import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, ParseIntPipe, Patch, Post, Query, Req, UseGuards } from "@nestjs/common";
import { ApiConflictResponse, ApiNotFoundResponse, ApiOkResponse, ApiOperation, ApiTags } from "@nestjs/swagger";
import { LeadContactChannel } from "generated/prisma/enums";
import type { UserRequest } from "src/modules/admin/auth/api/dtos/user-request";
import { JwtAuthGuard } from "src/modules/admin/auth/rbac/auth.guard";
import { Permissions } from "src/modules/admin/auth/rbac/permissions.decorator";
import { Roles } from "src/modules/admin/auth/rbac/roles.decorator";
import { RolesGuard } from "src/modules/admin/auth/rbac/roles.guard";
import { LEAD_PERMISSION, SALES_MANAGER_ROLE } from "../domain/lead.constants";
import { SalesLeadService } from "../service/sales-lead.service";
import { CreateLeadCallbackDto } from "./dto/sales/create-lead-callback.dto";
import { CreateManualLeadDto } from "./dto/sales/create-manual-lead.dto";
import { RejectLeadDto } from "./dto/sales/reject-lead.dto";
import { SalesLeadFiltersDto, SalesLeadQueryDto } from "./dto/sales/sales-lead-query.dto";
import { UpdateLeadCallbackDto } from "./dto/sales/update-lead-callback.dto";
import { UpdateSalesLeadDto } from "./dto/sales/update-sales-lead.dto";
import { CreateLeadExpertCallDto } from "./dto/sales/create-lead-expert-call.dto";
import { LeadExpertCallService } from "../service/lead-expert-call.service";
import { SalesExpertQueryDto } from "./dto/sales/sales-expert-query.dto";
import { UpdateLeadExpertCallDto } from "./dto/sales/update-lead-expert-call.dto";
import { CreateSalesTaskDto, SalesTasksQueryDto, UpdateSalesTaskDto } from "./dto/sales/sales-task.dto";
import { ChangeSalesStageDto } from "./dto/sales/change-sales-stage.dto";
import { AcceptSalesOfferDto } from "./dto/sales/accept-sales-offer.dto";

@ApiTags("Sales Leads")
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(SALES_MANAGER_ROLE)
@Controller("sales")
export class SalesLeadController {
  constructor(
    private readonly service: SalesLeadService,
    private readonly expertCallService: LeadExpertCallService,
  ) {}

  @Get("leads")
  @Permissions(LEAD_PERMISSION.READ_UNASSIGNED)
  @ApiOperation({
    summary: "List leads visible to the current Sales Manager",
    description:
      "Filter by salesStage for a Kanban column and by city, branchCode or contactChannel for owned deals. Open migration reviews stay out of Kanban and the shared queue. Owned leads include profile fields, assignedSalesManager.avatarUrl (nullable), the earliest open task and task progress. Unassigned leads return only id, status, salesStage, title and createdAt.",
  })
  list(@Req() req: UserRequest, @Query() query: SalesLeadQueryDto) {
    return this.service.list(req.user.id, query);
  }

  @Get("tasks")
  @Permissions(LEAD_PERMISSION.MANAGE_OWN)
  @ApiOperation({ summary: "List the manager's tasks and their deals in deadline order" })
  tasks(@Req() req: UserRequest, @Query() query: SalesTasksQueryDto) {
    return this.service.tasks(req.user.id, query);
  }

  @Get("leads/cities")
  @Permissions(LEAD_PERMISSION.READ_UNASSIGNED)
  @ApiOperation({ summary: "Count owned leads by student city using the list filters, before pagination" })
  cities(@Req() req: UserRequest, @Query() query: SalesLeadFiltersDto) {
    return this.service.cities(req.user.id, query);
  }

  @Get("leads/summary")
  @Permissions(LEAD_PERMISSION.READ_UNASSIGNED)
  summary(@Req() req: UserRequest) {
    return this.service.summary(req.user.id);
  }

  @Get("lead-sources")
  @Permissions(LEAD_PERMISSION.READ_UNASSIGNED)
  @ApiOperation({ summary: "List enabled original lead sources for the source filter" })
  sources() {
    return this.service.sources();
  }

  @Get("lead-channels")
  @Permissions(LEAD_PERMISSION.READ_UNASSIGNED)
  @ApiOperation({ summary: "List contact channels for deal editing and filtering" })
  @ApiOkResponse({
    schema: {
      type: "array",
      items: { type: "object", required: ["code", "name"], properties: { code: { type: "string", enum: Object.values(LeadContactChannel) }, name: { type: "string" } } },
    },
  })
  channels() {
    return this.service.channels();
  }

  @Get("experts")
  @Permissions(LEAD_PERMISSION.READ_EXPERT_SLOTS)
  experts(@Query() query: SalesExpertQueryDto) {
    return this.expertCallService.listExperts(query);
  }

  @Post("leads")
  @Permissions(LEAD_PERMISSION.CREATE)
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: "Create an unassigned office lead" })
  createManual(@Req() req: UserRequest, @Body() dto: CreateManualLeadDto) {
    return this.service.createManual(req.user.id, dto);
  }

  @Get("leads/:id")
  @Permissions(LEAD_PERMISSION.READ_UNASSIGNED)
  detail(@Req() req: UserRequest, @Param("id", ParseIntPipe) id: number) {
    return this.service.detail(req.user.id, id);
  }

  @Patch("leads/:id")
  @Permissions(LEAD_PERMISSION.MANAGE_OWN)
  @ApiOperation({ summary: "Update an owned lead's working details and record the changes in its activity history" })
  updateDetails(@Req() req: UserRequest, @Param("id", ParseIntPipe) id: number, @Body() dto: UpdateSalesLeadDto) {
    return this.service.updateDetails(req.user.id, id, dto);
  }

  @Patch("leads/:id/stage")
  @Permissions(LEAD_PERMISSION.MANAGE_OWN)
  @ApiOperation({
    summary: "Move an owned deal to a validated commercial stage",
    description: "Returns the current card when the target stage is already set. A stale expectedStage or unmet condition returns HTTP 409.",
  })
  @ApiConflictResponse({ description: "The previous stage no longer matches, or the target stage requirements are not met." })
  @ApiNotFoundResponse({ description: "No active deal owned by the current manager has this ID." })
  changeStage(@Req() req: UserRequest, @Param("id", ParseIntPipe) id: number, @Body() dto: ChangeSalesStageDto) {
    return this.service.changeStage(req.user.id, id, dto);
  }

  @Post("leads/:id/offer/accept")
  @Permissions(LEAD_PERMISSION.MANAGE_OWN)
  @ApiOperation({ summary: "Record the offer agreed with the family and move the deal to POTENTIAL_CLIENT" })
  acceptOffer(@Req() req: UserRequest, @Param("id", ParseIntPipe) id: number, @Body() dto: AcceptSalesOfferDto) {
    return this.service.acceptOffer(req.user.id, id, dto);
  }

  @Post("leads/:id/tasks")
  @Permissions(LEAD_PERMISSION.MANAGE_OWN)
  @ApiOperation({ summary: "Create a manual task on an owned deal" })
  createTask(@Req() req: UserRequest, @Param("id", ParseIntPipe) id: number, @Body() dto: CreateSalesTaskDto) {
    return this.service.createTask(req.user.id, id, dto);
  }

  @Patch("leads/:id/tasks/:taskId")
  @Permissions(LEAD_PERMISSION.MANAGE_OWN)
  @ApiOperation({ summary: "Edit a manual task or change its completion", description: "Automatic tasks only support completion changes." })
  updateTask(@Req() req: UserRequest, @Param("id", ParseIntPipe) id: number, @Param("taskId", ParseIntPipe) taskId: number, @Body() dto: UpdateSalesTaskDto) {
    return this.service.updateTask(req.user.id, id, taskId, dto);
  }

  @Delete("leads/:id/tasks/:taskId")
  @Permissions(LEAD_PERMISSION.MANAGE_OWN)
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: "Delete a manual task on an owned deal" })
  removeTask(@Req() req: UserRequest, @Param("id", ParseIntPipe) id: number, @Param("taskId", ParseIntPipe) taskId: number) {
    return this.service.removeTask(req.user.id, id, taskId);
  }

  @Post("leads/:id/accept")
  @Permissions(LEAD_PERMISSION.ACCEPT)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Claim a lead, move it to ASSIGNED and create its first contact task" })
  accept(@Req() req: UserRequest, @Param("id", ParseIntPipe) id: number) {
    return this.service.accept(req.user.id, id);
  }

  @Post("leads/:id/callbacks")
  @Permissions(LEAD_PERMISSION.MANAGE_OWN)
  @HttpCode(HttpStatus.CREATED)
  createCallback(@Req() req: UserRequest, @Param("id", ParseIntPipe) id: number, @Body() dto: CreateLeadCallbackDto) {
    return this.service.createCallback(req.user.id, id, dto);
  }

  @Patch("leads/:id/callbacks/:callbackId")
  @Permissions(LEAD_PERMISSION.MANAGE_OWN)
  updateCallback(@Req() req: UserRequest, @Param("id", ParseIntPipe) id: number, @Param("callbackId", ParseIntPipe) callbackId: number, @Body() dto: UpdateLeadCallbackDto) {
    return this.service.updateCallback(req.user.id, id, callbackId, dto);
  }

  @Post("leads/:id/reject")
  @Permissions(LEAD_PERMISSION.MANAGE_OWN)
  reject(@Req() req: UserRequest, @Param("id", ParseIntPipe) id: number, @Body() dto: RejectLeadDto) {
    return this.service.reject(req.user.id, id, dto.reason);
  }

  @Post("leads/:id/expert-calls")
  @Permissions(LEAD_PERMISSION.MANAGE_OWN)
  @HttpCode(HttpStatus.CREATED)
  createExpertCall(@Req() req: UserRequest, @Param("id", ParseIntPipe) id: number, @Body() dto: CreateLeadExpertCallDto) {
    return this.expertCallService.create(req.user.id, id, dto);
  }

  @Patch("leads/:id/expert-calls/:callId")
  @Permissions(LEAD_PERMISSION.MANAGE_OWN)
  updateExpertCall(@Req() req: UserRequest, @Param("id", ParseIntPipe) id: number, @Param("callId", ParseIntPipe) callId: number, @Body() dto: UpdateLeadExpertCallDto) {
    return this.expertCallService.update(req.user.id, id, callId, dto);
  }

  @Get("leads/:id/activities")
  @Permissions(LEAD_PERMISSION.READ_UNASSIGNED)
  activities(@Req() req: UserRequest, @Param("id", ParseIntPipe) id: number) {
    return this.service.activities(req.user.id, id);
  }
}
