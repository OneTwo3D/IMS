-- The Allocated Inventory OPENING JOURNAL recorded at the Xero switch, and the orders it covers. ADDITIVE ONLY: two new tables, their indexes and
-- foreign key. No backfill: nothing is recorded until an operator applies the opening journal after the switch.

CREATE TABLE "allocated_opening_journals" (
    "id" TEXT NOT NULL,
    "connector" TEXT NOT NULL,
    "account_code" TEXT NOT NULL,
    "inventory_account_code" TEXT NOT NULL,
    "journal_date" DATE NOT NULL,
    "amount_base" DECIMAL(18,2) NOT NULL,
    "order_count" INTEGER NOT NULL,
    "reference_id" TEXT NOT NULL,
    "sync_log_id" TEXT,
    "recorded_by" TEXT,
    "note" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "allocated_opening_journals_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "allocated_opening_journals_reference_id_key" ON "allocated_opening_journals"("reference_id");

CREATE UNIQUE INDEX "allocated_opening_journals_connector_account_code_key" ON "allocated_opening_journals"("connector", "account_code");

CREATE TABLE "allocated_opening_coverage" (
    "id" TEXT NOT NULL,
    "journal_id" TEXT NOT NULL,
    "order_id" TEXT NOT NULL,
    "order_ref" TEXT NOT NULL,
    "amount_base" DECIMAL(18,4) NOT NULL,
    "shadow_debit" DECIMAL(18,4) NOT NULL,
    "shadow_relief" DECIMAL(18,4) NOT NULL,

    CONSTRAINT "allocated_opening_coverage_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "allocated_opening_coverage_order_id_key" ON "allocated_opening_coverage"("order_id");

CREATE INDEX "allocated_opening_coverage_journal_id_idx" ON "allocated_opening_coverage"("journal_id");

ALTER TABLE "allocated_opening_coverage" ADD CONSTRAINT "allocated_opening_coverage_journal_id_fkey" FOREIGN KEY ("journal_id") REFERENCES "allocated_opening_journals"("id") ON DELETE CASCADE ON UPDATE CASCADE;
