import { BadRequestException, Body, Controller, Get, Param, ParseIntPipe, Patch, Query, Req, UseGuards } from "@nestjs/common";
import { ApiBearerAuth, ApiConflictResponse, ApiForbiddenResponse, ApiNotFoundResponse, ApiOkResponse, ApiOperation, ApiProperty, ApiTags } from "@nestjs/swagger";
import { IsInt, IsUUID, Max, Min } from "class-validator";
import { responsibleManagersResponse } from "src/common/openapi/flow-responses";
import { PageQueryDto } from "src/common/dto/page-query.dto";
import type { UserRequest } from "src/modules/admin/auth/api/dtos/user-request";
import { JwtAuthGuard } from "src/modules/admin/auth/rbac/auth.guard";
import { Permissions } from "src/modules/admin/auth/rbac/permissions.decorator";
import { Roles } from "src/modules/admin/auth/rbac/roles.decorator";
import { RolesGuard } from "src/modules/admin/auth/rbac/roles.guard";
import { LEAD_PERMISSION, SALES_DIRECTOR_ROLE, SALES_MANAGER_ROLE } from "../domain/lead.constants";
import { SalesResponsibleService } from "../service/sales-responsible.service";

class ChangeSalesResponsibleDto {
  @ApiProperty({ type: "integer", minimum: 1, description: "Current Sales manager ID shown when this change was prepared" })
  @IsInt()
  @Min(1)
  @Max(2_147_483_647)
  expectedManagerId: number;

  @ApiProperty({ type: "integer", minimum: 1, description: "New Sales manager ID" })
  @IsInt()
  @Min(1)
  @Max(2_147_483_647)
  managerId: number;

  @ApiProperty({ type: "string", format: "uuid", description: "A new UUID v4 for each intended change. Reuse it when retrying the same request." })
  @IsUUID("4")
  requestId: string;
}

@ApiTags("Sales Leads")
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(SALES_MANAGER_ROLE, SALES_DIRECTOR_ROLE)
@Permissions(LEAD_PERMISSION.REASSIGN)
@Controller("sales")
export class SalesResponsibleController {
  constructor(private readonly responsible: SalesResponsibleService) {}

  @Get("responsible-managers")
  @ApiOperation({ summary: "List active Sales managers eligible for deal reassignment" })
  @ApiOkResponse({ schema: responsibleManagersResponse })
  managers(@Req() req: UserRequest, @Query() query: PageQueryDto) {
    return this.responsible.managers(req.user.id, query);
  }

  @Patch("leads/:id/responsible")
  @ApiOperation({
    summary: "Reassign a deal and its open Sales work to an active manager",
    description: "Preserves the deal stage, deadlines and history. A successful retry for the current manager returns changed: false. A superseded request returns 409.",
  })
  @ApiOkResponse({
    schema: { example: { leadId: 42, managerId: 18, changed: true, transferredTaskCount: 2, transferredCallbackCount: 1, transferredConsultationCount: 0 } },
  })
  @ApiConflictResponse({ description: "The current manager has changed, the deal is unassigned, or the request ID has already been used for a different change." })
  @ApiNotFoundResponse({ description: "Lead not found." })
  @ApiForbiddenResponse({ description: "Sales manager or Sales director with deal reassignment permission required." })
  change(@Req() req: UserRequest, @Param("id", ParseIntPipe) id: number, @Body() dto: ChangeSalesResponsibleDto) {
    if (id < 1 || id > 2_147_483_647) throw new BadRequestException("Invalid lead ID");
    return this.responsible.change(req.user.id, id, dto);
  }
}
