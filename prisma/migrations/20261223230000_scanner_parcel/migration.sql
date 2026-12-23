-- expand-only
-- A parcel to the 3PL packed with the handheld scanner: the open-parcel key, the scanner mark, the dispatch request id, courier and tracking number.
-- Existing transfers are not parcels, so nothing is backfilled.
ALTER TABLE "stock_transfers" ADD COLUMN "scannerParcel" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN "parcelOpenKey" TEXT,
ADD COLUMN "parcelDispatchRequestId" TEXT,
ADD COLUMN "courier" TEXT,
ADD COLUMN "trackingNumber" TEXT,
ADD COLUMN "parcelNoticeError" TEXT;

CREATE UNIQUE INDEX "stock_transfers_parcelOpenKey_key" ON "stock_transfers"("parcelOpenKey");
CREATE UNIQUE INDEX "stock_transfers_parcelDispatchRequestId_key" ON "stock_transfers"("parcelDispatchRequestId");
