### First load and reconciliation pack: review follow-ups (first load)

- The apply manifest digest includes `acceptZeroCostPoLines` only when it lists a line, so manifests, rehearsals and run records from before that key keep their digest. Where a digest still differs the refusal now says the digest changed (for example after an upgrade) and to re-run the rehearsal.
- The prepared report is format version 2; `first-load:apply` refuses a directory prepared before the discount rounding change and says to re-prepare it.
- The reconciliation pack clamps a discounted line's net unit at zero (a 100% discount), and R7 tolerates a difference of at most 0.000001 per unit on a discounted line (six-decimal half-ties between IMS's double and the pack's decimal).
- The purchase-order CSV importer refuses a whole order when any of its rows names a warehouse that is not available for purchase orders, instead of creating the other rows.
- The "does not declare availableForPurchaseOrders" apply problem is reported once per warehouse. The snapshot exclusion check accepts either column order and NFC-normalises reasons like prepare.

Docs: docs/installation.md (reconciliation pack R7), docs/first-load-input-spec.md (prepared-report format, digest, exclusions).
