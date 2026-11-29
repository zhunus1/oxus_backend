import { ApiProperty } from "@nestjs/swagger";
import { Transform } from "class-transformer";
import { IsISO4217CurrencyCode, IsISO8601, IsNotEmpty, IsNumber, IsPositive, IsString, Matches, Max, MaxLength } from "class-validator";

const trim = ({ value }: { value: unknown }) => (typeof value === "string" ? value.trim() : value);

export class AcceptSalesOfferDto {
  @ApiProperty({ maxLength: 200 })
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  packageName: string;

  @ApiProperty({ description: "Agreed total price of the OXUS service", example: 1500000 })
  @IsNumber({ maxDecimalPlaces: 2 })
  @IsPositive()
  @Max(9_999_999_999.99)
  amount: number;

  @ApiProperty({ example: "KZT" })
  @IsISO4217CurrencyCode()
  currency: string;

  @ApiProperty({ maxLength: 200, description: "The agreed contract or expected payment action for the manager" })
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  nextStep: string;

  @ApiProperty({ type: String, format: "date-time" })
  @IsISO8601({ strict: true, strictSeparator: true })
  @Matches(/(?:Z|[+-]\d{2}:\d{2})$/)
  nextActionAt: string;
}
