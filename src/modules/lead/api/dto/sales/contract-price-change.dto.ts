import { ApiProperty } from "@nestjs/swagger";
import { Transform } from "class-transformer";
import { IsISO4217CurrencyCode, IsString, IsUUID, Matches, MaxLength, MinLength } from "class-validator";

export const contractPriceDecimal = /^\d{1,10}(?:\.\d{1,2})?$/;
const trim = ({ value }: { value: unknown }) => (typeof value === "string" ? value.trim() : value);

export class RequestContractPriceChangeDto {
  @ApiProperty({ format: "uuid" })
  @IsUUID()
  requestId: string;

  @ApiProperty({ example: "1250000.50", type: "string" })
  @IsString()
  @Matches(contractPriceDecimal)
  newPrice: string;

  @ApiProperty({ example: "KZT" })
  @IsISO4217CurrencyCode()
  currency: string;

  @ApiProperty({ maxLength: 2000 })
  @Transform(trim)
  @IsString()
  @MinLength(1)
  @MaxLength(2000)
  reason: string;
}

export class AcceptContractPriceChangeDto {
  @ApiProperty({ maxLength: 2000, description: "Record how the family agreed to the revised amount" })
  @Transform(trim)
  @IsString()
  @MinLength(1)
  @MaxLength(2000)
  familyAgreement: string;
}
