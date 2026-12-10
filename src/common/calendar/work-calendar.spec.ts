import { expertDayWindows } from "./expert-availability";
import { availabilityDay, OXUS_SHIFT, parseAvailabilityDate, type StaffCalendar } from "./work-calendar";

it("uses Almaty holiday boundaries even when the expert's regular slots use UTC", () => {
  const holiday = new Date("2026-12-07T00:00:00Z");
  const calendar: StaffCalendar = {
    individual: new Map(),
    company: new Map([[+holiday, { ...OXUS_SHIFT, date: holiday, isWorking: false }]]),
    week: null,
  };
  const slots = [
    { dayOfWeek: 7, startMinute: 0, endMinute: 1440 },
    { dayOfWeek: 1, startMinute: 0, endMinute: 1440 },
  ];
  expect(expertDayWindows(new Date("2026-12-06T00:00:00Z"), "UTC", slots, calendar)).toEqual([
    { startTime: new Date("2026-12-06T00:00:00Z"), endTime: new Date("2026-12-06T19:00:00Z") },
  ]);
  expect(expertDayWindows(holiday, "UTC", slots, calendar)).toEqual([{ startTime: new Date("2026-12-07T19:00:00Z"), endTime: new Date("2026-12-08T00:00:00Z") }]);
});

it("takes date-only input as a local date and rejects timestamps without an offset", () => {
  const day = "2026-12-07";
  expect(availabilityDay(day, parseAvailabilityDate(day), "America/Los_Angeles").toISOString()).toBe("2026-12-07T00:00:00.000Z");
  expect(Number.isNaN(+parseAvailabilityDate("2026-12-07T10:00:00"))).toBe(true);
});
