import { Body, Controller, Get, Param, ParseIntPipe, Put, Query, Req, UseGuards } from "@nestjs/common";
import { ApiBearerAuth, ApiOperation, ApiProperty, ApiTags } from "@nestjs/swagger";
import { IsInt, Max, Min } from "class-validator";
import { PageQueryDto } from "src/common/dto/page-query.dto";
import type { UserRequest } from "src/modules/admin/auth/api/dtos/user-request";
import { JwtAuthGuard } from "src/modules/admin/auth/rbac/auth.guard";
import { Permissions } from "src/modules/admin/auth/rbac/permissions.decorator";
import { Roles } from "src/modules/admin/auth/rbac/roles.decorator";
import { RolesGuard } from "src/modules/admin/auth/rbac/roles.guard";
import { CONTRACT_PREPARER_ROLE, LEAD_PERMISSION, SALES_DIRECTOR_ROLE } from "../domain/lead.constants";
import { LeadContractService } from "../service/lead-contract.service";
import { SalesContractPreparationService } from "../service/sales-contract-preparation.service";
import { PrepareLeadContractDto } from "./dto/sales/prepare-lead-contract.dto";

class AssignContractPreparerDto {
  @ApiProperty({ type: "integer", minimum: 1 })
  @IsInt()
  @Min(1)
  @Max(2_147_483_647)
  preparerId: number;
}

@ApiTags("Sales Contracts")
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(SALES_DIRECTOR_ROLE)
@Permissions(LEAD_PERMISSION.ASSIGN_CONTRACT_PREPARER)
@Controller("sales")
export class SalesContractAssignmentController {
  constructor(private readonly preparation: SalesContractPreparationService) {}

  @Get("contract-preparers")
  @ApiOperation({ summary: "List active users eligible to prepare Sales contracts" })
  preparers(@Req() req: UserRequest, @Query() query: PageQueryDto) {
    return this.preparation.listPreparers(req.user.id, query);
  }

  @Get("contract-preparation-queue")
  @ApiOperation({ summary: "List unsigned Sales deals eligible for contract preparation and their current assignee" })
  queue(@Req() req: UserRequest, @Query() query: PageQueryDto) {
    return this.preparation.listQueue(req.user.id, query);
  }

  @Put("leads/:id/contract-preparer")
  @ApiOperation({ summary: "Assign or replace the contract preparer for an unsigned deal with an agreed offer" })
  assign(@Req() req: UserRequest, @Param("id", ParseIntPipe) id: number, @Body() dto: AssignContractPreparerDto) {
    return this.preparation.assign(req.user.id, id, dto.preparerId);
  }
}

@ApiTags("Sales Contracts")
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(CONTRACT_PREPARER_ROLE)
@Permissions(LEAD_PERMISSION.PREPARE_ASSIGNED_CONTRACT)
@Controller("contract-preparer/leads")
export class ContractPreparerController {
  constructor(
    private readonly preparation: SalesContractPreparationService,
    private readonly contracts: LeadContractService,
  ) {}

  @Get()
  @ApiOperation({ summary: "List unsigned deals assigned to the authenticated preparer" })
  list(@Req() req: UserRequest, @Query() query: PageQueryDto) {
    return this.preparation.listAssigned(req.user.id, query);
  }

  @Get(":id")
  @ApiOperation({ summary: "Read contract preparation data for an assigned deal" })
  detail(@Req() req: UserRequest, @Param("id", ParseIntPipe) id: number) {
    return this.preparation.detail(req.user.id, id);
  }

  @Put(":id/draft")
  @ApiOperation({ summary: "Save the assigned deal's prepared draft and make it available for signing" })
  save(@Req() req: UserRequest, @Param("id", ParseIntPipe) id: number, @Body() dto: PrepareLeadContractDto) {
    return this.contracts.prepareAssigned(req.user.id, id, dto);
  }
}
