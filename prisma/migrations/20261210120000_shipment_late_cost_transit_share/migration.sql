-- shipments.accounting_late_cost_transit_amount / accounting_late_cost_pre_allocation_amount: the share of a late landed cost on sold units of a shipment
-- that was not yet journaled, which the daily batch's shipment journal credits to Stock in Transit.
-- Additive and nullable, no default, no backfill: NULL is the state of every existing shipment, and the batch reads NULL as "nothing to offset" (its journal is then unchanged).
-- A predecessor serving across the deploy never reads or writes them.
ALTER TABLE "shipments" ADD COLUMN "accounting_late_cost_transit_amount" DECIMAL(18,4);
ALTER TABLE "shipments" ADD COLUMN "accounting_late_cost_pre_allocation_amount" DECIMAL(18,4);
