import { Body, Controller, Get, Param, ParseIntPipe, Post, Req, UseGuards } from "@nestjs/common";
import { ApiBearerAuth, ApiOperation, ApiProperty, ApiTags } from "@nestjs/swagger";
import { Transform } from "class-transformer";
import { IsInt, IsNotEmpty, IsString, Max, MaxLength, Min } from "class-validator";
import type { UserRequest } from "src/modules/admin/auth/api/dtos/user-request";
import { JwtAuthGuard } from "src/modules/admin/auth/rbac/auth.guard";
import { Permissions } from "src/modules/admin/auth/rbac/permissions.decorator";
import { Roles } from "src/modules/admin/auth/rbac/roles.decorator";
import { RolesGuard } from "src/modules/admin/auth/rbac/roles.guard";
import { LEAD_PERMISSION, SALES_DIRECTOR_ROLE, SALES_MANAGER_ROLE } from "../domain/lead.constants";
import { SalesHandoffService } from "../service/sales-handoff.service";

@ApiTags("Sales Leads")
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(SALES_DIRECTOR_ROLE)
@Permissions(LEAD_PERMISSION.APPROVE_SUPPORT_HANDOFF)
@Controller("sales/leads/:id/handoff")
export class SalesHandoffController {
  constructor(private readonly handoff: SalesHandoffService) {}

  @Get()
  @ApiOperation({ summary: "Read signature and payment readiness for starting support" })
  status(@Req() req: UserRequest, @Param("id", ParseIntPipe) id: number) {
    return this.handoff.status(req.user.id, id);
  }

  @Post("approve")
  @ApiOperation({ summary: "Authorize a signed and sufficiently paid deal for acceptance by its assigned expert" })
  approve(@Req() req: UserRequest, @Param("id", ParseIntPipe) id: number) {
    return this.handoff.approve(req.user.id, id);
  }
}

const trim = ({ value }: { value: unknown }) => (typeof value === "string" ? value.trim() : value);

class SubmitHandoffDto {
  @ApiProperty({ maxLength: 4000, description: "Received materials and references to their locations in approved work systems" })
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(4000)
  materials: string;

  @ApiProperty({ maxLength: 2000, description: "Agreed next steps and their promised timing" })
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(2000)
  nextSteps: string;
}

class AcceptHandoffDto {
  @ApiProperty({ type: "integer", minimum: 1 })
  @IsInt()
  @Min(1)
  @Max(2_147_483_647)
  revision: number;
}

class RequestHandoffChangesDto extends AcceptHandoffDto {
  @ApiProperty({ maxLength: 2000 })
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(2000)
  reason: string;
}

@ApiTags("Sales Leads")
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(SALES_MANAGER_ROLE)
@Permissions(LEAD_PERMISSION.MANAGE_OWN)
@Controller("sales/leads/:id/handoff")
export class SalesManagerHandoffController {
  constructor(private readonly handoff: SalesHandoffService) {}

  @Get("materials")
  @ApiOperation({ summary: "Read the handoff progress and requested changes for an owned deal" })
  status(@Req() req: UserRequest, @Param("id", ParseIntPipe) id: number) {
    return this.handoff.status(req.user.id, id, "MANAGER");
  }

  @Post("submit")
  @ApiOperation({ summary: "Submit or revise the client materials for this deal's current expert" })
  submit(@Req() req: UserRequest, @Param("id", ParseIntPipe) id: number, @Body() dto: SubmitHandoffDto) {
    return this.handoff.submit(req.user.id, id, dto);
  }
}

@ApiTags("Expert Leads")
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles("EXPERT")
@Permissions(LEAD_PERMISSION.RESPOND_EXPERT_CALL)
@Controller("expert/leads/:id/handoff")
export class ExpertSupportHandoffController {
  constructor(private readonly handoff: SalesHandoffService) {}

  @Get()
  @ApiOperation({ summary: "Read director-approved client materials for an assigned lead" })
  packet(@Req() req: UserRequest, @Param("id", ParseIntPipe) id: number) {
    return this.handoff.expertPacket(req.user.id, id);
  }

  @Post("accept")
  @ApiOperation({ summary: "Accept the reviewed revision and start support after rechecking signatures, payment and approval" })
  accept(@Req() req: UserRequest, @Param("id", ParseIntPipe) id: number, @Body() dto: AcceptHandoffDto) {
    return this.handoff.accept(req.user.id, id, dto.revision);
  }

  @Post("request-changes")
  @ApiOperation({ summary: "Report missing materials to the Sales manager and sales director" })
  requestChanges(@Req() req: UserRequest, @Param("id", ParseIntPipe) id: number, @Body() dto: RequestHandoffChangesDto) {
    return this.handoff.requestChanges(req.user.id, id, dto.revision, dto.reason);
  }
}
