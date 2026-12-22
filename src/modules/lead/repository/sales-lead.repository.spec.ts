import { LeadCallbackStatus, LeadStatus } from "generated/prisma/client";
import type { PrismaService } from "src/database/prisma.service";
import { SalesLeadRepository } from "./sales-lead.repository";

jest.mock("generated/prisma/client", () => ({
  LeadStatus: { NEW: "NEW", CALL_SCHEDULED: "CALL_SCHEDULED", RECALL: "RECALL", REJECTED: "REJECTED" },
  LeadCallbackStatus: { SCHEDULED: "SCHEDULED", COMPLETED: "COMPLETED", CANCELLED: "CANCELLED" },
  LeadExpertCallStatus: { REQUESTED: "REQUESTED", CONFIRMED: "CONFIRMED", DECLINED: "DECLINED", CANCELLED: "CANCELLED" },
  MeetingStatus: { SCHEDULED: "SCHEDULED", CANCELLED: "CANCELLED" },
  Prisma: {
    TransactionIsolationLevel: { Serializable: "Serializable" },
    sql: jest.requireActual("@prisma/client/runtime/client").sqltag,
    join: jest.requireActual("@prisma/client/runtime/client").join,
    empty: jest.requireActual("@prisma/client/runtime/client").empty,
  },
}));

jest.mock("src/database/prisma.service", () => ({ PrismaService: class {} }));

