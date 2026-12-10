import { ApiProperty, ApiPropertyOptional, OmitType } from "@nestjs/swagger";
import { ArrayMaxSize, ArrayMinSize, IsArray, IsEmail, IsInt, IsOptional, IsString, Matches, MaxLength, Min, MinLength, ValidateNested } from "class-validator";
import { Transform, Type } from "class-transformer";
import { MAX_NEW_CONTRACT_INSTALLMENTS } from "src/modules/contract/domain/manual-contract.constants";
import { CreateContractForStudentDto } from "src/modules/contract/api/dto/create-contract-for-student.dto";
export class ContractParentDto {
  @ApiProperty()
  @Transform(({ value }) => (typeof value === "string" ? value.trim() : value))
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  firstname: string;

  @ApiProperty()
  @Transform(({ value }) => (typeof value === "string" ? value.trim() : value))
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  lastname: string;

  @ApiPropertyOptional({ nullable: true })
  @Transform(({ value }) => (typeof value === "string" ? value.trim() || null : value))
  @IsOptional()
  @IsString()
  @MaxLength(100)
  middlename?: string | null;

  @ApiPropertyOptional()
  @Transform(({ value }) => (typeof value === "string" ? value.trim().toLowerCase() : value))
  @IsOptional()
  @IsEmail()
  @MaxLength(320)
  email?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(50)
  phone?: string;
}

export class SalesContractScheduleLineDto {
  @ApiProperty({ type: "string", format: "date", example: "2026-12-31" })
  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  dueDate: string;

  @ApiProperty({ type: "string", example: "750000.00" })
  @IsString()
  @Matches(/^\d{1,10}(?:\.\d{1,2})?$/)
  amount: string;
}

/** Validates a pre-account contract draft; all unprefixed identity fields belong to the student. */
export class PrepareLeadContractDto extends OmitType(CreateContractForStudentDto, ["studentId", "contractNumber"] as const) {
  @ApiPropertyOptional({ type: [SalesContractScheduleLineDto], description: "Dates and amounts agreed in the PDF in the contract currency" })
  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(MAX_NEW_CONTRACT_INSTALLMENTS)
  @ValidateNested({ each: true })
  @Type(() => SalesContractScheduleLineDto)
  paymentSchedule?: SalesContractScheduleLineDto[];

  @ApiPropertyOptional({ type: ContractParentDto, description: "Separate parent identity; required for parent leads" })
  @IsOptional()
  @ValidateNested()
  @Type(() => ContractParentDto)
  parent?: ContractParentDto;
  @ApiProperty({ description: "Student identity; for a parent lead these are the child's contacts" })
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  firstname: string;
  @ApiProperty()
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  lastname: string;
  @ApiPropertyOptional({ type: String, nullable: true, maxLength: 100, description: "Student patronymic; omitted, null or blank means no patronymic" })
  @Transform(({ value }) => (typeof value === "string" ? value.trim() || null : value))
  @IsOptional()
  @IsString()
  @MaxLength(100)
  middlename?: string | null;
  @ApiProperty()
  @Transform(({ value }) => (typeof value === "string" ? value.trim().toLowerCase() : value))
  @IsEmail()
  @MaxLength(320)
  email: string;
  @ApiProperty()
  @IsString()
  @MaxLength(50)
  phone: string;
  @ApiPropertyOptional({ description: "Explicit confirmation to reuse an existing student account matching both contacts" })
  @IsOptional()
  @IsInt()
  @Min(1)
  existingStudentId?: number;
}
