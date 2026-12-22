-- expand-only
ALTER TABLE "shipments" ADD COLUMN "accounting_release_only" BOOLEAN NOT NULL DEFAULT false;
