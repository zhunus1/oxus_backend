import { SalesTimelineQueryDto } from "./dto/sales/sales-timeline.dto";
import { salesTimelineResponse } from "./dto/sales/sales-timeline.response";
import { WazzupMessageDto } from "src/modules/wazzup/wazzup-message.dto";
import { salesDealListResponse, salesDealResponse, salesStageConflictResponse, salesTaskResponse, salesVisibleDealResponse } from "src/common/openapi/flow-responses";
import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, ParseIntPipe, Patch, Post, Query, Req, UseGuards } from "@nestjs/common";
import { ApiBearerAuth, ApiExtraModels, ApiCreatedResponse, ApiConflictResponse, ApiNotFoundResponse, ApiOkResponse, ApiOperation, ApiTags } from "@nestjs/swagger";
import { LeadContactChannel } from "generated/prisma/enums";
import type { UserRequest } from "src/modules/admin/auth/api/dtos/user-request";
import { JwtAuthGuard } from "src/modules/admin/auth/rbac/auth.guard";
import { Permissions } from "src/modules/admin/auth/rbac/permissions.decorator";
import { Roles } from "src/modules/admin/auth/rbac/roles.decorator";
import { RolesGuard } from "src/modules/admin/auth/rbac/roles.guard";
import { COMPANY_DIRECTOR_ROLE, LEAD_PERMISSION, SALES_DIRECTOR_ROLE, SALES_MANAGER_ROLE } from "../domain/lead.constants";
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
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(SALES_MANAGER_ROLE)
@Controller("sales")
export class SalesLeadController {
  constructor(
    private readonly service: SalesLeadService,
    private readonly expertCallService: LeadExpertCallService,
  ) {}

  @Get("leads")
  @Roles(SALES_MANAGER_ROLE, SALES_DIRECTOR_ROLE, COMPANY_DIRECTOR_ROLE, "ADMIN")
  @ApiOperation({
    summary: "List deals visible to the current manager or commercial director",
    description:
      "Filter by salesStage for a Kanban column and by city, branchCode or contactChannel for assigned deals. Assigned leads include profile fields, assignedSalesManager.avatarUrl (nullable), the earliest open task and task progress. Managers see their own deals and receive shared UNPROCESSED previews with only id, status, salesStage, title, dealName and createdAt. Administrators and authorized sales and company directors receive full deal data across owners.",
  })
  @ApiOkResponse({ schema: salesDealListResponse })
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
  @Roles(SALES_MANAGER_ROLE, SALES_DIRECTOR_ROLE, COMPANY_DIRECTOR_ROLE, "ADMIN")
  @ApiOperation({ summary: "Count assigned leads by student city using the list filters, before pagination" })
  cities(@Req() req: UserRequest, @Query() query: SalesLeadFiltersDto) {
    return this.service.cities(req.user.id, query);
  }

  @Get("leads/summary")
  @Roles(SALES_MANAGER_ROLE, SALES_DIRECTOR_ROLE, COMPANY_DIRECTOR_ROLE, "ADMIN")
  summary(@Req() req: UserRequest) {
    return this.service.summary(req.user.id);
  }

  @Get("lead-sources")
  @Permissions(LEAD_PERMISSION.READ_UNASSIGNED)
  @ApiOperation({ summary: "List enabled sources for current-source editing and filtering" })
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
  @Roles(SALES_MANAGER_ROLE, SALES_DIRECTOR_ROLE, COMPANY_DIRECTOR_ROLE, "ADMIN")
  @ApiOperation({ summary: "Read an assigned deal or a shared queue preview. Authorized directors can read full queue cards." })
  @ApiOkResponse({ schema: salesVisibleDealResponse })
  detail(@Req() req: UserRequest, @Param("id", ParseIntPipe) id: number) {
    return this.service.detail(req.user.id, id);
  }

  @Patch("leads/:id")
  @Permissions(LEAD_PERMISSION.MANAGE_OWN)
  @ApiOperation({ summary: "Update an owned lead's working details and record the changes in its activity history" })
  @ApiOkResponse({ schema: salesDealResponse })
  updateDetails(@Req() req: UserRequest, @Param("id", ParseIntPipe) id: number, @Body() dto: UpdateSalesLeadDto) {
    return this.service.updateDetails(req.user.id, id, dto);
  }

