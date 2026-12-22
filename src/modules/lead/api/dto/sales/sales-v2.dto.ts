import { IntersectionType, OmitType, ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { Type, Transform } from "class-transformer";
import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsEnum,
  IsIn,
  IsInt,
  IsISO8601,
  IsNotEmpty,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateNested,
  ValidateIf,
  MinLength,
} from "class-validator";
import { LeadMeetingFormat, SalesStage } from "generated/prisma/enums";
import { UpdateSalesLeadDto } from "./update-sales-lead.dto";
import { CreateManualLeadDto } from "./create-manual-lead.dto";
import { FrontendLeadMetricsDto } from "../frontend-lead-metrics.dto";
import { CreateLeadExpertCallDto } from "./create-lead-expert-call.dto";
import { ConsultationDate, ConsultationParticipantDto } from "./consultation-brief.dto";

/** Identifies one calculator answer, including free text when the option allows it. */
export class CalculatorAnswerDto {
  @ApiProperty()
  @IsString()
  @MaxLength(120)
  questionId: string;

  @ApiProperty()
  @IsString()
  @MaxLength(120)
  optionId: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(4000)
  freeText?: string;
}

/** Validates a partial calculator questionnaire for a supported role and language. */
export class CalculatorAnswersDto {
  @ApiProperty({ enum: ["parent", "student"] })
  @IsIn(["parent", "student"])
  role: "parent" | "student";

  @ApiProperty({ enum: ["ru", "kk"] })
  @IsIn(["ru", "kk"])
  locale: "ru" | "kk";

  @ApiPropertyOptional({ default: "2026-08-22" })
  @IsOptional()
  @IsString()
  @MaxLength(64)
  quizVersion?: string;

  @ApiProperty({ type: [CalculatorAnswerDto] })
  @IsArray()
  @ArrayMaxSize(20)
  @ValidateNested({ each: true })
  @Type(() => CalculatorAnswerDto)
  answers: CalculatorAnswerDto[];
}

/** Accepts all three frontend metrics together; omission retains the legacy server calculation. */
export class SaveCalculatorAnswersDto extends IntersectionType(CalculatorAnswersDto, FrontendLeadMetricsDto) {}

export class ReserveSalesLeadNumberDto {
  @ApiProperty({ format: "uuid" })
  @IsUUID("4")
  requestId: string;
}

class InitialSalesActionDto {
  @ApiProperty()
  @Transform(({ value }) => (typeof value === "string" ? value.trim() : value))
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  title: string;

  @ApiProperty()
  @IsISO8601({ strict: true, strictSeparator: true })
  @Matches(/(?:Z|[+-]\d{2}:\d{2})$/)
  dueAt: string;
}

/** Accepts a quick deal with one contact or a manual deal with calculator answers. */
export class CreateManualLeadV2Dto extends IntersectionType(
  OmitType(CreateManualLeadDto, ["name", "phone", "email", "role", "locale", "answers", "score", "percent", "universities"] as const),
  OmitType(UpdateSalesLeadDto, ["displayName", "inquiryRequest"] as const),
  FrontendLeadMetricsDto,
) {
  @ApiPropertyOptional()
  @IsOptional()
  @Transform(({ value }) => (typeof value === "string" ? value.trim() : value))
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  name?: string;

  @ApiPropertyOptional({ enum: ["ru", "kk"] })
  @IsOptional()
  @IsIn(["ru", "kk"])
  locale?: "ru" | "kk";

  @ApiPropertyOptional({
    enum: Object.values(SalesStage).filter(stage => stage !== SalesStage.CONSULTATION_SCHEDULED),
    default: SalesStage.UNPROCESSED,
    description: "Create the deal before using the expert booking flow for CONSULTATION_SCHEDULED.",
  })
  @IsOptional()
  @IsEnum(SalesStage)
  salesStage?: SalesStage;

  @ApiPropertyOptional({ type: Number, nullable: true, description: "Number reserved for this authenticated manager before opening the manual form" })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(2_147_483_647)
  reservedLeadId?: number | null;

  @ApiPropertyOptional({ format: "date-time" })
  @IsOptional()
  @ConsultationDate()
  consultationDate?: string;

  @ApiPropertyOptional({ description: "ID of an existing student account" })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(2_147_483_647)
  studentId?: number;

  @ApiPropertyOptional({ example: "ADMISSION" })
  @IsOptional()
  @Transform(({ value }) => (typeof value === "string" ? value.trim().toUpperCase() : value))
  @IsString()
  @Matches(/^[A-Z0-9][A-Z0-9_-]{0,63}$/)
  serviceCode?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @Transform(({ value }) => (typeof value === "string" ? value.trim() : value))
  @IsString()
  @IsNotEmpty()
  @MaxLength(2000)
  request?: string;

  @ApiPropertyOptional({ type: InitialSalesActionDto })
  @IsOptional()
  @IsObject()
  @ValidateNested()
  @Type(() => InitialSalesActionDto)
  nextAction?: InitialSalesActionDto;

  @ApiPropertyOptional({ type: [CalculatorAnswerDto], description: "May be omitted or empty for a draft questionnaire" })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @ValidateNested({ each: true })
  @Type(() => CalculatorAnswerDto)
  answers?: CalculatorAnswerDto[];
}

