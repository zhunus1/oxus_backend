import { addSalesWorkingMinutes, endOfSalesWorkday, firstContactDeadline, isSalesWorkingTime } from "./first-contact-deadline";

describe("First contact deadline in Asia/Almaty", () => {
  it.each([
    ["2026-11-27T05:00:40Z", "2026-11-27T05:30:40.000Z"],
    ["2026-11-27T03:00:00Z", "2026-11-27T05:15:00.000Z"],
    ["2026-11-27T07:50:00Z", "2026-11-27T09:20:00.000Z"],
    ["2026-11-27T08:40:00Z", "2026-11-27T09:30:00.000Z"],
    ["2026-11-28T13:50:00Z", "2026-11-30T05:05:00.000Z"],
    ["2026-11-28T14:15:00Z", "2026-11-30T05:15:00.000Z"],
  ])("adds 30 working minutes to %s", (acceptedAt, expected) => {
    expect(firstContactDeadline(new Date(acceptedAt), []).toISOString()).toBe(expected);
  });

  it("honors a changed shift and an individually scheduled break", () => {
    const dueAt = firstContactDeadline(new Date("2026-11-28T13:55:00Z"), [
      { date: new Date("2026-11-29"), isWorking: true, startMinute: 600, endMinute: 1140, breakStartMinute: 610, breakEndMinute: 630 },
      { date: new Date("2026-11-28"), isWorking: false, startMinute: 585, endMinute: 1140, breakStartMinute: 780, breakEndMinute: 840 },
    ]);
    expect(dueAt.toISOString()).toBe("2026-11-29T05:50:00.000Z");
  });
});

it("counts the two-hour consultation follow-up deadline across the weekend", () => {
  expect(addSalesWorkingMinutes(new Date("2026-11-28T13:30:00Z"), 120, []).toISOString()).toBe("2026-11-30T06:15:00.000Z");
});

it("sets acceptance due by the end of the current or the next workday", () => {
  expect(endOfSalesWorkday(new Date("2026-11-28T13:59:59Z"), []).toISOString()).toBe("2026-11-28T14:00:00.000Z");
  expect(endOfSalesWorkday(new Date("2026-11-28T14:00:00Z"), []).toISOString()).toBe("2026-11-30T14:00:00.000Z");
  expect(
    endOfSalesWorkday(new Date("2026-11-28T14:00:00Z"), [
      { date: new Date("2026-11-29"), isWorking: true, startMinute: 600, endMinute: 960, breakStartMinute: null, breakEndMinute: null },
    ]).toISOString(),
  ).toBe("2026-11-29T11:00:00.000Z");
});

it("accepts scheduled school first actions only in the manager's working windows", () => {
  expect(isSalesWorkingTime(new Date("2026-11-28T04:45:00Z"))).toBe(true);
  expect(isSalesWorkingTime(new Date("2026-11-28T08:00:00Z"))).toBe(false);
  expect(isSalesWorkingTime(new Date("2026-11-28T14:00:00Z"))).toBe(false);
  const sunday = new Date("2026-11-29T05:00:00Z");
  expect(isSalesWorkingTime(sunday)).toBe(false);
  expect(isSalesWorkingTime(sunday, { date: new Date("2026-11-29"), isWorking: true, startMinute: 600, endMinute: 960, breakStartMinute: null, breakEndMinute: null })).toBe(true);
});
