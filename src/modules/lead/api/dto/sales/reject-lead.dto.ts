import { Transform } from "class-transformer";
import { ApiPropertyOptional } from "@nestjs/swagger";
import { IsIn, IsNotEmpty, IsOptional, IsString, MaxLength } from "class-validator";

export class RejectLeadDto {
  @ApiPropertyOptional({ example: "Клиент больше не заинтересован" })
  @IsOptional()
  @Transform(({ value }) => (typeof value === "string" ? value.trim() : value))
  @IsString()
  @IsNotEmpty()
  @MaxLength(2000)
  reason?: string;

  @ApiPropertyOptional({ enum: ["NO_ANSWER"] })
  @IsOptional()
  @IsIn(["NO_ANSWER"])
  closeReasonCode?: "NO_ANSWER";
}
