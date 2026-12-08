### Parallel-run ASN follow-ups (Mintsoft, accounting)

- The align-down hold for a part-received purchase order while ASN creation is held now keys on the warehouse chosen on each receipt line (and the quantity received there), not on the order's destination warehouse or a status list.
- A booked-in event for an ASN IMS does not know while ASN creation is held is now listed in Integrations > Exceptions, and an Admin can discard it (audited; nothing is applied to stock and nothing is written to Mintsoft). A discarded event is not retried, not dead-lettered when ASN creation goes live, and a redelivery of it is a duplicate.
- Docs: docs/mintsoft.md (align-down gate for held ASN creation; the "ASN UNKNOWN WHILE CREATION HELD" state and its discard) and help-docs/warehouse.md.
- Database: one migration widens the processing-status CHECK on `wms_inbound_receipt_events` to also allow `DISCARDED` (a strict superset of the old set, so not purely additive; an older build never writes the new value).
