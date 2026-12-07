-- wms_order_push_links.header_applied_for: the order revision (sales order updatedAt) whose header change the warehouse order already took while its items
-- were held back (a kit not yet a bundle in the warehouse). The link stays due for the items; a pass for the same revision does not post the header again.
-- Nullable, written by nothing else: a predecessor serving across the deploy never reads or writes it.
ALTER TABLE "wms_order_push_links" ADD COLUMN IF NOT EXISTS "header_applied_for" TIMESTAMP(3);
