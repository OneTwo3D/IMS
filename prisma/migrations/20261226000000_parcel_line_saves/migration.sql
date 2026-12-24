-- expand-only
-- The line saves of the scanner's parcel, by request id, so that a repeat is recognised and two scanners cannot both set the same figure.
CREATE TABLE "parcel_line_saves" (
    "requestId" TEXT NOT NULL,
    "transferId" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "qty" DECIMAL(12,4) NOT NULL,
    "expectedQty" DECIMAL(12,4) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "parcel_line_saves_pkey" PRIMARY KEY ("requestId")
);

CREATE INDEX "parcel_line_saves_transferId_idx" ON "parcel_line_saves"("transferId");

ALTER TABLE "parcel_line_saves" ADD CONSTRAINT "parcel_line_saves_transferId_fkey" FOREIGN KEY ("transferId") REFERENCES "stock_transfers"("id") ON DELETE CASCADE ON UPDATE CASCADE;
