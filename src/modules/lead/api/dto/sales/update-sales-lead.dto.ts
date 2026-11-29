import { ApiPropertyOptional } from "@nestjs/swagger";
import { Transform } from "class-transformer";
import { ArrayMaxSize, ArrayUnique, IsArray, IsBoolean, IsEnum, IsIn, IsInt, IsNotEmpty, IsOptional, IsString, Max, MaxLength, Min, ValidateIf } from "class-validator";
import { LeadContactChannel, LeadInquiryType, SalesQualification } from "generated/prisma/enums";
import { SALES_OFFICE_CODES } from "../../../domain/lead.constants";

const trim = ({ value }: { value: unknown }) => (typeof value === "string" ? value.trim() : value);

export class UpdateSalesLeadDto {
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

  @ApiPropertyOptional({ type: [Number], nullable: true, description: "Country IDs. Null restores the questionnaire preference. An empty array clears the selection." })
  @IsOptional()
  @IsArray()
  @ArrayUnique()
  @ArrayMaxSize(30)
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

  @ApiPropertyOptional({ enum: SalesQualification, nullable: true })
  @IsOptional()
  @IsEnum(SalesQualification)
  qualification?: SalesQualification | null;
}
