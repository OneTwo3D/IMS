### Allocated Inventory stays right when allocations are changed by hand

- Reducing, moving or removing an allocation after the daily batch had reclassified it left the removed units' cost in Allocated Inventory. It is now reversed.
- The automatic release of allocations after a stock decrease had the same fault and is fixed too.
- Units added by hand, or allocated again after an order was deallocated or emptied, are now reclassified by the next daily batch.
- Balances already left behind are not repaired.
