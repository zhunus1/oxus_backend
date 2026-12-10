import { Controller, Get, Header, Param, ParseIntPipe, Query, Req, UseGuards } from "@nestjs/common";
import { ApiBearerAuth, ApiForbiddenResponse, ApiNotFoundResponse, ApiOkResponse, ApiOperation, ApiTags } from "@nestjs/swagger";
import { PageQueryDto } from "src/common/dto/page-query.dto";
import type { UserRequest } from "../admin/auth/api/dtos/user-request";
import { JwtAuthGuard } from "../admin/auth/rbac/auth.guard";
import { Roles } from "../admin/auth/rbac/roles.decorator";
import { RolesGuard } from "../admin/auth/rbac/roles.guard";
import { COMPANY_DIRECTOR_ROLE, SALES_DIRECTOR_ROLE, SALES_MANAGER_ROLE } from "../lead/domain/lead.constants";
import { WazzupInboxService } from "./wazzup-inbox.service";
import { WazzupMessagePageDto } from "./wazzup-message.dto";

@ApiTags("Wazzup")
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Controller("sales")
export class WazzupInboxController {
  constructor(private readonly inbox: WazzupInboxService) {}

  @Get("wazzup/messages")
  @Roles(SALES_DIRECTOR_ROLE)
  @Header("Cache-Control", "no-store")
  @ApiOperation({
    summary: "List incoming and outgoing WhatsApp messages for the Sales director",
    description:
      "Requires the existing Sales reassignment grant. Ordered by actual message time descending, then messageId. One message is one record; delivery/read updates are excluded.",
  })
  @ApiOkResponse({ type: WazzupMessagePageDto })
  @ApiForbiddenResponse({ description: "Sales director inbox permission required" })
  directorInbox(@Req() req: UserRequest, @Query() query: PageQueryDto) {
    return this.inbox.directorInbox(req.user.id, query);
  }

  @Get("leads/:id/wazzup-messages")
  @Roles(SALES_MANAGER_ROLE, SALES_DIRECTOR_ROLE, COMPANY_DIRECTOR_ROLE)
  @Header("Cache-Control", "no-store")
  @ApiOperation({
    summary: "List incoming and outgoing WhatsApp contact history for a deal",
    description:
      "Owner with manage-own permission and an accepted deal, or commercial director with the deal read grant. Preserves shared-family restrictions for managers. Uses current contact numbers without rewriting historical messages. Ordered by occurredAt descending, then messageId. Read access grants no iframe/sending rights.",
  })
  @ApiOkResponse({ type: WazzupMessagePageDto })
  @ApiForbiddenResponse({ description: "Wazzup history read permission required" })
  @ApiNotFoundResponse({ description: "Deal not accessible or ambiguous family history unavailable to this manager" })
  leadInbox(@Req() req: UserRequest, @Param("id", ParseIntPipe) leadId: number, @Query() query: PageQueryDto) {
    return this.inbox.forLead(req.user.id, leadId, query);
  }
}
