### Fixed

- **An order still being built in the shop is no longer imported empty.** An unpaid WooCommerce order with no lines (for example one being typed into the shop admin) is left out until a later delivery brings it with its lines, instead of becoming an IMS order that stays without lines and can never be shipped.
