### Returns-only warehouse booking follow-ups: restock dialog preselection, re-activation message, write-off advice

- The returns inbox restock dialog no longer opens with a quarantine warehouse (such as QAR) preselected for an ordinary return that is not staged in a returns-only warehouse; it preselects only a warehouse the server accepts at that point (the warehouse the return is staged in when offered, else the first ordinary one).
- Re-activating a binding whose kept **Returns go to** warehouse is no longer valid is refused with a message pointing to the fix: **Returns go to** can now be changed (or set to Same as binding warehouse) on a deactivated binding in the bindings table, then re-activate.
- The warning that **Returns go to** must match where the warehouse system really books returns now also appears next to the field in the bindings table and in the Warehouse help page.
- The write-off advice (restock dialog hint and refusals) no longer treats a deactivated binding's returns warehouse as live, consistent with the returns-only check.
- Tests: `tests/domain/inventory/restock-warehouse-options.test.ts`, `tests/domain/inventory/wms-returns-warehouse-refusal.test.ts`, `tests/domain/inventory/wms-write-off-route-active.test.ts`, `tests/db/mintsoft-returns-warehouse.test.ts`.

Docs: help-docs/warehouse.md.
