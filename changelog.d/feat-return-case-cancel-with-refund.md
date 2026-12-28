### Return cases: cancel with refund in one step, and store credit (switched off) (sales)

Nothing differs while `return_cases_enabled` is off. No migration. Nothing calls the new step yet: no button and no route.

- A new library step for the webshop opens a case, approves it and makes the refund in one database transaction. If anything is refused, nothing is left. Units that may be at the warehouse leave the case waiting for the confirmation, with no refund.
- A case refund can be given as store credit, in whole or in part. The store credit part is its own settled refund with an ordinary credit note number and raises no shop task; the money part waits to be paid. Store credit is refused for WooCommerce orders.
- The money part of a split refund is requested right after the store credit part. If it cannot be made, the case keeps it as owed, IMS tries again by itself, and a person can drop it.
- A case the webshop refunds is not refunded from the page without its steps unless a person confirms that; the confirmation is recorded.
- A refund request a person withdrew is not made again by the webshop: it is told so, and its steps do not run a second time for the case.
- An automated cancellation of an order with a money part still owed is not refused; it raises an operator task with the amount.
- Money still owed by a case counts as claimed by it.
- The work that follows a refund (accounting, stock sync, notices) is now one function, used by the refund action and by the case steps.
