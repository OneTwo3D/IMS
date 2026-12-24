### Allocated Inventory stays right after a refund

- Releasing stock after a refund could reverse the refunded units' Allocated Inventory a second time, leaving the account short once the rest of the order shipped.
- A refund of an order line that had grown, moved warehouse or been released before could relieve the wrong amount.
- A full refund could fail to record its accounting when the line had shrunk and grown again, or when a cost had been revalued since the units were reclassified.
- A refund of units that have not shipped now takes their cost from the newest stock set aside for the line, not the oldest.
- A new daily accounting check reports a finished, refunded order that still holds an Allocated Inventory amount.
- Orders already affected are not repaired.
