-- expand-only
-- Additive: three nullable columns for the printed product label, and a trigger that only writes the new provenance column.
ALTER TABLE "products" ADD COLUMN "manufacturer" TEXT, ADD COLUMN "manufacturerCity" TEXT, ADD COLUMN "countryOfOriginStandIn" BOOLEAN;

-- Kept by the database so that EVERY write path (product editor, CSV edit, bulk warehouse-data import, anything else) records a changed
-- origin as a real one and none can forget it. A write that sets the provenance itself to a different value keeps what it says. A write
-- that leaves the origin as it was changes nothing, so saving a form or re-importing a file never turns a stand-in into a declared origin.
CREATE FUNCTION product_origin_provenance() RETURNS trigger AS $$
BEGIN
  NEW."countryOfOriginStandIn" := false;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "products_origin_provenance"
BEFORE UPDATE OF "countryOfOrigin" ON "products"
FOR EACH ROW
WHEN (OLD."countryOfOrigin" IS DISTINCT FROM NEW."countryOfOrigin" AND OLD."countryOfOriginStandIn" IS NOT DISTINCT FROM NEW."countryOfOriginStandIn")
EXECUTE FUNCTION product_origin_provenance();
