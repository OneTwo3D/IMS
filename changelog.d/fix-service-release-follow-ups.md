### Follow-ups to releasing Unearned Revenue on orders with nothing left to ship (accounting)

- The warning about Allocated Inventory that could not be closed now gives the right entry for each case: the allocation journal posted, not posted, or posted in part. It also says to post only the difference when an earlier figure was already corrected.
- A refund can no longer be deleted when that would leave an order marked as shipped still owing units that were never sent.
- The nightly batch no longer fails when a very large number of orders are partly refunded and waiting.
- Changing a product between Simple and Non-Inventory is no longer refused because of an order that has another line only partly refunded. It is now refused, in either direction, where a partly refunded order with a shipment still to be journaled would have its revenue held back: making the product stock-tracked while a line for it is not refunded in full, and making it Non-Inventory while it is the order's only goods.
- The accounting check no longer reports a missing reversal for a refund made before the order's first nightly batch, unless booked goods came back.
