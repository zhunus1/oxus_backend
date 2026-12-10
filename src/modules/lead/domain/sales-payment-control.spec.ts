import { Prisma } from "generated/prisma/client";
import { allocatePaymentSchedule } from "./sales-payment-control";

jest.mock("generated/prisma/client", () => ({ Prisma: { Decimal: jest.requireActual("@prisma/client/runtime/client").Decimal } }));

const money = (value: string) => new Prisma.Decimal(value);
const rows = [
  { id: "first", number: 1, amount: money("333.33"), dueDate: new Date("2026-03-31Z"), paidAt: null, confirmedAt: null, confirmedByUserId: null },
  { id: "second", number: 2, amount: money("666.67"), dueDate: new Date("2026-04-30Z"), paidAt: null, confirmedAt: null, confirmedByUserId: null },
];

describe("Sales payment schedule allocation", () => {
  it("starts arrears at the next Almaty midnight and allocates to the exact cent", () => {
    const before = allocatePaymentSchedule(rows, money("333.32"), new Map(), new Date("2026-03-31T18:59:59.999Z"));
    expect(before[0]).toMatchObject({ paid: "333.32", amount: "0.01", overdue: false });
    const at = allocatePaymentSchedule(rows, money("333.32"), new Map(), new Date("2026-03-31T19:00:00.000Z"));
    expect(at[0]).toMatchObject({ amount: "0.01", overdue: true });
    expect(at[1]).toMatchObject({ amount: "666.67", overdue: false });
  });

  it("keeps explicitly credited historical tranches and applies their linked refunds", () => {
    const paidAt = new Date("2026-04-27T05:00:00Z");
    const schedule = [rows[0], { ...rows[1], paidAt, confirmedAt: paidAt, confirmedByUserId: 5 }];
    const result = allocatePaymentSchedule(schedule, money("767"), new Map([["second", money("0.01")]]), new Date("2026-05-01Z"));
    expect(result[0]).toMatchObject({ paid: "100.34", amount: "232.99", overdue: true });
    expect(result[1]).toMatchObject({ paid: "666.66", amount: "0.01", overdue: true });
  });
});
