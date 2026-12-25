-- expand-only
-- A refund can wait for its payment. payment_state is NULL for every refund on the old route (treated as paid), WAITING while the money is still to be paid
-- back, and SETTLED once it has been. held_entries keeps the entries that wait for the payment (lib/domain/sales/refund-settlement.ts).
ALTER TABLE "sales_order_refunds" ADD COLUMN "payment_state" TEXT;
ALTER TABLE "sales_order_refunds" ADD COLUMN "settled_at" TIMESTAMP(3);
ALTER TABLE "sales_order_refunds" ADD COLUMN "settled_by" TEXT;
ALTER TABLE "sales_order_refunds" ADD COLUMN "held_entries" JSONB;
-- Every existing row has all four columns NULL, so the constraint holds for all of them. A waiting refund has no credit note number and was never posted.
ALTER TABLE "sales_order_refunds" ADD CONSTRAINT "sales_order_refunds_payment_state_check" CHECK (
  CASE
    WHEN "payment_state" IS NULL THEN "settled_at" IS NULL AND "settled_by" IS NULL AND "held_entries" IS NULL
    WHEN "payment_state" = 'WAITING' THEN "settled_at" IS NULL AND "settled_by" IS NULL AND "held_entries" IS NOT NULL
      AND "creditNoteNumber" IS NULL AND "accounting_credit_note_id" IS NULL
    WHEN "payment_state" = 'SETTLED' THEN "settled_at" IS NOT NULL AND "settled_by" IS NOT NULL
      AND "settled_by" IN ('WOOCOMMERCE', 'PROVIDER', 'BY_HAND', 'STORE_CREDIT')
    ELSE FALSE
  END
);
