-- Refund in transit: the operator write-off of a return that never arrives.
--
-- ADDITIVE ONLY: one column with a constant default on a table only the refund-in-transit code reads, and one new table nothing
-- deployed before this migration touches. Safe while the previous build serves (it never reads or writes either). 0 is correct for
-- every existing document: no write-off existed before this column.
ALTER TABLE "return_expectations" ADD COLUMN "transit_written_off_amount" DECIMAL(18,2) NOT NULL DEFAULT 0;

ALTER TABLE "return_expectations" ADD CONSTRAINT "return_expectations_transit_written_off_amount_check" CHECK ("transit_written_off_amount" >= 0);

-- CreateTable
CREATE TABLE "return_expectation_write_offs" (
    "id" TEXT NOT NULL,
    "expectation_id" TEXT NOT NULL,
    "request_key" TEXT NOT NULL,
    "user_id" TEXT,
    "reason" TEXT NOT NULL,
    "lines" JSONB NOT NULL,
    "value_base" DECIMAL(18,6) NOT NULL,
    "journal_amount" DECIMAL(18,2) NOT NULL DEFAULT 0,
    "journal_key" TEXT,
    "ledger_outcome" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "return_expectation_write_offs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "return_expectation_write_offs_request_key_key" ON "return_expectation_write_offs"("request_key");

-- CreateIndex
CREATE INDEX "return_expectation_write_offs_expectation_id_idx" ON "return_expectation_write_offs"("expectation_id");

-- AddForeignKey
ALTER TABLE "return_expectation_write_offs" ADD CONSTRAINT "return_expectation_write_offs_expectation_id_fkey" FOREIGN KEY ("expectation_id") REFERENCES "return_expectations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
