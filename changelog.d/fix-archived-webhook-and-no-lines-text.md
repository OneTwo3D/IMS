### Fixed

- **A product webhook no longer brings an archived product back to Sync Exceptions.** A product that is Archived in IMS and not published in WooCommerce is now left out by the product webhook as it is by the product sync, and the activity log names it. A published one is still reported.
- **Giving up on the despatch of an order without lines no longer blames missing stock.** The recorded text says that the order has no lines.
