import { applyDecorators } from "@nestjs/common";
import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { Transform, Type } from "class-transformer";
import { IsDefined, IsInt, IsISO8601, IsNotEmpty, IsNumber, IsObject, IsString, IsUUID, Matches, Max, MaxLength, Min, ValidateIf, ValidateNested } from "class-validator";

export function ConsultationText(maxLength: number) {
  return applyDecorators(
    Transform(({ value }) => (typeof value === "string" ? value.trim() : value)),
    IsString(),
    IsNotEmpty(),
    MaxLength(maxLength),
  );
}

export function ConsultationDate() {
  return applyDecorators(IsISO8601({ strict: true, strictSeparator: true }), Matches(/(?:Z|[+-]\d{2}:\d{2})$/));
}

export class ConsultationParticipantDto {
  @ApiProperty({ maxLength: 160 })
  @ConsultationText(160)
  name: string;

  @ApiProperty({ maxLength: 80 })
  @ConsultationText(80)
  role: string;
}

export class ConsultationOfferDto {
  @ApiPropertyOptional()
  @ValidateIf((_, value) => value !== undefined)
  @ConsultationText(200)
  packageName?: string;

  @ApiPropertyOptional()
  @ValidateIf((_, value) => value !== undefined)
  @ConsultationText(2000)
  scope?: string;

  @ApiPropertyOptional()
  @ValidateIf((_, value) => value !== undefined)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  price?: number;

  @ApiPropertyOptional()
  @ValidateIf((_, value) => value !== undefined)
  @Matches(/^[A-Z]{3}$/)
  currency?: string;

  @ApiPropertyOptional()
  @ValidateIf((_, value) => value !== undefined)
  @ConsultationText(2000)
  terms?: string;

  @ApiPropertyOptional()
  @ValidateIf((_, value) => value !== undefined)
  @ConsultationText(160)
  calculationOwner?: string;

  @ApiPropertyOptional({ format: "date-time" })
  @ValidateIf((_, value) => value !== undefined)
  @ConsultationDate()
  calculationDueAt?: string;
}

export class SaveConsultationBriefDto {
  @ApiProperty({ format: "uuid" })
  @IsUUID("4")
  requestId: string;

  @ApiProperty({ minimum: 0, description: "Current saved revision, or zero before the first submission" })
  @IsInt()
  @Min(0)
  @Max(2_147_483_646)
  expectedRevision: number;

  @ApiProperty()
  @ConsultationText(500)
  decisionParticipants: string;

  @ApiProperty()
  @ConsultationText(2000)
  admissionGoal: string;

  @ApiProperty()
  @IsInt()
  @Min(1900)
  @Max(9999)
  admissionYear: number;

  @ApiProperty()
  @ConsultationText(4000)
  academicProfile: string;

  @ApiProperty()
  @ConsultationText(4000)
  conclusion: string;

  @ApiProperty({ description: "Recommended admission options" })
  @ConsultationText(4000)
  recommendations: string;

  @ApiProperty()
  @ConsultationText(4000)
  constraintsAndChecks: string;

  @ApiProperty({ description: "What interested the family" })
  @ConsultationText(4000)
  familyReaction: string;

  @ApiProperty()
  @ConsultationText(4000)
  familyConcerns: string;

  @ApiProperty()
  @ConsultationText(2000)
  purchaseReadiness: string;

  @ApiProperty()
  @ConsultationText(2000)
  nextStep: string;

  @ApiProperty({ format: "date-time" })
  @ConsultationDate()
  nextStepAt: string;

  @ApiProperty()
  @ConsultationText(160)
  nextStepOwner: string;

  @ApiProperty()
  @ConsultationText(4000)
  promisedMaterials: string;

  @ApiProperty({ description: "Quoted OXUS package and terms, or the responsible person and deadline for the calculation" })
  @IsDefined()
  @IsObject()
  @ValidateNested()
  @Type(() => ConsultationOfferDto)
  offer: ConsultationOfferDto;
}
