### Fixed

- A partly shipped order whose EU withdrawal request was approved can now be finished with **Mark as shipped**, once nothing is owed, no refund is waiting and no parcel is open. Before, the button was offered and always refused. IMS does not ask WooCommerce to complete such a shop order or to take it off hold.
- While a withdrawal request is undecided, the order page now says why **Mark as shipped** is not offered.
- Marking an order as shipped drops an order confirmation that was still waiting for the order to be released, so it cannot be sent after despatch.
- When finishing releases a hold, the shop is asked to take the order off hold before it is asked to complete it.
