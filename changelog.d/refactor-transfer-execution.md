### Move transfer dispatch and receive booking into a domain module (inventory)
- The stock booking inside `dispatchTransfer` and `receiveTransfer` now lives in `lib/domain/inventory/transfer-execution.ts` as functions that run inside a caller-supplied transaction. Statement and lock order are unchanged, and the server actions keep the permission check, activity log, stock sync and backorder allocation. No behaviour change.

Docs: none — internal refactor moving transfer booking code; no behaviour changes.
