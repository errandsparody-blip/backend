-- Marketplace newsletter ("Never miss a new drop") subscriber capture. The
-- footer sign-up on the public marketplace now persists here instead of being a
-- no-op. Email is unique (case-insensitive) so re-subscribing is idempotent.
CREATE TABLE IF NOT EXISTS "marketplace_subscribers" (
  "id"         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "email"      TEXT NOT NULL,
  "source"     TEXT,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS "marketplace_subscribers_email_key"
  ON "marketplace_subscribers" (lower("email"));
