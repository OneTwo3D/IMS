-- shipments.accounting_late_cost_shares / accounting_late_cost_posted_transit_amount / accounting_late_cost_posted_inventory_restore_amount: the share of a
-- late landed cost on sold units of a shipment that was not yet journaled, which the daily batch's shipment journal credits to Stock in Transit (shares, with
-- the purchase order that funded each), and what that journal actually posted for it (the two posted amounts, which the lost-journal rebuild reads).
-- Additive and nullable, no default, no backfill: NULL is the state of every existing shipment, and the batch reads NULL as "nothing to offset" (its journal is then unchanged).
-- A predecessor serving across the deploy never reads or writes them.
ALTER TABLE "shipments" ADD COLUMN "accounting_late_cost_shares" JSONB;
ALTER TABLE "shipments" ADD COLUMN "accounting_late_cost_posted_transit_amount" DECIMAL(18,4);
ALTER TABLE "shipments" ADD COLUMN "accounting_late_cost_posted_inventory_restore_amount" DECIMAL(18,4);
