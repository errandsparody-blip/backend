-- Weekly overdue-storage reminder (client Dec task). Tracks when we last
-- emailed a vendor that their storage charge couldn't be collected, so the
-- daily billing job re-sends the nudge at most once a week while the wallet
-- stays STORAGE_OVERDUE (instead of never after the first notice, or every
-- night). Cleared back to NULL when the wallet returns to ACTIVE so the next
-- overdue episode starts fresh.
ALTER TABLE "wallets"
  ADD COLUMN IF NOT EXISTS "storage_overdue_reminded_at" TIMESTAMPTZ;
