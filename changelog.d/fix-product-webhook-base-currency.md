### Fixed

- A WooCommerce product webhook no longer stores a shopper's currency as the base price, or WooCommerce's own title as a variation's name: IMS reads the product from WooCommerce (a variation's parent with its variations) and imports that.
- **Sync Products Now** is switched off and refused while the product direction is IMS to WC, so it can no longer overwrite IMS product data when IMS is the master.
- The **Reset cached IDs** question now says that an ID comes back only when a later sync reaches the product.
