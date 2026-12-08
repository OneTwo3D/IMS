### Parallel-run ASN follow-ups (Mintsoft, accounting)

- The align-down hold for a part-received purchase order while ASN creation is held now keys on the warehouse chosen on each receipt line (and the quantity received there), not on the order's destination warehouse or a status list.
- A booked-in event for an ASN IMS does not know while ASN creation is held is now listed in Integrations > Exceptions, and an Admin can discard it (audited; nothing is applied to stock and nothing is written to Mintsoft). A discarded event is not retried, not dead-lettered when ASN creation goes live, and a redelivery of it is a duplicate.
- The nightly Allocated Inventory reversal retry now skips an order whose whole A2 debit was durably shadowed, whatever phase it was raised in, with one summary line instead of a refusal per order every night.
- Docs: docs/mintsoft.md (align-down gate for held ASN creation; the "ASN UNKNOWN WHILE CREATION HELD" state and its discard) and help-docs/warehouse.md.
