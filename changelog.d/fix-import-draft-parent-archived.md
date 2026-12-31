### Archived products stop coming back in the nightly shop conflict re-attempt (WooCommerce)

- A stored product conflict is no longer re-imported when the product is Archived in IMS and not published in the shop. It leaves Sync Exceptions and the re-attempt list, and the activity log names it.
- If the shop product is published again, the normal product sync imports it and reports the conflict again. Nothing is dropped when the shop cannot be read, and conflicts of products that are not archived are handled as before.
