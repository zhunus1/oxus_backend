import { assertLeadBookingTime, isShortNotice, splitLeadSlots } from "./lead-booking";
describe("first consultation slots", () => {
  const timezone = "Asia/Almaty";
  const day = { year: 2026, month: 9, day: 7 };
  it("shows 60-minute client times and leaves the full buffer inside the expert's window", () => {
    const slots = splitLeadSlots(day, 9 * 60 + 45, 19 * 60, timezone);
    expect(slots).toHaveLength(33);
    expect(slots[0].startTime.toISOString()).toBe("2026-09-07T04:45:00.000Z");
    expect(slots[0].endTime.toISOString()).toBe("2026-09-07T05:45:00.000Z");
    expect(slots.at(-1)?.endTime.toISOString()).toBe("2026-09-07T13:45:00.000Z");
    expect(slots.at(-1)?.reservedUntil.toISOString()).toBe("2026-09-07T14:00:00.000Z");
    for (const slot of slots) expect(() => assertLeadBookingTime(slot.startTime, slot.endTime, timezone)).not.toThrow();
  });
  it("fits a slot starting at :15 and omits a window without a full buffer", () => {
    expect(splitLeadSlots(day, 9 * 60 + 15, 10 * 60 + 30, timezone)).toEqual([
      { startTime: new Date("2026-09-07T04:15:00Z"), endTime: new Date("2026-09-07T05:15:00Z"), reservedUntil: new Date("2026-09-07T05:30:00Z") },
    ]);
    expect(splitLeadSlots(day, 9 * 60 + 15, 10 * 60 + 15, timezone)).toEqual([]);
  });
  it("requires special confirmation only when the start is less than four hours away", () => {
    const start = new Date("2026-09-07T09:00:00.000Z");
    expect(isShortNotice(start, new Date("2026-09-07T05:00:00.000Z"))).toBe(false);
    expect(isShortNotice(start, new Date("2026-09-07T05:00:00.001Z"))).toBe(true);
  });
  it.each([
    ["04:00", "04:30"],
    ["04:10", "05:10"],
    ["04:15", "04:45"],
    ["04:00:01", "05:00:01"],
  ])("rejects invalid time %s–%s", (start, end) => {
    expect(() => assertLeadBookingTime(new Date(`2026-09-07T${start}Z`), new Date(`2026-09-07T${end}Z`), timezone)).toThrow();
  });
});
