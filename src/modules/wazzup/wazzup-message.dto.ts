import { ApiProperty } from "@nestjs/swagger";

class WazzupAttachmentDto {
  @ApiProperty({ description: "Provider content type; no inferred MIME type or size" })
  type: string;

  @ApiProperty({ type: String, nullable: true, format: "uri", description: "Validated Wazzup store URL; null when unavailable or unsafe" })
  url: string | null;

  @ApiProperty({ type: String, nullable: true, description: "Filename supplied in the validated provider URL, when present" })
  fileName: string | null;
}

export class WazzupMessageDto {
  @ApiProperty({ format: "uuid" })
  messageId: string;

  @ApiProperty({ format: "uuid" })
  channelId: string;

  @ApiProperty({ enum: ["whatsapp"] })
  chatType: string;

  @ApiProperty({ description: "Normalized contact phone. Contact history is not an arbitrary association to one child." })
  phoneNumber: string;

  @ApiProperty({ enum: ["INBOUND", "OUTBOUND"] })
  direction: string;

  @ApiProperty({ format: "date-time", description: "Actual message timestamp supplied by the provider" })
  occurredAt: Date;

  @ApiProperty({ format: "date-time" })
  receivedAt: Date;

  @ApiProperty({ description: "Provider message type" })
  type: string;

  @ApiProperty({ type: String, nullable: true })
  text: string | null;

  @ApiProperty({ type: String, nullable: true, description: "Provider authorId on outbound messages; not inferred from the deal owner" })
  senderId: string | null;

  @ApiProperty({ type: String, nullable: true, description: "Provider authorName for outbound, contact.name for inbound; null if not supplied" })
  senderName: string | null;

  @ApiProperty({ type: Boolean, nullable: true, description: "Provider fact: sent from the native messenger. Null if not supplied." })
  sentFromApp: boolean | null;

  @ApiProperty({ type: String, nullable: true, format: "uri", description: "Validated content URL, same value as attachment.url; unsafe legacy URLs are withheld" })
  contentUri: string | null;

  @ApiProperty({ type: WazzupAttachmentDto, nullable: true })
  attachment: WazzupAttachmentDto | null;
}

class WazzupMessagePageMetaDto {
  @ApiProperty({ type: "integer" })
  page: number;

  @ApiProperty({ type: "integer" })
  limit: number;

  @ApiProperty({ type: "integer" })
  total: number;

  @ApiProperty({ type: "integer" })
  totalPages: number;
}

export class WazzupMessagePageDto {
  @ApiProperty({ type: [WazzupMessageDto] })
  data: WazzupMessageDto[];

  @ApiProperty({ type: WazzupMessagePageMetaDto })
  meta: WazzupMessagePageMetaDto;
}
