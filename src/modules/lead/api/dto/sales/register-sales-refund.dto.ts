import { ApiProperty } from "@nestjs/swagger";
import { Transform } from "class-transformer";
import { IsISO8601, IsString, IsUUID, Matches, MaxLength, MinLength } from "class-validator";

export const refundDecimal = /^\d{1,10}(?:\.\d{1,2})?$/;

export class RegisterSalesRefundDto {
  @ApiProperty({ format: "uuid", description: "ID of the original receipt or confirmed historical installment" })
  @IsUUID()
  paymentId: string;

  @ApiProperty({ type: "string", example: "125000.01" })
  @IsString()
  @Matches(refundDecimal)
  amount: string;

  @ApiProperty({ example: "KZT" })
  @Matches(/^[A-Z]{3}$/)
  currency: string;

  @ApiProperty({ format: "date-time" })
  @IsISO8601({ strict: true, strictSeparator: true })
  @Matches(/(?:Z|[+-]\d{2}:\d{2})$/)
  refundedAt: string;

  @ApiProperty({ maxLength: 255, description: "Unique bank or accounting operation ID" })
  @Transform(trimText)
  @IsString()
  @MinLength(1)
  @MaxLength(255)
  reference: string;

  @ApiProperty({ maxLength: 255, description: "Archive reference of supporting evidence" })
  @Transform(trimText)
  @IsString()
  @MinLength(1)
  @MaxLength(255)
  evidenceReference: string;

  @ApiProperty({ maxLength: 2000 })
  @Transform(trimText)
  @IsString()
  @MinLength(1)
  @MaxLength(2000)
  reason: string;
}

function trimText({ value }: { value: unknown }) {
  return typeof value === "string" ? value.trim() : value;
}
