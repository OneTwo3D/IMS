# Cart replay cases

Every `*.json` file here is replayed by `tests/domain/cart/replay.test.ts`: each case is one WooCommerce order that the cart engine quotes offline, and the quote
has to match the order to the penny on all seven parts (line prices, discounts, shipping, duty, fees, VAT, total). The test fails when the directory holds no case.

**This repository is public.** Everything here is invented: no real order number, customer, coupon code, product cost or price list. `synthetic.json` is written
by hand; the sums of each case are in its `sum`.

## A file

- `recording`: a recording of schema 2 (`lib/ops/woo-recording.ts`), as `scripts/record-woo-store.ts` writes it.
- `settings`: what a recording does not hold, such as the free shipping methods (`ReplaySettings` in `lib/domain/cart/comparison/from-wc-order.ts`).
- `cases`: `name`, `orderId` (an order of the recording) and `sum`. A hand-written case may give its own `rules`, `coupons` and `settings` in place of the file's.
- `real: true` on a file of recorded orders. From the first such file on, every rule type (simple, bulk, buy X get Y) and every coupon type (percent, fixed cart,
  fixed product, store credit) needs a real case with computed discounts. The set discount is left out: no paid order used it.

## How a case is replayed

Recorded prices, recorded shipping and the recorded duty fee; discounts are **computed** from the recording's rules and coupons. A case whose rule or coupon
was edited after the order says `"discounts": "recorded"` with a `reason`.

## Differences that are expected on real orders

They are left visible: nothing is rounded away or tolerated.

- An order later updated through the REST API had its VAT calculated again and rounded per line, so its stored total can be 1p to 3p away from what the
  customer paid. `paidTotalOf` gives what the gateway says was paid, where it can be read.
- EU fee amounts and thresholds on an order in a currency other than EUR: the shop used its exchange rate with the markup, the engine uses the plain rate.
- A recording holds no EU fee, duty or threshold settings. Without them the engine's defaults are used, which need not be the shop's: state them in `settings`.

Store credit partly spent in another currency: the shop deducts a wrong amount. The order is compared on its seven parts, which are all before credit; no case
may take the shop's remaining balance after such a spend as the expected value.
