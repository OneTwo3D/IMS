-- expand-only
-- What IMS remembers about the discontinued mark in the warehouse system: which warehouse product IMS itself marked
-- (only then does IMS remove the mark), and when a mark write was sent whose outcome is not known.
ALTER TABLE "wms_product_links" ADD COLUMN "discontinuedByImsExternalId" TEXT;
ALTER TABLE "wms_product_links" ADD COLUMN "discontinueUnconfirmedAt" TIMESTAMP(3);
