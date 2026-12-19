### WooCommerce product pull can be told never to create certain SKUs (WooCommerce sync)

- New setting **Never create these SKUs from WooCommerce** (Sync settings, Product Sync; `wc_product_pull_excluded_skus`, one SKU per line). The product pull and the product webhook no longer create an IMS product for a listed SKU: a listed variable product is skipped with all its variations, a listed variation is skipped on its own. Matching ignores case and surrounding spaces.
- The list stops creation only. A listed SKU that already exists in IMS is still updated.
- A skipped item counts as skipped, not as an error, so it does not hold the sync position. Each run that skipped anything logs one info line with the count. An empty list changes nothing.

Docs: `help-docs/woocommerce.md` (Products the pull must never create).
