-- expand-only
-- The lookup of who has a published address, once per language of every publication made (copy/publish.ts). Without these it reads every publication.
CREATE INDEX "product_publications_slug_en_idx" ON "product_publications" (((("snapshot" -> 'locales') -> 'en') ->> 'slug'));
CREATE INDEX "product_publications_slug_de_idx" ON "product_publications" (((("snapshot" -> 'locales') -> 'de') ->> 'slug'));
CREATE INDEX "product_publications_slug_fr_idx" ON "product_publications" (((("snapshot" -> 'locales') -> 'fr') ->> 'slug'));
CREATE INDEX "product_publications_slug_es_idx" ON "product_publications" (((("snapshot" -> 'locales') -> 'es') ->> 'slug'));
