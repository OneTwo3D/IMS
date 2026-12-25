-- sales_orders.unpaid_reservation_released_at / reservation_kept_by_operator_at: durable markers for the unpaid-order reservation release.
-- released_at: set in the release transaction, cleared when an allocation reserves the order again (the reallocation sweep retries an on-hold order that carries it).
-- kept_by_operator_at: set when a person allocates or processes an unpaid order, cleared when a person deallocates it (the release leaves such an order alone).
-- Additive and nullable, no default, no backfill: NULL is the state of every existing order. A predecessor serving across the deploy never reads or writes them.
ALTER TABLE "sales_orders" ADD COLUMN "unpaid_reservation_released_at" TIMESTAMP(3);
ALTER TABLE "sales_orders" ADD COLUMN "reservation_kept_by_operator_at" TIMESTAMP(3);
