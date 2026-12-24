# Cart engine

## Purpose

The IMS's own basket arithmetic for a future webshop: from a basket, a customer, addresses and codes it works out a **quote** (lines, discounts, shipping, VAT, duty and fees, total, amount due) that can be explained line by line. It is built in stages and **switched off**. No page, job or screen uses it yet, and the calculation is a skeleton: it cannot produce a complete quote.

Code is in `lib/domain/cart/`. It may import IMS domain code; no other code under `lib/` may import it (lint and a test enforce this).

## Pure and impure parts

`computeQuote(input, facts)` (`quote/compute-quote.ts`) is pure. It reads no database, calls nobody and changes neither argument, so any quote can be replayed from stored facts. Everything from outside (products, prices, exchange rates, rules, coupons, shipping options, duty, balances, the business identifier check) is gathered first and passed in as `QuoteFacts`. The gathering is the only impure part and is not written yet. Each outside call has a contract in `providers/types.ts`, and `providers/test-providers.ts` holds fixed stand-ins.

Money is exact decimal text (`quote/money.ts`). `quoteHash` identifies a complete quote by its content, without the trace.

## The steps

Each step takes a working state, the input and the facts, and returns a new state with its trace entries. All of them are still to be written.

1. Lines and prices.
2. Discount rules. Coupons are resolved before this step, because an accepted ordinary coupon switches the rules off.
3. Coupons.
4. Shipping options, with the chosen one applied.
5. Tax treatment and delivery terms.
6. Duty and fees.
7. VAT.
8. Total.
9. Credit and gift cards, as payment rather than discount.

## Complete and incomplete

A quote is complete, with a grand total and an amount due, or incomplete, with reasons and no grand total. A step that cannot run adds its reason and the later steps still run where they can. Each reason is listed once, in this order:

| Reason | Meaning |
|---|---|
| `no_lines` | The basket is empty |
| `no_address` | No ship-to address |
| `product_unavailable` | A line cannot be sold or priced |
| `no_exchange_rate` | No rate for the quote currency |
| `unsupported_rule` | A discount rule the engine does not understand |
| `unsupported_coupon` | A coupon the engine does not understand |
| `shipping_unavailable` | No shipping options could be had |
| `shipping_not_chosen` | No offered shipping option is chosen |
| `tax_rate_missing` | No VAT rate for the destination |
| `duty_unavailable` | Duty is due and could not be quoted |
| `balance_unavailable` | A store credit balance could not be used |

## Switches

Both are off by default, set with `npm run settings:set`, and need the administrator confirmation.

| Setting | Effect |
|---|---|
| `cart_engine_enabled` | Switches the cart engine on |
| `cart_comparison_enabled` | Switches on the comparison of its quotes with shop orders; needs the engine switch on |
