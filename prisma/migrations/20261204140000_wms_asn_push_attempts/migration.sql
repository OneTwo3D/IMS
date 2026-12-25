-- wms_asn_push_attempts: a durable record that a remote ASN create was sent, so the operator "mark a warehouse ASN as foreign" action can refuse while
-- the outcome is unknown, even after the reservation row is gone. Additive, no backfill.

CREATE TABLE "wms_asn_push_attempts" (
    "id" TEXT NOT NULL,
    "connector" TEXT NOT NULL,
    "sourceType" "WmsAsnSourceType" NOT NULL,
    "source_id" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolved_at" TIMESTAMP(3),

    CONSTRAINT "wms_asn_push_attempts_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "wms_asn_push_attempts_source_idx" ON "wms_asn_push_attempts"("connector", "sourceType", "source_id", "resolved_at");
