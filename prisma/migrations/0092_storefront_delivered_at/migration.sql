-- Storefront orders: track delivery so the return window can start counting from
-- DELIVERED (client request) instead of SHIPPED. Populated by the Shippo tracking
-- webhook when the parcel is delivered (see shippo-webhook.controller.ts →
-- StorefrontShipmentSyncService.syncDeliveredFromFulfillmentOrder).
ALTER TABLE "storefront_orders"
  ADD COLUMN IF NOT EXISTS "delivered_at" TIMESTAMP(3);
