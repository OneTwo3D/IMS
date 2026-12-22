### Connector check and operator messages (sales, stock, operations)
- A Mintsoft connection check with an unrecognised auth mode or unreadable settings now answers with a failure message instead of an unhandled error. The message does not quote the stored value.
- WooCommerce invoice note: when the store sends no page-count header, the order's notes are now read until nothing new comes back before a note is added, so a note beyond the first page is found instead of added twice.
- Allocated Inventory debit messages (order allocation edits and rebalancing) now say that the amount is the total of every daily-batch pass and that the journal named is the latest pass's only. No accounting decision changes.
