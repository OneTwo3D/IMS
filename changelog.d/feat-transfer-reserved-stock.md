### Transfers can move reserved stock after a confirmation (inventory)
- A warehouse transfer may take units that are reserved for sales orders, as long as they are on hand. Saving or dispatching it shows the units short and the orders that would lose their reservation, and asks for confirmation; dispatch releases just enough (newest orders first) in the same step, and records it on each order, which then shows as a backorder.
- An order already sent to the warehouse is released with an extra warning and a "Stock moved" warehouse task. IMS changes nothing at the warehouse, and does not reallocate, amend or send that order until the task is marked done.
- Orders with a picked, packed or shipped shipment, or already posted to the accounts, are never released; the transfer is refused and names them.
- The Qoblex delta sync releases the reservations itself for a transfer already completed in Qoblex, and names the orders in its report.
