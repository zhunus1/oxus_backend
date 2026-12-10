import { Body, Controller, Get, HttpCode, HttpStatus, Param, ParseIntPipe, ParseUUIDPipe, Post, Req, Res, UploadedFile, UseGuards, UseInterceptors } from "@nestjs/common";
import { FileInterceptor } from "@nestjs/platform-express";
import { ApiBearerAuth, ApiBody, ApiConsumes, ApiOperation, ApiProperty, ApiPropertyOptional, ApiTags } from "@nestjs/swagger";
import { Transform } from "class-transformer";
import { IsDateString, IsIn, IsOptional, IsString, MaxLength } from "class-validator";
import type { Response } from "express";
import { MulterExceptionInterceptor } from "src/common/interceptors/multer-exception.interceptor";
import { scanRequest } from "src/common/openapi/flow-responses";
import type { UserRequest } from "src/modules/admin/auth/api/dtos/user-request";
import { JwtAuthGuard } from "src/modules/admin/auth/rbac/auth.guard";
import { Permissions } from "src/modules/admin/auth/rbac/permissions.decorator";
import { Roles } from "src/modules/admin/auth/rbac/roles.decorator";
import { RolesGuard } from "src/modules/admin/auth/rbac/roles.guard";
import { streamDocumentResponse } from "src/modules/document/api/document-stream-response";
import { CONTRACT_DRAFT_MAX_BYTES } from "../domain/lead-contract-file";
import { CONTRACT_PREPARER_ROLE, LEAD_PERMISSION, SALES_MANAGER_ROLE } from "../domain/lead.constants";
import { CONTRACT_FILE_DECISIONS, SalesContractFileService, type ContractFileDecision } from "../service/sales-contract-file.service";

class ReviewContractFileDto {
  @ApiProperty({ enum: CONTRACT_FILE_DECISIONS })
  @IsIn(CONTRACT_FILE_DECISIONS)
  decision: ContractFileDecision;

  @ApiPropertyOptional({ maxLength: 2000, description: "Required when returning the file for changes" })
  @Transform(({ value }) => (typeof value === "string" ? value.trim() : value))
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  reason?: string;
}

class RecordContractSendDto {
  @ApiProperty({ format: "date-time" })
  @IsDateString({ strict: true, strictSeparator: true })
  sentAt: string;
}

@ApiTags("Sales Contracts")
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(CONTRACT_PREPARER_ROLE)
@Permissions(LEAD_PERMISSION.PREPARE_ASSIGNED_CONTRACT)
@Controller("contract-preparer/leads/:id/draft")
export class ContractPreparerFileController {
  constructor(private readonly files: SalesContractFileService) {}

  @Post(":revision/file")
  @ApiOperation({ summary: "Submit a private PDF of the specified draft revision for the Sales manager to review" })
  @ApiConsumes("multipart/form-data")
  @ApiBody({ schema: scanRequest })
  @UseInterceptors(MulterExceptionInterceptor, FileInterceptor("file", { limits: { fileSize: CONTRACT_DRAFT_MAX_BYTES, files: 1, fields: 0 } }))
  submit(@Req() req: UserRequest, @Param("id", ParseIntPipe) id: number, @Param("revision", ParseIntPipe) revision: number, @UploadedFile() file: Express.Multer.File) {
    return this.files.submit(req.user.id, id, revision, file);
  }

  @Get("file")
  download(@Req() req: UserRequest, @Res() res: Response, @Param("id", ParseIntPipe) id: number) {
    return streamDocumentResponse(req, res, id, signal => this.files.read(req.user.id, id, "PREPARER", signal));
  }
}

@ApiTags("Sales Contracts")
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(SALES_MANAGER_ROLE)
@Permissions(LEAD_PERMISSION.MANAGE_OWN)
@Controller("sales/leads/:id/contract-file")
export class SalesContractFileReviewController {
  constructor(private readonly files: SalesContractFileService) {}

  @Get()
  status(@Req() req: UserRequest, @Param("id", ParseIntPipe) id: number) {
    return this.files.managerStatus(req.user.id, id);
  }

  @Get("content")
  download(@Req() req: UserRequest, @Res() res: Response, @Param("id", ParseIntPipe) id: number) {
    return streamDocumentResponse(req, res, id, signal => this.files.read(req.user.id, id, "MANAGER", signal));
  }

  @Post(":fileId/review")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Approve the current contract file for signing or return it for changes" })
  review(@Req() req: UserRequest, @Param("id", ParseIntPipe) id: number, @Param("fileId", ParseUUIDPipe) fileId: string, @Body() dto: ReviewContractFileDto) {
    return this.files.review(req.user.id, id, fileId, dto.decision, dto.reason);
  }

  @Post(":fileId/sent")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Record that the manager sent the approved PDF to the family" })
  recordSent(@Req() req: UserRequest, @Param("id", ParseIntPipe) id: number, @Param("fileId", ParseUUIDPipe) fileId: string, @Body() dto: RecordContractSendDto) {
    return this.files.recordSent(req.user.id, id, fileId, dto.sentAt);
  }
}

@ApiTags("Sales Contracts")
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles("EXPERT")
@Permissions(LEAD_PERMISSION.RESPOND_EXPERT_CALL)
@Controller("expert/leads/:id/contract")
export class ExpertContractDraftFileController {
  constructor(private readonly files: SalesContractFileService) {}

  @Get("file")
  @ApiOperation({ summary: "Download the contract file approved for this expert's lead" })
  download(@Req() req: UserRequest, @Res() res: Response, @Param("id", ParseIntPipe) id: number) {
    return streamDocumentResponse(req, res, id, signal => this.files.read(req.user.id, id, "EXPERT", signal));
  }
}
