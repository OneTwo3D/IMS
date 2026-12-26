### Allocated Inventory rounding records, and closing an order with a withdrawal request (accounting, sales)

- The record of a reservation removal worth less than half a penny is now kept permanently. It was cleared after the INFO retention period (30 days by default), after which emptying the order's reservation no longer closed the remaining pennies or pounds on Allocated Inventory, and replacement units were not reclassified.
- The text of that record no longer says the amount will be included when the balance is closed: it may stay.
- **Close without refund** is no longer offered, and is refused, while an EU withdrawal request on the order is not approved. After a rejected request, use **Release withdrawal hold** first.
