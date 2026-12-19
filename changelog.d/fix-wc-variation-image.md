### WooCommerce variation images (product sync)
- The WooCommerce product pull now imports variation pictures. WooCommerce sends a variation's picture as a single `image` object, not an `images` list, so the importer never found it and left the IMS image empty. A variation with no picture still keeps the image already stored in IMS.

Docs: none — internal sync fix; the existing product image field simply starts filling for variations, no operator workflow changes.
