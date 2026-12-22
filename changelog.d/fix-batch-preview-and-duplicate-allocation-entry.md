### Daily Batch preview and allocation activity

- Fixed: the Daily Batch preview now lists what the same run hands from one step to the next: orders it defers then reclassifies (A2), their shipments and those of orders it stamps (Group B), shipments that left before payment (cost only), and the release that takes the place of an order refused for a negative cost basis. Orders the run will refuse for a negative cost basis are left out and named above the figures. What the batch posts is unchanged.
- Fixed: repeating a stock booking (for example two overlapping retries) no longer writes a second "Auto-allocated" Activity log entry. An entry is written only when the run changes the order's allocation. Stock and allocations are unaffected.
