# Cart engine

## Purpose

The IMS's own basket arithmetic for a future webshop: from a basket, a customer, addresses and codes it works out a **quote** (lines, discounts, shipping, VAT, duty and fees, total, amount due) that can be explained line by line. It is built in stages and **switched off**. No page, job or screen uses it yet, and only the first three steps of the calculation are written: it cannot produce a complete quote.

Code is in `lib/domain/cart/`. It may import IMS domain code; no other code under `lib/` may import it (lint and a test enforce this).

## Pure and impure parts

`computeQuote(input, facts)` (`quote/compute-quote.ts`) is pure. It reads no database, calls nobody and changes neither argument, so any quote can be replayed from stored facts. Everything from outside (products, prices, exchange rates, rules, coupons, shipping options, duty, balances, the business identifier check) is gathered first and passed in as `QuoteFacts`. The gathering is the only impure part and is not written yet. Each outside call has a contract in `providers/types.ts`, and `providers/test-providers.ts` holds fixed stand-ins.

Money is exact decimal text (`quote/money.ts`). `quoteHash` identifies a complete quote by its content, without the trace.

## The steps

Each step takes a working state, the input and the facts, and returns a new state with its trace entries. Steps 1 to 3 are written; the others are still to be written. Until the total step is, a basket with no fault is incomplete with an empty list of reasons.

1. Lines and prices.
2. Discount rules. Coupons are resolved before this step, because an accepted ordinary coupon switches the rules off.
3. Coupons.
4. Shipping options, with the chosen one applied.
5. Tax treatment and delivery terms.
6. Duty and fees.
7. VAT.
8. Total.
9. Credit and gift cards, as payment rather than discount.

## Prices and currencies

Shop prices exist in GBP only. A sale price below the list price replaces it (one equal to or above it does not count); the importer does not read sale dates, so a stored sale price is taken as active. In another currency each unit price is the GBP price × the day's exchange rate × (1 + the currency's surcharge), rounded once to 2 decimals before it is multiplied by the quantity (`quote/shop-rate.ts`). The surcharges are in the setting `cart_currency_surcharges` (see `docs/settings.md`); they change shop prices only, never the accounting rate.

Two input lines of one product become one line. A line that cannot be priced is left out of the quote rather than priced at zero, with a `line_refused` trace entry naming the product and why: `quantity` (not a whole number from 1 to 9999, on any input line or in the sum), `unknown_product`, `variable_parent`, `not_sellable`, `tax_inclusive_price`, `no_price` (no list price, or a negative list or sale price; a price of 0 is a price) or `no_exchange_rate` (also for a rate of zero or less).

## Discount rules

Step 2 (`quote/steps/discount-rules.ts`) does what the shop's discount plugin does; the header of that file holds the details and the source lines. The rule model is `rules/types.ts`; `rules/parse-woo-rules.ts` turns the shop's rows into it (see Loading rules, coupons and balances).

- An accepted ordinary coupon switches every rule off (trace `rules_off_by_coupon`). Loyalty coupons and store credit do not.
- Each line gets at most one rule, the one with the biggest discount; a tie goes to the lowest priority number, then the lowest id. An exclusive rule that matches a line replaces the whole rule set.
- Percentages are taken from the regular price. Flat and fixed-price amounts are per unit and are never converted.
- Category filters and buy X get Y "cheapest in categories" look at the product's **own** categories (`categoryIds`), not their parents, as the discount plugin does. Coupon restrictions differ (see Coupons).
- `applyAs 'price'` changes the item price and keeps fractions of a penny. On a sale item it replaces the sale price and can end above it.
- Buy X get Y counts either each basket line by itself (`countBy 'line'`: with the cheapest product in categories, every line that qualifies gives its units, on the cheapest not yet given; with named products the units are given once) or all filtered lines together (`'filter_set'`). A `buy.quantity` below 1 discounts nothing.
- `applyAs 'cart_coupon'` takes the amount off as a percent coupon, rounded half down to the penny and shared over every line of the same parent product (`quote/percent-coupon.ts`). The item price of a line that wins such a rule is the regular price, so a sale item loses its sale price first.
- A line's `ruleDiscount` includes `rulePriceChange`, the part that is a change of the item price; both are negative where a rule raises a sale price.
- Rules that were not gathered, or that contain one the engine does not understand (a start or end date that cannot be read counts, as does a quote instant that cannot be read for a rule with a date), make the quote incomplete with `unsupported_rule`; no rule is then applied.

Each rule that wins a line leaves a `rule_applied` trace entry with the rule, the product and the amount before penny rounding.

## Coupons

Step 3 (`quote/steps/coupons.ts`) does what WooCommerce does; the header of that file holds the details and the source lines. The shop's coupons are turned into coupon facts by `providers/woo-reference.ts` (see Loading rules, coupons and balances). A coupon is known by its position in the entered codes: no code is kept in the facts, the quote or the trace.

