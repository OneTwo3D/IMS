### Smaller older findings (WMS, export)

- Mintsoft stock sync: a surplus covered by an open **transfer** ASN with units still to land is now reported as a receipt-timing difference (`RECEIPT_TIMING_CONFLICT`), as a purchase-order ASN already was. Its stock difference alert therefore waits 24 hours. Only as many units count as the transfer can still receive.
- A QuickBooks token left by the retired connector cannot be revoked from any screen; `docs/architecture.md` now gives the command that removes it.
- Refunds: if credit note posting is switched on while a refund is being recorded, the credit note is no longer queued without the posted-VAT check. The refund is marked as needing accounting retry; **Retry Accounting** checks and queues it.
