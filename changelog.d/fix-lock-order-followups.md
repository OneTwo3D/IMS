### Stock/allocation lock-order follow-ups (fix)
- The two order_allocations row lockers lock `ORDER BY id` again, matching the Xero allocation-record locker and their docstring; the ("productId","warehouseId") order stays for stock_levels only.
- Transfer create/update validation and manufacturing start/complete now take their stock_levels rows in the shared ("productId","warehouseId") order before the per-row checks, removing a deadlock window against allocation and dispatch. No other behaviour change.
- Docs: none — internal database lock ordering only; no operator-visible behaviour or setting changes.