describe("SalesLeadRepository visibility and acceptance", () => {
  const findMany = jest.fn().mockResolvedValue([]);
  const queryRaw = jest.fn().mockResolvedValue([]);
  const findCountries = jest.fn().mockResolvedValue([]);
  const prisma = {
    user: { findFirst: jest.fn().mockResolvedValue({ role: { code: "SALES_MANAGER" } }) },
    lead: { findMany },
    country: { findMany: findCountries },
    $transaction: jest.fn(),
    $queryRaw: queryRaw,
  } as unknown as PrismaService;
  const repository = new SalesLeadRepository(prisma);

  beforeEach(() => {
    jest.clearAllMocks();
    findMany.mockResolvedValue([]);
    queryRaw.mockReset();
    queryRaw.mockResolvedValue([]);
  });

  it("returns an anonymized preview for unassigned rows without fetching their questionnaire city", async () => {
    const createdAt = new Date("2026-01-01");
    findMany.mockResolvedValue([
      { id: 8, status: "NEW", assignedSalesManagerId: null, createdAt, displayName: "Private name", phoneNumber: "+77770000000", submissions: [{ id: 13, metrics: {} }] },
    ]);
    queryRaw.mockResolvedValueOnce([{ ids: [8], total: 1 }]);

    await expect(repository.list(17, { status: LeadStatus.NEW, page: 1, limit: 10 })).resolves.toEqual({
      data: [{ id: 8, status: "NEW", salesStage: "UNPROCESSED", title: "Сделка #8", dealName: "Сделка #8", createdAt }],
      total: 1,
    });
    expect(queryRaw).toHaveBeenCalledTimes(1);
  });

  it("adds city without modifying any existing list fields or the original result", async () => {
    const lead = {
      id: 8,
      assignedSalesManagerId: 17,
      displayName: "Fixture",
      email: null,
      callbacks: [],
      originSource: { id: 1, code: "office-manual" },
      submissions: [{ id: 13, metrics: { score: 20 }, receivedAt: new Date("2026-01-01") }],
    };
    const original = structuredClone(lead);
    findMany.mockResolvedValue([lead]);
    queryRaw.mockResolvedValueOnce([{ ids: [8], total: 1 }]).mockResolvedValueOnce([{ id: 13, city: "Алматы", locale: "ru" }]);
    const result = await repository.list(17, { status: LeadStatus.NEW, page: 1, limit: 10 });
    expect(result).toEqual({
      data: [
        {
          ...original,
          title: "Сделка #8",
          dealName: "Сделка #8",
          source: original.originSource,
          city: "Алматы",
          grade: null,
          targetCountryIds: [],
          targetCountry: null,
          nextAction: null,
          nextTask: null,
          taskProgress: { completed: 0, total: 0 },
        },
      ],
      total: 1,
    });
    expect(lead).toEqual(original);
  });

  it("returns null without a city query when a lead has no submission", async () => {
    findMany.mockResolvedValue([{ id: 8, assignedSalesManagerId: 17, displayName: "Нужно изменить имя", submissions: [] }]);
    queryRaw.mockResolvedValueOnce([{ ids: [8], total: 1 }]);
    await expect(repository.list(17, { status: LeadStatus.NEW, page: 1, limit: 10 })).resolves.toEqual({
      data: [
        {
          id: 8,
          assignedSalesManagerId: 17,
          displayName: "Нужно изменить имя",
          submissions: [],
          title: "Сделка #8",
          city: null,
          grade: null,
          targetCountryIds: [],
          targetCountry: null,
          source: null,
          dealName: "Сделка #8",
          nextAction: null,
          nextTask: null,
          taskProgress: { completed: 0, total: 0 },
        },
      ],
      total: 1,
    });
    expect(queryRaw).toHaveBeenCalledTimes(2);
  });

  it("resolves countries once for the selected page and uses them in every automatic heading", async () => {
    findMany.mockResolvedValue([
      { id: 8, studentName: "Алмат", assignedSalesManagerId: 17, cityOverride: "Алматы", targetCountriesOverride: [5], submissions: [] },
      { id: 9, studentName: "Алия", assignedSalesManagerId: 17, cityOverride: "Астана", targetCountriesOverride: [6], submissions: [] },
    ]);
    queryRaw.mockResolvedValueOnce([{ ids: [8, 9], total: 2 }]);
    findCountries.mockResolvedValueOnce([
      { id: 5, nameRu: "Германия" },
      { id: 6, nameRu: "Канада" },
    ]);
    const result = await repository.list(17, { page: 1, limit: 10 });
    expect(result.data.map(lead => lead.title)).toEqual(["Алмат — Алматы — Германия", "Алия — Астана — Канада"]);
    expect(findCountries).toHaveBeenCalledTimes(1);
    expect(findCountries).toHaveBeenCalledWith(expect.objectContaining({ where: { id: { in: [5, 6] } } }));
  });

  it("hydrates the selected page for assigned leads and rows still in the unassigned queue", async () => {
    queryRaw.mockResolvedValueOnce([{ ids: [8, 10], total: 2 }]);
    await repository.list(17, { status: LeadStatus.NEW, page: 1, limit: 10 });

    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: { in: [8, 10] },
          OR: [
            { assignedSalesManagerId: 17 },
            { OR: [{ salesStage: "UNPROCESSED" }, expect.objectContaining({ salesStage: null, assignedSalesManagerId: null, status: LeadStatus.NEW })] },
          ],
        }),
      }),
    );
  });

  it("preserves the total when the requested page is empty", async () => {
    queryRaw.mockResolvedValueOnce([{ ids: [], total: 1 }]);
    await expect(repository.list(17, { status: LeadStatus.RECALL, page: 2, limit: 10 })).resolves.toEqual({ data: [], total: 1 });
    expect(findMany).not.toHaveBeenCalled();
  });

  it("searches normalized phones even when the manager enters formatted digits", async () => {
    queryRaw.mockResolvedValueOnce([{ ids: [], total: 0 }]);
    await repository.list(17, { status: LeadStatus.NEW, search: "+7 777", page: 1, limit: 10 });
    const [sql] = queryRaw.mock.calls[0];
    expect(sql.sql).toContain("strpos(lead.phone_number, ?)");
    expect(sql.values).toContain("7777");
  });

  it("claims a lead with one conditional update and loses cleanly on a race", async () => {
    const tx = {
      lead: { findFirst: jest.fn().mockResolvedValue({ acceptedAt: null }), updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
      leadActivity: { create: jest.fn() },
      leadTask: { upsert: jest.fn() },
    };
    (prisma.$transaction as jest.Mock).mockImplementation(async operation => operation(tx));

    await expect(repository.accept(8, 17)).resolves.toBeNull();
    expect(tx.lead.updateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({
        id: 8,
        status: LeadStatus.NEW,
        assignedSalesManagerId: null,
        deletedAt: null,
        acceptedAt: null,
      }),
      data: { assignedSalesManagerId: 17, acceptedAt: expect.any(Date), salesStage: "ASSIGNED" },
    });
    expect(tx.leadActivity.create).not.toHaveBeenCalled();
    expect(tx.leadTask.upsert).not.toHaveBeenCalled();
  });

  it("returns a finalized callback to NEW while retaining ownership", async () => {
    const scheduledFor = new Date("2026-09-01T10:00:00.000Z");
    const callback = { id: 4, status: "COMPLETED", scheduledFor };
    const lead = { id: 8, assignedSalesManagerId: 17, status: "NEW" };
    const tx = {
      leadCallback: {
        findFirst: jest.fn().mockResolvedValue({ id: 4, status: "SCHEDULED", scheduledFor }),
        update: jest.fn().mockResolvedValue(callback),
      },
      notificationLog: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      leadActivity: { create: jest.fn().mockResolvedValue({ id: 12 }) },
      lead: { findFirst: jest.fn().mockResolvedValue(lead), update: jest.fn().mockResolvedValue(lead) },
    };
    (prisma.$transaction as jest.Mock).mockImplementation(async operation => operation(tx));

    const result = await repository.updateCallback(4, 8, 17, { status: LeadCallbackStatus.COMPLETED });

    expect(tx.lead.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 8 },
        data: { status: LeadStatus.NEW },
      }),
    );
    expect(result).toEqual({ kind: "updated", callback, notification: null, lead, queueChanged: false });
  });

  it.each(["Әлия", null])("saves localizable name %s when creating and rescheduling a reminder", async displayName => {
    const scheduledFor = new Date("2026-09-20T10:00:00.000Z");
    const lead = { id: 8, assignedSalesManagerId: 17, status: "NEW", displayName, submissions: [], tasks: [], callbacks: [], expertCalls: [] };
    const tx = {
      lead: { findFirst: jest.fn().mockResolvedValue(lead), update: jest.fn().mockResolvedValue(lead), findUniqueOrThrow: jest.fn().mockResolvedValue(lead) },
      leadExpertCall: { findMany: jest.fn().mockResolvedValue([]) },
      leadCallback: {
        create: jest.fn().mockResolvedValue({ id: 4 }),
        findFirst: jest.fn().mockResolvedValue({ id: 4, status: "SCHEDULED", scheduledFor }),
        update: jest.fn().mockResolvedValue({ id: 4 }),
        updateMany: jest.fn(),
      },
      notificationLog: { create: jest.fn(), updateMany: jest.fn() },
      leadActivity: { create: jest.fn() },
    };
    (prisma.$transaction as jest.Mock).mockImplementation(async operation => operation(tx));

    const created = await repository.createCallback(8, 17, scheduledFor);
    expect(created.lead.dealName).toBe("Сделка #8");
    await repository.updateCallback(4, 8, 17, { scheduledFor: new Date(scheduledFor.getTime() + 60_000) });

    expect(tx.notificationLog.create).toHaveBeenCalledTimes(2);
    for (const [argument] of tx.notificationLog.create.mock.calls) {
      expect(argument.data).toEqual(
        expect.objectContaining({
          type: "LEAD_CALLBACK_REMINDER",
          content: "",
          metadata: { callbackId: 4, params: { leadName: displayName } },
        }),
      );
    }
  });

  it("does not mutate a completed callback", async () => {
    const tx = {
      lead: { findFirst: jest.fn().mockResolvedValue({ id: 8, assignedSalesManagerId: 17 }) },
      leadCallback: {
        findFirst: jest.fn().mockResolvedValue({ id: 4, status: "COMPLETED" }),
        update: jest.fn(),
      },
    };
    (prisma.$transaction as jest.Mock).mockImplementation(async operation => operation(tx));

    await expect(repository.updateCallback(4, 8, 17, { comment: "again" })).resolves.toEqual({ kind: "not_editable" });
    expect(tx.leadCallback.update).not.toHaveBeenCalled();
  });

  it.each([undefined, LeadCallbackStatus.COMPLETED, LeadCallbackStatus.CANCELLED])("synchronizes callback and lead reasons atomically with status %s", async status => {
    const scheduledFor = new Date("2026-10-01T10:00:00Z");
    const lead = { id: 8, assignedSalesManagerId: 17, status: "RECALL", callbackReason: "NO_ANSWER" };
    const tx = {
      lead: { findFirst: jest.fn().mockResolvedValue(lead), update: jest.fn().mockResolvedValue({ ...lead, callbackReason: "FOLLOW_UP" }) },
      leadCallback: {
        findFirst: jest.fn().mockResolvedValue({ id: 4, status: "SCHEDULED", reason: "NO_ANSWER", scheduledFor }),
        update: jest.fn().mockResolvedValue({ id: 4, reason: "FOLLOW_UP" }),
      },
      leadActivity: { create: jest.fn() },
      notificationLog: { create: jest.fn(), updateMany: jest.fn() },
    };
    (prisma.$transaction as jest.Mock).mockImplementation(async operation => operation(tx));

    const result = await repository.updateCallback(4, 8, 17, { reason: "FOLLOW_UP", status });

    expect(tx.leadCallback.findFirst).toHaveBeenCalledWith({ where: { id: 4, leadId: 8, salesManagerId: 17 } });
    expect(tx.leadCallback.update).toHaveBeenCalledWith({ where: { id: 4 }, data: expect.objectContaining({ reason: "FOLLOW_UP", status: status ?? "SCHEDULED" }) });
    expect(tx.lead.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 8 },
        data: status ? { status: "NEW", callbackReason: "FOLLOW_UP", statusChangedAt: expect.any(Date) } : { callbackReason: "FOLLOW_UP" },
      }),
    );
    expect(tx.leadActivity.create).toHaveBeenCalledWith({ data: expect.objectContaining({ metadata: expect.objectContaining({ reason: "FOLLOW_UP" }) }) });
    expect(result).toMatchObject({ lead: { callbackReason: "FOLLOW_UP" }, callback: { reason: "FOLLOW_UP" }, notification: null });
    expect(tx.notificationLog.create).not.toHaveBeenCalled();
    if (!status) expect(tx.notificationLog.updateMany).not.toHaveBeenCalled();
  });

  it("does not change reasons on another manager's lead", async () => {
    const tx = { lead: { findFirst: jest.fn().mockResolvedValue(null) }, leadCallback: { update: jest.fn() } };
    (prisma.$transaction as jest.Mock).mockImplementation(async operation => operation(tx));
    await expect(repository.updateCallback(4, 8, 17, { reason: "FOLLOW_UP" })).rejects.toThrow("Lead not found");
    expect(tx.leadCallback.update).not.toHaveBeenCalled();
  });
});
