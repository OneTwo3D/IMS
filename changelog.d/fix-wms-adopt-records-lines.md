### Warehouse order adopted after an unrecorded create: its lines are proved and recorded (WMS)

- When a warehouse create had no recorded outcome and the warehouse already holds the order under IMS's own reference, the sweep now also reads that order's lines (read only) before linking it. If they are exactly the lines IMS would send (SKU and quantity, per SKU), the link records them as what was sent, so amendments, the no-refund close, the leftovers action and the refund-remainder task treat it like an order IMS created itself (previously an adopted link carried no record and the close and leftovers paths refused it for ever).
- If the lines differ, or cannot be read, nothing is linked: the order stays "Create outcome unknown" with the difference on the row and an audit entry, never SYNCED. An unreadable answer is retried by the next sweep.
- A connector that cannot read order lines no longer adopts. The operator Replay action and the switchover take-over still bind with no line record (unchanged; follow-up).

Docs: help-docs/warehouse.md, "Create outcome unknown".
