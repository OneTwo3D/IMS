-- expand-only
-- The baskets of the shop and their lines. No price is stored.
-- CreateEnum
CREATE TYPE "CartStatus" AS ENUM ('ACTIVE', 'CONVERTED', 'EXPIRED');

-- CreateTable
CREATE TABLE "carts" (
    "id" TEXT NOT NULL,
    "customer_id" TEXT,
    "guest_token_hash" TEXT,
    "channel" TEXT NOT NULL DEFAULT 'web',
    "currency" TEXT NOT NULL,
    "customer_type" TEXT NOT NULL DEFAULT 'private',
    "vat_number" TEXT,
    "eori" TEXT,
    "contact_name" TEXT,
    "contact_email" TEXT,
    "contact_phone" TEXT,
    "ship_to" JSONB,
    "bill_to" JSONB,
    "codes" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    "shipping_option_id" TEXT,
    "status" "CartStatus" NOT NULL DEFAULT 'ACTIVE',
    "version" INTEGER NOT NULL DEFAULT 1,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "carts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "cart_lines" (
    "id" TEXT NOT NULL,
    "cart_id" TEXT NOT NULL,
    "product_id" TEXT NOT NULL,
    "quantity" INTEGER NOT NULL,
    "position" INTEGER NOT NULL,

    CONSTRAINT "cart_lines_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "carts_guest_token_hash_key" ON "carts"("guest_token_hash");

-- CreateIndex
CREATE INDEX "carts_customer_id_idx" ON "carts"("customer_id");

-- CreateIndex
CREATE INDEX "carts_status_expires_at_idx" ON "carts"("status", "expires_at");

-- CreateIndex
CREATE UNIQUE INDEX "cart_lines_cart_id_position_key" ON "cart_lines"("cart_id", "position");

-- AddForeignKey
ALTER TABLE "cart_lines" ADD CONSTRAINT "cart_lines_cart_id_fkey" FOREIGN KEY ("cart_id") REFERENCES "carts"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- Exactly one owner: a customer or a guest token.
ALTER TABLE "carts" ADD CONSTRAINT "carts_one_owner_check" CHECK (("customer_id" IS NULL) <> ("guest_token_hash" IS NULL));
ALTER TABLE "carts" ADD CONSTRAINT "carts_customer_type_check" CHECK ("customer_type" IN ('private', 'business'));
ALTER TABLE "carts" ADD CONSTRAINT "carts_channel_check" CHECK ("channel" ~ '^[a-z][a-z0-9_-]{0,31}$');
ALTER TABLE "cart_lines" ADD CONSTRAINT "cart_lines_quantity_check" CHECK ("quantity" BETWEEN 1 AND 9999);
ALTER TABLE "cart_lines" ADD CONSTRAINT "cart_lines_position_check" CHECK ("position" >= 0);
