### Refunds: a credit note is never sent a second time (accounting)

- "Retry Accounting" on a refund that already has its credit note recorded no longer queues it again after data retention has removed the old sync entry. The same applies when WooCommerce sends the same refund again. The other entries the refund still owes are queued as before, and an open row for that credit note under Sync > Exceptions closes.

Docs: none — a fault is corrected; no screen, setting or step changes.

### Orders: tracking after an approved withdrawal; the amount of a shadowed closing reversal

- An order with an approved EU withdrawal that becomes Shipped because a parcel is recorded again, or a warehouse despatch is retried, now sends its tracking numbers to WooCommerce, and says so on the order if that fails. The shop order's status is not changed.
- Parallel run: when the last units of an order were worth less than half a penny and a penny was still open, the recorded (shadow) Allocated Inventory reversal showed £0.00. It now shows the amount closed. Nothing was or is sent for it.
