### Fixed

- While an EU withdrawal request is not approved, a staff status change to **Shipped** is now refused from every status. Before, moving an On Hold order to Allocated and then to Shipped got round the hold. Orders whose parcels have all physically left are still closed by the dispatch itself.
- The refusal now names the remedy after a rejected request: **Release withdrawal hold**.
- Finishing a shop order after an approved withdrawal writes a warning on the order to check its status in WooCommerce, and a second one if its tracking numbers could not be sent.
- A finished order whose withdrawal was approved no longer shows the **Withdrawal hold** badge or its release button.
