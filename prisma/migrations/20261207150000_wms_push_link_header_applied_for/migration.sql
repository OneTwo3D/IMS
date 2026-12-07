-- wms_order_push_links.header_applied_digest: digest of the header the warehouse order already took while its items were held back (a kit not yet a bundle in the
-- warehouse). The link stays due for the items; a pass whose freshly built header has the same digest does not post it again, any other header is posted again.
-- Nullable, written by nothing else: a predecessor serving across the deploy never reads or writes it.
ALTER TABLE "wms_order_push_links" ADD COLUMN "header_applied_digest" TEXT;
