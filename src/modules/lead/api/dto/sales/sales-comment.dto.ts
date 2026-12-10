import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { Transform } from "class-transformer";
import { IsBoolean, IsString, IsUUID, MaxLength, ValidateIf } from "class-validator";

export class CreateSalesCommentDto {
  @ApiProperty({ format: "uuid", description: "Reuse on retries of the same text/files; new UUID for a new comment." })
  @IsUUID("4")
  requestId: string;

  @ApiPropertyOptional({ maxLength: 4000 })
  @ValidateIf((_, value) => value !== undefined)
  @Transform(({ value }) => (typeof value === "string" ? value.trim() : value))
  @IsString()
  @MaxLength(4000)
  text?: string;
}

export class PinSalesActivityDto {
  @ApiProperty({ description: "Shared pinned state. Does not modify the published content." })
  @IsBoolean()
  pinned: boolean;
}
