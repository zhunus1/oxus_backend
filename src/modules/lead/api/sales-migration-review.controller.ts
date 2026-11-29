import { Body, Controller, Get, HttpCode, HttpStatus, Param, ParseIntPipe, Patch, Post, Query, Req, UseGuards } from "@nestjs/common";
import { ApiBearerAuth, ApiOperation, ApiProperty, ApiPropertyOptional, ApiTags } from "@nestjs/swagger";
import { Transform } from "class-transformer";
import { IsEnum, IsIn, IsInt, IsNotEmpty, IsOptional, IsString, Max, MaxLength, Min } from "class-validator";
import { SalesStage } from "generated/prisma/enums";
import { PageQueryDto } from "src/common/dto/page-query.dto";
import type { UserRequest } from "src/modules/admin/auth/api/dtos/user-request";
import { JwtAuthGuard } from "src/modules/admin/auth/rbac/auth.guard";
import { Permissions } from "src/modules/admin/auth/rbac/permissions.decorator";
import { Roles } from "src/modules/admin/auth/rbac/roles.decorator";
import { RolesGuard } from "src/modules/admin/auth/rbac/roles.guard";
import { LEAD_PERMISSION, SALES_DIRECTOR_ROLE, SALES_MANAGER_ROLE } from "../domain/lead.constants";
import { SalesMigrationReviewService } from "../service/sales-migration-review.service";

class SalesMigrationReviewQueryDto extends PageQueryDto {
  @ApiPropertyOptional({ enum: ["OPEN", "RESOLVED"], default: "OPEN" })
  @IsOptional()
  @IsIn(["OPEN", "RESOLVED"])
  status?: "OPEN" | "RESOLVED";
}

class AssignSalesMigrationReviewDto {
  @ApiProperty({ type: "integer", minimum: 1 })
  @IsInt()
  @Min(1)
  @Max(2_147_483_647)
  reviewerId: number;
}

class ResolveSalesMigrationReviewDto {
  @ApiProperty({ enum: SalesStage })
  @IsEnum(SalesStage)
  salesStage: SalesStage;

  @ApiProperty({ maxLength: 2000 })
  @Transform(({ value }) => (typeof value === "string" ? value.trim() : value))
  @IsString()
  @IsNotEmpty()
  @MaxLength(2000)
  note: string;
}

@ApiTags("Sales Leads")
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(SALES_DIRECTOR_ROLE, SALES_MANAGER_ROLE)
@Permissions(LEAD_PERMISSION.REVIEW_MIGRATION)
@Controller("sales/migration-reviews")
export class SalesMigrationReviewController {
  constructor(private readonly reviews: SalesMigrationReviewService) {}

  @Get()
  @ApiOperation({ summary: "List historical deals awaiting migration review or already resolved" })
  list(@Req() req: UserRequest, @Query() query: SalesMigrationReviewQueryDto) {
    return this.reviews.list(req.user, query);
  }

  @Get(":leadId")
  @ApiOperation({ summary: "Read the review and the stage supported by current evidence" })
  detail(@Req() req: UserRequest, @Param("leadId", ParseIntPipe) leadId: number) {
    return this.reviews.detail(req.user, leadId);
  }

  @Patch(":leadId/assignee")
  @Roles(SALES_DIRECTOR_ROLE)
  @ApiOperation({ summary: "Assign a migration reviewer while retaining the existing deal owner" })
  assign(@Req() req: UserRequest, @Param("leadId", ParseIntPipe) leadId: number, @Body() dto: AssignSalesMigrationReviewDto) {
    return this.reviews.assign(req.user.id, leadId, dto.reviewerId);
  }

  @Post(":leadId/resolve")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Resolve a review when the target stage matches the deal's recorded evidence" })
  resolve(@Req() req: UserRequest, @Param("leadId", ParseIntPipe) leadId: number, @Body() dto: ResolveSalesMigrationReviewDto) {
    return this.reviews.resolve(req.user, leadId, dto);
  }
}
