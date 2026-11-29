import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { Transform } from "class-transformer";
import { IsEnum, IsNotEmpty, IsOptional, IsString, MaxLength } from "class-validator";
import { SalesStage } from "generated/prisma/enums";

export class ChangeSalesStageDto {
  @ApiProperty({ enum: SalesStage })
  @IsEnum(SalesStage)
  salesStage: SalesStage;

  @ApiPropertyOptional({ enum: SalesStage, nullable: true, description: "Stage displayed when the move started. Use null for an unclassified deal." })
  @IsOptional()
  @IsEnum(SalesStage)
  expectedStage?: SalesStage | null;

  @ApiPropertyOptional({ type: String, description: "Required for closing or moving back to an earlier stage." })
  @IsOptional()
  @Transform(({ value }) => (typeof value === "string" ? value.trim() : value))
  @IsString()
  @IsNotEmpty()
  @MaxLength(2000)
  reason?: string;
}
