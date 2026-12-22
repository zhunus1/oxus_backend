import { salesCreateDealResponse } from "src/common/openapi/flow-responses";
import { SalesLeadService } from "../service/sales-lead.service";
import { Body, Controller, Delete, Get, Param, ParseIntPipe, ParseUUIDPipe, Patch, Post, Query, Req, UseGuards } from "@nestjs/common";
import { ApiBearerAuth, ApiConflictResponse, ApiCreatedResponse, ApiOperation, ApiTags } from "@nestjs/swagger";
import type { UserRequest } from "src/modules/admin/auth/api/dtos/user-request";
import { JwtAuthGuard } from "src/modules/admin/auth/rbac/auth.guard";
import { Permissions } from "src/modules/admin/auth/rbac/permissions.decorator";
import { Roles } from "src/modules/admin/auth/rbac/roles.decorator";
import { RolesGuard } from "src/modules/admin/auth/rbac/roles.guard";
import { GetAvailableSlotsDto } from "src/modules/expert-schedule/api/dto/get-available-slots.dto";
import { LEAD_PERMISSION, COMPANY_DIRECTOR_ROLE, SALES_DIRECTOR_ROLE, SALES_MANAGER_ROLE } from "../domain/lead.constants";
import { salesQueuePreview } from "../domain/sales-lead-display";
import { CalculatorQuestionnaireService } from "../service/calculator-questionnaire.service";
import { ManualLeadV2Service } from "../service/manual-lead-v2.service";
import { LeadAvailabilityService } from "../service/lead-availability.service";
import { LeadExpertCallService } from "../service/lead-expert-call.service";
import {
  CalculatorAnswersDto,
  CreateManualLeadV2Dto,
  PreviewLeadMeetingDto,
  SaveCalculatorAnswersDto,
  SaveLeadMeetingDto,
  ReserveSalesLeadNumberDto,
} from "./dto/sales/sales-v2.dto";

/** Exposes Sales-only questionnaire and consultation workflows using existing lead permissions. */
@ApiTags("Sales v2")
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(SALES_MANAGER_ROLE)
@Controller("sales/v2")
export class SalesV2Controller {
  constructor(
    private readonly manual: ManualLeadV2Service,
    private readonly calculator: CalculatorQuestionnaireService,
    private readonly availability: LeadAvailabilityService,
    private readonly meetings: LeadExpertCallService,
    private readonly sales: SalesLeadService,
  ) {}
  /** Returns status counts and combines online and office consultations into the design card. */
  @Get("leads/summary")
  @Roles(SALES_MANAGER_ROLE, SALES_DIRECTOR_ROLE, COMPANY_DIRECTOR_ROLE, "ADMIN")
  async summary(@Req() req: UserRequest) {
    const counts = await this.sales.summary(req.user.id);
    return { counts, cards: { newLeads: counts.NEW, consultations: counts.CALL_SCHEDULED + counts.OFFICE_INVITED, callbacks: counts.RECALL, rejected: counts.REJECTED } };
  }
  /** Returns the versioned calculator form definitions for manual entry. */
  @Get("questionnaires/calculator")
  @Permissions(LEAD_PERMISSION.CREATE)
  questionnaire() {
    return this.calculator.definition();
  }
  /** Previews questionnaire scoring without saving a lead. */
  @Post("questionnaires/calculator/preview")
  @Permissions(LEAD_PERMISSION.CREATE)
  calculate(@Body() dto: CalculatorAnswersDto) {
    return this.calculator.calculate(dto);
  }
  @Post("leads/reserve-number")
  @Permissions(LEAD_PERMISSION.CREATE)
  @ApiOperation({ summary: "Reserve a unique deal number before opening the manual creation form" })
  @ApiCreatedResponse({ schema: { type: "object", required: ["id", "dealName"], properties: { id: { type: "integer" }, dealName: { type: "string" } } } })
  reserveNumber(@Req() req: UserRequest, @Body() dto: ReserveSalesLeadNumberDto) {
    return this.manual.reserveNumber(req.user.id, dto.requestId);
  }

