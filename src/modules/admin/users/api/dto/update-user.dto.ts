import { ApiPropertyOptional, PartialType } from "@nestjs/swagger";
import { IsOptional, IsUrl, MaxLength } from "class-validator";
import { CreateUserDto } from "./create-user.dto";

export class UpdateUserDto extends PartialType(CreateUserDto) {
  @ApiPropertyOptional({ type: String, format: "uri", maxLength: 2048, nullable: true, description: "Public avatar URL. Null removes the avatar." })
  @IsOptional()
  @MaxLength(2048)
  @IsUrl({ protocols: ["https", "http"], require_protocol: true, disallow_auth: true })
  avatarUrl?: string | null;
}
