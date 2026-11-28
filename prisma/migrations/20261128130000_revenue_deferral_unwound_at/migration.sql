-- Unpaid-invoice deferral: when an unwind was posted. Additive only: one NULLABLE column, no default, no backfill (no unwind exists while the switch is off).
ALTER TABLE "sales_orders" ADD COLUMN "accounting_revenue_deferral_unwound_at" TIMESTAMP(3);