  /** Returns the created deal to its owner. */
  @Post("leads")
  @Permissions(LEAD_PERMISSION.CREATE)
  @ApiOperation({
    summary: "Create a manual lead",
    description:
      "Provide phone or email. A manual deal is assigned to the caller on the selected initial stage. Working stages beyond ASSIGNED require the saved card fields; create the deal before booking an expert slot via meeting-preview and meetings. Direct creation in CONSULTATION_SCHEDULED returns 409 CONSULTATION_BOOKING_REQUIRED. CLOSED_LOST permits incomplete data. Pass reservedLeadId to use a previously reserved number. decisionParticipants may be added during creation or on the lead later. Repeated inquiries for an identified student, admission year and service are recorded on the existing sale. If providing frontend questionnaire results, send score, percent and universities together.",
  })
  @ApiCreatedResponse({
    schema: salesCreateDealResponse,
    description: "Returns { created: true, lead } with the caller's deal. A repeat returns { created: false }, with the existing lead ID only for its owner.",
  })
  @ApiConflictResponse({ description: "CONSULTATION_BOOKING_REQUIRED for direct creation in CONSULTATION_SCHEDULED, or invalid stage fields / reservation." })
  async create(@Req() req: UserRequest, @Body() dto: CreateManualLeadV2Dto) {
    const result = await this.manual.create(req.user.id, dto);
    if (!result.created) {
      return result.lead.assignedSalesManagerId === req.user.id ? { created: false, lead: { id: result.lead.id } } : { created: false };
    }
    const { lead } = result;
    return { created: true, lead: lead.assignedSalesManagerId === req.user.id ? lead : salesQueuePreview(lead) };
  }
  /** Saves a questionnaire snapshot for the authenticated manager owned lead. */
  @Patch("leads/:id/questionnaire")
  @Permissions(LEAD_PERMISSION.MANAGE_OWN)
  @ApiOperation({
    summary: "Save a lead questionnaire",
    description:
      "Provide score, percent and universities together to save frontend results without recalculation. Omit all three to retain server calculation. Questionnaire completeness is determined by the server.",
  })
  answers(@Req() req: UserRequest, @Param("id", ParseIntPipe) id: number, @Body() dto: SaveCalculatorAnswersDto) {
    return this.manual.saveAnswers(req.user.id, id, dto);
  }
  /** Returns the supported offices for consultation invitations. */
  @Get("offices")
  @Permissions(LEAD_PERMISSION.READ_EXPERT_SLOTS)
  offices() {
    return this.meetings.offices();
  }
  /** Returns expert-configured slots and their booking availability. */
  @Get("experts/:id/slots")
  @Permissions(LEAD_PERMISSION.READ_EXPERT_SLOTS)
  @ApiOperation({
    summary: "List Sales consultation slots",
    description:
      "Each slot has a 60-minute client interval and a 15-minute expert reservation after endTime. An available slot beginning in less than four hours requires expert confirmation.",
  })
  slots(@Param("id", ParseIntPipe) id: number, @Query() query: GetAvailableSlotsDto) {
    return this.availability.slots(id, query);
  }
  /** Creates a copyable invitation before booking the consultation. */
  @Post("leads/:id/meeting-preview")
  @Permissions(LEAD_PERMISSION.MANAGE_OWN)
  @ApiOperation({
    summary: "Preview a 60-minute consultation",
    description:
      "The lead needs the student's name and city, admission year, decision participants, inquiry request and QUALIFIED result. Incomplete qualification returns 409 with code LEAD_QUALIFICATION_INCOMPLETE and a fields array. If requiresExpertConfirmation is true, wait for the expert to confirm before sending the invitation to the family.",
  })
  preview(@Req() req: UserRequest, @Param("id", ParseIntPipe) id: number, @Body() dto: PreviewLeadMeetingDto) {
    return this.meetings.preview(req.user.id, id, dto);
  }
  /** Books the referenced preview after rechecking ownership and availability. */
  @Post("leads/:id/meetings")
  @Permissions(LEAD_PERMISSION.MANAGE_OWN)
  @ApiOperation({ summary: "Book a consultation", description: "Rechecks the lead's current qualification and expert availability before booking the preview." })
  save(@Req() req: UserRequest, @Param("id", ParseIntPipe) id: number, @Body() dto: SaveLeadMeetingDto) {
    return this.meetings.savePreview(req.user.id, id, dto.invitationId);
  }
  /** Cancels an unused preview owned by the authenticated manager. */
  @Delete("leads/:id/meeting-preview/:invitationId")
  @Permissions(LEAD_PERMISSION.MANAGE_OWN)
  cancel(@Req() req: UserRequest, @Param("id", ParseIntPipe) id: number, @Param("invitationId", ParseUUIDPipe) invitationId: string) {
    return this.meetings.cancelPreview(req.user.id, id, invitationId);
  }
}
