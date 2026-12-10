import { Body, Controller, Header, Headers, HttpCode, Post, Query } from "@nestjs/common";
import { ApiBody, ApiConsumes, ApiOperation, ApiResponse, ApiTags } from "@nestjs/swagger";
import { WazzupWebhookService } from "./wazzup-webhook.service";

@ApiTags("Wazzup")
@Controller("integrations/wazzup")
export class WazzupWebhookController {
  constructor(private readonly webhook: WazzupWebhookService) {}

  @Post("webhook")
  @HttpCode(200)
  @Header("Cache-Control", "no-store")
  @ApiConsumes("application/json")
  @ApiOperation({ summary: "Accept a Wazzup User API v3 callback" })
  @ApiBody({
    description:
      "Existing v3 callback authenticated by Bearer crmKey or configured private URL token. Incoming messages and outgoing echoes are persisted once per messageId. Delivery/read statuses, edits, deletions and failed sends do not create message records. All supported messages in a batch are saved atomically.",
    schema: {
      type: "object",
      properties: {
        test: { type: "boolean", description: "Standalone handshake: {test:true}" },
        messages: {
          type: "array",
          items: {
            type: "object",
            required: ["messageId", "channelId", "chatType", "chatId", "dateTime", "type", "status"],
            properties: {
              messageId: { type: "string", format: "uuid" },
              channelId: { type: "string", format: "uuid" },
              chatType: { type: "string", enum: ["whatsapp"], description: "Other chat types are ignored by this integration" },
              chatId: { type: "string", description: "WhatsApp international phone identifier" },
              dateTime: { type: "string", format: "date-time" },
              type: { type: "string" },
              status: { type: "string", enum: ["inbound", "sent", "delivered", "read", "error"] },
              isEcho: { type: "boolean", description: "true for outbound, false for inbound" },
              text: { type: "string", nullable: true },
              contentUri: { type: "string", format: "uri", nullable: true },
              authorId: { type: "string", nullable: true },
              authorName: { type: "string", nullable: true },
              sentFromApp: { type: "boolean" },
              isEdited: { type: "boolean" },
              isDeleted: { type: "boolean" },
              contact: { type: "object", properties: { name: { type: "string" } } },
            },
          },
        },
        statuses: {
          type: "array",
          description: "Delivery/read updates are acknowledged without adding history",
          items: { type: "object", properties: { messageId: { type: "string" }, status: { type: "string" }, timestamp: { type: "string" } } },
        },
      },
    },
  })
  @ApiResponse({ status: 200, description: "Callback acknowledged", schema: { type: "object", required: ["ok"], properties: { ok: { type: "boolean", enum: [true] } } } })
  @ApiResponse({ status: 400, description: "Invalid callback payload" })
  @ApiResponse({ status: 401, description: "Invalid Wazzup callback credentials" })
  @ApiResponse({ status: 503, description: "Webhook unavailable; retry delivery" })
  async receive(@Headers("authorization") authorization: string | undefined, @Query("token") token: unknown, @Body() body: unknown) {
    await this.webhook.receive(authorization, token, body);
    return { ok: true };
  }
}
