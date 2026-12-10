import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { Transform, Type } from "class-transformer";
import { ArrayMaxSize, ArrayMinSize, IsArray, IsBoolean, IsInt, IsNotEmpty, IsString, Matches, Max, MaxLength, Min, ValidateIf, ValidateNested } from "class-validator";

export class CalendarRangeDto {
  @ApiProperty({ format: "date" })
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  from: string;

  @ApiProperty({ format: "date" })
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  to: string;
}

class ShiftDto {
  @ApiPropertyOptional()
  @ValidateIf((_, value) => value !== undefined)
  @IsInt()
  @Min(0)
  @Max(1439)
  startMinute?: number;

  @ApiPropertyOptional()
  @ValidateIf((_, value) => value !== undefined)
  @IsInt()
  @Min(1)
  @Max(1440)
  endMinute?: number;

  @ApiPropertyOptional({ nullable: true })
  @ValidateIf((_, value) => value !== undefined && value !== null)
  @IsInt()
  @Min(0)
  @Max(1439)
  breakStartMinute?: number | null;

  @ApiPropertyOptional({ nullable: true })
  @ValidateIf((_, value) => value !== undefined && value !== null)
  @IsInt()
  @Min(1)
  @Max(1440)
  breakEndMinute?: number | null;
}

class WeekShiftDto extends ShiftDto {
  @ApiProperty({ description: "ISO weekday, from Monday (1) to Sunday (7)" })
  @IsInt()
  @Min(1)
  @Max(7)
  dayOfWeek: number;
}

export class SetStaffWeekDto {
  @ApiProperty({ type: [WeekShiftDto], description: "Six approved working days. The omitted weekday is the regular day off." })
  @IsArray()
  @ArrayMinSize(6)
  @ArrayMaxSize(6)
  @ValidateNested({ each: true })
  @Type(() => WeekShiftDto)
  shifts: WeekShiftDto[];
}

export class SetWorkdayDto extends ShiftDto {
  @ApiPropertyOptional({ description: "Set false to withdraw this exception and inherit the applicable calendar." })
  @ValidateIf((_, value) => value !== undefined)
  @IsBoolean()
  active?: boolean;

  @ApiPropertyOptional({ description: "Required for an active exception. False closes the date." })
  @ValidateIf((dto, value) => dto.active !== false || value !== undefined)
  @IsBoolean()
  isWorking?: boolean;

  @ApiProperty()
  @Transform(({ value }) => (typeof value === "string" ? value.trim() : value))
  @IsString()
  @IsNotEmpty()
  @MaxLength(2000)
  reason: string;
}
