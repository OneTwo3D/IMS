-- sales_order_paid_events: append-only history of SalesOrder.paidAt (set, moved, cleared), so a receivables report dated before a clear still
-- sees the order as paid. ADDITIVE ONLY: one new table and one index. No backfill: an order with no rows reads from its current paidAt as before.

CREATE TABLE "sales_order_paid_events" (
    "id" SERIAL NOT NULL,
    "order_id" TEXT NOT NULL,
    "paid_at" TIMESTAMP(3),
    "previous_paid_at" TIMESTAMP(3),
    "effective_at" TIMESTAMP(3) NOT NULL,
    "source" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "sales_order_paid_events_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "sales_order_paid_events_order_id_effective_at_idx" ON "sales_order_paid_events"("order_id", "effective_at");

ALTER TABLE "sales_order_paid_events" ADD CONSTRAINT "sales_order_paid_events_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "sales_orders"("id") ON DELETE CASCADE ON UPDATE CASCADE;
