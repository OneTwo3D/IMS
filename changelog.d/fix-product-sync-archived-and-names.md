### Fixed

- **An archived product no longer comes back to Sync Exceptions when its draft is edited in the shop.** A product that is Archived in IMS and not published in WooCommerce is now also left out when the product sync reads it because it changed, and the activity log names it. A published one is still reported.
- **A product name with `<`, `>` or `&` reaches the shop as text.** When IMS sends a name to WooCommerce these characters are written as HTML codes, and a shop name that already reads as the IMS name is not written again.
