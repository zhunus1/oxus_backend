import { consultationConfirmations } from "./consultation-tasks";

describe("consultation confirmation deadlines", () => {
  const startsAt = new Date("2026-12-02T10:00:00Z");

  it.each([
    ["2026-11-30T10:00:00Z", ["CONFIRM_DAY_BEFORE", "CONFIRM_TWO_HOURS_BEFORE"]],
    ["2026-12-01T16:00:00Z", ["CONFIRM_TWO_HOURS_BEFORE"]],
    ["2026-12-02T05:00:00Z", ["CONFIRM_NOW", "CONFIRM_TWO_HOURS_BEFORE"]],
    ["2026-12-02T09:00:00Z", ["CONFIRM_NOW"]],
    ["2026-12-02T10:00:00Z", []],
  ])("keeps the relevant confirmations for a booking made at %s", (bookedAt, expected) => {
    expect(consultationConfirmations(startsAt, new Date(bookedAt)).map(reminder => reminder.kind)).toEqual(expected);
  });
});
