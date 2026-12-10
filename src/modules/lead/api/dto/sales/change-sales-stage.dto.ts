import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { Transform } from "class-transformer";
import { IsEnum, IsIn, IsNotEmpty, IsOptional, IsString, MaxLength } from "class-validator";
import { SalesStage } from "generated/prisma/enums";

export class ChangeSalesStageDto {
  @ApiProperty({
    enum: SalesStage,
    description:
      "IN_PROGRESS requires recorded dialogue (contact attempt or successful Kcell call), qualification and a next action. Payment/consultation stages use their existing factual workflows.",
  })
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

  @ApiPropertyOptional({ enum: ["NO_ANSWER"] })
  @IsOptional()
  @IsIn(["NO_ANSWER"])
  closeReasonCode?: "NO_ANSWER";
}
