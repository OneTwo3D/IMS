-- expand-only
-- AN ADMINISTRATOR'S DECISION ON A GROUP B RELIEF JOURNAL THAT CANNOT SAY WHETHER IT POSTED.
--
-- A fully refunded order's Allocated Inventory credit waits on the Group B relief journal its shipments name. When that journal is cancelled without
-- proof, a shadow, an operator-asserted not-posted row, or no longer on record, only a person can say whether its relief reached the ledger. The decision
-- is kept here, ONE ROW PER JOURNAL (UNIQUE sync_log_id): the scheduled re-check reads it (so a reversal refused after the gate passed is retried with the
-- decision still applied), a contradicting second decision is refused, and a decision that a later ledger fact contradicts is raised
-- (conflict_raised_at is set once it has been). No foreign key: retention hard-deletes sync rows, and the decision must outlive the row.
-- Additive only: a new table; the previous release neither reads nor writes it. No backfill.
CREATE TABLE "accounting_relief_decisions" (
    "id" TEXT NOT NULL,
    "sync_log_id" TEXT NOT NULL,
    "outcome" TEXT NOT NULL,
    "decided_by_user_id" TEXT NOT NULL,
    "decided_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "note" TEXT NOT NULL,
    "conflict_raised_at" TIMESTAMP(3),

    CONSTRAINT "accounting_relief_decisions_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "accounting_relief_decisions_outcome_check" CHECK ("outcome" IN ('NOT_POSTED', 'POSTED'))
);

CREATE UNIQUE INDEX "accounting_relief_decisions_sync_log_id_key" ON "accounting_relief_decisions"("sync_log_id");
