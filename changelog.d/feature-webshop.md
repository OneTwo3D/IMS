### Cart engine (built, switched off)

- Two administrator switches, `cart_engine_enabled` and `cart_comparison_enabled`, both off by default and set with `npm run settings:set`. The comparison switch needs the engine switch on. No screen or scheduled job uses them yet, so nothing changes.
- Lint and a test stop the rest of the IMS library code from depending on the cart engine.
- A first skeleton of the quote calculation and its types, described in `docs/cart-engine.md`. It cannot produce a complete quote yet.
- Cart lines are priced from the GBP list or sale price, and in another currency at the exchange rate plus a per-currency surcharge (`cart_currency_surcharges`, a reserved setting with no screen yet). The surcharge does not touch the accounting rate.
- A sale price counts only when it is below the list price, a rate of zero or less counts as no rate, and a negative price refuses the line.
- The quote applies discount rules (simple, quantity tiers, buy X get Y) as the shop does. Rules are not yet read from anywhere, so nothing changes.
- Buy X get Y rules count each basket line or the filtered lines together, as the shop's rule says; a rule with a date that cannot be read makes the quote incomplete instead of being dropped.
- The quote applies coupons (percent, fixed basket, fixed product, free shipping) as the shop does, checks expiry, spend limits including VAT and product restrictions, and keeps store credit for payment. Coupons are not yet read from anywhere, so nothing changes.
- Read-only WooCommerce reads for the cart engine: discount rules, customer roles, coupons, free-shipping methods and leftover fixed currency prices. Nothing calls them yet. Of a discount rule's conditions only the cart-products and user-role ones keep their options, so coupon codes and customer data stay in the shop. Rules, roles and fixed currency prices need onetwoInventory Helper 1.6.0 on the store, which the owner installs; the IMS release does not.
- From onetwoInventory Helper 1.6.0 no answer of its signed read routes may be cached; IMS also gives each request for the two older routes an address of its own, so a page cache cannot serve a signed answer to anyone else.
- The cart engine can turn the shop's discount rules, coupons, customer roles and store credit into its own facts, and compare the currency surcharge and free-shipping settings with the shop. A rule or coupon it cannot reproduce exactly is refused. Nothing calls this yet, so nothing changes.
