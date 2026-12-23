-- expand-only
ALTER TABLE "sales_orders" ADD COLUMN "ledger_total_pinned" BOOLEAN NOT NULL DEFAULT false;
