### Fixed

- **A product webhook no longer brings an archived product back to Sync Exceptions.** A product that is Archived in IMS and not published in WooCommerce is now left out by the product webhook as it is by the product sync, and the activity log names it. A published one is still reported.
