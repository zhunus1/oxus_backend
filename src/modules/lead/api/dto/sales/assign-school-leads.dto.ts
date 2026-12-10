import { ApiProperty } from "@nestjs/swagger";
import { Transform, Type } from "class-transformer";
import { ArrayMaxSize, ArrayMinSize, ArrayUnique, IsArray, IsISO8601, IsInt, IsNotEmpty, IsObject, IsString, Matches, Max, MaxLength, Min, ValidateNested } from "class-validator";
import { SCHOOL_IMPORT_MAX_ROWS } from "./school-lead-import.dto";

class SchoolLeadFirstActionDto {
  @ApiProperty()
  @Transform(({ value }) => (typeof value === "string" ? value.trim() : value))
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  externalRowId: string;

  @ApiProperty({ type: "string", format: "date-time", description: "Agreed first-action time with an explicit timezone, within the manager's working hours" })
  @IsISO8601({ strict: true, strictSeparator: true })
  @Matches(/T.*(?:Z|[+-]\d{2}:\d{2})$/)
  firstContactAt: string;
}

export class AssignSchoolLeadsDto {
  @ApiProperty({ type: "integer", minimum: 1 })
  @IsInt()
  @Min(1)
  @Max(2_147_483_647)
  managerId: number;

  @ApiProperty({ type: [SchoolLeadFirstActionDto], minItems: 1, maxItems: SCHOOL_IMPORT_MAX_ROWS })
  @IsArray()
  @IsObject({ each: true })
  @ArrayMinSize(1)
  @ArrayMaxSize(SCHOOL_IMPORT_MAX_ROWS)
  @ArrayUnique((row: SchoolLeadFirstActionDto | null) => row?.externalRowId)
  @ValidateNested({ each: true })
  @Type(() => SchoolLeadFirstActionDto)
  rows: SchoolLeadFirstActionDto[];
}
