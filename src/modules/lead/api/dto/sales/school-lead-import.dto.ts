import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { Transform, Type } from "class-transformer";
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsEmail,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsObject,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateIf,
  ValidateNested,
  IsUUID,
} from "class-validator";
import { PageQueryDto } from "src/common/dto/page-query.dto";

export const SCHOOL_IMPORT_MAX_ROWS = 100;
const trim = ({ value }: { value: unknown }) => (typeof value === "string" ? value.trim() : value);

export class SchoolLeadImportRowDto {
  @ApiProperty({ example: "000423", description: "Stable identifier of this row in the school source" })
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  externalRowId: string;

  @ApiPropertyOptional({ description: "Stable student identifier within the school's records" })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  externalStudentId?: string;

  @ApiPropertyOptional({ description: "Known OXUS student account ID" })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(2_147_483_647)
  studentId?: number;

  @ApiProperty()
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  studentName: string;

  @ApiPropertyOptional()
  @IsOptional()
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  contactName?: string;

  @ApiPropertyOptional({ enum: ["parent", "student"] })
  @IsOptional()
  @IsIn(["parent", "student"])
  contactRole?: "parent" | "student";

  @ApiPropertyOptional()
  @IsOptional()
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(50)
  phone?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @Transform(trim)
  @IsEmail()
  @MaxLength(320)
  email?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  city?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  grade?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(1900)
  @Max(9999)
  admissionYear?: number;

  @ApiPropertyOptional({ example: "ADMISSION" })
  @IsOptional()
  @Transform(({ value }) => (typeof value === "string" ? value.trim().toUpperCase() : value))
  @IsString()
  @Matches(/^[A-Z0-9][A-Z0-9_-]{0,63}$/)
  serviceCode?: string;
}

export class SchoolLeadImportDto {
  @ApiProperty({ example: "lyceum-15-almaty", description: "Stable school code, including any needed branch or city identifier" })
  @Transform(({ value }) => (typeof value === "string" ? value.trim().toLowerCase() : value))
  @IsString()
  @Matches(/^[a-z0-9][a-z0-9_-]{0,99}$/)
  schoolCode: string;

  @ApiProperty()
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(300)
  schoolName: string;

  @ApiProperty({ description: "Identifier of this batch within the school. An identical retry returns the same batch." })
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  externalBatchId: string;

  @ApiProperty({ type: [SchoolLeadImportRowDto], minItems: 1, maxItems: SCHOOL_IMPORT_MAX_ROWS })
  @IsArray()
  @IsObject({ each: true })
  @ArrayMinSize(1)
  @ArrayMaxSize(SCHOOL_IMPORT_MAX_ROWS)
  @ValidateNested({ each: true })
  @Type(() => SchoolLeadImportRowDto)
  rows: SchoolLeadImportRowDto[];
}

export class SchoolLeadReviewQueryDto extends PageQueryDto {
  @ApiPropertyOptional({ format: "uuid" })
  @IsOptional()
  @IsUUID()
  batchId?: string;
}

const reviewActions = ["LINK_EXISTING", "CREATE_SEPARATE"] as const;

export class ResolveSchoolLeadReviewDto {
  @ApiProperty({ enum: reviewActions })
  @IsIn(reviewActions)
  action: (typeof reviewActions)[number];

  @ApiPropertyOptional({ description: "Required for LINK_EXISTING only" })
  @ValidateIf((dto: ResolveSchoolLeadReviewDto, value) => dto.action === "LINK_EXISTING" || value !== undefined)
  @IsInt()
  @Min(1)
  @Max(2_147_483_647)
  leadId?: number;

  @ApiPropertyOptional({ description: "Confirmed OXUS student ID when the imported account identifier needs correction" })
  @ValidateIf((_, value) => value !== undefined)
  @IsInt()
  @Min(1)
  @Max(2_147_483_647)
  studentId?: number;

  @ApiPropertyOptional({ description: "Verified admission year if absent in the source row" })
  @ValidateIf((_, value) => value !== undefined)
  @IsInt()
  @Min(1900)
  @Max(9999)
  admissionYear?: number;

  @ApiPropertyOptional({ description: "Verified service code if absent in the source row" })
  @ValidateIf((_, value) => value !== undefined)
  @Transform(({ value }) => (typeof value === "string" ? value.trim().toUpperCase() : value))
  @IsString()
  @Matches(/^[A-Z0-9][A-Z0-9_-]{0,63}$/)
  serviceCode?: string;

  @ApiProperty({ maxLength: 2000 })
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(2000)
  note: string;
}
