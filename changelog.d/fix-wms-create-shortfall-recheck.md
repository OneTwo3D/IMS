### Warehouse create re-checks a payment shortfall at the claim (wms)
- A payment shortfall recorded after the push sweep selected an order but before it claimed the create no longer lets the order be sent to the warehouse: the create claim re-checks the shortfall under the order lock and skips the order, as the selection-time check does.

Docs: none — the existing help-docs line (an order with a recorded shortfall is not sent to the warehouse) already states the behaviour; this closes a timing window.
