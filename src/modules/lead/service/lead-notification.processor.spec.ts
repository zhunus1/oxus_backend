import type { Job } from "bullmq";
import type { PrismaService } from "src/database/prisma.service";
import type { LeadRealtimeGateway } from "../realtime/lead-realtime.gateway";
import { LeadNotificationProcessor } from "./lead-notification.processor";

jest.mock("src/database/prisma.service", () => ({ PrismaService: class {} }));
jest.mock("generated/prisma/client", () => ({ Prisma: { TransactionIsolationLevel: { Serializable: "Serializable" } } }));

describe("LeadNotificationProcessor", () => {
  const updateMany = jest.fn();
  const findFirst = jest.fn();
  const tx = { notificationLog: { updateMany, findFirst } };
  const prisma = {
    $transaction: (operation: (client: typeof tx) => unknown) => operation(tx),
  } as unknown as PrismaService;
  const emitNotification = jest.fn();
  const realtime = { emitNotification } as unknown as LeadRealtimeGateway;
  const processor = new LeadNotificationProcessor(prisma, realtime);
  const job = { data: { notificationId: 5 } } as Job<{ notificationId: number }>;

  beforeEach(() => jest.clearAllMocks());

  it("delivers a due notification once and emits the committed database row", async () => {
    const notification = { id: 5, userId: 17, status: "PENDING" };
    updateMany.mockResolvedValue({ count: 1 });
    findFirst.mockResolvedValue(notification);

    const delivered = { ...notification, status: "SENT", sentAt: expect.any(Date) };
    await expect(processor.process(job)).resolves.toEqual(delivered);

    expect(updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 5, channel: "IN_APP", status: "PENDING", scheduledFor: { lte: expect.any(Date) } },
        data: { status: "SENT", sentAt: expect.any(Date) },
      }),
    );
    expect(emitNotification).toHaveBeenCalledWith(17, delivered);
  });

  it("does nothing for a cancelled or already delivered notification", async () => {
    findFirst.mockResolvedValue(null);

    await expect(processor.process(job)).resolves.toBeNull();
    expect(updateMany).not.toHaveBeenCalled();
    expect(emitNotification).not.toHaveBeenCalled();
  });
});
