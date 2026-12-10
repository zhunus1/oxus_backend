import { ApiProperty, ApiPropertyOptional, OmitType } from "@nestjs/swagger";
import { Transform } from "class-transformer";
import { IsIn, IsInt, IsISO8601, IsNotEmpty, IsString, IsUUID, Matches, Max, MaxLength, Min, ValidateIf } from "class-validator";
import { CreateSalesTaskDto } from "./sales-task.dto";

const trim = ({ value }: { value: unknown }) => (typeof value === "string" ? value.trim() : value);

export class StartSalesPauseDto {
  @ApiProperty({ format: "uuid" })
  @IsUUID("4")
  requestId: string;

  @ApiProperty({ maxLength: 2000 })
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(2000)
  reason: string;

  @ApiProperty({ format: "date-time" })
  @IsISO8601({ strict: true, strictSeparator: true })
  @Matches(/(?:Z|[+-]\d{2}:\d{2})$/)
  returnAt: string;

  @ApiPropertyOptional({ description: "Active consultation being replaced by this pause" })
  @ValidateIf((_, value) => value !== undefined)
  @IsInt()
  @Min(1)
  @Max(2_147_483_647)
  cancelCallId?: number;
}

export class ResumeSalesPauseDto extends OmitType(CreateSalesTaskDto, ["reminderOffsets"] as const) {}

export const unheldConsultationOutcomes = ["NO_SHOW", "RESCHEDULED", "CANCELLED"] as const;
export type UnheldConsultationOutcome = (typeof unheldConsultationOutcomes)[number];

export class RecordUnheldConsultationDto {
  @ApiProperty({ enum: unheldConsultationOutcomes })
  @IsIn(unheldConsultationOutcomes)
  outcome: UnheldConsultationOutcome;

  @ApiProperty({ maxLength: 2000 })
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(2000)
  reason: string;

  @ApiPropertyOptional({ format: "date-time", description: "Agreed next action after cancellation or rescheduling. No-show uses the ten-minute deadline." })
  @ValidateIf((_, value) => value !== undefined)
  @IsISO8601({ strict: true, strictSeparator: true })
  @Matches(/(?:Z|[+-]\d{2}:\d{2})$/)
  nextActionAt?: string;
}
