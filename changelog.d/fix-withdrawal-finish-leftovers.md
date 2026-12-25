### Fixed

- While an EU withdrawal request is not approved, a staff status change to **Shipped** is now refused from every status. Before, moving an On Hold order to Allocated and then to Shipped got round the hold. Recording an already shipped parcel as shipped again, and a retried warehouse despatch, no longer ship such an order either; after an approval they do, without asking WooCommerce to complete the shop order.
- The refusal now names the remedy after a rejected request: **Release withdrawal hold**.
- Finishing a shop order after an approved withdrawal writes a warning on the order to check its status in WooCommerce, and a second one if its tracking numbers could not be sent.
- A finished order whose withdrawal was approved no longer shows the **Withdrawal hold** badge or its release button.
