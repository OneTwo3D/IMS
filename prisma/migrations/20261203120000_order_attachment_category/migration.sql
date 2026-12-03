-- Document category of an order attachment. Receiving paperwork (PACKING_LIST, DELIVERY_NOTE, CERTIFICATE) is visible to Warehouse; QUOTE, PROFORMA and OTHER
-- are priced and need inventory.prices.
--
-- Safe on a live table: adding a column with a constant default is a catalogue-only change in PostgreSQL 11+ (no rewrite, no long lock). EVERY EXISTING ROW is
-- backfilled as OTHER by that default (hidden from roles without inventory.prices): the category of a document nobody classified is not guessed. The default
-- stays, so any writer that omits the column also lands on OTHER (fail safe).
CREATE TYPE "OrderAttachmentCategory" AS ENUM ('QUOTE', 'PROFORMA', 'PACKING_LIST', 'DELIVERY_NOTE', 'CERTIFICATE', 'OTHER');

ALTER TABLE "order_attachments" ADD COLUMN "category" "OrderAttachmentCategory" NOT NULL DEFAULT 'OTHER';
