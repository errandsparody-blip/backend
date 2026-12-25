import { Module } from "@nestjs/common";

import { EmailModule } from "../../email/email.module";
import { NotificationModule } from "../../notifications/notification.module";
import { StorefrontShipmentModule } from "../../storefront/storefront-shipment.module";

import { ShippoWebhookController } from "./shippo-webhook.controller";
import { ShippoService } from "./shippo.service";

@Module({
  imports: [NotificationModule, EmailModule, StorefrontShipmentModule],
  controllers: [ShippoWebhookController],
  providers: [ShippoService],
  exports: [ShippoService],
})
export class ShippoModule {}
