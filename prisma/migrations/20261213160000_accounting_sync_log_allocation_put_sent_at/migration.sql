-- Record, on a purchase credit-note allocation row, that its allocation PUT was about to be sent.
--
-- Written immediately before the PUT and never cleared. A retry's completion proof is gated on it, instead of on the row's last
-- error text (which any later transient failure rewrites). One nullable timestamp, no default, no backfill: NULL = no PUT of this
-- row was ever about to leave, or the row predates the column, so the proof stays off and the retry is judged by the ledger
-- fence exactly as before. Expand-only and metadata-only; a predecessor binary that does not know it is unaffected.
ALTER TABLE "accounting_sync_logs" ADD COLUMN "allocationPutSentAt" TIMESTAMP(3);
