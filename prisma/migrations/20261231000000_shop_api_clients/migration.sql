-- expand-only
-- The service credentials of the shop API. Only the hash of a token is stored.
-- CreateTable
CREATE TABLE "shop_api_clients" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "token_hash" TEXT NOT NULL,
    "revoked_at" TIMESTAMP(3),
    "last_seen_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "shop_api_clients_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "shop_api_clients_name_key" ON "shop_api_clients"("name");

-- CreateIndex
CREATE UNIQUE INDEX "shop_api_clients_token_hash_key" ON "shop_api_clients"("token_hash");
