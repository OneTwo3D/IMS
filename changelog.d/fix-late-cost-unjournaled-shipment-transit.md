### Xero daily batch: late landed cost on sold units of a not-yet-journaled shipment now clears Stock in Transit (accounting)
- A freight order or additional cost landing after some units were sold, while their shipment was not yet journaled, left the sold units' share of the freight in Stock in Transit: the revaluation handed the share to the daily batch, which credited only Allocated Inventory (or Inventory). The shipment journal now also credits Stock in Transit for that share (debits it for a decrease), matching what a journaled shipment's revaluation already posts, and records the matching Stock in Transit sub-ledger movement.
- When the late cost landed before the order's inventory reclassification, the journal also debits Inventory for the share the reclassification over-relieved, so Inventory, Allocated Inventory and Stock in Transit all end at the right balance.
- Shipments with no late cost, shipments already journaled and sites without a Stock in Transit account post exactly as before. Adds two nullable columns on shipments (no backfill).

Docs: help-docs/xero-sync.md (Group B section).
