import { Module } from "@nestjs/common";
import { ConfigModule } from "@nestjs/config";
import { JwtModule } from "@nestjs/jwt";
import { PrismaModule } from "src/database/prisma.module";
import { LeadRealtimeModule } from "../lead/realtime/lead-realtime.module";
import { WazzupClient } from "./wazzup.client";
import { WazzupController } from "./wazzup.controller";
import { WazzupService } from "./wazzup.service";
import { WazzupAccessService } from "./wazzup-access.service";
import { WazzupInboxController } from "./wazzup-inbox.controller";
import { WazzupInboxService } from "./wazzup-inbox.service";
import { WazzupWebhookController } from "./wazzup-webhook.controller";
import { WazzupWebhookService } from "./wazzup-webhook.service";

@Module({
  imports: [ConfigModule, JwtModule, PrismaModule, LeadRealtimeModule],
  controllers: [WazzupController, WazzupInboxController, WazzupWebhookController],
  providers: [WazzupClient, WazzupService, WazzupAccessService, WazzupInboxService, WazzupWebhookService],
  exports: [WazzupAccessService],
})
export class WazzupModule {}
