### Outbound shadow records are now pruned 6 months after the switch to live writes (data retention)
- The nightly data-retention job now deletes rows of `outbound_shadow_writes` (the record of what IMS would have written while its outside writes were held off). Rows are kept for the whole held-off phase and for 6 months after a destination's writes went live; nothing is deleted while the hold is on or when the switch date cannot be read. The cut-off counts from the later of the row's last update and the destination's live-from date. Deletes run in batches of 1,000.
- Help: Settings > Data Retention gains a note on how many rows to expect and a query to count them.
- Tests: unit tests for the cut-off logic and the batching.
