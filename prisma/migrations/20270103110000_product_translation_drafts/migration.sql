-- expand-only
-- Machine translation drafts of product texts (docs/product-master.md): the findings of the checks on a copy, the translations already paid for, and the day's spending.
ALTER TABLE "product_copies" ADD COLUMN "findings" JSONB;

CREATE TABLE "translation_memory_entries" (
    "id" TEXT NOT NULL,
    "sourceLocale" TEXT NOT NULL,
    "targetLocale" TEXT NOT NULL,
    "maskedSourceSha256" TEXT NOT NULL,
    "maskedTarget" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "translation_memory_entries_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "translation_memory_entries_sourceLocale_targetLocale_masked_key" ON "translation_memory_entries"("sourceLocale", "targetLocale", "maskedSourceSha256");

CREATE TABLE "product_translation_spend" (
    "day" TEXT NOT NULL,
    "calls" INTEGER NOT NULL DEFAULT 0,
    "inputTokens" BIGINT NOT NULL DEFAULT 0,
    "outputTokens" BIGINT NOT NULL DEFAULT 0,
    "costMicros" BIGINT NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "product_translation_spend_pkey" PRIMARY KEY ("day")
);
