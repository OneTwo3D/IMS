### WooCommerce invoice note: a rejected write is no longer reported as success (Xero sync)
- The WooCommerce invoice-note push now treats any error returned by the note POST or the link-meta PUT (an HTTP 4xx/5xx, an unconfigured store, or a hold refusal) as a failure. Before, only a held write failed; an HTTP error left the Xero `WC_INVOICE_NOTE` row marked SYNCED with the note or meta lost.
- The failed row stays retryable through the existing Xero sync retry, no "note written" marker is saved, and a warning (`wc_invoice_note_failed` / `wc_order_meta_failed`) is added to the order's activity log.

Docs: none — no new screen or setting; a failed note shows as an ordinary failed sync row.
