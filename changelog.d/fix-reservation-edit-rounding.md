### Allocated Inventory after reservation edits

- Removing units that cost less than half a penny each, one at a time, no longer leaves their pennies on Allocated Inventory or stops later units of the order being reclassified.
- When a re-allocation drops one product or line and reserves another in the same step (for example a line refunded before shipping while a waiting line takes its stock), the newly reserved units are now reclassified by the next daily batch. Previously they were not, and Allocated Inventory went below what was still reserved.
- Balances already left behind are not repaired.
