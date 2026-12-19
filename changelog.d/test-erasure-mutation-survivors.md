### Erasure tests kill the surviving mutants of the raw-payload mutation pass (tests)

- New concurrency-tier tests for the GDPR erasure code, each proven by applying the mutant by hand and watching it fail: the returns-sync error log of a return an erasure marked (no payload, class-only reason), the customer tombstone carrying the erasure's own time, a retired order obligation being reopened (and an order IMS holds never getting one), the raw sweep of a customer with no imported orders, and the return-record-log and return-event rechecks that fail the erasure when a row is left raw.
- Tests only: no behaviour change.

Docs: none — tests only; no code, docs/ or help-docs/ page changes behaviour.
