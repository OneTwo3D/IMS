### Refunds: the journals of an unfinished refund are not posted twice after data retention (accounting)

- A refund still marked for retry keeps its posted accounting entries past the retention period, with their content cleared, until it is finished. Before, data retention removed them and "Retry Accounting" sent the COGS, unearned revenue and allocation reversals to the ledger a second time.
- A refund that already has its credit note: its row under Sync > Exceptions says so and no longer asks for a posting by hand, also when somebody had taken it. If that row cannot be closed, the retry reports the failure and can be used again. The activity log no longer counts a credit note that the retry did not queue.
