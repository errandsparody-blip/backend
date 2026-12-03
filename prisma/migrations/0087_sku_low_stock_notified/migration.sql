-- Low/out-of-stock vendor alerts (client Dec task #3).
-- Tracks whether we've already emailed the vendor about this SKU being at/below
-- the low-stock threshold, so the daily sweep alerts once per dip (and re-alerts
-- after the SKU is restocked above the threshold, which clears this back to NULL).
ALTER TABLE "skus" ADD COLUMN IF NOT EXISTS "low_stock_notified_at" TIMESTAMPTZ;
