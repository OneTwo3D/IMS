### Stock adjustment switch follow-ups (inventory, settings)
- Turning on `stock_adjustment_reason_cost_required` now asks for a mapped inventory account and an active reason with an account only when stock-adjustment journals would actually post (the same test the adjustment itself applies), instead of whenever Xero sync is on. With the inventory-adjustment sync type off, nothing is required. A reason account is judged by the same test as on the write path.
- The dry run now lists active adjustment reasons that have no account and says whether an active "Stock count" reason exists and is mapped.
- The warehouse-system write-off advice only says the inventory account is unmapped when the journal would post, so it no longer advises a manual adjustment while align-down proceeds.
