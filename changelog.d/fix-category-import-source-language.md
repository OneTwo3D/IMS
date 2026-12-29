### Shop categories are imported in the source language only (WooCommerce)

- On a shop with translations (Polylang) IMS no longer makes a category for every language. Only the source language (English unless the `wc_source_language` setting says otherwise) becomes IMS categories; the other languages lead to them.
- The product pull and product webhooks no longer create an IMS product from a shop product in another language. Existing products are updated as before.
- Categories made from translations before stay until removed with `scripts/cleanup-translated-wc-categories.ts` (dry run unless `--apply <code>`, with the code of the dry run whose list was read; keeps anything in use or touched by a person).
- Shops without translations are not affected.
