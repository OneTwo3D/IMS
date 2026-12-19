### Allocated Inventory opening journal: coverage counts only once it has posted (Xero)

- An opening journal's orders were treated as covered as soon as the journal was queued. If its sync row was then cancelled or never posted, planning dropped those orders, a second apply was refused and the nightly missing-opening check went quiet, so a later shipment could credit Allocated Inventory with no matching debit. Orders now count as covered only once the journal is confirmed posted. Until then they stay in the dry run and in `allocated_inventory_opening_journal_missing`, which now names the journal's state (queued, failed, proven never posted, unproven).
- A journal proven never to have posted (cancelled before any remote call, or verified absent) can be replaced by a new apply, in one locked transaction, so there is never a second live journal; a second apply is still refused while the first is queued, failed, unproven or posted. A posted journal behaves as before.

Docs: help-docs/xero-sync.md ("Allocated Inventory opening journal").
