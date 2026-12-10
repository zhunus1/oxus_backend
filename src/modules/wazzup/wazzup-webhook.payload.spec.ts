import { randomUUID } from "node:crypto";
import { BadRequestException } from "@nestjs/common";
import { wazzupMessages } from "./wazzup-webhook.payload";

describe("Wazzup v3 message callbacks", () => {
  const channelId = randomUUID();
  const incoming = {
    messageId: randomUUID(),
    channelId,
    chatType: "whatsapp",
    chatId: "77001234567",
    dateTime: "2026-12-08T10:20:00.000Z",
    type: "text",
    text: "Hello",
    status: "inbound",
    isEcho: false,
    contact: { name: "Parent" },
  };
  const outgoing = { ...incoming, messageId: randomUUID(), status: "sent", isEcho: true, authorName: "Actual sender", authorId: "oxus-42-3" };
  const parse = (messages: unknown[]) => wazzupMessages({ messages }, channelId);

  it("retains direction and factual sender for both directions in one batch", () => {
    expect(parse([incoming, outgoing])).toEqual([
      expect.objectContaining({ direction: "INBOUND", senderName: "Parent", senderId: null, phoneNumber: "+77001234567" }),
      expect.objectContaining({ direction: "OUTBOUND", senderName: "Actual sender", senderId: "oxus-42-3", occurredAt: new Date(outgoing.dateTime) }),
    ]);
  });

  it.each(["sent", "delivered", "read"])("accepts delayed outbound echo with %s status", status => {
    expect(parse([{ ...outgoing, status }])).toHaveLength(1);
  });

  it("does not invent an employee from the recipient's name or the current deal owner", () => {
    const native = { ...outgoing, authorName: undefined, authorId: undefined };
    expect(parse([{ ...native, sentFromApp: true }])[0]).toMatchObject({ direction: "OUTBOUND", senderName: null, senderId: null, sentFromApp: true });
  });

  it("keeps only factual content metadata and does not interpret file URLs as message text", () => {
    const contentUri = "https://store.wazzup24.com/e51159999e0046d628b3924161d411e5812d2546/?filename=brief.pdf";
    expect(parse([{ ...incoming, type: "document", text: null, contentUri }])[0]).toMatchObject({ text: null, contentUri });
  });

  it("ignores delivery reports, edits, deletions, failed sends and contradictory direction", () => {
    expect(wazzupMessages({ statuses: [{ messageId: outgoing.messageId, status: "read" }] }, channelId)).toEqual([]);
    expect(
      parse([
        { ...outgoing, status: "error" },
        { ...outgoing, isEdited: true },
        { ...incoming, isDeleted: true },
        { ...incoming, isEcho: true },
        { ...outgoing, isEcho: false },
        { ...incoming, type: "missing_call" },
      ]),
    ).toEqual([]);
  });

  it.each([{ authorName: 123 }, { authorId: {} }, { sentFromApp: "true" }])("rejects invalid sender metadata without echoing payload: %j", values => {
    expect(() => parse([{ ...outgoing, ...values }])).toThrow(BadRequestException);
  });

  it("still accepts legacy inbound payloads without isEcho and interprets naive provider dates as UTC", () => {
    const legacy = { ...incoming, isEcho: undefined };
    expect(parse([{ ...legacy, dateTime: "2026-12-08T10:20:00.000" }])[0]).toMatchObject({ direction: "INBOUND", occurredAt: new Date(incoming.dateTime) });
  });
});
