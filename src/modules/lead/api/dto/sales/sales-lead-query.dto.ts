import { Transform, Type } from "class-transformer";
import { ApiPropertyOptional } from "@nestjs/swagger";
import { LeadContactChannel, LeadStatus, SalesStage } from "generated/prisma/enums";
import { IsEnum, IsIn, IsInt, IsNotEmpty, IsOptional, IsString, Max, MaxLength, Min } from "class-validator";
import { SALES_OFFICE_CODES } from "../../../domain/lead.constants";

export class SalesLeadFiltersDto {
  @ApiPropertyOptional({ enum: LeadStatus, description: "Omit to list all assigned leads and the unassigned NEW queue" })
  @IsOptional()
  @IsEnum(LeadStatus)
  status?: LeadStatus;

  @ApiPropertyOptional({ enum: SalesStage, description: "Commercial stage for a single Kanban column" })
  @IsOptional()
  @IsEnum(SalesStage)
  salesStage?: SalesStage;

  @ApiPropertyOptional({ example: "landing-calculator" })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  source?: string;

  @ApiPropertyOptional({ enum: LeadContactChannel, description: "Contact channel for assigned leads. Can be combined with the original source." })
  @IsOptional()
  @IsEnum(LeadContactChannel)
  contactChannel?: LeadContactChannel;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(200)
  search?: string;

  @ApiPropertyOptional({ example: "Шымкент", description: "Student's city, based on the deal's correction or questionnaire" })
  @IsOptional()
  @Transform(({ value }) => (typeof value === "string" ? value.trim() : value))
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  city?: string;

  @ApiPropertyOptional({ enum: SALES_OFFICE_CODES, description: "OXUS branch responsible for the deal" })
  @IsOptional()
  @IsIn(SALES_OFFICE_CODES)
  branchCode?: (typeof SALES_OFFICE_CODES)[number];
}

export class SalesLeadQueryDto extends SalesLeadFiltersDto {
  @ApiPropertyOptional({ default: 1 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(2_147_483_647)
  page = 1;

  @ApiPropertyOptional({ default: 10, maximum: 100 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit = 10;
}
