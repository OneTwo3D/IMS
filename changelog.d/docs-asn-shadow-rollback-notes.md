### ASN shadow rollback and known-limit notes (docs)

- Documents that a rollback past 5.6.0 reopens discarded held unknown-ASN booked-in events, with the pre-rollback check and the close-out update (processedAt set), and that migration `20261208120000_wms_receipt_event_discarded_status` must not be reverted.
- Documents the known limits while ASN creation is held: the fixed 14-day receipt window and other IMS-side inbound aligned down before the warehouse books it in.
- Removes an unused import. No behaviour change.

Docs: updated `docs/mintsoft.md` and `docs/installation.md`.
