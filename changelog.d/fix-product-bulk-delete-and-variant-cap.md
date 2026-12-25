### Linked products are not deleted, and variant generation is capped (inventory)

- Bulk **Delete** and **Delete Variant** no longer delete a product that is linked to WooCommerce. Bulk delete skips it, deletes the rest, and lists the skipped SKUs by reason; set a linked product to End of life instead.
- **Generate Variants** now refuses more than 500 combinations, both on the server and in the on-screen preview, before building any of them. It also refuses an attribute that has no values.
