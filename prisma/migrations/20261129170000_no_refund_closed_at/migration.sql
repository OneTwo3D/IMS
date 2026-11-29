-- Marker of the operator's no-refund close of a partly shipped order whose invoice is gone. Additive, nullable, no default, no backfill.
ALTER TABLE "sales_orders" ADD COLUMN "accounting_no_refund_closed_at" TIMESTAMP(3);
