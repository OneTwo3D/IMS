-- Which return-document lines a returns-inbox parcel's restock cleared, so the parcel ledger can pin a document's received units to the parcel
-- that actually cleared them. Additive and nullable: NULL = a row restocked before this was recorded (the ledger falls back to a deterministic
-- assignment), and a predecessor binary serving across the deploy simply never writes it.
ALTER TABLE "wms_returns_inbox" ADD COLUMN "cleared_lines" JSONB;
