import { Module } from "@nestjs/common";

import { IntegrationTrackingSyncService } from "./integration-tracking-sync.service";

// Tiny module so the order-pack pipeline can push tracking to a vendor's store
// webhook without importing the whole IntegrationModule (avoids a heavy/circular
// dependency, mirroring StorefrontShipmentModule).
@Module({
  providers: [IntegrationTrackingSyncService],
  exports: [IntegrationTrackingSyncService],
})
export class IntegrationTrackingModule {}
