### Allocation reversal cap: retry-owing refund relief (accounting)
- Fixed: an allocation reversal after a shrink now counts the recorded Allocated Inventory relief of a refund that still owes its accounting, so the credit can only be lower than before, never higher. Reversals of the whole open debit still refuse while any relief is unreadable. Added tests for these cases.
