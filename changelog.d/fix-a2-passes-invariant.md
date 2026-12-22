### Allocation pass history check and duplicate-reference scan (accounting)

- The allocation pass history check now judges each page of orders as it reads it instead of holding every order with an allocation debit in memory.
- It no longer uses the order creation date as the staging date. An older order with a recorded debit, no pass history and no staging date is now its own critical finding that says the staging time cannot be established, instead of being counted as expected pre-migration data.
- The warning for a short history on an older order no longer states that the single writer was bypassed; it names both possible explanations.
- The reconciliation duplicate-reference check now has a matching index on accounting sync logs and each of its pages seeks to where the last one ended, instead of sorting the whole set again.
