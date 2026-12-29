-- expand-only
-- What IMS remembers about a product's status in the shop: that IMS switched it off (only then does IMS switch it on again),
-- the shop's modification time after the last status IMS wrote, and when a status write was sent whose outcome is not known.
ALTER TABLE "products" ADD COLUMN "shopHiddenByImsAt" TIMESTAMP(3);
ALTER TABLE "products" ADD COLUMN "shopStatusWrittenAt" TIMESTAMP(3);
ALTER TABLE "products" ADD COLUMN "shopWriteUnconfirmedAt" TIMESTAMP(3);
