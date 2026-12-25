# Cart replay cases

Every `*.json` file here, and in the directory `CART_REPLAY_REAL_DIR` names, is replayed by `tests/domain/cart/replay.test.ts`: each case is one WooCommerce order that the cart engine quotes offline, and the quote
has to match the order to the penny on all seven parts (line prices, discounts, shipping, duty, fees, VAT, total). The test fails when the directory holds no case.

**This repository is public.** Everything in this directory is invented: no real order number, customer, coupon code, product cost or price list. `synthetic.json`
is written by hand; the sums of each case are in its `sum`.

**Cases from recorded orders are never committed.** A recording holds the shop's prices and discount rules. Keep the case files in a directory outside the
repository and run the test with `CART_REPLAY_REAL_DIR=<directory>`; the test refuses a directory inside any git work tree (symlinks followed), and a file here that says `real`.

## A file

- `recording`: a recording of schema 2 (`lib/ops/woo-recording.ts`), as `scripts/record-woo-store.ts` writes it.
- `settings`: what a recording does not hold, such as the free shipping methods (`ReplaySettings` in `lib/domain/cart/comparison/from-wc-order.ts`).
- `cases`: `name`, `orderId` (an order of the recording), `sum`, and `skip` where the order is expected to be skipped for that reason. A hand-written case may give its own `rules`, `coupons` and `settings` in place of the file's.
- A file of `CART_REPLAY_REAL_DIR` counts as recorded orders. With any such file, every rule type (simple, bulk, buy X get Y) and every coupon type (percent, fixed cart,
  fixed product, store credit) needs a real case with computed discounts. The set discount is left out: no paid order used it.

## How a case is replayed

The exchange rate, the VAT rounding rule, the VAT-exempt status, the customer's roles and the store-credit balance also come from the order, so a case does not test those.

A case is an order as the shop prices it, so a product on sale with a discount rule is treated the shop's way here: the sale price is dropped. The engine itself
charges the lower of the two (`docs/cart-engine.md`).

Recorded prices, recorded shipping and the recorded duty fee; discounts are **computed** from the recording's rules and coupons. A case whose rule or coupon
was edited after the order says `"discounts": "recorded"` with a `reason`.

## Differences that are expected on real orders

They are left visible: nothing is rounded away or tolerated.

- An order later updated through the REST API had its VAT calculated again and rounded per line, so its stored total can be 1p to 3p away from what the
  customer paid. `paidTotalOf` gives what the gateway says was paid, where it can be read.
- EU fee amounts and thresholds on an order in a currency other than EUR: the shop used its exchange rate with the markup, the engine uses the plain rate.
- Under the EU low-value scheme the duty is always the engine's own flat duty, whatever the order was charged.
- A recording holds no EU fee, duty or threshold settings. Without them the engine's defaults are used, which need not be the shop's: state them in `settings`.

- A fee that is neither a duty fee nor a handling fee is not reproduced, so the fees and total differ by it.
- The threshold rate comes from the order (`_o3d_ioss_fx_rate`). A GBP order to the EU without it is `incomplete: no_exchange_rate`.
- A product on sale when ordered whose sale has since been removed from the shop is replayed with the sale price as its regular price, so rules that exclude sale items or work from the regular price judge it wrongly. An ended sale cannot be detected.

- Where the order stores line amounts with more than 2 decimals, the recorded coupon discount of a line is rounded to pennies.
- A cart rule with neither a cart label nor a title can be read differently by the replay and by the live rule reader.

Store credit partly spent in another currency: the shop deducts a wrong amount. The order is compared on its seven parts, which are all before credit; no case
may take the shop's remaining balance after such a spend as the expected value.
