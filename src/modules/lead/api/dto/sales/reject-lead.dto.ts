import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { IsIn, IsNotEmpty, IsOptional, IsString, MaxLength } from "class-validator";

export class RejectLeadDto {
  @ApiProperty({ example: "Клиент больше не заинтересован" })
  @IsString()
  @IsNotEmpty()
  @MaxLength(2000)
  reason: string;

  @ApiPropertyOptional({ enum: ["NO_ANSWER"] })
  @IsOptional()
  @IsIn(["NO_ANSWER"])
  closeReasonCode?: "NO_ANSWER";
}
