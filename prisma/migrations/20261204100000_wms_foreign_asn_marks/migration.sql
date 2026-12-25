-- wms_foreign_asn_marks: an operator's ruling that one remote ASN carrying a PO's / transfer's reference was made by the warehouse by hand and is not
-- the one IMS created. Additive, no backfill; nothing reads it until an operator records a mark.

CREATE TABLE "wms_foreign_asn_marks" (
    "id" TEXT NOT NULL,
    "connector" TEXT NOT NULL,
    "sourceType" "WmsAsnSourceType" NOT NULL,
    "source_id" TEXT NOT NULL,
    "reference" TEXT NOT NULL,
    "external_asn_id" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "marked_by_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "wms_foreign_asn_marks_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "wms_foreign_asn_marks_source_asn_key" ON "wms_foreign_asn_marks"("connector", "sourceType", "source_id", "external_asn_id");
CREATE INDEX "wms_foreign_asn_marks_source_idx" ON "wms_foreign_asn_marks"("sourceType", "source_id");
