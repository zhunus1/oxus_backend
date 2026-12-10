import { Body, Controller, Get, HttpCode, HttpStatus, Param, ParseIntPipe, Post, Query, Req, UseGuards } from "@nestjs/common";
import { ApiBearerAuth, ApiOperation, ApiTags } from "@nestjs/swagger";
import { PageQueryDto } from "src/common/dto/page-query.dto";
import type { UserRequest } from "src/modules/admin/auth/api/dtos/user-request";
import { JwtAuthGuard } from "src/modules/admin/auth/rbac/auth.guard";
import { Permissions } from "src/modules/admin/auth/rbac/permissions.decorator";
import { Roles } from "src/modules/admin/auth/rbac/roles.decorator";
import { RolesGuard } from "src/modules/admin/auth/rbac/roles.guard";
import { LEAD_PERMISSION, SALES_MANAGER_ROLE } from "../domain/lead.constants";
import { SalesContactService } from "../service/sales-contact.service";
import { RecordSalesContactDto, RestrictSalesContactDto } from "./dto/sales/contact-workflow.dto";

@ApiTags("Sales Leads")
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(SALES_MANAGER_ROLE)
@Permissions(LEAD_PERMISSION.MANAGE_OWN)
@Controller("sales/leads/:id")
export class SalesContactController {
  constructor(private readonly contacts: SalesContactService) {}

  @Get("contact-attempts")
  @ApiOperation({ summary: "Read contact attempt history, no-answer evidence and contact restriction for this deal" })
  list(@Req() req: UserRequest, @Param("id", ParseIntPipe) id: number, @Query() query: PageQueryDto) {
    return this.contacts.list(req.user.id, id, query);
  }

  @Post("contact-attempts")
  @ApiOperation({ summary: "Record a contact attempt and its agreed next action" })
  record(@Req() req: UserRequest, @Param("id", ParseIntPipe) id: number, @Body() dto: RecordSalesContactDto) {
    return this.contacts.record(req.user.id, id, dto);
  }

  @Post("contact-restriction")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Record a contact's request to stop outreach across related deals" })
  restrict(@Req() req: UserRequest, @Param("id", ParseIntPipe) id: number, @Body() dto: RestrictSalesContactDto) {
    return this.contacts.restrict(req.user.id, id, dto.reason);
  }
}
