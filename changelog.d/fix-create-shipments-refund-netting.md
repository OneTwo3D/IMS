### Create Shipments no longer takes a refund off twice (sales)

- After a partial refund of units not yet shipped, the reservation release reduces the order's allocation. Create Shipments then subtracted the refunded quantity from that reduced allocation again: an order of 5 with 1 refunded drafted 3, not 4, and then reported everything as covered. It now removes only what the allocation holds above what the order is still owed.
- An order left short by this needs no data repair: press Create Shipments again to draft the units still owed (a pending draft is rebuilt; if the short shipment has already been dispatched, the remainder is drafted on its own).
