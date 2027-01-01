-- expand-only
-- A copy whose text a person has typed in the IMS.
ALTER TABLE "product_copies" ADD COLUMN "edited_here" BOOLEAN NOT NULL DEFAULT false;
-- Where copies exist already, one a person had locked stays protected from the import.
UPDATE "product_copies" SET "edited_here" = true WHERE "lockedByPerson" AND "updatedById" IS NOT NULL;
