### Partial refunds are respected by pegs and two figures

- A peg to a purchase order no longer holds received stock for refunded units or for a fully refunded order, and ends once nothing more is owed on the order line. It does not end while refunded shipped goods are still on their way back.
- Creating a peg counts refunded units the same way as the rest of IMS: units that shipped and came back no longer reduce what can be pegged.
- Inventory Stats, Stock Allocations: **Pending Orders** no longer counts an order whose line for the product is fully refunded, or a fully refunded order.
