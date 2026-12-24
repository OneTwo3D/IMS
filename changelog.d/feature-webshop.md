### Cart engine (built, switched off)

- Two administrator switches, `cart_engine_enabled` and `cart_comparison_enabled`, both off by default and set with `npm run settings:set`. The comparison switch needs the engine switch on. No screen or scheduled job uses them yet, so nothing changes.
- Lint and a test stop the rest of the IMS library code from depending on the cart engine.
- A first skeleton of the quote calculation and its types, described in `docs/cart-engine.md`. It cannot price a basket yet.
