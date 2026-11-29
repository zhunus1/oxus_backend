import { applyDecorators } from "@nestjs/common";
import { ApiProperty, ApiPropertyOptional, PartialType } from "@nestjs/swagger";
import { Transform } from "class-transformer";
import { IsBoolean, IsISO8601, IsNotEmpty, IsOptional, IsString, Matches, MaxLength, ValidateIf } from "class-validator";
import { PageQueryDto } from "src/common/dto/page-query.dto";

function IsDateTimeWithOffset() {
  return applyDecorators(IsISO8601({ strict: true, strictSeparator: true }), Matches(/(?:Z|[+-]\d{2}:\d{2})$/, { message: "$property must include a timezone offset or Z" }));
}

export class SalesTasksQueryDto extends PageQueryDto {
  @ApiPropertyOptional({ type: String, format: "date-time", description: "Inclusive deadline lower bound" })
  @IsOptional()
  @IsDateTimeWithOffset()
  dueFrom?: string;

  @ApiPropertyOptional({ type: String, format: "date-time", description: "Exclusive deadline upper bound" })
  @IsOptional()
  @IsDateTimeWithOffset()
  dueTo?: string;

  @ApiPropertyOptional({ type: Boolean, description: "When omitted, includes both pending and completed tasks" })
  @IsOptional()
  @Transform(({ value }) => (value === "true" ? true : value === "false" ? false : value))
  @IsBoolean()
  completed?: boolean;
}

export class CreateSalesTaskDto {
  @ApiProperty({ maxLength: 200 })
  @Transform(({ value }) => (typeof value === "string" ? value.trim() : value))
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  title: string;

  @ApiProperty({ type: String, format: "date-time" })
  @IsDateTimeWithOffset()
  dueAt: string;
}

export class UpdateSalesTaskDto extends PartialType(CreateSalesTaskDto, { skipNullProperties: false }) {
  @ApiPropertyOptional({ type: Boolean, description: "True marks the task complete. False reopens it." })
  @ValidateIf((_, value) => value !== undefined)
  @IsBoolean()
  completed?: boolean;
}
