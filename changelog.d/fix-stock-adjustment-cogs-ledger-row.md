### Stock adjustments on the cost of goods sold account no longer upset the nightly COGS check

- A stock adjustment, scrap or priced return restock whose reason uses the COGS account now records the amount in the COGS sub-ledger. Before, the nightly check reported each such journal as a difference between IMS and Xero.
- The independent check against the queued journals now covers these journals. Journals queued before this change are not read, and nothing is backfilled.
