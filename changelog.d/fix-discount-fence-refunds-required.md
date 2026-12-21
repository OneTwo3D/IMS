### Daily batch revenue deferral refuses when an order's refunds were not loaded (accounting)
- The Group A1 deferral treated an order whose refunds were missing from the query as having no refunds, so it would have posted the Unearned Revenue deferral at gross for an order refunded before the batch ran. The refunds list is now required, and the deferral helpers refuse with an operator-facing reason when it is absent. An order with an empty refunds list still defers as before. Every current caller already loads refunds, so nothing changes today; this closes the door on a future select that forgets them.

Docs: none — internal guard; no user-visible behaviour changes (every production caller already loads refunds).
