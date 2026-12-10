import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { Transform } from "class-transformer";
import { IsIn, IsInt, IsISO8601, IsNumber, IsOptional, IsString, IsUUID, Matches, Max, MaxLength, Min, MinLength } from "class-validator";
import type { LeadContractSigningMethod } from "generated/prisma/client";

const dateOffset = /(?:Z|[+-]\d{2}:\d{2})$/;

export class SalesContractSignatureDto {
  @ApiProperty({ format: "uuid" })
  @IsUUID()
  fileId: string;

  @ApiProperty({ minimum: 1 })
  @IsInt()
  @Min(1)
  revision: number;

  @ApiProperty({ enum: ["IN_OFFICE", "APPROVED_REMOTE"] })
  @IsIn(["IN_OFFICE", "APPROVED_REMOTE"])
  method: LeadContractSigningMethod;

  @ApiProperty({ maxLength: 255, description: "Reference to the signed paper or approved remote evidence in the company's archive" })
  @Transform(({ value }) => (typeof value === "string" ? value.trim() : value))
  @IsString()
  @MinLength(1)
  @MaxLength(255)
  evidenceReference: string;

  @ApiProperty({ format: "date-time" })
  @IsISO8601({ strict: true, strictSeparator: true })
  @Matches(dateOffset)
  signedAt: string;

  @ApiPropertyOptional({ description: "Explicitly confirm reuse of the exact matching existing student when completing both signatures" })
  @IsOptional()
  @IsInt()
  @Min(1)
  existingStudentId?: number;
}

export class RegisterSalesPaymentDto {
  @ApiProperty({ maxLength: 255, description: "Unique identity of the bank or accounting operation" })
  @Transform(({ value }) => (typeof value === "string" ? value.trim() : value))
  @IsString()
  @MinLength(1)
  @MaxLength(255)
  reference: string;

  @ApiProperty({ minimum: 0.01, maximum: 9999999999.99 })
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  @Max(9999999999.99)
  amount: number;

  @ApiProperty({ example: "KZT" })
  @Matches(/^[A-Z]{3}$/)
  currency: string;

  @ApiProperty({ format: "date-time" })
  @IsISO8601({ strict: true, strictSeparator: true })
  @Matches(dateOffset)
  paidAt: string;
}
