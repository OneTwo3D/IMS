-- expand-only
-- Stock counts from the handheld scanner. Both new columns are NULLABLE: the previous release does not write them, and a NULL
-- kind is read from "prepared" (true = CHOSEN, false = WHOLE), so existing rows keep their meaning without an update.
CREATE TYPE "StockCountKind" AS ENUM ('ROLLING', 'WHOLE', 'CHOSEN');
ALTER TABLE "stock_counts" ADD COLUMN "kind" "StockCountKind";
ALTER TABLE "stock_counts" ADD COLUMN "requestId" TEXT;
CREATE UNIQUE INDEX "stock_counts_requestId_key" ON "stock_counts"("requestId");

-- CreateTable
CREATE TABLE "stock_count_line_saves" (
    "id" TEXT NOT NULL,
    "requestId" TEXT NOT NULL,
    "countId" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "qty" DECIMAL(12,4) NOT NULL,
    "matches" BOOLEAN NOT NULL,
    "userId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "stock_count_line_saves_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "stock_count_line_saves_requestId_key" ON "stock_count_line_saves"("requestId");
CREATE INDEX "stock_count_line_saves_countId_idx" ON "stock_count_line_saves"("countId");

ALTER TABLE "stock_count_line_saves" ADD CONSTRAINT "stock_count_line_saves_countId_fkey" FOREIGN KEY ("countId") REFERENCES "stock_counts"("id") ON DELETE CASCADE ON UPDATE CASCADE;
