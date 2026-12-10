import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { Transform } from "class-transformer";
import { IsInt, Min, Max, IsEnum, IsISO8601, IsNotEmpty, IsString, IsUUID, Matches, MaxLength, ValidateIf } from "class-validator";
import { LeadContactChannel, LeadContactDirection, LeadContactOutcome } from "generated/prisma/enums";

const trim = ({ value }: { value: unknown }) => (typeof value === "string" ? value.trim() : value);

export class RecordSalesContactDto {
  @ApiPropertyOptional({ type: "integer", description: "Explicit Kcell call on this deal being documented; suppresses a duplicate timeline attempt without deleting either fact." })
  @ValidateIf((_, value) => value !== undefined)
  @IsInt()
  @Min(1)
  @Max(2147483647)
  phoneCallId?: number;

  @ApiProperty({ format: "uuid", description: "Use the same ID when submitting the same attempt again." })
  @IsUUID("4")
  requestId: string;

  @ApiProperty({ format: "date-time" })
  @IsISO8601({ strict: true, strictSeparator: true })
  @Matches(/(?:Z|[+-]\d{2}:\d{2})$/)
  occurredAt: string;

  @ApiPropertyOptional({ enum: LeadContactChannel })
  @ValidateIf((_, value) => value !== undefined)
  @IsEnum(LeadContactChannel)
  channel?: LeadContactChannel;

  @ApiProperty({ enum: LeadContactOutcome })
  @IsEnum(LeadContactOutcome)
  outcome: LeadContactOutcome;

  @ApiPropertyOptional({ enum: LeadContactDirection, default: "OUTBOUND" })
  @ValidateIf((_, value) => value !== undefined)
  @IsEnum(LeadContactDirection)
  direction?: LeadContactDirection;

  @ApiPropertyOptional({ format: "date-time" })
  @ValidateIf((_, value) => value !== undefined)
  @IsISO8601({ strict: true, strictSeparator: true })
  @Matches(/(?:Z|[+-]\d{2}:\d{2})$/)
  nextActionAt?: string;

  @ApiPropertyOptional({ maxLength: 2000 })
  @ValidateIf((_, value) => value !== undefined)
  @Transform(trim)
  @IsString()
  @MaxLength(2000)
  note?: string;
}

export class RestrictSalesContactDto {
  @ApiProperty({ maxLength: 2000 })
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(2000)
  reason: string;
}
