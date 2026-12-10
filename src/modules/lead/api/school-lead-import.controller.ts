import { Body, Controller, Get, HttpCode, HttpStatus, Param, ParseUUIDPipe, Post, Query, Req, UseGuards } from "@nestjs/common";
import { ApiBearerAuth, ApiOperation, ApiTags } from "@nestjs/swagger";
import { PageQueryDto } from "src/common/dto/page-query.dto";
import type { UserRequest } from "src/modules/admin/auth/api/dtos/user-request";
import { JwtAuthGuard } from "src/modules/admin/auth/rbac/auth.guard";
import { Permissions } from "src/modules/admin/auth/rbac/permissions.decorator";
import { Roles } from "src/modules/admin/auth/rbac/roles.decorator";
import { RolesGuard } from "src/modules/admin/auth/rbac/roles.guard";
import { LEAD_PERMISSION, SALES_DIRECTOR_ROLE } from "../domain/lead.constants";
import { SchoolLeadImportService } from "../service/school-lead-import.service";
import { SchoolLeadAssignmentService } from "../service/school-lead-assignment.service";
import { AssignSchoolLeadsDto } from "./dto/sales/assign-school-leads.dto";
import { ResolveSchoolLeadReviewDto, SchoolLeadImportDto, SchoolLeadReviewQueryDto } from "./dto/sales/school-lead-import.dto";

@ApiTags("Sales School Base")
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(SALES_DIRECTOR_ROLE)
@Permissions(LEAD_PERMISSION.IMPORT_SCHOOL_BASE)
@Controller("sales/school-imports")
export class SchoolLeadImportController {
  constructor(
    private readonly imports: SchoolLeadImportService,
    private readonly assignments: SchoolLeadAssignmentService,
  ) {}

  @Post()
  @ApiOperation({ summary: "Import a JSON batch of school contacts with stable school and row identifiers" })
  import(@Req() req: UserRequest, @Body() dto: SchoolLeadImportDto) {
    return this.imports.import(req.user.id, dto);
  }

  @Get()
  @ApiOperation({ summary: "List school batches with counts of new, linked and ambiguous rows" })
  list(@Req() req: UserRequest, @Query() query: PageQueryDto) {
    return this.imports.list(req.user.id, query);
  }

  @Get("reviews")
  @ApiOperation({ summary: "List unresolved school import conflicts, optionally restricted to a batch" })
  reviews(@Req() req: UserRequest, @Query() query: SchoolLeadReviewQueryDto) {
    return this.imports.reviews(req.user.id, query);
  }

  @Get(":id/reviews/:externalRowId")
  @ApiOperation({ summary: "Read the original school row, candidate records and their matching evidence" })
  review(@Req() req: UserRequest, @Param("id", ParseUUIDPipe) id: string, @Param("externalRowId") externalRowId: string) {
    return this.imports.review(req.user.id, id, externalRowId);
  }

  @Post(":id/reviews/:externalRowId/resolve")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Record a verified link to an existing deal or create a separate school deal" })
  resolve(@Req() req: UserRequest, @Param("id", ParseUUIDPipe) id: string, @Param("externalRowId") externalRowId: string, @Body() dto: ResolveSchoolLeadReviewDto) {
    return this.imports.resolve(req.user.id, id, externalRowId, dto);
  }

  @Get("assignment-managers")
  @Permissions(LEAD_PERMISSION.ASSIGN_SCHOOL_BASE)
  @ApiOperation({ summary: "List active Sales managers who can receive school deals" })
  managers(@Req() req: UserRequest, @Query() query: PageQueryDto) {
    return this.assignments.managers(req.user.id, query);
  }

  @Get(":id")
  @ApiOperation({ summary: "Read the outcome of each school row, including the data for rows requiring review" })
  detail(@Req() req: UserRequest, @Param("id", ParseUUIDPipe) id: string) {
    return this.imports.detail(req.user.id, id);
  }

  @Get(":id/assignments")
  @Permissions(LEAD_PERMISSION.ASSIGN_SCHOOL_BASE)
  @ApiOperation({ summary: "Read the current availability and first assignments of the rows in a school batch" })
  assignmentStatus(@Req() req: UserRequest, @Param("id", ParseUUIDPipe) id: string) {
    return this.assignments.status(req.user.id, id);
  }

  @Post(":id/assignments")
  @Permissions(LEAD_PERMISSION.ASSIGN_SCHOOL_BASE)
  @ApiOperation({ summary: "Assign selected school deals and schedule their first actions without changing their stage" })
  assign(@Req() req: UserRequest, @Param("id", ParseUUIDPipe) id: string, @Body() dto: AssignSchoolLeadsDto) {
    return this.assignments.assign(req.user.id, id, dto);
  }
}