- Codes are resolved before the discount rules (`resolveCoupons`). An accepted ordinary coupon (not a loyalty coupon, not store credit) switches the rules off and is judged on the basket without them; loyalty coupons and store credit are judged on the basket as it then is.
- While a quote is incomplete because a line was refused, `rejectedCodes` is provisional: coupons are judged on the lines that are left, so a code can be refused that the whole basket would take, or the other way round.
- Category restrictions of a coupon, included and excluded, count the product's categories **and all their parents** (`categoryIdsWithAncestors`), as WooCommerce does: a coupon for a parent category takes a product in a child category, a discount rule for the parent does not. A variant carries its parent product's categories and brands. The parents counted are those of the canonical (default language) category.
- A refused code is listed in `rejectedCodes` and takes nothing off: `not_found`, `expired`, `minimum_spend`, `maximum_spend`, `not_applicable`, `individual_use` or `already_applied` (the same code twice).
- Minimum and maximum spend compare the goods including VAT at the destination's rate (`quote/displayed-subtotal.ts`): after price-change rules, before coupons and cart-coupon rules, without shipping. A validated EU business pays no VAT there.
- Fixed product coupons apply first, then percent, then fixed basket; each percent or product coupon works on the price before the others and none takes more than is left of a line. A percent coupon's total rounds an exact half down; a fixed basket amount is spread over the units, the rest penny by penny, over every line whatever its product restrictions.
- A fixed amount and the spend limits are the coupon's own value for the quote currency where it has one, else the GBP value converted like a price. A percentage is never converted.
- Store credit is not a discount; it is kept for the payment step. A free-shipping coupon takes its amount off and opens free shipping in step 4.
- A coupon the engine cannot judge makes the quote incomplete with `unsupported_coupon`: one it does not understand or was not given, one whose usage limit is reached, one bound to an e-mail address (store credit bound to an address is taken, with the trace entry `credit_email_restricted`; enforcing the address is not built).

A line's `net` is never below 0. Where a line has a fraction of a penny, a coupon can take under a penny more than is left of it. Each total is also rounded on its own, so `goodsSubtotal` less the rule and coupon totals can differ from `goodsNet` by a whole penny (a subtotal of 10.00 with a rule discount of 0.005 gives a rule total of 0.01 and a `goodsNet` of 10.00). Read each total as it is; never derive one from the others.

## Reading the shop

`lib/connectors/woocommerce/cart-reference.ts` reads discount rules, customer roles, coupons, free-shipping methods, leftover fixed currency prices and the structure of the catalogue, all with `GET` (see `docs/woocommerce.md`). It returns the shop's own shapes, and a failed read is a failure, never an empty list. Only the loaders below call it, and nothing calls them yet. Rules, roles, fixed currency prices and the catalogue need helper plugin 1.6.0 on the store, which the owner installs.

## Loading rules, coupons and balances

Each loader reads when it is called, keeps the answer in memory and writes nothing. No page or job calls one yet.

