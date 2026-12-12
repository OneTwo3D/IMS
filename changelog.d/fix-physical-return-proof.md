### A refund quantity is no longer treated as proof that goods came back (returns, allocation)
- One rule, `lib/domain/inventory/physical-return-proof.ts`: a refunded unit counts as physically returned only when it is booked into a quarantine warehouse, booked into the restock warehouse, or a Fulfillable (Mintsoft) return is logged for it. A refund quantity or restock flag alone never is.
- The restock warehouse is recognised by its type (Restock) or by the new setting `physical_return_restock_warehouse` (warehouse code or name, default `restock`, exact match).
- After a refund books returned units into stock (returns in transit OFF), backorders are now offered those units only when the return is proven; an unproven product is skipped and the order's activity shows `refund_return_allocation_held`. With returns in transit ON nothing changes: a refund books no stock.
- Help docs: Sales, "What proves a refunded unit is physically back".
