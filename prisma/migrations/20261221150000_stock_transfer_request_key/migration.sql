-- expand-only
-- Idempotency key for one-step quick moves between own warehouses: a retried request with the same key books once.
ALTER TABLE "stock_transfers" ADD COLUMN "request_key" TEXT;
CREATE UNIQUE INDEX "stock_transfers_request_key_key" ON "stock_transfers"("request_key");
