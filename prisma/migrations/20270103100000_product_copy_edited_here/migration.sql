-- expand-only
-- A copy whose text a person has typed in the IMS. No row needs filling: no installation has product copies yet.
ALTER TABLE "product_copies" ADD COLUMN "edited_here" BOOLEAN NOT NULL DEFAULT false;
