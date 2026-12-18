### Mintsoft bindings: Re-activate action, stale align-down reason, shared quarantine type

- The Mintsoft bindings table has a **Re-activate** button (with a confirmation) on a deactivated binding. It goes through the same checks as any binding save (a still-valid **Returns go to**, a main warehouse that is not another active binding's returns warehouse), and the deactivate dialog now points to it instead of Add Binding. Re-activate restores the link only: the binding keeps its stock sync mode (Disabled after Deactivate), which this screen cannot change.
- Changing **Returns go to** on a binding that is not set to Align To WMS no longer re-sends its old write-off reason, so a reason that was made inactive later cannot block the change.
- The quarantine warehouse type now lives in one client-safe module shared by the restock dialog helper, the bindings table and the server rules (no behaviour change).
- Tests: `tests/domain/inventory/wms-write-off-route-active.test.ts` (fake settings client, asserted routes, a main warehouse that is also an inactive binding's returns warehouse), `tests/concurrency/return-condition-quarantine.concurrent.test.ts` (a different invalid returns warehouse and a stale inactive align-down reason on a re-activated, non-Align-To-WMS binding: refused when re-sent, accepted as null).

Docs: help-docs/warehouse.md (re-activation now names the Re-activate button).