  @Patch("leads/:id/stage")
  @Permissions(LEAD_PERMISSION.MANAGE_OWN)
  @ApiOperation({
    summary: "Move an owned deal directly to a commercial stage",
    description:
      "Save the required card fields first. CONSULTATION_SCHEDULED requires an existing expert booking (confirmed for short notice). consultationDate, if supplied, must match the booked slot. A date alone returns 409 CONSULTATION_BOOKING_REQUIRED. originalSourceText is optional. CLOSED_LOST cancels open work and accepts incomplete cards. A manually selected stage does not record a booking, offer or payment.",
  })
  @ApiOkResponse({ schema: salesDealResponse })
  @ApiConflictResponse({ description: "Missing stage fields, incomplete explicit NO_ANSWER cycle, or stale/concurrent change.", schema: salesStageConflictResponse })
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
  @ApiOperation({
    summary: "Create a manual task on an owned deal",
    description:
      "requestId is required: reuse on retries; use a new UUID for intentional Repeat. reminderOffsets defaults to [0,15]; zero is mandatory. Expired positive intervals are skipped; at-time delivery reuses LEAD_TASK_OVERDUE. Full task data is also available in GET /sales/leads/:id.",
  })
  @ApiCreatedResponse({ schema: salesTaskResponse })
  createTask(@Req() req: UserRequest, @Param("id", ParseIntPipe) id: number, @Body() dto: CreateSalesTaskDto) {
    return this.service.createTask(req.user.id, id, dto);
  }

  @Patch("leads/:id/tasks/:taskId")
  @Permissions(LEAD_PERMISSION.MANAGE_OWN)
  @ApiOperation({
    summary: "Edit a manual task or change its completion",
    description:
      "Automatic tasks keep their regulatory deadlines and reminders. Manual tasks support reminderOffsets; zero is mandatory. Completing/rescheduling cancels pending old reminders and preserves sent history.",
  })
  @ApiOkResponse({ schema: salesTaskResponse })
  updateTask(@Req() req: UserRequest, @Param("id", ParseIntPipe) id: number, @Param("taskId", ParseIntPipe) taskId: number, @Body() dto: UpdateSalesTaskDto) {
    return this.service.updateTask(req.user.id, id, taskId, dto);
  }

  @Delete("leads/:id/tasks/:taskId")
  @Permissions(LEAD_PERMISSION.MANAGE_OWN)
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: "Remove a manual or first-contact task from the deal; retain its history and request identity" })
  removeTask(@Req() req: UserRequest, @Param("id", ParseIntPipe) id: number, @Param("taskId", ParseIntPipe) taskId: number) {
    return this.service.removeTask(req.user.id, id, taskId);
  }

  @Post("leads/:id/accept")
  @Permissions(LEAD_PERMISSION.ACCEPT)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Claim a pooled lead and move it to ASSIGNED" })
  accept(@Req() req: UserRequest, @Param("id", ParseIntPipe) id: number) {
    return this.service.accept(req.user.id, id);
  }

  @Post("leads/:id/callbacks")
  @Permissions(LEAD_PERMISSION.MANAGE_OWN)
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({
    summary: "Create or replace a callback",
    description:
      "requestId is required: retrying the same payload returns its callback without replacing another one. Use a new UUID for a new callback or PATCH for rescheduling.",
  })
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
    return this.service.reject(req.user.id, id, dto.reason, dto.closeReasonCode);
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
  @Roles(SALES_MANAGER_ROLE, SALES_DIRECTOR_ROLE, COMPANY_DIRECTOR_ROLE, "EXPERT", "ADMIN")
  @ApiOperation({
    summary: "Read the unified deal timeline",
    description:
      "Managers can read history only on their own deals. Pinned LeadActivity first, then actual event time descending with a unique ID tie-breaker. Pass nextCursor to load older events without repeats. Newer events appear after refresh; delayed events below the cursor can appear on later pages. A 409 after a pin/contact scope change requires a fresh first page. Wazzup and other protected sources retain their own access rules; unavailable sources are omitted. Only delivered reminders for the current user are shown. No events are persisted by this read.",
  })
  @ApiExtraModels(WazzupMessageDto)
  @ApiConflictResponse({ description: "Pins or contact history access scope changed; reload without cursor" })
  @ApiOkResponse({ schema: salesTimelineResponse })
  activities(@Req() req: UserRequest, @Param("id", ParseIntPipe) id: number, @Query() query: SalesTimelineQueryDto) {
    return this.service.activities(req.user.id, id, query);
  }
}
