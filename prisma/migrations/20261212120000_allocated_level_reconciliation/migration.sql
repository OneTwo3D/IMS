-- Allocated Inventory LEVEL reconciliation: hand postings an operator made following IMS's own advice, and the carried-forward open item for an
-- unexplained difference between the ledger and the expected level. ADDITIVE ONLY: two new tables, their indexes and one partial unique index
-- (at most one OPEN item per connector and account). No backfill: the account was opened at zero and the first night's comparison starts the record.

CREATE TABLE "allocated_hand_postings" (
    "id" TEXT NOT NULL,
    "connector" TEXT NOT NULL,
    "account_code" TEXT NOT NULL,
    "amount" DECIMAL(18,2) NOT NULL,
    "posting_date" DATE NOT NULL,
    "posted_at" TIMESTAMP(3) NOT NULL,
    "order_ref" TEXT,
    "note" TEXT,
    "recorded_by_user_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "allocated_hand_postings_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "allocated_hand_postings_connector_account_code_posting_date_idx" ON "allocated_hand_postings"("connector", "account_code", "posting_date");

CREATE TABLE "allocated_level_items" (
    "id" TEXT NOT NULL,
    "connector" TEXT NOT NULL,
    "account_code" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'OPEN',
    "first_balance_date" DATE NOT NULL,
    "last_balance_date" DATE NOT NULL,
    "first_seen_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_seen_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "gl_balance" DECIMAL(18,4) NOT NULL,
    "expected_balance" DECIMAL(18,4) NOT NULL,
    "difference" DECIMAL(18,4) NOT NULL,
    "peak_abs_difference" DECIMAL(18,4) NOT NULL,
    "observation_count" INTEGER NOT NULL DEFAULT 1,
    "details" JSONB,
    "acknowledged_at" TIMESTAMP(3),
    "acknowledged_by_user_id" TEXT,
    "acknowledged_note" TEXT,
    "acknowledged_difference" DECIMAL(18,4),
    "settled_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "allocated_level_items_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "allocated_level_items_connector_account_code_status_idx" ON "allocated_level_items"("connector", "account_code", "status");

CREATE UNIQUE INDEX "allocated_level_items_one_open_per_account" ON "allocated_level_items"("connector", "account_code") WHERE "status" = 'OPEN';
