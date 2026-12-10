import { Controller, Get, Header, Param, Query, Req, UseGuards } from "@nestjs/common";
import { ApiBearerAuth, ApiOperation, ApiTags } from "@nestjs/swagger";
import type { UserRequest } from "src/modules/admin/auth/api/dtos/user-request";
import { JwtAuthGuard } from "src/modules/admin/auth/rbac/auth.guard";
import { Permissions } from "src/modules/admin/auth/rbac/permissions.decorator";
import { Roles } from "src/modules/admin/auth/rbac/roles.decorator";
import { RolesGuard } from "src/modules/admin/auth/rbac/roles.guard";
import { COMPANY_DIRECTOR_ROLE, LEAD_PERMISSION, SALES_DIRECTOR_ROLE } from "../domain/lead.constants";
import { SalesReportsService } from "../service/sales-reports.service";
import { SalesReportsQueryDto } from "./dto/sales/sales-reports-query.dto";

@ApiTags("Sales reports")
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(SALES_DIRECTOR_ROLE, COMPANY_DIRECTOR_ROLE)
@Permissions(LEAD_PERMISSION.READ_REPORTS)
@Controller("sales/reports")
export class SalesReportsController {
  constructor(private readonly reports: SalesReportsService) {}

  @Get("catalog")
  @ApiOperation({ summary: "Available Sales metrics, worklists and grouping dimensions" })
  catalog(@Req() req: UserRequest) {
    return this.reports.catalog(req.user.id);
  }

  @Get("events")
  @Header("Cache-Control", "no-store")
  @ApiOperation({ summary: "Sales event counts, unique deals, SLA facts and money by currency over a half-open period" })
  events(@Req() req: UserRequest, @Query() query: SalesReportsQueryDto) {
    return this.reports.events(req.user.id, query);
  }

  @Get("events/:metric")
  @Header("Cache-Control", "no-store")
  @ApiOperation({ summary: "Paginated facts behind a Sales metric using the same filters" })
  eventList(@Req() req: UserRequest, @Query() query: SalesReportsQueryDto, @Param("metric") metric: string) {
    return this.reports.events(req.user.id, query, metric);
  }

  @Get("cohorts")
  @Header("Cache-Control", "no-store")
  @ApiOperation({ summary: "Conversion from acquisition cohorts to verified milestones as of the report time" })
  cohorts(@Req() req: UserRequest, @Query() query: SalesReportsQueryDto) {
    return this.reports.cohorts(req.user.id, query);
  }

  @Get("worklists")
  @Header("Cache-Control", "no-store")
  @ApiOperation({ summary: "Current workload and exceptions by selected filters and dimensions" })
  lists(@Req() req: UserRequest, @Query() query: SalesReportsQueryDto) {
    return this.reports.lists(req.user.id, query);
  }

  @Get("worklists/:list")
  @Header("Cache-Control", "no-store")
  @ApiOperation({ summary: "Paginated deals from a current Sales worklist" })
  worklist(@Req() req: UserRequest, @Query() query: SalesReportsQueryDto, @Param("list") list: string) {
    return this.reports.lists(req.user.id, query, list);
  }

  @Get("balances")
  @Header("Cache-Control", "no-store")
  @ApiOperation({ summary: "Current Sales contract balances, verified arrears and review counts by currency" })
  balances(@Req() req: UserRequest, @Query() query: SalesReportsQueryDto) {
    return this.reports.balances(req.user.id, query);
  }
}
