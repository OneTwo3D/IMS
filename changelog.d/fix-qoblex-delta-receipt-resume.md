### Fixed

- Qoblex delta sync: a goods receipt that was booked in IMS but not marked as synced (the run stopped in between) is now recognised on the next run and marked as synced without booking it again, also when it completed the purchase order. If the booked receipt no longer matches Qoblex (order, lines, quantities or warehouse), the record fails and asks for a person to reconcile it.
