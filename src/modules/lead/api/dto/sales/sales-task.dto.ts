import { applyDecorators } from "@nestjs/common";
import { ApiProperty, ApiPropertyOptional, OmitType, PartialType } from "@nestjs/swagger";
import { Transform } from "class-transformer";
import { ArrayContains, ArrayUnique, IsArray, IsBoolean, IsIn, IsInt, IsUUID, IsISO8601, IsNotEmpty, IsOptional, IsString, Matches, MaxLength, ValidateIf } from "class-validator";
import { DEFAULT_TASK_REMINDER_OFFSETS, SALES_TASK_REMINDER_OFFSETS } from "../../../domain/lead.constants";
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
  @ApiProperty({ format: "uuid", description: "Reuse for delivery retries; use a new UUID when intentionally repeating a task." })
  @IsUUID("4")
  requestId: string;

  @ApiPropertyOptional({
    type: "array",
    items: { type: "integer", enum: [...SALES_TASK_REMINDER_OFFSETS] },
    uniqueItems: true,
    minItems: 1,
    maxItems: 6,
    default: DEFAULT_TASK_REMINDER_OFFSETS,
    description: "Minutes before dueAt: 0,15,30,60,120,1440. Zero is mandatory; duplicates and null are rejected. Returned in ascending order.",
  })
  @ValidateIf((_, value) => value !== undefined)
  @IsArray()
  @ArrayUnique()
  @ArrayContains([0])
  @IsInt({ each: true })
  @IsIn(SALES_TASK_REMINDER_OFFSETS, { each: true })
  reminderOffsets?: number[];

  @ApiProperty({ maxLength: 200 })
  @Transform(({ value }) => (typeof value === "string" ? value.trim() : value))
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  title: string;

  @ApiProperty({ type: String, format: "date-time" })
  @IsDateTimeWithOffset()
  dueAt: string;

  @ApiPropertyOptional({ enum: ["CONTACT", "INTERNAL"] })
  @ValidateIf((_, value) => value !== undefined)
  @IsIn(["CONTACT", "INTERNAL"])
  purpose?: "CONTACT" | "INTERNAL";
}

export class UpdateSalesTaskDto extends PartialType(OmitType(CreateSalesTaskDto, ["purpose", "requestId"] as const), { skipNullProperties: false }) {
  @ApiPropertyOptional({ type: Boolean, description: "True marks the task complete. False reopens it." })
  @ValidateIf((_, value) => value !== undefined)
  @IsBoolean()
  completed?: boolean;
}