| Loader | Gives | When the read fails |
|---|---|---|
| `wooCatalogueSource` | the maps from shop ids to IMS ids, and the categories and brands of each IMS product | `{ ok: false, code }`, never an empty catalogue |
| `wooRulesSource` | the discount rules as a `RulesFact`, for a pricing instant (`at`, which must be the quote's `pricedAt`) | a refusal with `rules_unreadable`, or `maps_unreadable` when the id maps could not be had |
| `wooCouponsSource` | one `CouponFact` per entered code | every code `unsupported` |
| `wooRolesSource` | the customer's shop roles (none for a guest) | it throws, also for a customer without exactly one shop account |
| `wooBalanceProvider` | store credit left, in GBP or the coupon's own value for the currency | `error`, never zero |
| `wooFixedPriceProductsSource` | IMS products that still hold a fixed price in another currency | it throws |
| `wooMarkupsSource` | the currency plugin's markup per currency | it throws |

The shop names products, categories and brands by its own ids. `wooCatalogueSource` (`providers/woo-catalogue.ts`) reads the shop's whole catalogue structure and builds the maps; the rules, coupon and fixed-price loaders take them as an async function that they call once per read.

- **Which IMS product a shop id means.** The IMS holds one shop id per product (`Product.externalProductId`), while the shop has a copy of each product per language and its rules name the copies. A shop id's own IMS product wins; another copy in the same translation group takes the one IMS product linked to a member of the group. If members are linked to different IMS products, the unlinked ones stay unmapped. Nothing is matched by SKU. So a rule or coupon naming one language copy applies to the product in every language here, unless the copies are linked to different IMS products: then it applies only to the IMS product of the copy it names, and a named copy with no link of its own is a missing link (the rule or coupon is refused if the copy is sellable or a copy of a sellable one). Which copies belong together is read from the shop's term relationships; the stale translation rows the language plugin leaves behind are not followed.
- **Categories and brands** carry one canonical shop term id for all their language copies: the English (default language) copy's where there is one, else the lowest id of the group, else the term's own. The IMS stores neither.
- **A named id the IMS cannot resolve.** A product the shop does not list, or cannot sell (not published, or a variant of a product that is not), can be in no basket: it is left out of the list. A sellable one, or a copy of a sellable one, means a link is missing, and the rule or coupon is refused. A category or brand that is in no term list matches nothing and is left out.
- **A list emptied that way keeps its meaning.** "In list" matches no product, "not in list" excludes nothing, a cart-products condition is never met, "cheapest in categories" gives nothing. A coupon whose named products, or named categories, are all gone applies to nothing; an empty list would mean "no restriction", so it is unsupported instead.
- **Not known is not none.** `categoryIds`, `categoryIdsWithAncestors` and `brandIds` of an IMS product come from the shop product it is linked to (a variant: from that one's parent). A product the shop's catalogue does not tell about has no entry in `termsByProductId`, and `wooTermsOf` returns null for it. Whatever gathers the facts must treat that as missing and make the quote incomplete when a rule or coupon needs the terms, never pass empty lists. That gathering is not written yet.

A rule is refused, and one refused rule refuses the whole set, when `rules/types.ts` cannot express it: a rule language, a maximum discount sum, another discount type, filter or condition, conditions joined by "or", an adjustment of a second kind on one rule, quantity ranges that overlap, buy X get Y with named or free products or with anything but the cheapest in categories, an exclusive rule that names products, two cart-coupon rules with one label (or, beside another cart-coupon rule, a label that is empty or `0`, where the shop uses the title, or holds `&`, `<` or a backslash), a date that cannot be read, or a sellable product the IMS does not hold. A rule whose usage limit is reached is left out. A rule that cannot be expressed but was already over at the pricing instant is left out instead, if its dates can be read; one not yet started is not. A row with a bad id or an unreadable usage flag is refused even when over. An expressible rule stays in the set, and the engine judges it by the quote's instant; a rule already over takes no part in the same-label check. The reason is one of a fixed list of words and never holds shop text.

The shop stores rule dates as its own clock time (Europe/London); they are turned into real instants, both ends included.

A coupon is unsupported when it is of another type, limits the number of items or the uses per customer, names a sellable product the IMS does not hold, restricts itself to products or categories that are all gone, or has an amount that cannot be read, or the maps could not be had. A code starting `wlr-` is a loyalty coupon.

`surchargeMismatches` compares the setting `cart_currency_surcharges` with the currency plugin's markup: a percentage must be equal; a plain number is an amount added to the rate and must come within 0.05 percentage points; a plain number without a rate is a mismatch. `freeShippingMismatches` lists the enabled free-shipping methods of the shop that the setting does not hold or holds with other countries, requirement, minimum or discount switch; zone 0 is exempt, and labels are not compared.

## Free shipping in the shop

The step that offers free shipping is not written yet, and nothing reads the setting `cart_free_shipping_methods`. This is its value, as the type `FreeShippingMethod` (`quote/free-shipping.ts`), from the shop's zones read on 2026-12-24:

```json
[
  {"id": "free_shipping:127", "labels": {"en": "Free shipping - 2 to 3 business days", "de": "Free shipping - 2 to 3 business days", "fr": "Free shipping - 2 to 3 business days", "es": "Free shipping - 2 to 3 business days"}, "courierKey": null, "countries": ["GB"], "requires": "either", "minAmount": "30", "ignoreDiscounts": true},
  {"id": "free_shipping:152", "labels": {"en": "Free shipping", "de": "Free shipping", "fr": "Free shipping", "es": "Free shipping"}, "courierKey": null, "countries": ["GG", "IM", "JE"], "requires": "coupon", "minAmount": "50", "ignoreDiscounts": true},
  {"id": "free_shipping:153", "labels": {"en": "Free shipping", "de": "Free shipping", "fr": "Free shipping", "es": "Free shipping"}, "courierKey": null, "countries": ["*"], "requires": "coupon", "minAmount": "0", "ignoreDiscounts": false}
]
```

- The minimum is GBP. Method 127 is met by 30 GBP of goods **or** a coupon, discounts ignored. Methods 152 and 153 need a coupon; their `minAmount` is what the shop stores and is not used.
- The World zone holds the six continents apart from Antarctica, so it is entered as `*`.
- Method 160 (UK, "Add-on Order") is switched off in the shop and is not entered. Method 156 (the shop's zone 0, the rest of the world) is not entered either: the World zone covers all six inhabited continents, so no normal order reaches zone 0. It is enabled in the shop, so a check of the setting against the shop has to exempt zone 0.
- The switch of a method is the one the REST API reports. The currency switcher keeps the settings in force in a copy per currency (`..._settings_GBP`), which is what the API returned; the `enabled: no` inside that copy means nothing, and the plain option without the currency is out of date.
- Still open: the German, French and Spanish labels (the English title stands in for them above and staff must replace it) and which courier service sends a free order (`courierKey`).

## Complete and incomplete

A quote is complete, with a grand total and an amount due, or incomplete, with reasons and no grand total. A step that cannot run adds its reason and the later steps still run where they can. Each reason is listed once, in this order:

| Reason | Meaning |
|---|---|
| `no_lines` | The basket is empty |
| `no_address` | No ship-to address |
| `product_unavailable` | A line cannot be sold or priced |
| `no_exchange_rate` | No rate for the quote currency |
| `unsupported_rule` | A discount rule the engine does not understand |
| `unsupported_coupon` | A coupon the engine cannot judge |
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
