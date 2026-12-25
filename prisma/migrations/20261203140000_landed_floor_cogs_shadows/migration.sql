-- landed_floor_cogs_shadows: a floored supplier credit journal (DR Stock in Transit / CR COGS) that the producer-side hold recorded as a SHADOW (not sent
-- by IMS). The target-state reconciliation counts it as settled, so it is never caught up later by a live journal. Additive, no backfill.

CREATE TABLE "landed_floor_cogs_shadows" (
    "id" TEXT NOT NULL,
    "po_id" TEXT NOT NULL,
    "idempotency_key" TEXT NOT NULL,
    "base_delta" DECIMAL(18,2) NOT NULL,
    "journal_date" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "landed_floor_cogs_shadows_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "landed_floor_cogs_shadows_idempotency_key_key" ON "landed_floor_cogs_shadows"("idempotency_key");
CREATE INDEX "landed_floor_cogs_shadows_po_id_idx" ON "landed_floor_cogs_shadows"("po_id");
