-- Native Shopify connector (client Dec task). Per-vendor unguessable token
-- embedded in the webhook URL the vendor pastes into Shopify's "Order payment"
-- webhook — mirrors the WooCommerce direct connector (0086). Null until the
-- vendor connects Shopify; rotating issues a new token and invalidates the old URL.
ALTER TABLE "vendors"
  ADD COLUMN IF NOT EXISTS "shopify_webhook_token" TEXT;
