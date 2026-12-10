import { Type } from "class-transformer";
import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { ArrayMaxSize, ArrayMinSize, IsArray, IsInt, IsISO8601, IsOptional, IsString, MaxLength, Min, ValidateIf, ValidateNested } from "class-validator";
import { ConsultationParticipantDto, ConsultationText } from "./consultation-brief.dto";

export class CreateLeadExpertCallDto {
  @ApiProperty()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  expertUserId: number;

  @ApiProperty({ example: "2026-08-27T05:30:00.000Z" })
  @IsISO8601({ strict: true })
  startTime: string;

  @ApiProperty({ example: "2026-08-27T06:00:00.000Z" })
  @IsISO8601({ strict: true })
  endTime: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  comment?: string;

  @ApiProperty({ type: [ConsultationParticipantDto] })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(20)
  @ValidateNested({ each: true })
  @Type(() => ConsultationParticipantDto)
  plannedParticipants: ConsultationParticipantDto[];

  @ApiPropertyOptional({ description: "Specific unresolved question for a repeat consultation" })
  @ValidateIf((_, value) => value !== undefined)
  @ConsultationText(2000)
  repeatPurpose?: string;
}
