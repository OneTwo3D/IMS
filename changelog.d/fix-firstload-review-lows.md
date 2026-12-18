### First load and reconciliation pack: review follow-ups (first load)

- The prepared report is format version 2 (discount rounding by the purchase-order form's rule); `first-load:apply` refuses a directory prepared before this release and says to re-prepare it. Re-preparing changes the prepared-report hash, which is part of the manifest digest, so after this release old prepared directories, rehearsals and run records (including RUNNING and PARTIAL ones) do not match: re-prepare and re-rehearse. **Operator note: finish or restore any in-flight first-load run BEFORE deploying this release.**
- The apply manifest digest includes `acceptZeroCostPoLines` only when it lists a line. Where a digest differs the refusal now says it may have changed after an upgrade and to re-run the rehearsal.
- The reconciliation pack clamps a discounted line's net unit at zero (a 100% discount). R7 tolerates up to 0.000001 per unit on a discounted line, for any cause, judged line by line so an undiscounted line stays exact.
- The purchase-order CSV importer refuses a whole order when any of its rows names a warehouse that is not available for purchase orders, instead of creating the other rows.
- The "does not declare availableForPurchaseOrders" apply problem is reported once per warehouse. The snapshot exclusion check accepts either column order and NFC-normalises reasons like prepare.

Docs: docs/installation.md (reconciliation pack R7), docs/first-load-input-spec.md (prepared-report format, digest, exclusions).
