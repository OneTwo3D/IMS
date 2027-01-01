-- expand-only
-- The picture texts and download titles a machine draft proposes, until a person approves them.
ALTER TABLE "product_copies" ADD COLUMN "media_texts" JSONB;
