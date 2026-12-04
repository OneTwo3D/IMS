### Fix: a re-allocation shrink after a dispatch or refund no longer over-credits Allocated Inventory
- The Allocated Inventory reversal raised when a re-allocation removes units from an order was capped only by what earlier reversals had already credited back. It now caps at the order's true open balance: the recorded allocation debit less every journaled shipment's relief, every earlier refund's relief and every earlier reversal. A shrink after part of the order shipped or was refunded can no longer credit back pounds that were already relieved (which drove the Allocated Inventory account negative). The refund path and the reversal now use the same shared calculation.

Docs: help-docs/xero-sync.md (re-allocation reversal cap).
