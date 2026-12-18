import { ApiPropertyOptional } from "@nestjs/swagger";
import { Transform } from "class-transformer";
import { ArrayMaxSize, ArrayUnique, IsArray, IsBoolean, IsEmail, IsEnum, IsIn, IsInt, IsNotEmpty, IsOptional, IsString, Max, MaxLength, Min, ValidateIf } from "class-validator";
import { LeadContactChannel, LeadInquiryType, LeadStudyAbroadPlan, SalesQualification } from "generated/prisma/enums";
import { LEAD_SOURCE, SALES_DESIGN_LEAD_SOURCES, SALES_OFFICE_CODES } from "../../../domain/lead.constants";

const trim = ({ value }: { value: unknown }) => (typeof value === "string" ? value.trim() : value);

export class UpdateSalesLeadDto {
  @ApiPropertyOptional({ type: String, nullable: true, description: "Editable deal name. Omit on creation to use the automatic title. Send null on update to restore it." })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  dealName?: string | null;

  @ApiPropertyOptional({ type: String, nullable: true, description: "First name of the deal's primary contact" })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  firstName?: string | null;

  @ApiPropertyOptional({ type: String, nullable: true })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  lastName?: string | null;

  @ApiPropertyOptional({ type: String, nullable: true, description: "Primary contact phone, used for calls and Wazzup" })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(50)
  phone?: string | null;

  @ApiPropertyOptional({ type: String, nullable: true })
  @IsOptional()
  @Transform(({ value }) => (typeof value === "string" ? value.trim().toLowerCase() : value))
  @IsEmail()
  @MaxLength(320)
  email?: string | null;

  @ApiPropertyOptional({ enum: ["parent", "student"], nullable: true })
  @IsOptional()
  @IsIn(["parent", "student"])
  role?: "parent" | "student" | null;

  @ApiPropertyOptional({
    enum: LeadStudyAbroadPlan,
    nullable: true,
    description: "PREPARING — Да, уже готовлюсь; NEEDS_GUIDANCE — Хочу, но не знаю с чего начать; CONSIDERING — Пока рассматриваю варианты; NOT_PLANNING — Нет",
  })
  @IsOptional()
  @IsEnum(LeadStudyAbroadPlan)
  studyAbroadPlan?: LeadStudyAbroadPlan | null;

  @ApiPropertyOptional({
    type: String,
    enum: [...SALES_DESIGN_LEAD_SOURCES.map(source => source.code), LEAD_SOURCE.OFFICE_MANUAL, LEAD_SOURCE.WHATSAPP],
    nullable: true,
    description: "Active LeadSource code. Changes only the current source; original provenance is retained.",
  })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  @IsIn([...SALES_DESIGN_LEAD_SOURCES.map(source => source.code), LEAD_SOURCE.OFFICE_MANUAL, LEAD_SOURCE.WHATSAPP])
  source?: string | null;

  @ApiPropertyOptional({ type: String, nullable: true, description: "Первоначальный источник — free text entered by the manager" })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(2000)
  originalSourceText?: string | null;

  @ApiPropertyOptional({ type: String, nullable: true })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(2000)
  sourceDetails?: string | null;

  @ApiPropertyOptional({ type: String, nullable: true, description: "UTM text from the single form field" })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(4000)
  utmTags?: string | null;

  @ApiPropertyOptional({ type: String, nullable: true })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  displayName?: string | null;

  @ApiPropertyOptional({ type: String, nullable: true })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  studentName?: string | null;

  @ApiPropertyOptional({ type: String, nullable: true, description: "Student's city. Null restores the questionnaire value." })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  city?: string | null;

  @ApiPropertyOptional({ type: String, nullable: true, description: "School grade or course. Null restores the questionnaire value.", example: "10 класс" })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  grade?: string | null;

  @ApiPropertyOptional({ enum: SALES_OFFICE_CODES, nullable: true })
  @IsOptional()
  @IsIn(SALES_OFFICE_CODES)
  branchCode?: (typeof SALES_OFFICE_CODES)[number] | null;

  @ApiPropertyOptional({ enum: LeadInquiryType })
  @ValidateIf((_, value) => value !== undefined)
  @IsEnum(LeadInquiryType)
  inquiryType?: LeadInquiryType;

  @ApiPropertyOptional({ enum: LeadContactChannel, nullable: true, description: "Contact channel. Null clears it while keeping the original source." })
  @IsOptional()
  @IsEnum(LeadContactChannel)
  contactChannel?: LeadContactChannel | null;

  @ApiPropertyOptional({
    type: [Number],
    nullable: true,
    description:
      "At most one country ID. Null restores an unambiguous questionnaire choice; [] clears it. Historical multiple choices are preserved in the original questionnaire.",
  })
  @IsOptional()
  @IsArray()
  @ArrayUnique()
  @ArrayMaxSize(1)
  @IsInt({ each: true })
  @Min(1, { each: true })
  @Max(2_147_483_647, { each: true })
  targetCountryIds?: number[] | null;

  @ApiPropertyOptional({ type: String, nullable: true })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(300)
  schoolName?: string | null;

  @ApiPropertyOptional({ type: Number, nullable: true })
  @IsOptional()
  @IsInt()
  @Min(1900)
  @Max(9999)
  admissionYear?: number | null;

  @ApiPropertyOptional({ type: Boolean, nullable: true })
  @IsOptional()
  @IsBoolean()
  familyInterestConfirmed?: boolean | null;

  @ApiPropertyOptional({ type: String, nullable: true })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(2000)
  inquiryRequest?: string | null;

  @ApiPropertyOptional({ type: String, nullable: true, description: "People involved in the family's decision" })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(1000)
  decisionParticipants?: string | null;

  @ApiPropertyOptional({ enum: SalesQualification, nullable: true })
  @IsOptional()
  @IsEnum(SalesQualification)
  qualification?: SalesQualification | null;
}
