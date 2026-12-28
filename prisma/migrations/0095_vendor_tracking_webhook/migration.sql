-- Outbound tracking webhook: when an integration-sourced order's label is
-- purchased, USA Errands POSTs the tracking number to this URL so the vendor's
-- e-commerce platform (or their middleware) can write it back onto the order.
-- Platform-agnostic — works with anything that can receive a webhook.
ALTER TABLE "vendors"
  ADD COLUMN IF NOT EXISTS "tracking_webhook_url" TEXT;
