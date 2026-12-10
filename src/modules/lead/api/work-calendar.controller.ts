import { Body, Controller, Get, Param, ParseIntPipe, Put, Query, Req, UseGuards } from "@nestjs/common";
import { ApiBearerAuth, ApiOperation, ApiTags } from "@nestjs/swagger";
import type { UserRequest } from "src/modules/admin/auth/api/dtos/user-request";
import { JwtAuthGuard } from "src/modules/admin/auth/rbac/auth.guard";
import { Permissions } from "src/modules/admin/auth/rbac/permissions.decorator";
import { Roles } from "src/modules/admin/auth/rbac/roles.decorator";
import { RolesGuard } from "src/modules/admin/auth/rbac/roles.guard";
import { LEAD_PERMISSION, SALES_DIRECTOR_ROLE, SALES_MANAGER_ROLE } from "../domain/lead.constants";
import { WorkCalendarService } from "../service/work-calendar.service";
import { CalendarRangeDto, SetStaffWeekDto, SetWorkdayDto } from "./dto/sales/work-calendar.dto";

@ApiTags("Sales Calendar")
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(SALES_DIRECTOR_ROLE)
@Permissions(LEAD_PERMISSION.MANAGE_CALENDAR)
@Controller("sales/calendar")
export class WorkCalendarController {
  constructor(private readonly calendar: WorkCalendarService) {}

  @Get("staff/:id")
  @ApiOperation({ summary: "Read approved working windows and existing commitments outside them" })
  staff(@Param("id", ParseIntPipe) id: number, @Query() query: CalendarRangeDto) {
    return this.calendar.staff(id, query);
  }

  @Put("staff/:id/week")
  @ApiOperation({ summary: "Approve the employee's working week and regular day off" })
  week(@Req() req: UserRequest, @Param("id", ParseIntPipe) id: number, @Body() dto: SetStaffWeekDto) {
    return this.calendar.setWeek(req.user.id, id, dto);
  }

  @Put("staff/:id/dates/:date")
  @ApiOperation({ summary: "Approve or withdraw a dated shift, day off or absence" })
  staffDate(@Req() req: UserRequest, @Param("id", ParseIntPipe) id: number, @Param("date") date: string, @Body() dto: SetWorkdayDto) {
    return this.calendar.setDate(req.user.id, id, date, dto);
  }

  @Get("company")
  @ApiOperation({ summary: "Read company exceptions for local calendar dates" })
  company(@Query() query: CalendarRangeDto) {
    return this.calendar.company(query);
  }

  @Put("company/dates/:date")
  @ApiOperation({ summary: "Set or withdraw a company holiday or adjusted shift" })
  companyDate(@Req() req: UserRequest, @Param("date") date: string, @Body() dto: SetWorkdayDto) {
    return this.calendar.setDate(req.user.id, null, date, dto);
  }
}

@ApiTags("Sales Calendar")
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(SALES_MANAGER_ROLE, "EXPERT")
@Controller("sales/calendar/me")
export class OwnWorkCalendarController {
  constructor(private readonly calendar: WorkCalendarService) {}

  @Get()
  @ApiOperation({ summary: "Read my working calendar and open commitments outside it" })
  read(@Req() req: UserRequest, @Query() query: CalendarRangeDto) {
    return this.calendar.staff(req.user.id, query);
  }
}
