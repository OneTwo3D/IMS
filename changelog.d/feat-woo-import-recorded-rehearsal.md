### WooCommerce initial-import rehearsal: replay a recording of the real store

- New `npm run record:woo-store`: records the open orders (processing, pending, on-hold), the products their lines name and the tax-rate table from the real store with GET requests only, replacing every personal value before anything is written (a final scan refuses to write if one survived).
- `npm run rehearse:woo-import -- --recorded <file> [--accounting xero]` replays that recording through the real initial-import code in a throwaway database and reports, with counts only, the points the synthetic rehearsal could not verify: the page past the last, payload quirks, Customer rows, product links, tax-rate ids, the accounting queue and the status selection.
- Docs: docs/installation.md ("Replaying a recording of the real store").
