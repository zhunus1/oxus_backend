import { Body, Controller, Get, Param, ParseIntPipe, ParseUUIDPipe, Patch, Post, Req, Res, UploadedFiles, UseGuards, UseInterceptors } from "@nestjs/common";
import { FilesInterceptor } from "@nestjs/platform-express";
import { ApiBearerAuth, ApiBody, ApiConsumes, ApiCreatedResponse, ApiOkResponse, ApiOperation, ApiParam, ApiProduces, ApiTags } from "@nestjs/swagger";
import type { Response } from "express";
import { MulterExceptionInterceptor } from "src/common/interceptors/multer-exception.interceptor";
import { salesActivityResponse } from "src/common/openapi/flow-responses";
import type { UserRequest } from "src/modules/admin/auth/api/dtos/user-request";
import { JwtAuthGuard } from "src/modules/admin/auth/rbac/auth.guard";
import { Roles } from "src/modules/admin/auth/rbac/roles.decorator";
import { Permissions } from "src/modules/admin/auth/rbac/permissions.decorator";
import { RolesGuard } from "src/modules/admin/auth/rbac/roles.guard";
import { streamDocumentResponse } from "src/modules/document/api/document-stream-response";
import { COMPANY_DIRECTOR_ROLE, LEAD_PERMISSION, SALES_DIRECTOR_ROLE, SALES_MANAGER_ROLE } from "../domain/lead.constants";
import { SALES_COMMENT_MAX_FILES, SALES_COMMENT_MULTIPART_LIMITS } from "../domain/sales-comment";
import { SalesCommentService } from "../service/sales-comment.service";
import { CreateSalesCommentDto, PinSalesActivityDto } from "./dto/sales/sales-comment.dto";

@ApiTags("Sales Leads")
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(SALES_MANAGER_ROLE)
@Permissions(LEAD_PERMISSION.MANAGE_OWN)
@Controller("sales/leads/:id")
export class SalesCommentController {
  constructor(private readonly comments: SalesCommentService) {}

  @Post("comments")
  @ApiOperation({
    summary: "Publish an immutable comment with text, files, or both",
    description:
      "Reuse requestId on retries. Up to 5 PDF/JPEG/PNG/DOCX files, 50 MiB each and 100 MiB aggregate. Nginx request limit is 128 MiB. The author is the authenticated actor. No edit/delete operation.",
  })
  @ApiConsumes("multipart/form-data", "application/json")
  @ApiBody({
    schema: {
      type: "object",
      required: ["requestId"],
      properties: {
        requestId: { type: "string", format: "uuid" },
        text: { type: "string", maxLength: 4000 },
        files: { type: "array", maxItems: 5, items: { type: "string", format: "binary" } },
      },
    },
  })
  @ApiCreatedResponse({ schema: salesActivityResponse })
  @UseInterceptors(MulterExceptionInterceptor, FilesInterceptor("files", SALES_COMMENT_MAX_FILES, { limits: SALES_COMMENT_MULTIPART_LIMITS }))
  create(@Req() req: UserRequest, @Param("id", ParseIntPipe) id: number, @Body() dto: CreateSalesCommentDto, @UploadedFiles() files?: Express.Multer.File[]) {
    return this.comments.create(req.user.id, id, dto, files);
  }

  @Patch("activities/:activityId/pin")
  @ApiOperation({ summary: "Pin/unpin a deal history item for every authorized reader; content is unchanged" })
  @ApiParam({
    name: "activityId",
    type: String,
    description: "Existing numeric activityId, or phone:<callId> for a PHONE_CALL without a pin marker yet. Pin state belongs to this deal.",
  })
  @ApiOkResponse({ schema: salesActivityResponse })
  async pin(@Req() req: UserRequest, @Param("id", ParseIntPipe) id: number, @Param("activityId") activityId: string, @Body() dto: PinSalesActivityDto) {
    const reference = activityId.startsWith("phone:") ? activityId : await new ParseIntPipe().transform(activityId, { type: "param", data: "activityId" });
    return this.comments.pin(req.user.id, id, reference, dto.pinned);
  }

  @Get("comments/:commentId/attachments/:attachmentId/download")
  @Roles(SALES_MANAGER_ROLE, SALES_DIRECTOR_ROLE, COMPANY_DIRECTOR_ROLE, "EXPERT", "ADMIN")
  @Permissions() // Download authorizes the current reader against the deal in SalesCommentService.
  @ApiOperation({
    summary: "Download a comment attachment",
    description: "Checks current read access to this deal, including ADMIN. Attachment downloads do not grant write access.",
  })
  @ApiProduces("application/pdf", "image/jpeg", "image/png", "application/vnd.openxmlformats-officedocument.wordprocessingml.document")
  @ApiOkResponse({ schema: { type: "string", format: "binary" } })
  download(
    @Req() req: UserRequest,
    @Res() res: Response,
    @Param("id", ParseIntPipe) id: number,
    @Param("commentId", ParseIntPipe) commentId: number,
    @Param("attachmentId", new ParseUUIDPipe({ version: "4" })) attachmentId: string,
  ) {
    return streamDocumentResponse(req, res, commentId, signal => this.comments.download(req.user.id, id, commentId, attachmentId, signal));
  }
}
