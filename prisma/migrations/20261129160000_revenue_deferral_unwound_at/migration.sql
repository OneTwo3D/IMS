-- Terminal marker for an unwound order the re-deferral decided not to restore (stops it being a candidate every night). Additive, nullable, no default, no backfill.
-- (The directory name is historical: an earlier revision of this branch carried both columns here, and a migration the branch has committed may not be deleted.)
ALTER TABLE "sales_orders" ADD COLUMN "accounting_revenue_redeferral_withheld_at" TIMESTAMP(3);
