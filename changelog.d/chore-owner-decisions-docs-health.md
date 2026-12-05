### Owner decisions: delete-guard docs, TaxRates Status, accounting-events health, refund release wording (fix)
- Help docs: an order whose sales-invoice posting was refused cannot be hard-deleted while that refusal is outstanding; cancel it instead. A test pins the cancelled-order case.
- The Xero TaxRates read now requires the response `Status` (it was checked only when present). A body without it is refused as a whole and the previous good snapshot is kept.
- The accounting-events health check no longer counts PENDING events mirrored from a queued sync row created before the Xero live-from instant (those are never delivered by IMS); failed events stay counted.
- Wording only: a refund on an order whose other shipment was dispatched releases the refunded units' unshipped reservation automatically; only the repack reopen is a dead end. Help docs, the repack dead-end message and stale code comments corrected.
