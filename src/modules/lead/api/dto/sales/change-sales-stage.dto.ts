import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { Transform } from "class-transformer";
import { IsEnum, IsIn, IsNotEmpty, IsOptional, IsString, MaxLength } from "class-validator";
import { SalesStage } from "generated/prisma/enums";
import { ConsultationDate } from "./consultation-brief.dto";

export class ChangeSalesStageDto {
  @ApiProperty({
    enum: SalesStage,
    description: "Target Kanban stage. Saved card fields are required, except for archiving.",
  })
  @IsEnum(SalesStage)
  salesStage: SalesStage;

  @ApiPropertyOptional({ enum: SalesStage, nullable: true, description: "Stage displayed when the move started. Use null for an unclassified deal." })
  @IsOptional()
  @IsEnum(SalesStage)
  expectedStage?: SalesStage | null;

  @ApiPropertyOptional({ type: String, description: "Required only when reopening a closed-lost or rejected deal into an active stage." })
  @IsOptional()
  @Transform(({ value }) => (typeof value === "string" ? value.trim() : value))
  @IsString()
  @IsNotEmpty()
  @MaxLength(2000)
  reason?: string;

  @ApiPropertyOptional({ format: "date-time", description: "Planned consultation date/time for manual stage placement; does not reserve an expert slot." })
  @IsOptional()
  @ConsultationDate()
  consultationDate?: string;

  @ApiPropertyOptional({ enum: ["NO_ANSWER"] })
  @IsOptional()
  @IsIn(["NO_ANSWER"])
  closeReasonCode?: "NO_ANSWER";
}
