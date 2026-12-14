### Outbound shadow record compaction: follow-ups from review (settings)
- The compaction now keeps the summary keys listed in one constant (`SHADOW_SUMMARY_KEPT_KEYS`), and a new guard test scans every reader of the shadow table and fails if one filters on a key that compaction clears.
- A compaction failure is logged as a warning in the activity log and no longer skips the rest of the nightly cleanup. When a destination's 6-month count is cleared (rollback, lost grant, missing confirmation or enforcement switched off) a warning says so once, so a permanent stop is visible.
- New partial index on not-yet-compacted shadow rows (additive migration); the confirmation reader is shared with the producer path.
- Help (Settings): a rollback is only noticed if it spans a nightly run.
- Tests: WooCommerce and Mintsoft open paths, one step live and another held, re-recording work onto a compacted row; the database test no longer touches rows outside its own probe rows.
