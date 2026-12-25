### A refund waits for every journal of its order that can still post (sales, accounting)

### Fixed

- A refund recorded or retried while a journal of its order had not posted yet (a nightly accounting batch, an allocation reversal or an earlier refund's reversal) could finish without reversing part of Allocated Inventory, leaving that value in the account. Such a refund now waits, from the moment it is recorded, and IMS finishes it after the journals have posted. A journal that can never post is not waited for.
- A refund that is waiting is shown as a warning, not an error. A chargeback that waits, and the accounting checks, treat it as handled only where its credit note has been queued; a retry that has to wait queues a credit note that was missing.
- Repeating **Retry Accounting** with the same outcome no longer adds another activity entry each time.
