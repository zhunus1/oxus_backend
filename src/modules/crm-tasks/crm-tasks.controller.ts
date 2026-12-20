import {
  applyDecorators,
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
  Req,
  Res,
  StreamableFile,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from "@nestjs/common";
import { ApiBadRequestResponse, ApiBearerAuth, ApiBody, ApiConflictResponse, ApiConsumes, ApiForbiddenResponse, ApiQuery, ApiTags, ApiResponse } from "@nestjs/swagger";
import { FileInterceptor } from "@nestjs/platform-express";
import { taskUploadDirectory } from "./task-upload-directory";
import { unlink } from "node:fs/promises";
import type { Response } from "express";
import { JwtAuthGuard } from "src/modules/admin/auth/rbac/auth.guard";
import type { UserRequest } from "src/modules/admin/auth/api/dtos/user-request";
import { TaskStaffGuard } from "./task-access";
import { TaskReadService } from "./task-read.service";
import { TaskWriteService } from "./task-write.service";
import { TaskDiscussionService } from "./task-discussion.service";
import { TaskFilesService } from "./task-files.service";
import { TaskGiphyService } from "./task-giphy.service";
import { response, returns } from "./task-responses";
import { TaskNotifications } from "./task-notifications";
import { id as databaseId, bodySchema, board, createTask, giphyId, message, noticePage, page, parse, patchTask, reaction, search, timelinePage, upload } from "./task-input";

const integerId = (name = "id") => Param(name, { transform: (value: unknown) => parse(databaseId, Number(value)) });
const paging = () => applyDecorators(ApiQuery({ name: "page", required: false, type: Number }), ApiQuery({ name: "limit", required: false, type: Number }));
@ApiTags("CRM Tasks")
@ApiBearerAuth()
@ApiForbiddenResponse({ description: "CRM or operation access denied" })
@ApiBadRequestResponse({ description: "Invalid parameters" })
@ApiConflictResponse({ description: "Stale version, duplicate request or completion choice required" })
@UseGuards(JwtAuthGuard, TaskStaffGuard)
@Controller("crm/tasks")
export class CrmTasksController {
  constructor(
    private read: TaskReadService,
    private write: TaskWriteService,
    private discussion: TaskDiscussionService,
    private files: TaskFilesService,
    private gifs: TaskGiphyService,
    private notices: TaskNotifications,
  ) {}
  @Get("board")
  @paging()
  @ApiQuery({ name: "q", required: false })
  @ApiQuery({ name: "status", required: false })
  @returns(response.board)
  board(@Req() r: UserRequest, @Query() q: unknown) {
    return this.read.board(r.user, parse(board, q));
  }
  @Get("members")
  @paging()
  @ApiQuery({ name: "q", required: false, description: "Case-insensitive email substring or name words in any order" })
  @returns(response.members)
  members(@Query() q: unknown) {
    return this.read.members(parse(search, q));
  }
  @Get("notifications")
  @paging()
  @ApiQuery({ name: "beforeId", required: false, type: Number, description: "Exclusive upper ID for recovery. Use with page 1." })
  @returns(response.notices)
  notifications(@Req() r: UserRequest, @Query() q: unknown) {
    return this.notices.list(r.user.id, parse(noticePage, q));
  }
  @Get("giphy/:gifId")
  @returns(response.gif)
  gif(@Param("gifId") id: string) {
    return this.gifs.resolve(parse(giphyId, id));
  }
  @Post()
  @bodySchema(createTask)
  @returns(response.card, 201)
  create(@Req() r: UserRequest, @Body() b: unknown) {
    return this.write.create(r.user, parse(createTask, b));
  }
  @Get(":id")
  @returns(response.card)
  detail(@Req() r: UserRequest, @integerId() id: number) {
    return this.read.detail(r.user, id);
  }
  @Patch(":id")
  @ApiBadRequestResponse({ description: "Invalid patch, or child edits must be saved separately before confirming completion" })
  @bodySchema(patchTask)
  @returns(response.card)
  patch(@Req() r: UserRequest, @integerId() id: number, @Body() b: unknown) {
    return this.write.patch(r.user, id, parse(patchTask, b));
  }
  @Post(":id/claim")
  @HttpCode(200)
  @returns(response.card)
  claim(@Req() r: UserRequest, @integerId() id: number) {
    return this.write.claim(r.user, id);
  }
  @Get(":id/completion")
  @returns(response.completion)
  completion(@integerId() id: number) {
    return this.read.completion(id);
  }
  @Get(":id/subtasks")
  @paging()
  @returns(response.children)
  children(@Req() r: UserRequest, @integerId() id: number, @Query() q: unknown) {
    return this.read.children(r.user, id, parse(page, q));
  }
  @Get(":id/checklists")
  @paging()
  @returns(response.lists)
  lists(@integerId() id: number, @Query() q: unknown) {
    return this.read.lists(id, parse(page, q));
  }
  @Get(":id/checklists/:listId/items")
  @paging()
  @returns(response.items)
  items(@integerId() id: number, @integerId("listId") listId: number, @Query() q: unknown) {
    return this.read.items(id, listId, parse(page, q));
  }
  @Get(":id/timeline")
  @ApiQuery({ name: "before", required: false })
  @ApiQuery({ name: "limit", required: false, type: Number })
  @returns(response.timeline)
  timeline(@integerId() id: number, @Query() q: unknown) {
    return this.discussion.timeline(id, parse(timelinePage, q));
  }
  @Post(":id/comments")
  @bodySchema(message)
  @returns(response.commentId, 201)
  comment(@Req() r: UserRequest, @integerId() id: number, @Body() b: unknown) {
    return this.discussion.post(r.user, id, parse(message, b));
  }
  @Get(":id/comments/:commentId/replies")
  @paging()
  @returns(response.replies)
  replies(@integerId() id: number, @integerId("commentId") c: number, @Query() q: unknown) {
    return this.discussion.replies(id, c, parse(page, q));
  }
  @Put(":id/comments/:commentId/reaction")
  @bodySchema(reaction)
  @returns(response.reaction)
  react(@Req() r: UserRequest, @integerId() id: number, @integerId("commentId") c: number, @Body() b: unknown) {
    return this.discussion.react(r.user, id, c, parse(reaction, b).emoji);
  }
  @Get(":id/attachments")
  @paging()
  @returns(response.files)
  attachments(@integerId() id: number, @Query() q: unknown) {
    return this.read.files(id, parse(page, q));
  }
  @Post("uploads")
  @ApiConsumes("multipart/form-data")
  @ApiBody({
    schema: {
      type: "object",
      required: ["file", "requestId", "context"],
      properties: {
        file: { type: "string", format: "binary" },
        requestId: { type: "string", format: "uuid" },
        context: { type: "string", enum: ["task", "comment"] },
        taskId: { type: "integer" },
      },
    },
  })
  @UseInterceptors(FileInterceptor("file", { dest: taskUploadDirectory(), limits: { files: 1, fields: 3, fieldSize: 128, parts: 5, fileSize: 250 * 1024 ** 2 } }))
  @returns(response.upload, 201)
  async upload(@Req() r: UserRequest, @UploadedFile() file: Express.Multer.File | undefined, @Body() b: unknown) {
    if (!file) throw new BadRequestException("File required");
    try {
      return await this.files.upload(r.user, parse(upload, b), file);
    } finally {
      await unlink(file.path);
    }
  }
  @Delete("uploads/:fileId")
  @HttpCode(204)
  @ApiResponse({ status: 204, description: "Temporary upload discarded" })
  abandon(@Req() r: UserRequest, @Param("fileId", ParseUUIDPipe) id: string) {
    return this.files.abandon(r.user, id);
  }
  @Get(":id/attachments/:fileId/content")
  @ApiResponse({ status: 200, description: "Private file stream", schema: { type: "string", format: "binary" } })
  async content(@integerId() id: number, @Param("fileId", ParseUUIDPipe) fid: string, @Res({ passthrough: true }) res: Response) {
    const { file, stream } = await this.files.content(id, fid);
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.once("close", () => stream.destroy());
    return new StreamableFile(stream, {
      type: file.mime,
      length: file.size,
      disposition: (file.mime.startsWith("image/") ? "inline" : "attachment") + "; filename*=UTF-8''" + encodeURIComponent(file.name).replace(/'/g, "%27"),
    });
  }
}
