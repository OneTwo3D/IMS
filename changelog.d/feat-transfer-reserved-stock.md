### Transfers can move reserved stock after a confirmation (inventory)
- A warehouse transfer may take units that are reserved for sales orders, as long as they are on hand. Saving or dispatching it shows the units short and the orders that would lose their reservation, and asks for confirmation; dispatch releases just enough (newest orders first) in the same step, and records it on each order, which then shows as a backorder.
- Orders already sent to the warehouse, with a picked, packed or shipped shipment, or already posted to the accounts are never released; the transfer is refused and names them.
- The Qoblex delta sync releases the reservations itself for a transfer already completed in Qoblex, and names the orders in its report.
