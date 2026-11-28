-- Unpaid-invoice deferral: when an unwind was posted. Additive only: one NULLABLE column, no default, no backfill (no unwind exists while the switch is off).
ALTER TABLE "sales_orders" ADD COLUMN "accounting_revenue_deferral_unwound_at" TIMESTAMP(3);
-- Terminal marker for an unwound order the re-deferral decided not to restore (stops it being a candidate every night). Additive, nullable, no default, no backfill.
ALTER TABLE "sales_orders" ADD COLUMN "accounting_revenue_redeferral_withheld_at" TIMESTAMP(3);
