-- Capture the payment processor's service fee (Flutterwave `app_fee`) on each
-- paid storefront order, so super-admin can see exactly what Flutterwave took
-- out of a charge before going live (client Dec-2 task #B).
--
-- For a multi-vendor cart the whole cart is ONE platform charge, so the fee is
-- recorded on each sub-order of the cart group as the SAME cart-level total
-- (set from the single charge.completed webhook). The breakdown view allocates
-- it proportionally across vendors for display; the stored value stays the
-- authoritative charge-level fee. Nullable: legacy/pre-capture orders have NULL.
ALTER TABLE "storefront_orders"
  ADD COLUMN IF NOT EXISTS "processor_fee_cents" INTEGER;
