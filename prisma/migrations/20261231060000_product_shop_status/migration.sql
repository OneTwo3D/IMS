-- expand-only
-- What IMS remembers about a product's status in the shop: that IMS switched it off (only then does IMS switch it on again),
-- and the shop's modification time after the last status IMS wrote.
ALTER TABLE "products" ADD COLUMN "shopHiddenByImsAt" TIMESTAMP(3);
ALTER TABLE "products" ADD COLUMN "shopStatusWrittenAt" TIMESTAMP(3);
