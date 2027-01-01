-- expand-only
-- Records of shop refunds IMS cannot book (refunds of orders sent before IMS started): new, empty tables only. No personal data.
-- CreateEnum
CREATE TYPE "PrestartRefundState" AS ENUM ('OPEN', 'CLOSED');

-- CreateTable
CREATE TABLE "prestart_refunds" (
    "id" TEXT NOT NULL,
    "connector" TEXT NOT NULL,
    "external_refund_id" TEXT NOT NULL,
    "external_order_id" TEXT NOT NULL,
    "external_order_number" TEXT NOT NULL,
    "refunded_on" DATE,
    "sale_settled_on" DATE,
    "currency" TEXT,
    "amount" DECIMAL(18,6),
    "state" "PrestartRefundState" NOT NULL DEFAULT 'OPEN',
    "close_outcome" TEXT,
    "closed_by_user_id" TEXT,
    "closed_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "prestart_refunds_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "prestart_refund_lines" (
    "id" TEXT NOT NULL,
    "record_id" TEXT NOT NULL,
    "line_no" INTEGER NOT NULL,
    "sku" TEXT NOT NULL,
    "name" TEXT,
    "refunded_quantity" DECIMAL(12,4) NOT NULL,
    "ordered_quantity" DECIMAL(12,4),
    "product_id" TEXT,
    "is_gift_card" BOOLEAN NOT NULL DEFAULT false,
    "is_kit" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "prestart_refund_lines_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "prestart_refund_bookings" (
    "id" TEXT NOT NULL,
    "line_id" TEXT NOT NULL,
    "product_id" TEXT NOT NULL,
    "warehouse_id" TEXT NOT NULL,
    "quantity" DECIMAL(12,4) NOT NULL,
    "unit_cost_base" DECIMAL(18,6) NOT NULL,
    "cost_source" TEXT NOT NULL,
    "external_return_number" TEXT,
    "movement_id" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "prestart_refund_bookings_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "prestart_refunds_connector_external_refund_id_key" ON "prestart_refunds"("connector", "external_refund_id");

-- CreateIndex
CREATE INDEX "prestart_refund_lines_product_id_idx" ON "prestart_refund_lines"("product_id");

-- CreateIndex
CREATE UNIQUE INDEX "prestart_refund_lines_record_id_line_no_key" ON "prestart_refund_lines"("record_id", "line_no");

-- CreateIndex
CREATE UNIQUE INDEX "prestart_refund_bookings_movement_id_key" ON "prestart_refund_bookings"("movement_id");

-- CreateIndex
CREATE INDEX "prestart_refund_bookings_line_id_idx" ON "prestart_refund_bookings"("line_id");

-- CreateIndex
CREATE INDEX "prestart_refund_bookings_product_id_idx" ON "prestart_refund_bookings"("product_id");

-- CreateIndex
CREATE INDEX "prestart_refund_bookings_warehouse_id_idx" ON "prestart_refund_bookings"("warehouse_id");

-- AddForeignKey
ALTER TABLE "prestart_refund_lines" ADD CONSTRAINT "prestart_refund_lines_record_id_fkey" FOREIGN KEY ("record_id") REFERENCES "prestart_refunds"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "prestart_refund_lines" ADD CONSTRAINT "prestart_refund_lines_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "products"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "prestart_refund_bookings" ADD CONSTRAINT "prestart_refund_bookings_line_id_fkey" FOREIGN KEY ("line_id") REFERENCES "prestart_refund_lines"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "prestart_refund_bookings" ADD CONSTRAINT "prestart_refund_bookings_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "products"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "prestart_refund_bookings" ADD CONSTRAINT "prestart_refund_bookings_warehouse_id_fkey" FOREIGN KEY ("warehouse_id") REFERENCES "warehouses"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

