-- expand-only
-- The checkouts of shop baskets and the stock they hold.
-- CreateEnum
CREATE TYPE "CartCheckoutStatus" AS ENUM ('STARTED', 'PAYMENT_PENDING', 'PAID', 'COMPLETED', 'FAILED', 'EXPIRED', 'CANCELLED');

-- CreateTable
CREATE TABLE "cart_checkouts" (
    "id" TEXT NOT NULL,
    "cart_id" TEXT,
    "cart_version" INTEGER NOT NULL,
    "status" "CartCheckoutStatus" NOT NULL,
    "frozen_input" JSONB,
    "frozen_quote" JSONB NOT NULL,
    "quote_hash" TEXT NOT NULL,
    "amount_due" DECIMAL(18,4) NOT NULL,
    "currency" TEXT NOT NULL,
    "hold_expires_at" TIMESTAMP(3) NOT NULL,
    "payment_provider" TEXT,
    "payment_reference" TEXT,
    "capture_state" TEXT,
    "sales_order_id" TEXT,
    "complete_attempts" INTEGER NOT NULL DEFAULT 0,
    "next_attempt_at" TIMESTAMP(3),
    "last_error_code" TEXT,
    "needs_attention_at" TIMESTAMP(3),
    "paid_at" TIMESTAMP(3),
    "completed_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "cart_checkouts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "cart_stock_holds" (
    "id" TEXT NOT NULL,
    "checkout_id" TEXT NOT NULL,
    "product_id" TEXT NOT NULL,
    "quantity" DECIMAL(14,6) NOT NULL,
    "expires_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "cart_stock_holds_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "cart_checkouts_payment_reference_key" ON "cart_checkouts"("payment_reference");

-- CreateIndex
CREATE UNIQUE INDEX "cart_checkouts_sales_order_id_key" ON "cart_checkouts"("sales_order_id");

-- CreateIndex
CREATE INDEX "cart_checkouts_cart_id_idx" ON "cart_checkouts"("cart_id");

-- CreateIndex
CREATE INDEX "cart_checkouts_status_next_attempt_at_idx" ON "cart_checkouts"("status", "next_attempt_at");

-- CreateIndex
CREATE INDEX "cart_stock_holds_checkout_id_idx" ON "cart_stock_holds"("checkout_id");

-- CreateIndex
CREATE INDEX "cart_stock_holds_product_id_expires_at_idx" ON "cart_stock_holds"("product_id", "expires_at");

-- AddForeignKey
ALTER TABLE "cart_checkouts" ADD CONSTRAINT "cart_checkouts_cart_id_fkey" FOREIGN KEY ("cart_id") REFERENCES "carts"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "cart_checkouts" ADD CONSTRAINT "cart_checkouts_sales_order_id_fkey" FOREIGN KEY ("sales_order_id") REFERENCES "sales_orders"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "cart_stock_holds" ADD CONSTRAINT "cart_stock_holds_checkout_id_fkey" FOREIGN KEY ("checkout_id") REFERENCES "cart_checkouts"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- One live checkout per basket. Prisma cannot represent a partial index; prisma/schema.prisma names it in a comment.
CREATE UNIQUE INDEX "cart_checkouts_one_live_per_cart" ON "cart_checkouts"("cart_id") WHERE "status" IN ('STARTED', 'PAYMENT_PENDING', 'PAID');
