-- Buyer self-cancel for an open return request. The return confirmation email
-- includes a link carrying this opaque token; hitting it cancels the request
-- while it's still REQUESTED (client request). Random, single-purpose, and only
-- usable before the warehouse/admin acts on the return.
ALTER TABLE "storefront_return_requests"
  ADD COLUMN IF NOT EXISTS "cancel_token" TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS "storefront_return_requests_cancel_token_key"
  ON "storefront_return_requests" ("cancel_token")
  WHERE "cancel_token" IS NOT NULL;
