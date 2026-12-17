### Mintsoft returns can be booked into their own returns warehouse (Mintsoft)

- Each Mintsoft warehouse binding has a new **Returns go to** setting (Integrations > Mintsoft). Empty (the default) keeps today's behaviour: returns are staged and restocked in the binding's warehouse. A chosen warehouse becomes the inbox row's warehouse and the restock dialog's default, so the restock posts stock and the cost-of-goods reversal there. Restocked returns keep their warehouse; stock sync, align-down and dispatch are untouched.
- The warehouse must be active, must not be another active binding's main warehouse, and (with the return condition check on) must not be a quarantine warehouse; the server refuses the same choices. The 3PL write-off advice and the quarantine blocker census follow the returns warehouse too.
- New nullable column `external_wms_bindings.returnsWarehouseId` (expand-only migration).

Operator actions: after deploy, open Integrations > Mintsoft and set **Returns go to** to RXT2 on the MIL1 binding. Returns already staged and waiting are moved to RXT2 when the returns sync re-reads them; any older waiting return is restocked into RXT2 by choosing it in the restock dialog. Manual returns keep going to the default return warehouse (QAR). RXT2 must stay out of any Mintsoft binding.

Docs: help-docs/warehouse.md (Returns go to, per binding).
