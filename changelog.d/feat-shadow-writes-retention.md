### Outbound shadow records are compacted 6 months after a destination's writes go live (data retention)
- The nightly data-retention job now **compacts** rows of `outbound_shadow_writes` (the record of what IMS would have written while its outside writes were held off). Rows are never deleted: the order-delete guard, refund relief, the double-post guard and the warehouse lookup keep reading them. A compacted row keeps every field those readers use and loses only the extra summary detail.
- The 6 months count from the first night the destination's writes are observed open (the producer's own egress verdict, including the owner's confirmation that the old writer stopped). The stamp is removed if the destination goes back to held, so a re-grant starts the 6 months again. Batches of 1,000.
- New nullable column `outbound_shadow_writes.compacted_at` (additive migration).
- Help: Settings > Data Retention explains this and gives a query to count the rows.
- Tests: cut-off, egress and batching unit tests; a DB test proving every reader answers identically for original and compacted rows.
