import { Body, Controller, Get, HttpCode, HttpException, Param, ParseIntPipe, Post, Query, Req, Res, ServiceUnavailableException, UseGuards } from "@nestjs/common";
import {
  ApiAcceptedResponse,
  ApiBearerAuth,
  ApiBody,
  ApiConsumes,
  ApiHeader,
  ApiOkResponse,
  ApiOperation,
  ApiProduces,
  ApiProperty,
  ApiQuery,
  ApiResponse,
  ApiTags,
} from "@nestjs/swagger";
import { IsUUID } from "class-validator";
import type { Response } from "express";
import type { UserRequest } from "src/modules/admin/auth/api/dtos/user-request";
import { JwtAuthGuard } from "src/modules/admin/auth/rbac/auth.guard";
import { Permissions } from "src/modules/admin/auth/rbac/permissions.decorator";
import { Roles } from "src/modules/admin/auth/rbac/roles.decorator";
import { RolesGuard } from "src/modules/admin/auth/rbac/roles.guard";
import { KcellService } from "./kcell.service";
export class InitiateKcellCallDto {
  @ApiProperty({ format: "uuid", description: "One UUID for an intended call; reuse on retries. An unknown result must be verified in the PBX." })
  @IsUUID("4")
  requestId: string;
}
const callRequestResponse: import("@nestjs/swagger").ApiResponseSchemaHost["schema"] = {
  type: "object",
  required: ["requestId", "state", "callId", "providerCallId", "requiresVerification"],
  properties: {
    requestId: { type: "string", format: "uuid" },
    state: { type: "string", enum: ["INITIATING", "REQUESTED", "UNKNOWN", "FAILED"] },
    callId: { type: "integer", nullable: true },
    providerCallId: { type: "string", nullable: true },
    requiresVerification: { type: "boolean" },
  },
};
const failure = (error: unknown): never => {
  if (error instanceof HttpException) throw error;
  throw new ServiceUnavailableException("Kcell operation could not be completed");
};
@ApiTags("Sales Calls")
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Controller("sales/leads/:id/calls")
export class KcellController {
  constructor(private readonly calls: KcellService) {}
  @Post()
  @HttpCode(202)
  @Roles("SALES_MANAGER")
  @Permissions("SALES_LEADS_MANAGE_OWN")
  @ApiOperation({
    summary: "Initiate a call to the current primary contact",
    description:
      "The phone and PBX identity are loaded by the server. An accepted request is not a successful conversation. The same requestId never launches a second provider call.",
  })
  @ApiAcceptedResponse({ schema: callRequestResponse })
  async initiate(@Req() req: UserRequest, @Param("id", ParseIntPipe) id: number, @Body() body: InitiateKcellCallDto) {
    try {
      return await this.calls.initiate(req.user.id, id, body.requestId);
    } catch (error) {
      failure(error);
    }
  }
  @Post(":callId/redial")
  @HttpCode(202)
  @Roles("SALES_MANAGER")
  @Permissions("SALES_LEADS_MANAGE_OWN")
  @ApiOperation({
    summary: "Redial from an accessible call using the current primary contact number",
    description: "Uses the same requestId contract and response as call initiation. Does not redial a stale or client-supplied phone.",
  })
  @ApiAcceptedResponse({ schema: callRequestResponse })
  async redial(@Req() req: UserRequest, @Param("id", ParseIntPipe) id: number, @Param("callId", ParseIntPipe) callId: number, @Body() body: InitiateKcellCallDto) {
    try {
      return await this.calls.initiate(req.user.id, id, body.requestId, callId);
    } catch (error) {
      failure(error);
    }
  }
  @Get(":callId/recording")
  @Roles("SALES_MANAGER", "SALES_DIRECTOR", "COMPANY_DIRECTOR")
  @Permissions("SALES_LEADS_READ_UNASSIGNED", "SALES_REPORTS_READ")
  @ApiOperation({
    summary: "Stream or download call recording after current deal and call authorization",
    description:
      "Send JWT in Authorization and optionally a single bytes Range. Use download=true for attachment. Provider URLs and credentials are never returned. Missing/expired recordings return 404; unconfigured/unavailable provider returns 503.",
  })
  @ApiProduces("audio/mpeg")
  @ApiQuery({ name: "download", required: false, enum: ["true", "false"], description: "Use true to download; otherwise stream inline." })
  @ApiHeader({ name: "Range", required: false, description: "Optional single byte range, e.g. bytes=0-1023", schema: { type: "string", pattern: "^bytes=\\d+-\\d*$" } })
  @ApiOkResponse({ schema: { type: "string", format: "binary" } })
  @ApiResponse({ status: 206, description: "Partial audio content" })
  @ApiResponse({ status: 404, description: "Call or recording not available" })
  @ApiResponse({ status: 416, description: "Unsupported or unsatisfiable range" })
  @ApiResponse({ status: 503, description: "Recording origin or provider unavailable" })
  async recording(
    @Req() req: UserRequest,
    @Res() res: Response,
    @Param("id", ParseIntPipe) id: number,
    @Param("callId", ParseIntPipe) callId: number,
    @Query("download") download?: string,
  ) {
    const abort = new AbortController();
    const cleanup = () => abort.abort();
    req.once("aborted", cleanup);
    res.once("close", cleanup);
    res.once("finish", cleanup);
    try {
      const audio = await this.calls.recording(req.user.id, id, callId, req.headers.range, abort.signal);
      res.setHeader("Cache-Control", "private, no-store");
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.status(audio.status);
      if (audio.contentRange) res.setHeader("Content-Range", audio.contentRange);
      if (audio.status === 416) {
        audio.stream.destroy();
        res.end();
        return;
      }
      res.setHeader("Content-Type", "audio/mpeg");
      res.setHeader("Content-Disposition", `${download === "true" ? "attachment" : "inline"}; filename="call-${callId}.mp3"`);
      if (audio.length) res.setHeader("Content-Length", audio.length);
      if (audio.status === 206) res.setHeader("Accept-Ranges", "bytes");
      audio.stream.once("error", () => res.destroy());
      audio.stream.pipe(res);
    } catch (error) {
      req.off("aborted", cleanup);
      res.off("close", cleanup);
      res.off("finish", cleanup);
      abort.abort();
      failure(error);
    }
  }
}
@ApiTags("Kcell")
@Controller("integrations/kcell")
export class KcellCallbackController {
  constructor(private readonly calls: KcellService) {}
  @Post("callback")
  @HttpCode(200)
  @ApiConsumes("application/x-www-form-urlencoded")
  @ApiOperation({
    summary: "Accept documented Kcell CRM event/history callbacks",
    description:
      "Authenticates crm_token from the form body. A callback without a factual timestamp does not invent one. History is reconciled with GET history/json by uid. Retries update the same call; they never create leads or mark a deal as contacted.",
  })
  @ApiBody({
    schema: {
      type: "object",
      required: ["cmd", "crm_token"],
      description:
        "event/history additionally require callid, phone, user and type; history requires start, status and duration; event requires direction. contact/rating are acknowledged without routing or rating changes.",
      properties: {
        cmd: { type: "string", enum: ["event", "history", "contact", "rating"] },
        crm_token: { type: "string", writeOnly: true },
        callid: { type: "string" },
        phone: { type: "string" },
        user: { type: "string" },
        type: { type: "string" },
        direction: { type: "string", enum: ["in", "out"] },
        start: { type: "string" },
        status: { type: "string" },
        duration: { type: "number" },
        wait: { type: "number" },
        link: { type: "string" },
        ext: { type: "string" },
      },
    },
  })
  @ApiOkResponse({ schema: { type: "object" } })
  @ApiResponse({ status: 401, description: "Invalid crm_token" })
  @ApiResponse({ status: 503, description: "Temporary failure; safe to repeat delivery" })
  async receive(@Body() body: unknown) {
    try {
      return await this.calls.receive(body);
    } catch (error) {
      failure(error);
    }
  }
}
