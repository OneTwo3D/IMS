### Held-by-parallel-run wording for the deferred-revenue true-up warning and the reversed-payment invariant (Xero parallel run)

- The daily batch preview and the Group B run no longer say a shadowed unearned-revenue reversal is "cancelled but may have reached the ledger". When the refund has the durable shadow record, the per-order warning says the reversal is a shadow held by the parallel run (IMS sent nothing; the incumbent system owns it) and is not counted. It is still a warning and no true-up arithmetic changes; any other shadow keeps the old wording.
- The `revenue_posted_without_payment` invariant is a warning, not a critical, for an unpaid order whose every stamped batch (Group A1 and every Group A2 pass in the recorded history) the durable shadow record proves was held as a shadow and which has no shipment journal (a shadowed chargeback credit note never sets a credit-note id, so the critical used to stand for as long as the hold did). With no durable record, a failed read, or any live leg it stays critical as before.
- Nothing is sent to Xero; no queue row is created or changed. The invariants run issues one extra read of the shadow record for the unpaid orders' batch refs.

Docs: docs/installation.md (readers of sync rows under a shadow: two open findings closed).
