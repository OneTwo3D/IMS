-- expand-only
-- The English text a translation was sent back to draft against: it is drafted again only when the English differs from it.
ALTER TABLE "product_copies" ADD COLUMN "sentBackSourceHash" TEXT;
