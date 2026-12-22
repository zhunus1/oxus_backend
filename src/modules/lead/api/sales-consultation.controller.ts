import { Body, Controller, Get, HttpCode, HttpStatus, Param, ParseIntPipe, Post, Query, Req, UseGuards } from "@nestjs/common";
import { ApiBearerAuth, ApiConflictResponse, ApiForbiddenResponse, ApiNotFoundResponse, ApiOperation, ApiProperty, ApiTags } from "@nestjs/swagger";
import { Transform } from "class-transformer";
import { IsIn, IsNotEmpty, IsString, MaxLength } from "class-validator";
import { PageQueryDto } from "src/common/dto/page-query.dto";
import type { UserRequest } from "src/modules/admin/auth/api/dtos/user-request";
import { JwtAuthGuard } from "src/modules/admin/auth/rbac/auth.guard";
import { Permissions } from "src/modules/admin/auth/rbac/permissions.decorator";
import { Roles } from "src/modules/admin/auth/rbac/roles.decorator";
import { RolesGuard } from "src/modules/admin/auth/rbac/roles.guard";
import { LEAD_PERMISSION, SALES_DIRECTOR_ROLE } from "../domain/lead.constants";
import { CONSULTATION_CORRECTION_OUTCOMES, SalesConsultationService, type ConsultationCorrection } from "../service/sales-consultation.service";

class CorrectConsultationOutcomeDto implements ConsultationCorrection {
  @ApiProperty({ enum: CONSULTATION_CORRECTION_OUTCOMES })
  @IsIn(CONSULTATION_CORRECTION_OUTCOMES)
  outcome: ConsultationCorrection["outcome"];

  @ApiProperty({ maxLength: 2000 })
  @Transform(({ value }) => (typeof value === "string" ? value.trim() : value))
  @IsString()
  @IsNotEmpty()
  @MaxLength(2000)
  reason: string;
}

@ApiTags("Sales Leads")
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(SALES_DIRECTOR_ROLE)
@Permissions(LEAD_PERMISSION.CORRECT_CONSULTATION)
@Controller("sales/leads/:id/consultations")
export class SalesConsultationController {
  constructor(private readonly consultations: SalesConsultationService) {}

  @Get()
  @ApiNotFoundResponse({ description: "Lead not found" })
  @ApiForbiddenResponse({ description: "Sales Director with consultation correction permission required" })
  @ApiOperation({ summary: "List a deal's consultations and any director corrections" })
  list(@Req() req: UserRequest, @Param("id", ParseIntPipe) id: number, @Query() query: PageQueryDto) {
    return this.consultations.list(req.user.id, id, query);
  }

  @Post(":callId/correct-outcome")
  @HttpCode(HttpStatus.OK)
  @ApiConflictResponse({ description: "The consultation was not recorded as held or already has a different correction" })
  @ApiNotFoundResponse({ description: "Consultation not found on this deal" })
  @ApiForbiddenResponse({ description: "Sales Director with consultation correction permission required" })
  @ApiOperation({
    summary: "Correct a consultation recorded as held, retaining the original outcome in the audit history",
    description:
      "Returning to CONSULTATION_SCHEDULED requires another future booking (confirmed for short notice). The stage event records its callId and consultationDate. If the last held consultation is corrected without an eligible booking, the rebooking flow applies.",
  })
  correct(@Req() req: UserRequest, @Param("id", ParseIntPipe) id: number, @Param("callId", ParseIntPipe) callId: number, @Body() dto: CorrectConsultationOutcomeDto) {
    return this.consultations.correct(req.user.id, id, callId, dto);
  }
}