/** Adds online or office consultation details to the existing call request contract. */
export class PreviewLeadMeetingDto extends CreateLeadExpertCallDto {
  @ApiProperty({ enum: LeadMeetingFormat })
  @IsEnum(LeadMeetingFormat)
  format: LeadMeetingFormat;

  @ApiPropertyOptional({ enum: ["almaty", "shymkent"] })
  @IsOptional()
  @IsIn(["almaty", "shymkent"])
  officeCode?: string;

  @ApiPropertyOptional({ description: "Previous consultation explicitly recorded as rescheduled" })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(2_147_483_647)
  replacesCallId?: number;
}

/** References the preview whose booking will be revalidated and saved. */
export class SaveLeadMeetingDto {
  @ApiProperty()
  @IsUUID()
  invitationId: string;
}

/** Validates optional Expert questionnaire fields for incremental saving. */
export class ExpertQuestionnaireDto {
  @ApiPropertyOptional({ enum: ["STATE", "PRIVATE", "INTERNATIONAL"] })
  @IsOptional()
  @IsIn(["STATE", "PRIVATE", "INTERNATIONAL"])
  schoolType?: string;
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(300)
  schoolName?: string;
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(100)
  grade?: string;
  @ApiPropertyOptional({ example: "2008-04-17" })
  @IsOptional()
  @IsISO8601({ strict: true })
  birthDate?: string;
  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(1)
  citizenshipCountryId?: number;
  @ApiPropertyOptional({ enum: ["YES", "NO", "IN_PROGRESS"] })
  @IsOptional()
  @IsIn(["YES", "NO", "IN_PROGRESS"])
  passport?: string;
  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @IsArray()
  @ArrayUnique()
  @ArrayMaxSize(30)
  @IsString({ each: true })
  @MaxLength(100, { each: true })
  favoriteSubjects?: string[];
  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @IsArray()
  @ArrayUnique()
  @ArrayMaxSize(30)
  @IsString({ each: true })
  @MaxLength(100, { each: true })
  dislikedSubjects?: string[];
  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @IsArray()
  @ArrayUnique()
  @ArrayMaxSize(30)
  @IsString({ each: true })
  @MaxLength(100, { each: true })
  languages?: string[];
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(300)
  otherLanguage?: string;
  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  foundationYear?: boolean;
  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  nonEnglishStudy?: boolean;
  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @IsArray()
  @ArrayUnique()
  @ArrayMaxSize(30)
  @IsString({ each: true })
  @MaxLength(100, { each: true })
  studyLanguages?: string[];
  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  specialConditions?: boolean;
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  specialConditionsComment?: string;
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(4000)
  additionalInformation?: string;
}

/** Records a consultation outcome that returns the lead to Sales follow-up. */
export class ExpertFollowUpDto {
  @ApiPropertyOptional({ description: "Consultation being recorded. Include it to make retries safe even after a new booking." })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(2_147_483_647)
  callId?: number;

  @ApiProperty({ enum: ["FOLLOW_UP", "NO_SHOW", "RESCHEDULED"] })
  @IsIn(["FOLLOW_UP", "NO_SHOW", "RESCHEDULED"])
  reason: "FOLLOW_UP" | "NO_SHOW" | "RESCHEDULED";
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  comment?: string;

  @ApiPropertyOptional({ type: String, format: "date-time", description: "Agreed time of the manager's next action after a held or rescheduled consultation" })
  @IsOptional()
  @IsISO8601({ strict: true, strictSeparator: true })
  @Matches(/(?:Z|[+-]\d{2}:\d{2})$/)
  nextActionAt?: string;

  @ApiPropertyOptional({ type: [ConsultationParticipantDto], description: "Actual attendees. Required when confirming a consultation booked with planned participants." })
  @ValidateIf((_, value) => value !== undefined)
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(20)
  @ValidateNested({ each: true })
  @Type(() => ConsultationParticipantDto)
  actualParticipants?: ConsultationParticipantDto[];

  @ApiPropertyOptional({ format: "date-time", description: "Actual end time. Required for a held consultation booked with planned participants." })
  @ValidateIf((_, value) => value !== undefined)
  @ConsultationDate()
  heldAt?: string;
}

/** Validates the activation token and the student-selected password. */
export class AcceptStudentInvitationDto {
  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  @MaxLength(2000)
  token: string;
  @ApiProperty()
  @IsString()
  @MinLength(8)
  @MaxLength(72)
  password: string;
}
