import { parseKcellCallback, parseKcellHistory } from "./kcell.payload";

describe("documented Kcell CRM API protocol", () => {
  const callback = {
    cmd: "history",
    callid: "33274237",
    type: "out",
    user: "admin",
    phone: "77001234567",
    start: "20261208T100000Z",
    status: "Success",
    duration: "124",
    wait: "7",
    link: "https://records.example.test/call.mp3",
  };
  it("normalizes history callback without inventing talk duration from the documented overall duration", () => {
    expect(parseKcellCallback(callback)).toMatchObject({
      providerCallId: "33274237",
      phoneNumber: "+77001234567",
      direction: "OUTBOUND",
      startedAt: new Date("2026-12-08T10:00:00Z"),
      result: "SUCCESS",
      totalDurationSeconds: 124,
      durationSeconds: null,
      waitSeconds: 7,
    });
  });
  it("uses talk duration from the current history/json API", () => {
    expect(
      parseKcellHistory({
        uid: "33274237",
        type: "in",
        status: "success",
        user: "admin",
        user_name: "Actual employee",
        client: "77001234567",
        start: "2026-12-08T10:00:00Z",
        wait: 7,
        duration: 117,
        record: "",
      }),
    ).toMatchObject({ direction: "INBOUND", durationSeconds: 117, employeeName: "Actual employee" });
  });
  it.each(["missed", "Missed", "Busy", "NotAvailable", "NotAllowed", "NotFound", "Cancel"])("does not call %s a successful contact", status =>
    expect(parseKcellCallback({ ...callback, status }).result).not.toBe("SUCCESS"),
  );
  it("does not invent a factual timestamp for event callbacks lacking one", () => {
    expect(parseKcellCallback({ cmd: "event", callid: "33274237", type: "ACCEPTED", direction: "out", phone: "77001234567", user: "admin" })).toMatchObject({
      lastEvent: "ACCEPTED",
      startedAt: null,
      result: null,
      durationSeconds: null,
    });
  });
  it.each([{ start: "20260230T100000Z" }, { duration: "nan" }, { phone: "invalid" }, { status: "unexpected" }, { callid: "" }])("rejects invalid callback facts: %j", value =>
    expect(() => parseKcellCallback({ ...callback, ...value })).toThrow(),
  );
});
