-- Returns "Hold for pick up or shipment" disposition (client Dec task #5).
-- Units the vendor wants set aside for later pickup/reuse — NOT restocked to
-- sellable inventory. held_for_pickup_qty counts what was set aside; picked_up_qty
-- counts what the vendor has since collected. The outstanding "awaiting pickup"
-- count is (held_for_pickup_qty - picked_up_qty).

-- New terminal status. ADD VALUE must run before the value is used elsewhere; it
-- is not referenced in this migration, so this is safe.
ALTER TYPE "ReturnStatus" ADD VALUE IF NOT EXISTS 'HELD_FOR_PICKUP';

ALTER TABLE "return_lines"
  ADD COLUMN IF NOT EXISTS "held_for_pickup_qty" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "return_lines"
  ADD COLUMN IF NOT EXISTS "picked_up_qty" INTEGER NOT NULL DEFAULT 0;

ALTER TABLE "return_lines"
  ADD CONSTRAINT "return_lines_held_qty_nonneg" CHECK ("held_for_pickup_qty" >= 0);
ALTER TABLE "return_lines"
  ADD CONSTRAINT "return_lines_picked_up_qty_nonneg" CHECK ("picked_up_qty" >= 0);
ALTER TABLE "return_lines"
  ADD CONSTRAINT "return_lines_picked_up_lte_held" CHECK ("picked_up_qty" <= "held_for_pickup_qty");
