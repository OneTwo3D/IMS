-- expand-only
-- Which term of a shop stands for which brand, tag, category, attribute or attribute value. A new table, so nothing of the running release reads or writes it.
CREATE TABLE "shopping_term_links" (
    "id" TEXT NOT NULL,
    "connector" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "locale" TEXT NOT NULL,
    "external_term_id" TEXT NOT NULL,
    "ims_id" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "shopping_term_links_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "shopping_term_links_kind_check" CHECK ("kind" IN ('brand', 'tag', 'category', 'attribute', 'value'))
);

CREATE UNIQUE INDEX "shopping_term_links_connector_kind_external_term_id_key" ON "shopping_term_links"("connector", "kind", "external_term_id");
CREATE INDEX "shopping_term_links_kind_ims_id_idx" ON "shopping_term_links"("kind", "ims_id");

-- A foreign key cannot point at five tables: the links of a deleted row go with it, however it is deleted (a cascade included).
CREATE FUNCTION "shopping_term_links_drop"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM "shopping_term_links" WHERE "kind" = TG_ARGV[0] AND "ims_id" = OLD."id";
  RETURN OLD;
END
$$;

CREATE TRIGGER "brands_term_links" AFTER DELETE ON "brands"
  FOR EACH ROW EXECUTE FUNCTION "shopping_term_links_drop"('brand');

CREATE TRIGGER "product_tags_term_links" AFTER DELETE ON "product_tags"
  FOR EACH ROW EXECUTE FUNCTION "shopping_term_links_drop"('tag');

CREATE TRIGGER "product_categories_term_links" AFTER DELETE ON "product_categories"
  FOR EACH ROW EXECUTE FUNCTION "shopping_term_links_drop"('category');

CREATE TRIGGER "product_attributes_term_links" AFTER DELETE ON "product_attributes"
  FOR EACH ROW EXECUTE FUNCTION "shopping_term_links_drop"('attribute');

CREATE TRIGGER "product_attribute_values_term_links" AFTER DELETE ON "product_attribute_values"
  FOR EACH ROW EXECUTE FUNCTION "shopping_term_links_drop"('value');
