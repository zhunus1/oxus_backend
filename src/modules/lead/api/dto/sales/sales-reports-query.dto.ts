import { ApiPropertyOptional } from "@nestjs/swagger";
import { Type } from "class-transformer";
import { IsIn, IsInt, IsOptional, IsString, Max, MaxLength, Min } from "class-validator";
import { PageQueryDto } from "src/common/dto/page-query.dto";

export class SalesReportsQueryDto extends PageQueryDto {
  @ApiPropertyOptional({ description: "Inclusive ISO timestamp or Almaty calendar date" })
  @IsOptional()
  @IsString()
  @MaxLength(40)
  from?: string;

  @ApiPropertyOptional({ description: "Exclusive ISO timestamp or Almaty calendar date" })
  @IsOptional()
  @IsString()
  @MaxLength(40)
  to?: string;

  @ApiPropertyOptional({ description: "Comma-separated grouping dimensions. See the reporting dimensions endpoint." })
  @IsOptional()
  @IsString()
  @MaxLength(160)
  groupBy?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(2_147_483_647)
  managerId?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(2_147_483_647)
  sourceId?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(2_147_483_647)
  expertId?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(2_147_483_647)
  studentId?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(80)
  branch?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(200)
  school?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(100)
  batchId?: string;

  @ApiPropertyOptional({ enum: ["INBOUND", "SCHOOL_BASE"] })
  @IsOptional()
  @IsIn(["INBOUND", "SCHOOL_BASE"])
  inquiryType?: string;

  @ApiPropertyOptional({ enum: ["ONLINE", "OFFLINE"] })
  @IsOptional()
  @IsIn(["ONLINE", "OFFLINE"])
  format?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(100)
  service?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(200)
  package?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(3)
  currency?: string;

  @ApiPropertyOptional({ description: "Recorded commercial stage" })
  @IsOptional()
  @IsString()
  @MaxLength(40)
  stage?: string;

  @ApiPropertyOptional({ description: "Recorded closure or consultation outcome" })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  reason?: string;
}
