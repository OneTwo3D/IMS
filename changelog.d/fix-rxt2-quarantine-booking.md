### Quarantine booking for returns-only warehouse returns; inactive bindings release their returns warehouse (Mintsoft returns)

- A Mintsoft return staged in a binding's returns-only warehouse (its **Returns go to** warehouse, such as RXT2, which is not any binding's main warehouse) can now be booked **Unsellable** straight into an IMS quarantine warehouse (such as QAR), in the returns inbox restock and in the refund dialog. Mintsoft keeps that location's stock out of the bound warehouse's count, so nothing is counted twice. The refusals are unchanged for returns in a binding's main warehouse and for bindings with no returns warehouse. The restock dialog offers quarantine warehouses for an Unsellable returns-only return.
- The reverse check (a returns warehouse cannot be saved as a binding's main warehouse) and the quarantine-type census now count only ACTIVE bindings, and deactivating a binding clears its Returns go to value (recorded in the activity log), so that warehouse can be bound again. An inactive binding no longer redirects the refund dialog's returns destination.
- Wording: the restock dialog hint and the help pages say "the warehouse the return is staged in" instead of "the bound warehouse"; a missing full stop in the Warehouse help page is fixed.
- Tests: `tests/concurrency/return-condition-quarantine.concurrent.test.ts` (inbox and refund, allowed for returns-only, refused for main, deactivation), `tests/db/mintsoft-returns-warehouse.test.ts`, `tests/domain/inventory/quarantine-warehouse.test.ts`.

Docs: help-docs/stock-control.md, help-docs/warehouse.md.
