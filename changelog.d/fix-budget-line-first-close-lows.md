### Returns inbox first close: runbook, test and transaction limits (sales, integrations)
- The returns inbox help now says a mistaken first close cannot be undone in the app and needs a data fix by an administrator; the steps (a read-only check that no refund was made since, then a guarded update) are in a new ops runbook.
- Changing a returns inbox status that runs into a busy database now answers "the database was busy, nothing was changed, try again" instead of failing with an error; the edit's transaction has the same limits as its neighbours.
- The Xero call-budget "held in bucket" line now prints the number of calls actually moved into the new hour (only the unsent ones), and the give-back warning points at the last such line for that bucket.
- Tests: the real status action with a close status now proves the first close is stamped inside the transaction.
