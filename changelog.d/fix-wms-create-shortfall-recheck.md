### Warehouse create re-checks payment and eligibility at the claim (wms)
- A payment shortfall, a full payment reversal, a full refund or any other create-eligibility fence that changes after the push sweep selected an order but before it claimed the create no longer lets the order be sent to the warehouse: the create claim re-checks the same shared fences under the order lock and skips the order, as the selection-time check does.

Docs: none — the existing help-docs line (an order with a recorded shortfall is not sent to the warehouse) already states the behaviour; this closes a timing window.
