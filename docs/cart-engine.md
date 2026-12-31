# Cart engine

## Purpose

The IMS's own basket arithmetic for a future webshop: from a basket, a customer, addresses and codes it works out a **quote** (lines, discounts, shipping, VAT, duty and fees, total, amount due) that can be explained line by line. It is built in stages and **switched off**. All nine steps of the calculation and the gathering of their facts are written. The callers are the staff test quote (see The staff test quote) and the comparison of the engine's quotes with shop orders (see The comparison run: an hourly job and a command); neither runs or is reachable while the engine is off. The live providers are Calcurates for shipping prices and Dutify for duty, used by the comparison run and, where staff ask for them, by the test quote. The shop API's basket routes (`shop-api.md`) price baskets with it; a checkout is started, paid and completed through them too (see Checkout start and stock holds, Payment and Completion), and the only payment provider takes no money. No shop calls any of this while the switch is off.

Code is in `lib/domain/cart/`. It may import IMS domain code; no other code under `lib/` may import it (lint and a test enforce this).

## Pure and impure parts

`computeQuote(input, facts)` (`quote/compute-quote.ts`) is pure. It reads no database, calls nobody and changes neither argument, so any quote can be replayed from stored facts. Everything from outside (products, prices, exchange rates, rules, coupons, shipping options, duty, balances, the business identifier check) is gathered first and passed in as `QuoteFacts`. The gathering (`quote/gather-facts.ts`, see Gathering the facts) is the only impure part. Each outside call has a contract in `providers/types.ts`, and `providers/test-providers.ts` holds fixed stand-ins.

Money is exact decimal text (`quote/money.ts`). `quoteHash` identifies a complete quote by its content, without the trace.

## The steps

Each step takes a working state, the input and the facts, and returns a new state with its trace entries.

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

Two input lines of one product become one line. A line that cannot be priced is left out of the quote rather than priced at zero, with a `line_refused` trace entry naming the product and why: `quantity` (not a whole number from 1 to 9999, on any input line or in the sum), `unknown_product`, `variable_parent`, `component` (a part that is never sold on its own, lifecycle status Component; a kit that holds one is priced as any kit), `not_sellable`, `tax_inclusive_price`, `no_price` (no list price, or a negative list or sale price), `zero_price` (below) or `no_exchange_rate` (also for a rate of zero or less).

**Both statuses of a variation count.** A variation under a parent that is not Active shows the parent's status, and keeps its own beside it (`ownLifecycleStatus`). The cart sells it only where both are Active or End of life: an own Component is refused as `component`, an own Draft or Archived as `not_sellable`, also under an End-of-life parent (`webshopStatus` in `lib/products/lifecycle.ts`, the one answer for the cart, what is shown, publication, the import and translation).

**A status changed after a checkout was started** does not reach that checkout: it is paid from the quote it froze, so a product that became a Component or was archived in between is still paid for.

**A price of 0** is refused (`zero_price`, reason `product_unavailable`) unless the product is marked as sold free of charge (`Product.soldFree`): a list price of 0, a sale price of 0 or an amount that rounds to 0 in the basket's currency. A missing price stays `no_price`, also for a marked product, and the mark on a product with a price does nothing. The mark is the product's own (a variant does not take its parent's) and is set by a person only (product form, CSV import, Edit by CSV): no connector or order import writes it. A discount rule or coupon may still bring a priced product to 0. Manual orders, WooCommerce orders, invoices and stock ignore the mark. Gift cards (stored price 0, amount chosen by the buyer) stay refused until the plan that builds them.

## Discount rules

Step 2 (`quote/steps/discount-rules.ts`) does what the shop's discount plugin does; the header of that file holds the details and the source lines. The rule model is `rules/types.ts`; `rules/parse-woo-rules.ts` turns the shop's rows into it (see Loading rules, coupons and balances).

- An accepted ordinary coupon switches every rule off (trace `rules_off_by_coupon`). Loyalty coupons and store credit do not.
- Each line gets at most one rule, the one with the biggest discount; a tie goes to the lowest priority number, then the lowest id. An exclusive rule that matches a line replaces the whole rule set.
- Percentages are taken from the regular price. Flat and fixed-price amounts are per unit and are never converted.
- Category filters and buy X get Y "cheapest in categories" look at the product's **own** categories (`categoryIds`), not their parents, as the discount plugin does. Coupon restrictions differ (see Coupons).
- `applyAs 'price'` changes the item price and keeps fractions of a penny.
- **A product on sale sells at the lower of its sale price and the rule's price** (owner's decision; see below). The engine differs from the shop here: **the live shop still drops the sale price** of a line that a rule wins, so it can charge more than the sale price.
- Buy X get Y counts either each basket line by itself (`countBy 'line'`: with the cheapest product in categories, every line that qualifies gives its units, on the cheapest not yet given; with named products the units are given once) or all filtered lines together (`'filter_set'`). A `buy.quantity` below 1 discounts nothing.
- `applyAs 'cart_coupon'` takes the amount off as a percent coupon, rounded half down to the penny and shared over every line of the same parent product (`quote/percent-coupon.ts`). The item price of a line that wins such a rule is the regular price; a sale item wins one only where that ends below its sale price.
- A line's `ruleDiscount` includes `rulePriceChange`, the part that is a change of the item price; `rulePriceChange` is negative on a sale item that wins a cart-coupon rule.
- Rules that were not gathered, or that contain one the engine does not understand (a start or end date that cannot be read counts, as does a quote instant that cannot be read for a rule with a date), make the quote incomplete with `unsupported_rule`; no rule is then applied.

Each rule that wins a line leaves a `rule_applied` trace entry with the rule, the product and the amount before penny rounding.

### Sale items

A rule's offer on a line that is on sale counts only where its discount (from the regular price, on the whole line) is greater than what the sale saves on the line, (regular price - sale price) x quantity, both in the quote's currency. An equal or smaller one is no offer on that line, whatever the rule type and `applyAs`:

- the line wins nothing from it and no `rule_applied` is written;
- the exclusive rule is chosen as the shop chooses it, from the offers before this test (line by line, then priority). One whose offers all lost in this way is passed over, so that it switches no rule off, and the trace has one `exclusive_rule_passed_over` entry for it. One with an offer left is the only rule, also for a line where its offer lost;
- a line that kept its sale price is no target of a cart-coupon rule shared over its parent product: it takes no share and its price is not in the base, so the full amount goes to the lines that won the rule. A line that is not on sale and won nothing still takes a share, as in the shop, and so does a sale line that no rule offered anything;
- filters and conditions are judged as before, and a line that kept its sale price still counts towards a quantity step;
- the trace has one `sale_price_kept` entry for it, with the product and the ids of the rules that lost. A rule that an exclusive rule switches off is not named.

The share is by price, as in the shop, so where the lines of one parent product differ (one not on sale that won nothing, or different rule amounts) a sale line that won a rule can itself cost more than its sale price, although the basket costs less than without the rule.

`saleAgainstRule: 'shop'` among the facts gives the shop's behaviour. Only the comparison with past shop orders sets it; it is never gathered and no shop route passes it.

## Coupons

Step 3 (`quote/steps/coupons.ts`) does what WooCommerce does; the header of that file holds the details and the source lines. The shop's coupons are turned into coupon facts by `providers/woo-reference.ts` (see Loading rules, coupons and balances). A coupon is known by its position in the entered codes: no code is kept in the facts, the quote or the trace.

- Codes are resolved before the discount rules (`resolveCoupons`). An accepted ordinary coupon (not a loyalty coupon, not store credit) switches the rules off and is judged on the basket without them; loyalty coupons and store credit are judged on the basket as it then is.
- While a quote is incomplete because a line was refused, `rejectedCodes` is provisional: coupons are judged on the lines that are left, so a code can be refused that the whole basket would take, or the other way round.
- Category restrictions of a coupon, included and excluded, count the product's categories **and all their parents** (`categoryIdsWithAncestors`), as WooCommerce does: a coupon for a parent category takes a product in a child category, a discount rule for the parent does not. A variant carries its parent product's categories and brands. The parents counted are those of the canonical (default language) category.
- A minimum or maximum spend is not judged while the subtotal lacks a VAT rate it needs (no rate for a line in a country that charges VAT, or a Spanish or Portuguese address outside the mainland or not judged). The coupon is then applied provisionally, the trace says `coupon_spend_not_judged`, no goods net or discount totals are given and the quote is `tax_rate_missing`. With no country known yet, limits are judged without VAT, so a refusal is provisional.
- A refused code is listed in `rejectedCodes` and takes nothing off: `not_found`, `expired`, `minimum_spend`, `maximum_spend`, `not_applicable`, `individual_use` or `already_applied` (the same code twice).
- Minimum and maximum spend compare the goods including VAT at the destination's rate (`quote/displayed-subtotal.ts`): after price-change rules, before coupons and cart-coupon rules, without shipping. An EU-27 business with an accepted identifier pays no VAT there (see Tax treatment). The country is read as in step 5 (`UK` as `GB`, `EL` as `GR`), and Monaco takes the French rate where there is none of its own (`quote/destination.ts`).
- **Customers whose VAT is removed later** (checked against WooCommerce's `class-wc-discounts.php`, `class-wc-cart.php` `get_displayed_subtotal` and `class-wc-cart-totals.php`): a coupon's limits are judged by the subtotal the shop displays, with whatever VAT its cart has worked out at that moment. A VAT-exempt business has none, and an export to a country without a rate has none: the engine does the same. **Not settled: Norway above 3000 NOK.** The engine judges the limits with the Norwegian rate where one is configured, because the threshold is judged later, on the goods after coupons. Nothing in the shop source that was read removes that VAT, so it cannot be told what the live checkout compares there; the comparison of past orders is where a difference would show.
- Fixed product coupons apply first, then percent, then fixed basket; each percent or product coupon works on the price before the others and none takes more than is left of a line. A percent coupon's total rounds an exact half down; a fixed basket amount is spread over the units, the rest penny by penny, over every line whatever its product restrictions.
- A fixed amount and the spend limits are the coupon's own value for the quote currency where it has one, else the GBP value converted like a price. A percentage is never converted.
- Store credit is not a discount; it is kept for the payment step. A free-shipping coupon takes its amount off and opens free shipping in step 4 (see Shipping).
- A coupon the engine cannot judge makes the quote incomplete with `unsupported_coupon`: one it does not understand or was not given, one whose usage limit is reached, one bound to an e-mail address (store credit bound to an address is taken, with the trace entry `credit_email_restricted`; enforcing the address is not built).

A line's `net` is never below 0. Where a line has a fraction of a penny, a coupon can take under a penny more than is left of it. Each total is also rounded on its own, so `goodsSubtotal` less the rule and coupon totals can differ from `goodsNet` by a whole penny (a subtotal of 10.00 with a rule discount of 0.005 gives a rule total of 0.01 and a `goodsNet` of 10.00). Read each total as it is; never derive one from the others.

## Reading the shop

`lib/connectors/woocommerce/cart-reference.ts` reads discount rules, customer roles, coupons, free-shipping methods, leftover fixed currency prices and the structure of the catalogue, all with `GET` (see `docs/woocommerce.md`). It returns the shop's own shapes, and a failed read is a failure, never an empty list. Only the loaders below call it. Rules, roles, fixed currency prices and the catalogue need helper plugin 1.6.0 on the store, which the owner installs; the catalogue gives each product's shipping class, origin codes and whether it is virtual from 1.7.0.

## Loading rules, coupons and balances

Each loader reads when it is called, keeps the answer in memory and writes nothing. The staff test quote and the comparison run call them.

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
- **Not known is not none.** `categoryIds`, `categoryIdsWithAncestors` and `brandIds` of an IMS product come from the shop product it is linked to (a variant: from that one's parent). A product the shop's catalogue does not tell about has no entry in `termsByProductId`, and `wooTermsOf` returns null for it. Whatever gathers the facts must treat that as missing and make the quote incomplete when a rule or coupon needs the terms, never pass empty lists. `gatherQuoteFacts` does so (see Gathering the facts).

A rule is refused, and one refused rule refuses the whole set, when `rules/types.ts` cannot express it: a rule language, a maximum discount sum, another discount type, filter or condition, conditions joined by "or", an adjustment of a second kind on one rule, quantity ranges that overlap, buy X get Y with named or free products or with anything but the cheapest in categories, an exclusive rule that names products, two cart-coupon rules with one label (or, beside another cart-coupon rule, a label that is empty or `0`, where the shop uses the title, or holds `&`, `<` or a backslash), a date that cannot be read, or a sellable product the IMS does not hold. A rule whose usage limit is reached is left out. A rule that cannot be expressed but was already over at the pricing instant is left out instead, if its dates can be read; one not yet started is not. A row with a bad id or an unreadable usage flag is refused even when over. An expressible rule stays in the set, and the engine judges it by the quote's instant; a rule already over takes no part in the same-label check. The reason is one of a fixed list of words and never holds shop text.

The shop stores rule dates as its own clock time (Europe/London); they are turned into real instants, both ends included.

A coupon is unsupported when it is of another type, limits the number of items or the uses per customer, names a sellable product the IMS does not hold, restricts itself to products or categories that are all gone, carries a restriction an add-on plugin keeps in its meta (brands, product quantities, locations, price of product), or has an amount that cannot be read, or the maps could not be had. A code starting `wlr-` is a loyalty coupon.

`surchargeMismatches` compares the setting `cart_currency_surcharges` with the currency plugin's markup: a percentage must be equal; a plain number is an amount added to the rate and must come within 0.05 percentage points; a plain number without a rate is a mismatch. `freeShippingMismatches` lists the enabled free-shipping methods of the shop that the setting does not hold or holds with other countries, requirement, minimum or discount switch; zone 0 is exempt, and labels are not compared.

## Shipping

Step 4 (`quote/steps/shipping.ts`) lists the options and applies the one the customer chose (`shippingOptionId`). The free option of the destination, where there is one, comes first; then the shipping provider's. Nothing is chosen for the customer. The chosen price is `shipping.net` and `totals.shippingNet`; its VAT is for step 7.

- No option chosen is `shipping_not_chosen`. A chosen id that is not offered (stale, or never offered) is `shipping_option_unknown`, where the source that would list it could be read; else it is `shipping_not_chosen` beside that source's own reason.
- A provider that failed, was not asked, listed nothing or gave an answer that cannot be read is `shipping_unavailable`, never a price of 0. An answer cannot be read when it is not a list of options, a price is not a plain amount of at most 2 decimals, two options have one id, an id has the form of a free shipping method's (`free_shipping:<n>`), or a price is in a currency that is neither the quote's nor the base currency.
- A provider may name the currency of a price (`currency` of the option). A price in the base currency is converted by this step with the facts' rate and surcharge; without a rate it is `no_exchange_rate` (trace `shipping_price_no_rate`). The options of a quote are all in the quote's currency and name none. The free option does not need the provider: when it is chosen, a provider failure adds no reason. The trace says what happened: `provider_failed`, `shipping_provider_unreadable`, `shipping_provider_not_gathered` or `product_terms_unknown` (the provider was not called because a product's categories are not known).
- A free-shipping minimum that decides while the subtotal lacks a VAT rate it needs is not judged: the quote is `tax_rate_missing` (trace `free_shipping_minimum_not_judged`), and the free option is listed only if the minimum is met without that VAT. A method that asks for no amount, or whose coupon already decides, is not affected.
- A free-shipping setting that was not gathered or cannot be read is `shipping_unavailable` as well (trace `free_shipping_unreadable`): it is not read as "no free shipping".
- Without an address or without a priced line the step does nothing; the quote already has its reason.
- A country that is no known ISO code is `no_address`: no option is listed, free or not, and no request is made.

`buildShippingRequest` in the same file makes the provider's request from the basket after step 3: each line's quantity, unit price, net after rules and coupons without VAT, weight, sizes, shipping class, origin codes and backorder, and the address with its company. A size the product does not have is sent as not known, never as 0. The address is sent field by field, with the country as its normalised code and a blank company as none. `categoryIds` are the product's own categories (a variant: its parent's), not their parents, because the shop's shipping plugin (`calcurates-for-woocommerce`, `RatesRequestBodyBuilder::prepare_products_data`) sends `get_category_ids()`. The VAT number is sent only for an EU-27 business with an accepted identifier, as on the shop, and it is that identifier (VAT number or EORI), never another number that was typed. There is no request when a line was left out of the quote.

### Shipping prices from Calcurates

`providers/calcurates-shipping.ts` asks what the shop's own plugin asks, through `lib/connectors/calcurates/rates-client.ts`: `POST /api/woocommerce/rates` at Calcurates with the website key in `X-API-Key`. It changes nothing at Calcurates.

**Settings** (rows of the settings table):

| Setting | Meaning |
|---|---|
| `calcurates_website_key` | The website key, stored encrypted. It is kept in the owner's password store as "Calcurates website key". Stored with `npm run cart:secret:set` (below) |
| `calcurates_base_url` | Default `https://api.calcurates.com`. Only an `https` address is used |
| `cart_shipping_timeout_ms` | The limit of the whole call: settings, the count of the day, the request. Default 10000; a value that is not a whole number from 1 to 60000 counts as the default. The read of this setting is itself waited for 1 second at most, then the default applies |
| `cart_shipping_daily_call_budget` | Default 50 calls a UTC day for the comparison run and staff test quotes; 0 stops them, and so does a value that is not a whole number |

**A new key generated in Calcurates replaces the old one: the shop's shipping plugin and the IMS both stop quoting until each has the new one.**

- **What is sent.** Each line's position, SKU, net price per piece after rules and coupons without VAT (at most 6 decimals), quantity, weight per piece, origin codes and the attributes the shop's rules read: `sku`, `length`, `width`, `height`, `categories`, `shipping_class`, `is_backorder`, `is_featured`, `virtual`, `downloadable` (the list is `CALCURATES_ATTRIBUTES`; a rule that comes to read another needs it added). A size or class the product does not have is left out. `is_featured` is always sent as false: without it neither of the two catch-all packing rules would match. Of the address: country, region code, postcode, city, address lines, company and the VAT number where it is accepted; never a person's name or a telephone number. `estimate` is true while the city or address line 1 is missing. Names are asked for in English.
- **What is not asked.** Without a country and a postcode (`calcurates_no_address`), with a line without a weight (`calcurates_weight_missing`; the trace names each line without one as `shipping_weight_missing`), without lines or with a quantity that is no whole number above 0 (`calcurates_bad_line`) or with a product whose origins the shop did not tell (`product_terms_unknown`, also with a helper plugin older than 1.7.0) there is no request: the price would be wrong. A line of a virtual product is left out of the request, as the shop's plugin does, so `virtual` is always sent as false (see Virtual products). Downloadable products cannot be told apart yet and are sent as ordinary ones.
- **What is read.** Only HTTP 200, and only rates that succeeded at every level above them. Ids are `calcurates:<option>` (flat rates, free shipping, merged options), `<option>_<method>` (table rates), `<carrier>_<services>` (carriers), `<option>_<carrier>_<services>` (rate shopping) and `<option>_<store>` (pick-up). Labels and the order are the shop plugin's. The price is the rate's cost rounded to 2 decimals half up, in the currency named; no tax is added. The courier key is the id and, where the label ends in a bracketed text with no space before it, that text (`calcurates:<id>(VAT & Duty paid)`), as the shop writes it on an order. Such a text does not mean duty is included: `dutiesIncluded` is always false. An `additionalText` given as one text counts as a list of one; another type is an answer of another shape. A cost of more than 9 digits before the point, or a positive one that rounds to 0.00, is not a usable cost. A carrier's `rates`, rate shopping's `carriers` and the `rates` of a carrier in it may be null or absent, which reads as empty. A `success` that is not true or false, at any level, is an answer of another shape. A rate without a usable cost, currency or name is left out; if that leaves none, or the answer has another shape or one id twice, the failure is `calcurates_unreadable`. No rate at all is an empty list, so the quote is `shipping_unavailable`.
- **Failures** carry a code only (`unconfigured`, `timeout`, `http_<status>`, `unreachable`, `calcurates_unreadable`, `budget_spent`), never a body, an address or the key. A redirect is refused.
- **Allowance.** A budgeted call is counted under `cart_shipping_calls:<UTC date>` before it is sent, one caller at a time; rows older than 7 days are deleted. The shop API's baskets are not budgeted. Within one run an identical request that was answered is not sent again.

### Virtual products

`virtual` comes from the shop's catalogue (helper plugin 1.7.0): the product's or variation's own `_virtual` meta, which a variation does not inherit. An answer of 1.6.0 lacks it, and the product is then not known to be virtual.

- **A priced product that is not known to be virtual or not never gives a complete quote.** The customs value, the EU scheme, the shipping request and the VAT of a voucher depend on it. The quote is `shipping_unavailable` with the trace `product_terms_unknown`, whatever shipping option is chosen (a free one too), no shipping or duty price is asked, and what the other steps work out meanwhile treats the product as physical. A quote that a rule or coupon already rules out gets no second reason. So while the shop's catalogue cannot be read, or its helper plugin is older than 1.7.0, no basket is quoted complete. Where that is all that keeps a quote from being complete (a missing VAT rate counts as part of it only where it is that of a ZERO product whose flag is unknown) and its goods amounts agree with the order's, a comparison run does not judge the order: it is retried (`product_terms`, see the comparison). `virtual: false` is a physical product.

- A virtual line is left out of the provider's request. The other lines are asked about as before.
- A basket whose every line is virtual needs no shipping, as `WC_Cart::needs_shipping`: no provider is asked, no option (free shipping included) is offered or chosen, an option id in the input is ignored, `shipping` is null, `totals.shippingNet` is 0.00, and nothing about shipping makes the quote incomplete (trace `shipping_not_needed`). With a line left out of the quote this is not concluded. The staff page says that nothing has to be shipped.
- **Virtual lines never cross a border.** They are left out of the duty request and of the flat EU duty and handling fee, and their value does not count towards the 150 EUR and 3000 NOK thresholds (trace `virtual_lines_not_in_customs_value`, with their number). A basket of virtual lines only has no duty and no fees, asks no duty provider, and gets no duty reason and no complaint about HS codes or origins; an export of such a basket needs no duty settings. The shop's duty plugin sends only lines that need shipping. How the shop counts virtual lines towards its thresholds was not read, so a comparison may differ there.
- **Vouchers.** A virtual product in the ZERO category (a gift card) takes the destination's ZERO rate where there is one, else the ZERO rate of GB, whatever the destination, and never a rate that is not 0: with neither at 0% the rate is not known (`tax_rate_missing`). This holds in the Canary Islands and the other special regions too, and for the subtotals that minimum and maximum spends compare with. Physical zero-rated goods have no such fallback; virtual goods of the STANDARD category are taxed at the destination's rate.
- **VAT on shipping.** Only lines that are shipped choose it: a virtual line, of whatever category, has no say.

### Free shipping

The free option comes from the setting `cart_free_shipping_methods` (`quote/free-shipping.ts`, type `FreeShippingMethod`), a JSON array, default `[]`, set with `npm run settings:set` (see `docs/settings.md`). It is not filled yet. A method applies to the countries it names (known ISO codes only; another refuses the whole setting); the one with `["*"]` applies to every country no other method names. Its option has the id the shop writes on the order, the label in the quote's `locale` (English when none is given), the price 0.00 and the `courierKey`.

- `requires` is `none`, `coupon`, `min_amount`, `either` or `both`. The coupon is an accepted coupon that grants free shipping.
- The minimum is in GBP and is converted like a coupon amount. It is compared with the goods including VAT after price-change rules; with `ignoreDiscounts` false, coupons and cart-coupon rules and their VAT are taken off first. An EU-27 business with an accepted identifier has no VAT in either figure. This is `is_available` of WooCommerce's free shipping method (read 2026-12-24). It has not been compared with recorded shop orders yet.
- A zone's postcode and state restrictions are not modelled.

**Do not enter the value below as it stands**: the German, French and Spanish labels and the courier service (`courierKey`) are not known yet, and both are to be entered before the setting is filled. It is the shop's zones as read on 2026-12-24, with the English title standing in for the other labels:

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
- Still open: the German, French and Spanish labels (from the shop's translations, entered by staff) and which courier service sends a free order (`courierKey`).

## Tax treatment

Step 5 (`quote/steps/tax-treatment.ts`) decides the scheme and the delivery terms from the country shipped to. It sets no VAT rate; that is step 7.

| Destination | Customer and value | `scheme` | `deliveryTerms` |
|---|---|---|---|
| GB, IM | any | `domestic` | none |
| EU-27 | business with an accepted EORI or VAT number | `eu_business` (no VAT) | DDU |
| EU-27 | anyone else, up to and including 150 EUR | `eu_ioss` | DDP |
| EU-27 | anyone else, above 150 EUR | `eu_ddp` | DDP |
| Monaco | anyone, a business too, up to and including 150 EUR | `eu_ioss` | DDP |
| Monaco | anyone, a business too, above 150 EUR | `eu_ddp` | DDP |
| Norway | no single item above 3000 NOK (exactly 3000 too) | `voec` | DDP |
| Norway | any single item above 3000 NOK | `export`, the whole order | as below |
| Everywhere else, Jersey and Guernsey too | any | `export` | DDP where the duty settings list the country, else DDU |

- **The EU is judged by the whole order, Norway by the dearest single item.** For the EU the value is the goods after rules and coupons, without VAT and shipping (`goodsNet`), at the plain exchange rate of the threshold's currency, rounded to 2 decimals. For Norway, as the Norwegian rule and the live shop (`any_item_above`) have it, it is the highest value of one unit among the lines that cross the border: the line's net after rules and coupons, without VAT, divided by its quantity, converted at the same rate and rounded to 2 decimals once, after the conversion. So two items of NOK 2,000 are `voec`, and one of NOK 3,000.01 makes the order an `export` whatever else is in it. `treatment.intrinsicValue` stays the value of all the goods; `treatment.convertedValue` is what was compared, so for Norway they are not one value in two currencies. The trace entry `unit_value_compared` names the line by its position in the basket (`index`), the unit value in the quote's currency (`amount`) and the converted value (`converted`). The thresholds are those of the VAT regime module (`lib/domain/accounting/eu-vat-regime.ts`).
- Jersey and Guernsey are not in the UK VAT area, and the live shop has no VAT rate for them, so they are an export. Free shipping of the Channel Islands method is not affected.
- A tax rate without a country applies to GB, the Isle of Man, the EU-27 and Monaco, never to an export destination; for a known country only when its category is not STANDARD (`quote/destination.ts`, see Which rate). The Isle of Man takes the GB rate where it has none of its own, as Monaco takes the French one.
- An identifier counts when it is validated, or when it is an EORI of valid format and the EU service cannot be reached (owner's decision of 2026-12-08): VAT is removed and `businessIdUnverified` with the trace entry `business_id_unverified` marks the quote for a manual check. A VAT number whose service does not answer does not count, nor does a blank value. An EU-27 business without one is treated as private and pays VAT (trace `business_id_not_accepted`). How an identifier is checked is under Business identifiers.
- A business in Monaco pays VAT: the owner's ruling is for the EU-27, and the regime module's `EU27` leaves Monaco out. Monaco still counts as the EU for delivery terms and the 150 EUR threshold, as France does. Whether VAT is removed is asked of one function, `businessVatRemoved` (`quote/displayed-subtotal.ts`), by this step, the subtotals of coupons and free shipping, and the shipping request.
- A basket of vouchers only (nothing is shipped and every line is in the ZERO category) is judged against no threshold and needs no threshold rate or duty settings: `eu_ioss` for the EU and Monaco, `voec` for Norway, `export` elsewhere (an accepted EU business stays `eu_business`), with no delivery terms, no duty and no fees. Virtual goods of another category are judged as any basket.
- A missing threshold rate is `no_exchange_rate`; missing duty settings for an export are `duty_unavailable`; a country that is no known ISO code (also `XI`: an address in Northern Ireland carries `GB`) is `no_address`. The treatment is then left out.
- While a line is left out of the quote, the treatment is provisional: it is judged on the lines that are left.
- **What an order needs of the treatment** (engine version 7). Where a threshold was judged, `treatment` keeps the rate it was judged with (`thresholdRate`), the date of the older of the two stored rates (`thresholdRateAsOf`) and where they came from (`thresholdRateSource`): the order's VAT scheme is decided with that rate and no later one, so a paid order cannot change scheme with the market. Where an EU business pays no VAT, `acceptedIdKind` says whether an EORI or a VAT number was accepted; the number itself is never in a quote. A gift card's line says `voucher`. The shop API returns none of these.

## Business identifiers

`liveBusinessIdValidator` (`providers/business-ids.ts`) is the live check, asked for a business shipped to the EU-27 with a VAT number or EORI (see Gathering the facts).

| Service | Asked for | Answers that count |
| --- | --- | --- |
| EOS, the EU's EORI check (`validateEORI`, SOAP; `lib/connectors/vat-validation/eos-client.ts`) | the EORI, first | status 0 valid, 1 not valid |
| VIES, the EU's VAT number check (`check-vat-number`; `vies-client.ts`) | the VAT number, only where the EORI does not count | `valid` true or false; `INVALID_INPUT` is not valid |

- **Outcome.** A valid EORI counts and VIES is not asked. Else a valid VAT number counts. Else an EORI of valid format whose service could not be reached is `unverified`: accepted, and checked by hand later (see For staff). Else the identifier is `unavailable` where VIES could not be reached and `invalid` otherwise; neither is accepted.
- **Only an explicit no is a no.** A timeout (4 seconds for the whole call, its body included), no connection, a redirect (refused), a failing HTTP status, a fault of the service or of a member state, an answer over 64 KB, a reply that cannot be read, an EOS reply that names another number (`EL` counts as `GR`), a VIES reply that names another country (the number in it is not compared: VIES may correct it) and a VIES reply that says both valid and something else all count as not reached.
- **Format, before any call.** Spaces, dots and dashes are removed and letters are raised. An EORI is two letters of an EU-27 country (`GR` for Greece; `EL` is accepted and sent as `GR`) and 1 to 15 letters or digits. A VAT number is the letters of an EU-27 country, `EL` for Greece (`GR` is accepted and sent as `EL`), and what VIES's own general pattern takes: 2 to 12 letters, digits, `+` or `*`. No check digits are judged. A GB or XI number is `invalid` for an EU destination. The number's country need not be the destination's. A bad format is asked of nobody.
- **No HMRC check.** It would answer for GB numbers, and the engine asks only about destinations in the EU-27, where a GB number never counts.
- **Memory** (`providers/remembered.ts`, each process, under a SHA-256 of the number, at most 1000 numbers, the oldest first out): a valid answer 24 hours, a not valid one 1 hour, a service not reached 30 seconds. Those who ask for one number at once share one call.
- **A service that is down** is left alone for 60 seconds after 3 failures in a row (the guard of Shared sources for baskets), one guard each for EOS and VIES, so that neither stops the other. A number not asked because of the pause is not logged. A fault of one member state is not counted, and neither is a VIES call that runs into our 4 seconds (`vies_timeout`): VIES waits on the member state, so that is mostly one slow country. That number's failure is remembered for its 30 seconds. An EOS call that runs into them is counted.
- **Privacy.** The number is sent to the official service and nowhere else, in the body of the request. The names and addresses the services answer with are neither read nor kept. Only the service and an outcome code are logged.
- **Where it runs.** Both are reads. The outbound-write hold governs WooCommerce, Mintsoft and Xero only, so a held or non-production instance asks VIES and EOS as production does. The staff test quote sends nothing: its answer is typed. A comparison with past orders takes what the order recorded.

## Duty and fees

Step 6 (`quote/steps/duty-fees.ts`) charges what the shop's landed cost plugin (`wclc` 1.1.9) charges; the header of that file holds the details and the source files. It is the only code that calls the EU customs rule (`lib/trade/eu-customs-fees.ts`), which decides the units, the date of the handling fee, the threshold and the amounts of our own fees. A test keeps that list of callers. Imported WooCommerce orders do not use it: they keep the shop's own fee lines.

| Scheme | Fees |
|---|---|
| `domestic`, `eu_business`, `voec`, export DDU | none |
| `eu_ioss` | `duty_flat` "EU Import Duty" (3 EUR a unit) and, from 1 November 2026, `uhf` "EU Customs Fee" (2 EUR a unit), both taxable at the destination's standard rate |
| `eu_ddp`, export DDP | one `duty_fee` "Import Duty" from the duty quote |

- A unit is a distinct HS code (6 digits) or a line with no code. Virtual lines are not counted (see Virtual products).
- **Fee settings.** `QuoteFacts.euFeeConfig` holds the shop's settings of the rule. An IOSS or EU DDP quote without it is `duty_unavailable`: the live shop differs from the module's defaults (`uhfOverThreshold` is `dutify` there), so the defaults are used only where `{}` is passed. No other destination needs it. The stored setting is `cart_eu_fee_settings`, which the live sources of the comparison run read (`quote/live-deps.ts`); the staff test quote uses the built-in values.
- **Unusable settings.** A fee setting that is given must be usable: amounts as plain decimal text of zero or more, switches true or false, `hsDigits` a whole number, `uhfOverThreshold` `wclc` or `dutify`, `uhfEffective` a valid date object (text is not turned into one here, so whoever replays stored facts must do it). A key that is present but empty counts as unusable; leave it out for the default. A key the rule does not have (a misspelt one) is unusable too. Otherwise the quote is `duty_unavailable`, with the trace entry `fee_setting_unusable` naming the key (`unknown_key` for one the rule does not have). `dutyConfig.includeHandling` that is not true or false, or an `exportCountry` that is no ISO code, does the same for a Duty Fee (`duty_setting_unusable`).
- **Amounts.** The rule's figures are EUR. They are converted at the threshold's plain rate (`thresholdFx`), each amount of a line rounded once, half up. Open point: the shop converts the amount per unit through its currency plugin before it multiplies; whether that rounds or adds the surcharge has not been checked.
- **Duty Fee.** duty + excise + additional charges + the import VAT that the VAT on goods and shipping does not cover (that VAT is never netted off the duty) + the quote's handling where `dutyConfig.includeHandling`. 0.01 or less is not a line. `components` are `duty` (duty, excise, additional charges and handling), `handling` (the Union handling fee without VAT) and `tax` (the rest); they add up to `net`. The trace says what happened: `duty_fee_charged` with the VAT credit used and what became of the handling fee (`kept`, `added`, `replaced` or `none`), `duty_fee_not_charged`, `duty_quote_priced_nothing`.
- **Union handling fee in a duty quote.** `DutyQuote.unionHandling` is the part of `additional` that is that fee. In `dutify` mode (or where our fee is not owed) it is kept and the standard VAT is added on it, outside the VAT credit. In `wclc` mode ours replaces it. A quote without it gets ours in both modes, also a quote that priced nothing. `null` with additional charges means they were not fully itemised: nothing of ours is added, they count as duty (trace `union_fee_unidentified`, only where a fee of ours would be owed). Where VAT on the handling fee is due and the destination's standard rate is missing or 0%, the quote is `tax_rate_missing`, for a kept fee as for one of ours. A destination outside the EU never gets the fee.
- **Failures.** A duty provider that failed, was not asked or answered something that cannot be read (not an object, an amount that is not a plain number of zero or more with at most 2 decimals, another currency, amounts in an answer that says it priced nothing) is `duty_unavailable`. So are missing duty settings, and a fee threshold that does not fit the treatment. The shop estimates a percentage of the goods there (5% today); the engine never does. An all-zero answer is an answer.
- **Not asked for a lost quote.** Where the quote already has a reason, or a VAT rate of the goods or the shipping is missing or its region is not judged, no duty quote is asked for and no Duty Fee is listed (trace `duty_not_asked`, `quote_incomplete`); not asking adds no `duty_unavailable`.
- **Shipping.** A Duty Fee needs the chosen option: without one nothing is asked (trace `duty_not_asked`) and the reason is the shipping step's. Where the option includes duties there is no Duty Fee; in the EU the handling fee is still charged, alone, as it is not duty. The flat fees do not depend on shipping.
- **VAT.** `quote/shipment-vat.ts` gives the VAT of the lines and of the shipping, for this step's credit and for step 7: the destination's rate for each product's tax category (0% for a gift card, see Virtual products), shipping at the standard rate when any shipped line has it and else at the highest rate of the shipped lines, nothing where VAT is removed or the goods are exported. A rate that is needed and missing is `tax_rate_missing`. A fee carries its rate; its `tax` is set in step 7 and `totals.feesNet` in step 8.
- **Monaco** is charged as France, businesses too, and the duty provider is asked about France (`importCountry` `FR`).

`buildDutyRequest` makes the provider's request for `eu_ddp` and DDP exports (CH and US at any value): each line's name, net unit price to 4 decimals, quantity, first HS code cut to 6 digits, country of origin and the weight of the whole line; the chosen shipping price; `commercial` only for a business customer in an export. There is no request without a chosen option, for one that includes duties, without duty settings, with an export country that is no ISO code or for a part of a basket. A country of origin that is no ISO code is sent as not known. The live provider is Dutify (below).

### Duty quotes from Dutify

`lib/domain/cart/providers/dutify-duty.ts` asks and reads; `lib/connectors/dutify/landed-cost-client.ts` makes the one call (`POST https://dutify.com/api/v1/landed_cost_calculator`). **Every request is billed**: one attempt, counted before it is sent.

- **What is sent**, as the shop's duty plugin sends it: export and import country, state, currency, transport mode, import type, shipping price (left out when 0), and per line the origin, unit price, quantity, title, HS code, weight of the whole line and the line key; the description `IMS cart engine`. No order number, name, street, postcode or city. No Dutify classification id (the IMS stores none), so a product for which the shop has one can be quoted differently.
- **What is read.** HTTP 2xx with a `landed_cost_result` that has all five totals (duty, sales tax, additional charges, excise, handling), each an amount of 0 or more, in the currency asked; anything else is `dutify_unreadable`, never 0. The combined totals are not read. All five 0 is an answer of its own. The Union handling fee is named only where the additional charges are fully itemised.
- **Paid once a day.** An answer is kept 24 hours (`cart_duty_cache:<hash>`) under what can change it: not the line keys, a title only for a line without an HS code, and not the shipping price for the United States. Two equal requests at the same moment can both be sent. A provider instance lives for one quote or one run: what it remembers in memory does not expire. A kept answer is judged like a fresh one (the currency asked; one that priced nothing holds no amount), and a stored read or write that takes more than 1 second is given up: a slow read is a miss, and the answer is returned although it was not kept. These limits come on top of the call's own: at worst about 11 s at the 8 s default (timeout setting, cache read and cache write 1 s each), which is to be decided with the checkout plan.
- **Budget and alert.** The comparison run and staff test quotes are counted under `cart_duty_calls:<UTC date>` and stop at `cart_duty_daily_call_budget`. The shop API's baskets are counted under `cart_duty_live_calls:<UTC date>` with no cut-off; the call that takes a day past `cart_duty_live_alert_calls` notifies the active administrators once. A cached answer counts in neither. The alert can be missed for a day: the count is saved before the level is read, so a failed read, or a count slower than its 1 second limit, leaves the one call that would have alerted silent; lowering the level below the day's count gives none, and raising it later that day a second.
- **Failures** carry a code only: `unconfigured`, `timeout`, `budget_spent`, `dutify_auth`, `dutify_quota`, `dutify_rate_limited`, `dutify_http_<status>`, `dutify_network`, `dutify_unreadable`, `dutify_bad_request`. The quote is then `duty_unavailable`; no estimate takes its place. A redirect is refused.
- **Cleanup.** Each write of a counter or a kept answer deletes the engine's old rows: counters (Calcurates counters included) more than 7 days old, and kept duty answers more than 2 days after they were written.

**Settings of the duty provider and of the duty settings** (rows of the settings table):

| Setting | Meaning |
|---|---|
| `dutify_api_key` | The Dutify API key, stored encrypted. It is kept in the owner's password store as "Dutify API key". Stored with `npm run cart:secret:set` (below) |
| `cart_duty_timeout_ms` | The limit of the whole call. Default 8000; a value outside 1000 to 30000 counts as the default |
| `cart_duty_daily_call_budget` | Default 25 calls a UTC day for the comparison run and staff test quotes; 0 stops them, and so does a value that is not a whole number |
| `cart_duty_live_alert_calls` | Default 100: the number of live calls of a UTC day past which the administrators are notified; an unreadable value counts as the default |
| `cart_duty_ddp_countries` | Country codes separated by commas: the destinations outside the EU and Norway thresholds that are quoted delivered duty paid. Default none. A code that is none stops the duty settings being read |
| `cart_duty_transport_mode` | `postal`, `courier` (default) or `freight`; another value stops the duty settings being read |
| `cart_duty_preferential_rates` | `true` states a certificate of origin on every line; anything else is no |
| `cart_duty_include_handling` | `true` or `false`, whether the duty fee includes the carrier handling of the quote. No default: without it a duty fee is refused |
| `cart_eu_fee_settings` | A JSON object of the EU customs fee settings (amounts as text, switches as true or false, `uhfOverThreshold` `wclc` or `dutify`, `uhfEffective` an ISO date). No default. `{}` states that the built-in values apply; what the shop uses has to be checked against them (`uhfOverThreshold` was `dutify` there) |

**The live sources** (`liveQuoteDeps`, for the comparison run and, through `shopQuoteDeps`, the shop API's baskets) require all four `cart_duty_*` rows above and `cart_eu_fee_settings` to be stored, empty list and `{}` included. Where one is missing or cannot be used they refuse and name it: there is no default and no test value. Their coupon source throws where the shop's coupons or catalogue cannot be read, and their business identifier check is the live one (see Business identifiers).

### Storing the settings and keys

The plain settings above and those of Calcurates (except `calcurates_base_url`) are set with `npm run settings:set -- --key <key> --value <value> --by <name> --reason "<text>" --confirm-admin --yes` (without `--yes` it shows what would change). None has a settings screen.

The two keys are set with `npm run cart:secret:set -- --key dutify_api_key --by <name> --reason "<text>"` (or `calcurates_website_key`), with the key piped in on standard input from the password store, never typed as an argument. A value with white space or anything but printable ASCII is refused. The command stores it encrypted, records who set it and why, and prints neither the key nor its length. Run both commands in the installation's environment (`set -a; . <env file>; set +a`).

## VAT

Step 7 (`quote/steps/vat.ts`) sets the rate and the tax of each line, of the chosen shipping and of each fee (none on a fee that is not taxable). Lines and shipping take their rates from `quote/shipment-vat.ts`, as step 6 does; a fee has the rate step 6 gave it.

- **Rounding.** The shop's checkout rounds VAT once per order (its setting "round tax at subtotal" is on; checked against paid amounts). Some stored orders were re-rounded per line after payment, so a stored total can differ from the paid one by a few pence. The engine rounds once per order (`vatRounding` `at_subtotal`, also when none is given); `per_line` rounds each line's, fee's and shipping's tax to the penny before summing, for comparing with such orders.
- A line's, shipping's and fee's `tax` is text of 4 decimals. Totals are summed from the unrounded amounts, never from these texts (two lines of 0.945 and 2.745 at 21% total 4.46; from the texts they would be 4.47).
- A rate that is needed and missing is `tax_rate_missing`, with a `vat_rate_missing` trace entry naming the line, the shipping or the fee. A 0% rate is a rate. A line, shipping or taxable fee without a rate shows `taxRate` and `tax` as null, not as 0; lines and shipping are null until this step has run.
- A configured rate that is no fraction from 0 to below 1 counts as not configured (trace `vat_rate_unusable`).
- **Other territories (open point).** The French overseas departments, Åland, Livigno, Büsingen, Heligoland and Mount Athos have VAT of their own and are charged the mainland rate today.
- Without a tax treatment the step does nothing: the quote has its reason already.
- **Regions with their own VAT (open point).** IMS tax rates have a country and no region. The Canary Islands, Ceuta and Melilla (Spain; state `GC`, `TF`, `CN`, `CE` or `ML`, or a postcode starting 35, 38, 51 or 52) and Madeira and the Azores (Portugal; state `PT-20` or `PT-30`, or a postcode 9000 to 9999) do not have their mainland's rates, so no rate is used there: `tax_rate_missing`, with the trace entry `special_vat_region` naming the region (never the postcode). Such an address cannot be quoted with VAT until the engine has rates by region. An accepted business pays no VAT and is quoted. The subtotals that coupons and free shipping compare still use the mainland rate in those regions and in an address that is not judged, and the tax treatment still follows the country (these territories are not treated as outside the EU).
- **Spain and Portugal need a postcode.** Where VAT is charged, the region is judged only from a state on the lists above (with or without `ES-` or `PT-`) or from a well-formed postcode (5 digits for Spain, 4 or 7 for Portugal, spaces, hyphens and a country prefix aside); a well-formed postcode on no list is the mainland. Anything else (the country alone, a short postcode, a province name) is `tax_rate_missing` with the trace entry `vat_region_not_judged`, which names the country only. A cart estimate with the country alone is therefore incomplete there. An accepted business is not affected.

### Which rate

`pickDestinationRate` (`quote/destination.ts`) takes the rate of the country and the product's tax category, matched without regard to the case of the stored code.

- A country can hold two rates of one category that differ (a mainland and a territory rate). The one named exactly `<CC> VAT` (upper-case country code) is taken. Where that is not exactly one, the rate is not known: `tax_rate_missing`, with the trace entry `vat_rate_ambiguous`. Rates that charge the same: the first in the order they were gathered.
- A reverse-charge rate is never a candidate.
- A rate without a country counts for a known country only outside the STANDARD category and only in the UK VAT area and the EU. The IMS holds its ZERO rate for GB only, so a zero-rated product to any EU country, or to Norway under VOEC, is `tax_rate_missing`. A country without a STANDARD rate of its own is `tax_rate_missing`, not 0%.
- A rate of the destination in another category is never taken (a zero-rated output row of CH does not answer a standard product to CH).
- A rate of another country is never taken. Orders and export shipping are booked on the zero-rated output rate the IMS holds for GB; a quote does not state that rate as a destination's, so an export without a rate of its own has none (`tax_rate_missing`).

## Gathering the facts

`gatherQuoteFacts(input, deps)` (`quote/gather-facts.ts`) builds `QuoteFacts`; `quote(input, deps)` gathers and calls `computeQuote`. It writes nothing and logs nothing. One instant, `pricedAt`, is used throughout; an unreadable one throws before any call. A fact given in `deps.overrides` replaces the gathered one and its source is not called (a key with the value `undefined` is not given). The one exception: where the products are gathered here and their categories and brands are not known, a rule or coupon that needs them is refused even when it was given; with `products` given too, the catalogue is not read and they stay as given. Nothing is cached between quotes.

In this order:

| Fact | From | When it fails |
|---|---|---|
| `baseCurrency` | the organisation row, as the rate lookup finds it | throws |
| `products` | `products`, one per basket product that exists, and the parents of its variants | a product without a row has no fact (`product_unavailable`) |
| categories and brands | the shop's catalogue (`deps.catalogue`, once) with `wooTermsOf` | see below |
| `fx` | `fx_rates` at `pricedAt` (the plain rate) and `cart_currency_surcharges` | `{ ok: false }`: no rate, a rate that is too old, a refused rate, or a setting that does not parse |
| `thresholdFx` | the plain rates of the threshold currency (EUR for the EU and Monaco, NOK for Norway) over the quote currency; no surcharge | `{ ok: false }` |
| `taxRates` | the active rates usable for sales, ordered by country, category, name and id | throws (database) |
| `freeShipping` | `cart_free_shipping_methods` | `{ ok: false }` when it does not parse |
| `vatRounding` | always `at_subtotal` | |
| `rules` | `deps.rules(pricedAt)` | refused with `rules_unreadable` |
| `coupons` | `deps.coupons(codes)`, only with codes | every code `unsupported` |
| `customerRoles` | `deps.roles`, for a customer; `[]` for a guest | left out: a rule with a role condition is then `unsupported_rule` (`customer_roles_unknown`) |
| `businessId` | `deps.businessIds`, only for a business shipped to the EU-27 with a VAT number or EORI; else `not_checked` | `unavailable`, which accepts nobody |
| `dutyConfig`, `euFeeConfig` | `deps.dutyConfig`, `deps.euFeeConfig` (the comparison run reads the stored settings; the staff test quote with live providers the stored duty settings, else test values, and the stored EU fee settings or none; with typed values test values) | left out: `duty_unavailable` where needed |
| `shipping` | the shipping provider, with the request made from the basket after step 3 | see below |
| `duty` | the duty provider, with the request made after step 5, only where the duty step would use the answer | see below |
| `balances` | the balance provider, asked about all the codes, only when an accepted code is store credit and there is a line and a known country | see below |

The settings are read as their rows, never through the helper that lets an environment variable stand in.

- **Age of a rate.** A rate the engine looks up itself (the quote currency and the threshold rate) may be at most 7 days older than `pricedAt` (24-hour periods, inclusive; `CART_FX_MAX_RATE_AGE_DAYS`, the limit of the reconciliation pack). A rate pinned by hand (`manualOverride`) that is still the latest of its currency has no limit, as there. An older rate is `no_exchange_rate`. The age is measured from `pricedAt`, so quoting a past order later changes nothing; only an order placed in a gap of more than 7 days in `fx_rates` gets no rate. A replay that takes the rate from the order looks nothing up and has no limit.

- **Unknown categories and brands are not "none".** Where a basket product's terms are not known (or the catalogue cannot be read) and a discount rule in date at `pricedAt` filters by category or brand, or takes the cheapest in categories, the rules become a refusal (`product_terms_unknown`). A coupon that includes or excludes categories becomes `unsupported`. Without such a need the quote goes on. The shipping request carries category ids, so shipping is then not asked: `{ ok: false, reason: 'error', code: 'product_terms_unknown' }`.
- **Variants.** A variant with no HS code, country of origin, weight or size of its own takes its parent's, field by field. A product is `sellable` when its status allows it and it is active. The length is the stored depth. `originCodes` and `shippingClass` come from the shop's catalogue (helper plugin 1.7.0): the origin codes of the product's `origin` terms (a variant: its parent's; `[]` where it has none, null where the shop did not tell) and the slug of the shipping class (a variant without one has its parent's). `virtual` is the product's or variation's own flag (null where the shop did not tell). `isBackorder` is always false: no published product of the shop allows backorders.
- **Providers.** A request that cannot be made or is not needed gives `{ ok: false, reason: 'not_requested' }`, which is no failure. No shipping price is asked for where a rule or coupon already rules a complete quote out (`unsupported_rule`, `unsupported_coupon`): the quote lists no provider option, gives no shipping reason, and says `shipping_not_asked` in its trace (duty says `duty_not_asked`, `quote_incomplete`). A provider that throws gives `{ ok: false, reason: 'error', code: 'provider_threw' }`; what it threw is not read. A business identifier is not checked for an empty basket. Every failed answer of a provider that was called is traced `provider_failed { provider, reason, code }` in its step (4 shipping, 6 duty, 9 balances), so that a later run can tell a quote worth trying again. Timeouts are the providers' own.
- **Replay.** The facts are plain data: stored as JSON and read back they give the same quote. The one exception is `euFeeConfig.uhfEffective`, a date object, which whoever replays must turn back into one. A fact that was left out is gathered again unless the replay supplies it, so a run that must call nothing also gives `deps` whose database and sources fail when called, and checks that none was.

### Open points

- The product import does not read the start and end dates of a sale, so a stored sale price counts as active; and it keeps the old list price when the shop empties it.
- A refused coupon is provisional while no country is known.
- Gift cards are not marked on products yet and count towards the thresholds.
- There is no ZERO tax rate outside GB, so a basket with a zero-rated product cannot be quoted to an EU country or to Norway under VOEC.

## Totals

Step 8 (`quote/steps/totals.ts`). `grandTotal` is the goods, shipping and fees without VAT plus the VAT, summed unrounded and rounded once, half up. It is the amount that counts: `goodsNet`, `taxByRate` and `taxTotal` are rounded each on its own for display and can add up to a penny more or less. Do not add the parts up again. `taxTotal` is the VAT on lines, shipping and taxable fees; the import VAT inside a Duty Fee is part of that fee's `net`.

- `taxByRate` groups by rate id and rate and keeps a 0% rate; with VAT removed or goods exported it is empty. WooCommerce instead groups by rate code, rounds the shipping tax of a rate apart from the rest and hides zero amounts, so the shop can show a VAT a penny from ours.
- An incomplete quote holds only the totals that are wholly known. With a line left out there are no goods, fee or tax totals; with a rule or coupon that cannot be judged only the goods subtotal of the goods totals, and no fee or tax total; without a chosen option no shipping or tax total; with fees that could not all be worked out no fee or tax total. Where VAT is removed or the goods are exported the tax total is 0 in any case, except an export decided by the value of the goods (Norway above 3000 NOK): while the goods are not wholly known it could be VOEC, so no tax total is given and the lines and the shipping show no rate.

## Credit

A balance that needs an exchange rate that is missing is `no_exchange_rate`. A store credit that was entered and is not needed (nothing is left to pay) leaves the trace entry `credit_not_needed`.

Step 9 (`quote/steps/credit.ts`). Store credit is payment: it changes no total and no VAT, only `amountDue`. The accepted store-credit codes are used in the order entered, each up to what is left.

- A balance in GBP in a quote of another currency is converted like a price (rate and surcharge), rounded half up; a balance already in the quote currency is taken as it is.
- A balance of 0 applies nothing (trace `credit_empty`).
- A needed balance that was not gathered, a failed provider, an accepted credit without a balance, or an answer that cannot be read (not a list, a position that is no entered code or named twice, an amount that is not plain with at most 2 decimals, a third currency) is `balance_unavailable`. The reason is given also where there is no grand total. No balance is needed without an accepted store credit.

## Complete and incomplete

A quote is complete, with every total, a treatment, shipping and an amount due, or incomplete, with reasons and no grand total or amount due. A quote with no reason that lacks any of these is a fault in the engine and throws. A step that cannot run adds its reason and the later steps still run where they can. Each reason is listed once, in this order:

| Reason | Meaning |
|---|---|
| `no_lines` | The basket is empty |
| `no_address` | No ship-to address, or a country that is no known code |
| `product_unavailable` | A line cannot be sold or priced |
| `no_exchange_rate` | No rate for the quote currency or for a threshold |
| `unsupported_rule` | A discount rule the engine does not understand |
| `unsupported_coupon` | A coupon the engine cannot judge |
| `shipping_unavailable` | No shipping options could be had |
| `shipping_not_chosen` | No shipping option is chosen |
| `shipping_option_unknown` | The chosen shipping option id is not offered |
| `tax_rate_missing` | No VAT rate for the destination |
| `duty_unavailable` | Duty is due and could not be quoted, or the duty or fee settings were not gathered |
| `balance_unavailable` | A store credit balance could not be used |

The reasons are stable codes. `details` says, for a program, what a reason is about; a reason that points at nothing has no entry, and one reason can have several. Lines and codes are positions in `input.lines` and `input.codes` (from 0): a quote never holds an entered code.

| Reason | Detail |
|---|---|
| `product_unavailable`, `no_exchange_rate` (of a line) | `line`, `productId`, `why` (`quantity`, `unknown_product`, `variable_parent`, `component`, `not_sellable`, `tax_inclusive_price`, `no_price`, `zero_price`, `no_exchange_rate`); one entry per basket line of the product |
| `unsupported_coupon` | `code`, `why` |
| `no_address` | `missing`: `country` |
| `shipping_unavailable` | `missing`: what Calcurates needs and the address lacks (`postcode`); no entry for any other failure |
| `tax_rate_missing` | `missing`: for a Spanish or Portuguese address whose region cannot be told; `state` and `postcode`, either of which settles it |
| `shipping_option_unknown` | `optionId` |

A coupon the basket refuses is not a reason: it is in `rejectedCodes`. There is no stock code: the engine does not judge stock, and the plan that adds the basket adds the code together with the stock fact.

`businessIdUnverified` is true where VAT is removed for an EORI that could not be checked, so a check by hand is owed; it is part of the quote and of `quoteHash`, as the trace is not. A stored comparison keeps the reasons and details as codes and positions, without the option id (`comparison/trace-redaction.ts`).

## The engine version

`ENGINE_VERSION` (`quote/types.ts`) is in every quote and on every comparison row. **Raise it with any change that can change a result**: an amount, a verdict, whether a quote is complete, a reason, or what a stored quote says. That includes a change in what is gathered for a quote (which rate, setting or fact is used), not only in the calculation. A change of wording, layout or speed alone does not raise it.

The go/no-go count takes rows of older versions as they are: a judged LIVE row is not worked out again, and a `MATCH` of an older version counts towards the orders needed and the clean days. The report shows how many new orders of the window were judged by an older version, so that the owner can weigh it; it blocks nothing.

## Replaying past orders

A price of 0 that an order took was sold, so a replay with the order's prices, and a price that was in force at the order, ask for no mark. The live quote does ask: an order that would pass (the same amounts, or a difference that a changed input explains, which stays its cause) but for an unmarked product with a price of 0 is left out as `unmarked_free_product`, and one that differs for another reason too fails with its cause and carries `unmarked_free_product` as a mark.

`lib/domain/cart/comparison/from-wc-order.ts` turns a past WooCommerce order and a recording of the shop (schema 2, see `docs/woocommerce.md`) into a quote input, the facts the order settled and the order's amounts in seven parts: line prices, discounts, shipping, duty, fees, VAT and total. It calls nothing. How an order is read and what each mode takes from it is written in the file's header.

- **Exchange rate.** The order stores GBP per unit of its currency, without Aelia's markup. The engine's rate is the inverse; the markup is 0.02 added to the rate for orders created before 2026-12-23 13:56 UTC and 2% of the rate from then on. A foreign order without a readable value has no rate. Confirmed on EUR and USD orders; NOK rests on one order line.
- **Modes.** `live` gives only what the order settled, and the recorded shipping and duty where the options ask for them (without them no shipping option is named). Quote it through `settledDeps(deps)`: the coupons the live source gathers are read as `asSettled` (usage counts and e-mail bindings are not judged again, and a code the shop no longer has refuses the quote instead of being rejected). A per-customer limit is still refused by the live source. The other modes: `recorded_prices` also the recording's rules, coupons, products and tax rates; `recorded_prices_and_discounts` takes the line amounts from the order (`recordedLines`, which step 3 puts on the lines in place of computed discounts); `recorded_all` also the shipping price and the duty fee.
- **A rule's own coupon** is a coupon line with `coupon_info` id 0 (by cart label only where that record is unreadable). A cart rule with no label has its title as the coupon's name: the helper sends it then (`cart_title`), and the recording writes the same placeholder as the rule's label and on the order line.
- **Line prices** of a line with `_wdr_discounts` come from that record (`initial_price` is the unit price before the rules), never from today's price.
- **Skipped, never guessed,** one reason per cause: `cancelled`, `failed`, `no_lines`, `unreadable_date`, `blank_amount`, `unmapped_product`, `deleted_product`, `bad_quantity`, `two_prices` (one product at two prices), `unpriced_line`, `unreadable_sale_date` (a reduced price whose sale dates cannot be read), `unreadable_wdr`, `unknown_fee_kind`, `credit_conflict` (store-credit or coupon records that disagree, or a store-credit fee line), `no_coupon_type` (a coupon line without any record of its type), `no_shipping_line`, `two_shipping_lines` (only where the recorded shipping is used), `rule_missing` and `coupon_missing` (only where discounts are computed: the rule or coupon of the order is not in the recording; store credit needs no row), and `legacy_duty`. In a comparison run the first five (the channel skips too) are judged from the order alone, before any product or catalogue read, so such a row is never a trade account.
- **Marks.** A case that is quoted can carry `edited_since_order` (a rule or coupon the order used was changed after the order, store credit not counted, as it is payment and spending it may touch its record; using an ordinary coupon does not move its modified date, and a coupon amount changed only by code may not move it either, which leaves a failure to look at, never a wrong pass: the rules its lines' `_wdr_discounts` records name, the rules whose cart label a rule-coupon line carries, and the codes; a rule switched off or deleted since the order is not in the recording, so its change cannot be seen; a cart rule whose label was edited since the order no longer matches the order's coupon line, so that edit cannot be seen either) or `vat_rounding_undecided` (the order's VAT fits both rounding rules; `at_subtotal` is used).
- **Recorded line amounts** (`recordedLines`) keep the precision the order stores.
- **Free shipping** of a coupon stays known from the order's own record where the coupon is gone.
- **Duty under the EU low-value scheme** is always the engine's own flat duty, which is what the comparison tests; an older duty line without a fee kind there is `legacy_duty`. The input is judged with the threshold rate the order holds. A `live` quote can gather a rate the order did not have, so **after a live quote with the recorded duty, call `legacyDutySkip(order, quote.treatment)`** and drop the order where it says `legacy_duty`.
- **Rounded subtotals.** The REST API writes a line subtotal at 2 decimals, so a `_wdr_discounts` price may differ from it by up to half a penny per line; the price is then the record's (also where it has 3 decimals).
- **Paid total** (`paidTotalOf`): gateway fee plus net. A stored payout currency must be the order's; PayPal stores none, so there the sum counts only within 0.05 of the stored total.
- **Open:** the shop's shipping methods are not mapped to the provider's option ids; a replay uses the order's own shipping line. A recording holds no fee, duty or free-shipping settings: a caller states them, or the fee module's defaults apply.

### Replay cases

`tests/fixtures/cart-replay/*.json` holds orders that are replayed by the test suite with recorded prices, shipping and duty fee and **computed** discounts; each must
match on all seven parts. The committed cases are invented (the repository is public); cases made from recorded orders are read from the directory in `CART_REPLAY_REAL_DIR`, outside every git work tree. The format, when a case may take its discounts from the order, and the
differences expected on real orders are in the [README there](../tests/fixtures/cart-replay/README.md).

## Judging an order

`lib/domain/cart/comparison/` holds the pure rules that judge a quote of a past order, which the comparison run below applies.

- **Parts** (`compare.ts`). The seven parts of the live quote against the order, `diff` = quote less order, to the penny. A missing or incomplete quote has no amounts; its partial totals are never compared.
- **Skips** beside the replay's own: `other_channel` (eBay only: eBay sets those prices) and `stored_total_rewritten` (created before 2026-12-24 10:32 UTC with a stored total 1 to 3 pence from what was paid; the shop rounded VAT again on REST changes until then). A skip is neither a match nor a failure.
- **Verdict** (`classify.ts`), first match wins: `SKIPPED`; an incomplete live quote is `FAIL` (its reasons, in the order `unsupported`, `tax_treatment`, `shipping_rate`, `duty_quote`); a quote that MATCHES is `MATCH`: all seven parts equal and, where the shop's treatment of the order can be told and the quote has one, the same scheme (`quoteMatches`; the same test decides the passes below and whether replays are run); `PASS_INPUT_CHANGED` with cause `sale_price_kept` where the shop's way with a sale item matches (next bullet); `PASS_INPUT_CHANGED` where a replay is complete, matches in the same sense and has its own evidence; else `FAIL`. In a LIVE run the shipping and duty of a replay come from the live providers, never from the order: a replay holding the order's own would let a live shipping or duty difference pass on price or rule evidence.
- **A sale item with a discount rule** (`sale_price_kept`). The shop still drops the sale price, so where the trace of the quote to be judged has `sale_price_kept` or `exclusive_rule_passed_over` and the quote does not match the order, the same facts are priced with `saleAgainstRule: 'shop'`. Only where the item prices and discounts then equal the order's is that basket quoted in full (shipping and duty are asked again, which can be a billed request). A match: passed with this cause, the row keeping the engine's own parts and trace. Otherwise the passes are worked out as without it; the cause of a failure is read from that quote where it is complete and no replay of the order's prices is judged. The replays of the order's recorded prices are priced the shop's way too and keep their own cause. Once the shop charges the lower price itself, this has to be taken out.
- **Evidence.** A fixed price in the order's currency (not GBP), a staff order (`created_via` is `admin`; a missing or unknown channel is no evidence that a price was set by hand, so it is not one) or a price observed to have changed: the `recorded_prices` replay, named `fixed_currency_price`, `manual_edit` or `price_changed` in that order. A rule or coupon changed: the `recorded_prices_and_discounts` replay, `rule_or_coupon_changed`; without price evidence it also needs the live and the replayed unit prices to be equal, so that an edited rule never excuses a price. A product's modified date in WooCommerce is not evidence: nearly all products are modified within a month.
- **Cause of a failure**, from the last replay the evidence names that there is, else from the live quote: a different scheme is `tax_treatment`; of line prices, discounts, shipping, duty and fees only shipping differing is `shipping_rate`, only duty or fees `duty_quote` (VAT and total follow); only VAT, discounts and total differing, each by at most 0.02, is `rounding`; else `unexplained`. Equal amounts on another scheme are not a match, so they end here as `tax_treatment` unless a replay on the right scheme proves a changed price or rule (a changed price can move an order over the 150 EUR limit).
- **The shop's treatment** of an order is read from its destination, `is_vat_exempt`, the fee kinds and, for Norway, whether VAT was charged. Where it cannot be told it is not compared. For a private EU order (and Monaco) `duty_flat` without `duty_fee` is `eu_ioss` and `duty_fee` without `duty_flat` is `eu_ddp`, each with or without the handling fee line `uhf`; both duty lines, `uhf` alone or neither cannot be told. No scheme is compared either where the engine would give another one than the order shows: a VAT-exempt order to Monaco, and a Norwegian order with no VAT and nothing shipped.
- **Region** (`region.ts`) is a reporting group: `GB` (with IM, JE, GG), `EU_PRIVATE`, `EU_BUSINESS`, `US`, `CH`, `NO`, `OTHER` (Monaco too).
- **What may be stored** of a quote (`trace-redaction.ts`): an allowlist builds a new object. Descriptions, labels and unlisted fields are dropped, an unlisted trace `detail` key keeps its name with the value `redacted`, and a listed value that does not have its expected shape reads `redacted`. `why`, `reason` and a trace entry's `code` are held to the engine's own words.

## The comparison run

`runCartComparison` (`comparison/run.ts`) quotes past orders and saves one judged row each. It is pure: the shop, the providers, the database and the time come through `ComparisonPorts`, whose behaviour each member states. `comparison/db-ports.ts` is the database side. `comparison/live-ports.ts` adds the connected shop and the providers, one instance per run; the hourly job and `npm run cart:compare` call it (below), and both are off while the cart switches are.

- **Kinds.** `LIVE`: new orders, with the engine as it is now. `REPLAY`: older orders with their own prices, discounts computed by the shop's current rules and coupons, and their own shipping; no shipping, rules, coupons, balance or identifier source may be reached, and duty is asked where due.
- **Which orders.** WooCommerce links only, never hand-linked ones; "created" is the shop's creation date; an order the IMS holds without one is never pending in a run (the report counts it). LIVE: created at or after `cart_comparison_started_at` (written once, by the first LIVE run; a date or an instant with its zone; no real date, or one more than a minute ahead of the run, stops it as `unconfigured`) with no LIVE row, oldest first. A run asks for four times `maxOrders`, at most 400. REPLAY: a date range and regions; orders without a REPLAY row first, then the longest ago compared. A replay run reads on until `maxOrders`, the end of the selection or 1000 orders read from the shop; `outOfRegion` counts the orders read that are in none of the regions, `more` says that orders never replayed were left untried; a failed read of it counts as an error and gives `more: true`. A judged LIVE row is final (the one row that can be replaced is a give-up after an error, below); a REPLAY row is replaced when the order is replayed again, except that a skip never replaces a verdict. Orders outside the regions save no row and are read again by the next run, so more than 1000 of them ahead of an order hide it: take a shorter date range.
- **A LIVE order.** Skips first, without a quote. Then the live quote, in two passes: the first lists the shipping options, the order's is chosen (courier key where the line stores one, else the label without the duty words; free shipping by method id; two candidates or none: no option, and the order fails as `shipping_rate`), and the quote is asked again with it. An order that is to be tried again is left after the first pass, before the duty provider is asked. Both passes and the replays share the order's sources, and an equal question is answered from memory.
- **Replays** are run only where the live quote is complete and does not match and there is evidence. In a LIVE run they take the order's prices (and for rule evidence its discounts) over the live quote: shipping, duty, fee and duty settings, tax rates, balances and every product field but the two GBP prices are the live ones.
- **Price evidence** counts only where every line whose unit or regular price differs from the order's has its own: a fixed price, or an observed change. An observed change needs the price in force when the order was placed (the last observation at or before it) and a later observation, and the engine, given that earlier price and otherwise the products exactly as the live quote had them, must arrive at the order's unit price. The IMS stores no sale dates and sells at a stored sale price, so the shop's dates are not applied: an order placed before a scheduled sale began shows that gap as a difference. A WooCommerce order stores no regular price of its own to hold it against. The surcharge setting is not evidence: the quote uses the order's own rate and surcharge.
- **Rule or coupon evidence** needs something that changed after the order (the mark `edited_since_order`, or a rule the live quote applied that changed), and counts per source. A coupon of the order whose discount in the quote differs from the order's must itself have changed. The automatic rules are one source: if what they took differs, at least one rule the order used or the live quote applied must have changed, and where an unchanged one took part too the row is marked `other_discount_sources`. Where one coupon's amount depends on another, or a rule's on a price that also changed, this can fail an order that a person would pass. So can a penny of rounding in an unchanged coupon or rule beside an edited one: the comparison is to the penny. It never passes one that should fail.
- **Retried, not judged** (no row): a provider that timed out or failed (`provider`), a balance that could not be read (`balances`), an order the shop says it does not have (`not_found`), a thrown error (`error`), a failed read of the shop's order, catalogue, rules or coupons, and a refused read of the fee or duty settings, and a live quote that lacks only whether a product is virtual or not (`product_terms`: the shop's helper plugin is older than 1.7.0, or its catalogue does not hold the product; `tax_rate_missing` is part of it only where every missing rate is that of a ZERO product with the unknown flag, which would take GB's zero rate if it were a voucher; a quote that is incomplete for another reason too, or whose goods already differ from the order's, is judged all the same). A question the engine never asked (missing weight or address, or the origins of a product) or a provider refuses as it is (400, 422) is a failure, as is an empty answer. The business identifier service is never asked in a run, since a past order says itself whether it was exempt: the retry `business_id` cannot occur, and a run does not test the identifier check.
- **Given up.** A LIVE order placed more than 7 days before the run that would be left for later because of its own state (`provider`, `business_id`, `balances`, `product_terms`, `not_found`, `error`) is saved as SKIPPED, `not_comparable_<word>`, counted as skipped and as `gaveUp`. A failed shop read does so too (`not_comparable_shop_read`), decided at the end of the run, only where the shop gave another order and its catalogue in that run and the run did not stop as `shop_unreadable`. Never for a budget, a key, a settings read, or because the save of a verdict threw. A give-up as `not_comparable_error` blocks the report's count until the order is judged (below); the other words do not. It has no region and no currency where the shop's order could not be read. An old order whose shop read fails can stay pending past the 7 days while the runs end as `shop_unreadable`, since nothing is given up as `not_comparable_shop_read` in such a run. **The age is all that is asked: an order already that old is given up at its first try.** After a pause of the scheduled job, or with a start set by hand in the past, one short outage gives up every old order it meets; a REPLAY can still judge them.
- **The run stops early** when its lock is lost (`lock_lost`: the lock ends with its database connection; asked before each order, and again before and between the give-ups at the end of the run; a run that had already stopped for another reason keeps that reason and gives nothing up), when a provider's daily budget is spent (`budget_spent`), when a key is missing (`unconfigured`; before the first order where `missingSetting` knows it), when a provider refuses the key or account (`provider_refused`: the duty provider's refused key, quota or rate limit, 401, 403 or 429 of the shipping provider), when the fixed prices or the currency plugin's markups cannot be read (`shop_unreadable`), and after faults in a row (`comparison/streak.ts`), LIVE and REPLAY alike. A fault is a failed shop read, a provider that did not answer or a thrown error (a failed save too); `not_found`, `balances` and `business_id` are none and leave the row of faults as it is. A compared order ends the row; a skipped order or one outside the regions ends it only where every fault in it was a shop read. An order skipped on what it shows by itself (eBay, cancelled, failed, no lines, a blank amount, an unreadable date) reads no catalogue, so it ends only a row of failed order reads: one that holds a failed read of the catalogue goes on. A database or settings fault while the catalogue of an order is built is an error of ours (`errors`, step `catalogue`), not a shop read, and never gives an order up. After three the run asks one order from the far end of its batch: one that ends the row lets the run go on, a fault stops it (`shop_unreadable`, `provider_unavailable` or `errors`, by the last fault), as does having none left. One that does neither is followed by another such order. A run may spend three of them that did not end the row; one that did is not counted. A failed read of a further REPLAY page ends the run with its summary, `errors`. The rest stays pending. `maxOrders` is at most 200; an order left for later does not count towards it, one given up during the run does.
- **Accepted limits of these stops.** Three faults on the last places of a REPLAY page stop the run although more pages follow. Probes that say nothing (orders gone from the shop, outside the regions under a provider streak) use up the three. Many orders whose save or shop read always fails slow the queue down: until the age limit for reads (which does not act in a run that ends as `shop_unreadable`), without end for saves, which give no order up; where they fill the whole batch asked for, nothing is compared and nothing given up. Three unreadable orders alone in the queue stop each run as `shop_unreadable` although the shop is well, so an alarm on `stopped` should allow for that. Orders given up at the end of a run come on top of `maxOrders`. While only a provider is down, each order can still make a paid call that fails: up to three per order that counts towards `maxOrders` (75 at the default of 25, 15 at 5, about 600 at 200), bounded by the provider's daily budget. A save that fails there counts in `errors` and does not stop the run.
- **The row** (`cart_comparison_results`): ids, verdict, region, currency, the seven amounts, code words (`marks`), both exchange rates, the surcharge used, the currency plugin's markup and whether the two disagree, both tax schemes and the redacted quote. No name, address, postcode, e-mail, VAT number, coupon code or credit balance. A trade account (a role in `cart_comparison_trade_roles`) is marked. An order that names a customer the shop no longer has is compared without roles and marked `customer_missing`. A run's summary counts `errors` by step (`errorsBy`: `read`, `catalogue`, `quote`, `save`).
- **Price observations** (`cart_price_observations`): at the start of each LIVE run, a row for every product whose GBP regular or sale price differs from its latest one. A product's first row is a starting point, not a change. A change is dated when it was observed, not when it was made: an order placed between the two has the new price, the observation in force still holds the old one, and the order then fails rather than passes. That window is up to an hour with hourly runs, and as long as any gap in them.

### Running it

**Switches.** `cart_engine_enabled` and `cart_comparison_enabled` both have to be `true`; both are off. With either off the job answers `{ "skipped": "switch_off" }`, the script refuses, and nothing is read from the shop or a provider.

**The job** `cart-comparison` (`/api/cron/cart-comparison`, **Settings > System > Scheduler**, group *Cart engine*) is registered switched off, hourly at :17 (`17 * * * *`), and runs LIVE. **By hand:** `npm run cart:compare -- --live [--max <n>]`, or `npm run cart:compare -- --replay --from <date> --to <date> [--regions <list>] [--max <n>]` (dates of the shop's order creation in UTC, both days included; regions `GB`, `EU_PRIVATE`, `EU_BUSINESS`, `US`, `CH`, `NO`, `OTHER`; without `--regions` all of them, and an empty list is refused), or `npm run cart:compare -- --live --order <IMS id or order number> [--order <...>]` for orders given up after an error (next paragraph). The script first prints how many Dutify calls are left today, then one line per saved order (id, verdict, cause or skip reason, marks) and the run's summary; it exits 0, 3 (refused) or 5 (stopped, errors or failed).

**Connection not there.** WooCommerce credentials that are not stored or cannot be read, and a helper read that answers `not_configured`, are a fault of the IMS, also where they become unreadable during a run (after a failed VAT rate, coupon or store-credit balance read the stored connection is read again): the order counts as an error, nothing is given up, and the run ends as `errors`, not as `shop_unreadable`. An order outside the regions of a REPLAY reads no catalogue and therefore ends no streak of failed catalogue reads.

**One run at a time.** Job and script hold one advisory lock for the whole run; the second answers `already_running`. Both refuse in maintenance mode.

**Settings** (`npm run settings:set`, administrator):

| Setting | Meaning |
|---|---|
| `cart_comparison_max_orders_per_run` | Default 25, 1 to 200. `--max` overrides it for one run |
| `cart_comparison_trade_roles` | Role slugs of the shop, separated by commas, whose orders are marked as trade. Default none |
| `cart_comparison_started_at` | Written by the first LIVE run; orders created before it are never compared LIVE |

Before a LIVE run `calcurates_website_key`, `dutify_api_key`, the duty and EU fee settings, `wc_url`, `wc_consumer_key`, `wc_consumer_secret` and `wc_webhook_secret` have to be stored (a REPLAY needs all but the Calcurates key), and a stored `cart_free_shipping_methods` has to be readable. Where one is not, the run stops as `unconfigured` and names it.

**What it reads of the shop** (GET only; no shop data is changed, though the helper plugin notes each signed read's one-time number in the shop's options table for a short time, and clears old ones): per run, at most once each, the catalogue structure, the discount rules, the VAT rates, the fixed prices and the currency markups; per order, the order, the prices and sale dates of its products (each product once per run), its coupons and its customer's roles. The live quote reads coupons again. A failed read is not remembered: the next order asks again. A VAT rate row without its fields makes the VAT read a failed one. A line with no product id (`product_id` 0) skips its order as `unmapped_product`; WooCommerce also answers that for a product that has been deleted.

**Answer and outcome.** The job's answer is the summary, or `skipped`, or `{ "aborted": "run_failed" }` (something threw; no text of it is returned or logged). A run that `stopped` for any reason, that has `errors` or that was aborted is a failed run (HTTP 500). Orders counted in `failed` are findings, not a failure of the run.

**Runbook.** The rollout, step by step, and the go/no-go: [`docs/ops/cart-comparison-rollout.md`](ops/cart-comparison-rollout.md). About the runs themselves:

- **First LIVE run: a small cap** (`npm run cart:compare -- --live --max 3`). The run has never been run against the real shop and providers. Read the saved rows before raising the cap or switching the job on. Dutify bills each request.
- **`maxOrders` counts orders judged or skipped**, not orders tried: an order left for later does not count, so a LIVE run tries up to four times the cap (at most 400), and a REPLAY reads up to 1000 orders from the shop. Orders given up at the end of a run come on top.
- **`more`** (REPLAY) says orders never replayed were left. Do not repeat a run on `more` alone: repeat while the runs still compare orders. A run that `stopped` can have `more: false` with orders left.
- **Given up.** An order already more than 7 days old that cannot be judged because of its own state (a provider, balance or shop read that failed, or an error) is given up at its first try, so after a pause check `gaveUp`; a REPLAY can still judge those orders. One that can be priced is compared as usual.
- **An alarm on `stopped`** has to allow for `shop_unreadable` while the shop is well (a few orders that always fail to read, alone in the queue).
- **Judging an order given up after an error.** `npm run cart:compare -- --live --order <IMS id or order number>` (repeatable, at most 200; not with `--max`, `--from`, `--to` or `--regions`) judges exactly the named orders, as a LIVE run does, once what failed has been put right. The switches, keys and budgets apply as in any run. It takes only an order whose LIVE row is `not_comparable_error` and whose WooCommerce link is still there; the script names every other one as not such an order, save one that was given up after an error and has since lost its link or has no creation date, for which it says which of the two is missing. Where one order number names more than one order, such an order is named by its sales order id. The verdict, or a skip for what the order shows by itself (cancelled, for example), takes the place of the give-up. A try that fails again leaves the row as it is, and such a run never writes a give-up. The hourly job does not take these orders up again, and a REPLAY does not clear them: it saves its own row. A give-up whose order can no longer be judged (its link is gone) counts until the order's day leaves the 30-day window.
- **The queue read** (orders not yet compared) is not indexed on the shop's creation date: it scans the orders table, about 13 ms at 200,000 orders.

## The report and the go/no-go count

**Sales → Cart comparison** (`/sales/cart-comparison`; the help article is `help-docs/cart-comparison.md`). Its actions (`app/actions/cart-comparison.ts`) check the permission `sales`, then the switch `cart_engine_enabled` (off or unreadable is "not found"). All three only read.

- `getCartComparisonSummary`: the count and the lists (`comparison/report.ts`). It reads the rows of the window, the last failure of each kind, the first LIVE row the days can start at and any LIVE row; never a trace or an amount. No shop read. It also counts the orders not compared, by kind and reason (`other_channel` apart), with their share of compared and not compared together, rounded up. That share does not block. It gives the number of days of the window, whether `cart_comparison_enabled` is on (the switch, not the scheduled job) and the day a LIVE order was last compared (a skipped or given-up order was not compared and does not count). Per currency it gives the surcharge, the shop's markup (`shopMarkup` of the row: `none` where the shop stated none, shown as "not recorded" where the row holds nothing) and the state from one row, the row the count's blocker rests on.
- `getCartComparisonOrder`: the rows of one order with their parts and trace.
- `checkCartShopSettings`: run by a button only. GET reads of the shop's currency markups and free shipping methods, held against `cart_currency_surcharges` and `cart_free_shipping_methods`. A source that does not answer, an empty answer, or a markup entry that names no currency, is "could not be read". A surcharge is shown as the same, differing, `not_in_shop` (the shop does not list the currency) or `no_rate` (a plain-number markup without an IMS exchange rate to judge it by). A method only in the IMS setting (`only_in_setting`), or disabled in the shop (`disabled_in_shop`), is a difference too. Enabled methods of the shop's rest-of-world zone are compared with nothing and are named as not checked.

**The count** (`comparison/gate.ts`, `evaluateGate`, pure). The window is the last 30 London days, today included. A LIVE row stands on the day its order was created, a REPLAY row on the day it was compared. Trade accounts and SKIPPED rows are never a failure and are not counted. Compared means `MATCH`, `PASS_INPUT_CHANGED` or `FAIL`; matched means the first two.

- **Clean days:** the smaller of the days after the last failure up to and including today, and the days from the order day of the first compared, non-trade LIVE row to today, that day included; 0 without such a row. 30 are needed.
- **Orders needed:** 20 LIVE orders each in `GB`, `EU_PRIVATE` and `US`; 20 distinct orders each, LIVE or REPLAY, in `EU_BUSINESS`, `CH` and `NO`. `OTHER` needs none.
- **Waiting:** linked WooCommerce orders created at or after `cart_comparison_started_at` with no LIVE row, the same selection as the run's, older than 48 hours, block. A waiting order dated ahead of now blocks too. A value that cannot be read, or lies ahead, blocks by itself; so does a missing setting where any LIVE row exists. Without the setting and without a LIVE row nothing is waiting. Linked orders without a creation date have no place in time: their number is shown, and those the IMS took in since the start block. Orders the IMS has not imported cannot show as waiting.
- **Results that cannot be read** block and are listed: in the window, another status or kind, or a compared row without a known region; anywhere, a row created or compared more than five minutes after now. Dated ahead, it is left out of the counts, the surcharge and the first day; a failure among them still sets the clean days to 0.
- **Surcharge:** a currency blocks where its latest compared LIVE row of the window (by comparison time; of one run, any) says that the surcharge used was not the shop's markup.
- **Given up after an error** (`not_comparable_error`, LIVE) orders of the window block, trade account or not (a given-up row does not know whether the order is a trade one), with a reason of their own that says how many, and are listed on the page. The error was in the comparison itself, so the order may hide a difference. `--live --order` (above) is what clears it.
- **Given up** for another reason (`not_comparable_provider`, `_balances`, `_product_terms`, `_not_found`, `_shop_read`) orders of the window are counted and shown, and do not block.
- `ready` is information for the owner. Nothing reads it to switch anything on.

**Limits of the count.**

- A judged LIVE row is final, so it may come from an older engine version than the one running. The count takes such rows as they are. The page shows how many new orders of the window were judged by an older version; that is display only and blocks nothing.
- A replayed order's failure disappears when a later replay of it passes, or marks it as a trade account, and the clean days then count as if it had not been. A later replay that skips the order does not replace a verdict (`save` in `comparison/db-ports.ts`): the row stays as it is, `comparedAt` included, so the order keeps its old place in the replay queue and is tried again by each later replay of its range. A skip marked as trade does not replace it either.
- A surcharge difference with no later LIVE order in that currency leaves the count after 30 days without having been put right.

## Basket tables

`carts` and `cart_lines` hold the shop's baskets (models `Cart` and `CartLine`). Only the basket service (below) writes them; the shop API's `/carts` endpoints call it (`shop-api.md`). A basket stores no price.

- A basket has exactly one owner: `customer_id` or `guest_token_hash` (the hash of a guest's random token). `channel` is the sales channel it was made through (`web` unless set otherwise), a lower-case word of at most 32 characters. `status` is `ACTIVE`, `CONVERTED` or `EXPIRED`.
- A line holds a product id, a quantity of 1 to 9999 and its 0-based `position` in the basket, which no other line of the basket has; lines are read in that order, and positions are meant to run 0, 1, 2 without gaps (the database does not enforce that). One product may be on two lines.
- `customer_id` and `product_id` are not foreign keys: a guest's basket must not block deleting a product, so a line can name a product that no longer exists. Deleting a basket deletes its lines.
- `customer_type` is `private` or `business`. The database enforces the single owner, the customer type, the channel, the quantity and the position by `CHECK` constraints.

## Basket service

`lib/domain/cart/basket/service.ts` creates, reads, changes and quotes baskets (`createCart`, `getCart`, `replaceCartLines`, `updateCart`, `quoteCart`); `cartToQuoteInput` turns a basket into the input of `quote`. The shop API's basket routes call it (`shop-api.md`). It logs nothing.

**Ownership.** A basket is a customer's or a guest's, as `owner.kind` says. A guest gets a random token of 64 hex characters once, from `createCart`; only its SHA-256 is stored. A wrong token, another customer, a guest asking for a customer's basket and an id that does not exist all get the same `not_found`. A customer who does not exist and one who was anonymised cannot open a basket, and get the same answer.

**Channel and currency.** The channel is given at creation (`web` if left out) and never changes. A currency is accepted when it is active in the currencies table; the base currency always is.

**Version.** Every write runs in one transaction that locks the basket's row and compares the `version` the caller read. A write adds 1, also one that changes nothing. A stale version is `conflict`, with `currentVersion`, and writes nothing. Reads take no lock, and `quoteCart` holds no transaction while the quote runs.

**A basket with a checkout.** A write cancels a checkout of the basket that is `STARTED` and releases its holds, in the same transaction; a refused write cancels nothing. While a checkout is `PAYMENT_PENDING` or `PAID` every write is `checkout_in_progress` and changes nothing.

**Expiry.** Every write sets `expiresAt` 30 days ahead for a guest and 90 for a customer. A basket past that moment reads as `EXPIRED`, also before a job has marked it. An `EXPIRED` or `CONVERTED` basket can still be read by its owner, with its status; a write to it and a quote of it are `not_found`, and no provider is asked.

**Lines and patches.** `replaceCartLines` replaces all lines: one product is one line, with its quantities added, in the order of first appearance, at positions 0, 1, 2. `updateCart` changes the keys it is given; `contact` and each address are replaced whole, and `null` clears an address. The chosen shipping option stays when the address, currency or lines change: the quote answers `shipping_option_unknown` where it no longer applies. A product id is not looked up: the quote answers `product_unavailable`.

**Bounds.** At most 200 lines, after merging, of 1 to 9999 each; at most 20 codes of at most 64 characters, a repeat without regard to case dropped; name 200, e-mail 254, phone 50, VAT number and EORI 40, each address part, shipping option id and product id 200 characters. A country is two upper-case letters, an e-mail has the form `x@y.z`. Text is trimmed, empty is null, control characters and lone surrogates are refused. A list of more than 1000 lines or 200 codes, as given, is refused as a whole.

**Keys.** An address takes `country`, `state`, `postcode`, `city`, `line1`, `line2` and `company`; `contact` takes `name`, `email` and `phone`; a line takes `productId` and `quantity`; a patch of `updateCart` takes `currency`, `customerType`, `vatNumber`, `eori`, `contact`, `shipTo`, `billTo`, `codes` and `shippingOptionId`.

**Refusals** carry `code` and `message`, never an entered value.

| `code` | Meaning |
| --- | --- |
| `not_found` | No basket of the caller by that id, or one that can no longer be written or quoted. |
| `conflict` | The version is stale; `currentVersion` is the stored one. |
| `invalid` | `details` lists every fault of the call as `{ field, why }`; nothing was written. |
| `checkout_in_progress` | A write while the basket's checkout is waiting for payment or paid; nothing was written. `details`: `status`, `checkoutId`. |

`field` is a path (`lines.2.quantity`, `codes.0`, `shipTo.postcode`, `currency`, `owner`, `customerId`, `channel`, `expectedVersion`, `patch`); a position in `lines` or `codes` is the one in the call, and a merged quantity is named by the product's first line with a valid quantity.

| `why` | Meaning |
| --- | --- |
| `required` | Absent, null or empty where a value is needed. |
| `format` | The wrong type, a form that is not accepted, a control character or a lone surrogate. |
| `not_whole` | A number with a fraction. |
| `out_of_range` | A number below or above its bounds. |
| `too_long`, `too_many` | Over a bound above. |
| `unknown_key` | The object at `field` (a line, an address, `contact` or `patch`) has a key that is not its own; the key is not repeated. |
| `unknown` | No record of that id can own a basket. |
| `not_enabled` | The currency is not active. |

A new basket's customer id must be one the `X-Cart-Customer` header can carry: 1 to 200 visible ASCII characters (`too_long`, `format`).

## Checkout start and stock holds

`startCheckout` (`lib/domain/cart/checkout/start.ts`) turns the quote of a basket into a checkout: the quote is frozen and stock is held. `POST /api/shop/v1/carts/:id/checkout` calls it. The order is created after payment, from the frozen quote (see Completion).

**Tables.** `cart_checkouts` (model `CartCheckout`) has the basket and its version, the status (`STARTED`, `PAYMENT_PENDING`, `PAID`, `COMPLETED`, `FAILED`, `EXPIRED`, `CANCELLED`), the frozen quote with its hash, the amount due and currency, the end of the hold, and columns for the payment and the order. A basket has at most one checkout in `STARTED`, `PAYMENT_PENDING` or `PAID` (a partial unique index). `cart_stock_holds` (`CartStockHold`) has a product, a quantity and `expires_at`, and is deleted with its checkout. A deleted basket or order leaves the checkout, with that column empty.

- `frozen_input` is what was priced, with the contact name, e-mail and phone. It is personal data, is read only by `readFrozenInput`, and is emptied when a checkout ends without an order.
- `frozen_quote` is kept. It holds no name, address, e-mail, phone, VAT number, EORI or coupon code.
- `endCheckout` (`checkout/holds.ts`) is the one way a checkout ends without an order: `CANCELLED`, `EXPIRED` or `FAILED`, no `frozen_input`, no holds, only from the statuses the caller names.

**The call.** It takes the basket and its owner, the amount the caller is about to pay (`expectedTotal`, compared with the quote's `amountDue` as money) and the currency. In this order:

1. The basket must be the owner's, `ACTIVE` and not past its date.
2. A `STARTED` checkout of the same basket version, with a live hold and the caller's amount and currency, is answered again (`resumed: true`) without pricing, and its hold is not extended. So a repeated call holds stock once.
3. A checkout that is `PAYMENT_PENDING` or `PAID` stops the call. Before that and point 2: while any checkout of the basket is flagged for staff with money in question (`duplicate_payment`, `payment_mismatch` or `payment_unclear`), the call is `payment_under_review`; with the flag cleared it is open again. A live checkout (`STARTED`, `PAYMENT_PENDING`, `PAID`) with any flag answers the same, as that checkout does to its owner; what stops the basket's own writes and the payment of a `STARTED` checkout is unchanged.
4. The basket is priced, outside any transaction. Before an `incomplete` or `total_changed` answer the basket's checkouts are looked at once more: of two calls at once, the other may have committed meanwhile (the price provider failed for this one, or answered another price), and its checkout is then answered as in points 2 and 3.
5. One transaction locks the basket's row and its checkouts, checks the version, the flag of point 3 and points 2 and 3 again, takes the product locks, reads the time again (it decides which holds still count and when the new hold ends; the pricing keeps its own instant), looks at the stock, ends an older `STARTED` checkout (`EXPIRED` if its hold had passed, else `CANCELLED`) and writes the new checkout with its holds. If the basket changed while it was priced, everything is done once more.

Every answer but a checkout writes nothing; an older checkout stays as it was.

**Sold out and pre-order.** A basket that wants more of a product than it can get is refused `out_of_stock`, unless every basket line that needs the product carries the webshop's pre-order mark (`Product.webshopPreorder`). The mark is that of the product of the line, read in the transaction of point 5, not from what was priced: a kit and a variant have their own, a kit takes none from its components, and a variant none from its parent. So a kit with the mark may start with a short component, while the same component bought by itself without the mark in the same basket refuses. A product deleted meanwhile counts as unmarked. The mark changes only whether the checkout starts: the hold is written and the order allocated as for any other line. `Product.oversellAllowed` is not read by the webshop; it stays what staff allocation uses. Only a person sets the mark (product form, CSV import, Edit by CSV; `inventory.edit`); no connector or sync writes it.

| Answer | Meaning |
| --- | --- |
| `not_found` | Not a basket of this owner that can be checked out. |
| `incomplete` | The quote is incomplete; it is returned with its reasons. A basket that no longer qualifies for the free shipping it had chosen is `shipping_option_unknown`. |
| `total_changed` | The amount or currency differs; the new quote is returned. |
| `cross_border_not_supported` | The invoice of the order could not be built ("The invoice of an order"), or the VAT rules would not answer the quote's scheme ("The VAT scheme of an order"). `details`: `scheme`, `deliveryTerms`. With `CROSS_BORDER_INVOICING_READY` false (it is true) also every basket that is not `domestic` and not `export` delivered duty unpaid. |
| `store_credit_not_supported` | Store credit is applied and there is no ledger to take it from. `details.creditTotal`. |
| `no_exchange_rate` | A quote without an exchange rate. `details.currency`. |
| `contact_missing` | `details.missing` names `contact.name`, `contact.email` or both. |
| `address_incomplete` | Judged after `contact_missing`, and only where something is shipped (`shippingNotNeeded` is false): each address the basket has must name `line1`, `city` and `postcode`, blank counting as missing; with no address at all the delivery address's are named. No postcode is asked for in AE AO BD BH BO BS BW BZ CL CO CW GH GT HK JM KN MZ NG NP QA SR UG ST VN WS ZW, and no city in SG. `details.missing` names them, `shipTo.*` and `billTo.*`. |
| `out_of_stock` | `shortages`: for each short product its `productId`, what the basket can get (`available`) and the basket lines that need it without the pre-order mark (`lineIndexes`). `available` is what is in stock for the product, and other lines of the basket may need it too (also marked ones), so lowering the named lines alone may not help. |
| `checkout_in_progress` | `details.status`, `details.checkoutId`. |
| `payment_under_review` | Money of a checkout of the basket is being checked, or its live checkout is flagged for staff: the customer must not pay again. `details.checkoutId`, the flagged one. |
| `kit_not_usable` | A kit of the basket cannot be expanded: it holds itself, nests too deep or its recipe keeps changing. `details.lineIndexes`. |
| `basket_changed` | The basket changed twice while it was priced. `details.currentVersion`. |

**Stock.** A kit needs its leaf components times the quantity; what several lines need of one product is added up. A product without stock keeping (`NON_INVENTORY`) gets no hold and is never short. A line of a virtual product (`lines[].virtual` of the quote) holds nothing and is never short, in any basket; a virtual product inside a kit follows the line of its kit.

What a basket can get of a product is `quantity - reservedQty`, never below 0 per warehouse, over the warehouses a storefront order is allocated from (active, available for sale, synced to the store, and without quarantine while the return condition switch is on), less the holds of other checkouts that have not ended, never below 0. A product that every line needing it is marked for pre-order is never refused as short, but is held, so that the sums are right.

**A hold lasts 15 minutes** (`STOCK_HOLD_MINUTES`). Only baskets see it: it changes no `reservedQty`, so staff allocation and the live shop do not know of it, and either can take the stock. A paid basket whose stock has gone still becomes an order, with the shortfall as a backorder.

**Locks**, in this order for all code of the webshop: the customer's row, the basket's row, the checkout's row, then one advisory lock (`cart_hold:<productId>`) per product held, in the order of the lock keys (`hashtext` of that text), which is the same for every caller even where two products share a key.

**Spent holds** are deleted by `deleteSpentHolds` (`checkout/holds.ts`), at most 500 of each kind a call: those whose time has passed, whatever their checkout is, and those of a `COMPLETED` checkout whose order has a reservation of the product (the release after the completion did not commit, and the order was reserved later). While the order has no reservation of the product the hold is all that keeps the units from other baskets, so it stays until it lapses.

**Store credit** is to be taken from a `BalanceLedger` (`providers/balance-ledger.ts`) when a checkout is paid; starting one reserves nothing, and paying refuses a checkout with credit until that is built. The only ledger is the one in memory for tests (`testBalanceLedger`), which refuses an instance that is not declared non-production.

## Payment

`payCheckout` (`lib/domain/cart/checkout/pay.ts`) pays a started checkout, `resumePayment` finishes an interrupted payment for a job, and `applyPaymentNotification` applies what a payment provider reports. The shop API's pay route calls `payCheckout` and the test provider's notification route `applyPaymentNotification` (`shop-api.md`); `resumePayment` is called by the recovery job (below) and by no route. A `hint` is passed to the dummy provider only. A paid checkout becomes an order by Completion, below. **The only provider is the dummy, which takes no money.** Never switch it on where the accounting sync posts to the real ledger (see Completion).

**Settings.** `cart_payment_provider` is empty (no provider, the default) or `dummy`, set with `npm run settings:set` and the administrator confirmation; any other value is no provider. The dummy signs its notifications with `cart_dummy_payment_secret`, stored encrypted with `npm run cart:secret:set -- --key cart_dummy_payment_secret --by <name> --reason "<text>"`, the value piped in.

**The call.** `payCheckout` takes the checkout, its basket's owner, where the provider sends the customer back to (`returnUrl`), an optional `hint` for the provider and the time. In one transaction the basket's row and the checkout's row are locked, the checkout is judged (the hold by a clock read under the locks), moved to `PAYMENT_PENDING` and committed. The provider is then asked outside any transaction, and what it says is applied in a second transaction. So a call that dies in between loses nothing: the next call on a `PAYMENT_PENDING` checkout asks again, with `start` where no reference was stored (idempotent, so no second payment) and with `status` where one was. Such a call does not judge the hold or the basket's version, because money may have been taken. One `start` or `status` is waited for 20 seconds; no answer in time, a throw and a state other than `authorised`, `failed` and `pending` are all no answer. Where the answer contradicts the checkout, `status` is asked up to three times more (below), so a call can wait about 80 seconds for the provider, beside the time of its own transactions.

**For jobs: `resumePayment({ checkoutId, provider, now })`** does the same without an owner, so that an interrupted payment of a guest can be finished (the IMS does not keep a guest's token). **It must never be reachable from a shop route:** it acts on any checkout by its id. It asks only about a `PAYMENT_PENDING` checkout whose provider is the one given, with `start` (`returnUrl` null, no `hint`) or `status`. It never moves a `STARTED` checkout (answered `STARTED`), and reports every other one without changing anything.

| Answer with `ok` | Meaning |
| --- | --- |
| `PAID` | Paid. |
| `FAILED` | The payment failed. It answers so again and asks nobody. |
| `PAYMENT_PENDING` | Not known yet, never to be read as failed. `pending` says why: `provider` (nothing is wrong: wait, or follow `redirectUrl`), `provider_unreachable` (no answer: call again), `other_provider` (the configured provider is not the one that was asked, or there is none) or `under_review` (flagged for staff). `redirectUrl` is set only with `provider`, where the provider gave one. |

| Refusal `code` | `details` | Meaning |
| --- | --- | --- |
| `not_found` | `{}` | Not a checkout of a basket of this owner that can be paid. |
| `stale` | `{ checkoutVersion, currentVersion }` | The basket has changed since the checkout was started (also a `CANCELLED` checkout). `currentVersion` is null where the basket is gone. |
| `expired` | `{ holdExpiresAt }` | The hold has ended and no payment was started. |
| `payment_not_configured` | `{ reason }`: `no_provider` or `store_credit` | No provider, or store credit is applied. The checkout stays `STARTED`. |
| `already_paid` | `{ checkoutId }` | `PAID` or `COMPLETED`, judged by the status. |
| `payment_under_review` | `{ checkoutId }`, the flagged one | Money is being checked, and the customer must not pay again. A checkout that ended without an order and is flagged `duplicate_payment`, `payment_mismatch` or `payment_unclear` answers this, never `FAILED`; so does paying a `STARTED` checkout of a basket that has such a flagged one (checked under the locks; a payment already `PAYMENT_PENDING` goes on). With the flag cleared it is open again. |

A later stage can add codes. A caller treats a code it does not know as a refusal.

**Nothing to pay** (`amountDue` 0) is `PAID` at once, with no provider. **Store credit** is always refused for now, also where it covers everything: nothing reserves or captures it yet. **The hold** is neither shortened nor extended by paying.

**States.** Every change locks the basket's row and then the checkout's, and moves the status only from the status it read.

| From | What happens | To |
| --- | --- | --- |
| `STARTED` | Paying begins | `PAYMENT_PENDING` |
| `STARTED` | Nothing to pay | `PAID` |
| `PAYMENT_PENDING` | Authorised, amount and currency as the checkout's | `PAID`, `paidAt` set |
| `PAYMENT_PENDING` | Failed | `FAILED`, no holds, no `frozen_input` |
| `PAYMENT_PENDING` | No answer from `start` or `status` | unchanged, `lastErrorCode` `provider_unreachable` (never `FAILED`: nobody knows whether money was taken) |
| `PAYMENT_PENDING` | `start` answers another reference than the stored one, or one another checkout holds | unchanged, the answer neither stored nor applied, flagged `duplicate_payment`; the activity log keeps the rejected reference |
| `FAILED`, `EXPIRED`, `CANCELLED` | Authorised | `PAID`, see Late money |
| `FAILED`, `EXPIRED`, `CANCELLED` | An `authorised` that came late (the call's own, or a notification), and asking again gives no answer or `pending` | unchanged, flagged `payment_unclear` |
| `FAILED`, `EXPIRED`, `CANCELLED` flagged `payment_unclear` | Failed | unchanged, the flag cleared |
| `PAID`, `COMPLETED` | Authorised or pending | unchanged |
| `PAID`, `COMPLETED` | Failed | unchanged, flagged `payment_reversed` |
| any | Authorised with another amount (compared as money) or currency (compared exactly) | unchanged, flagged `payment_mismatch` |

A flag is `needsAttentionAt` with `lastErrorCode`, for staff. `duplicate_payment` is never written over by another code. Amount and currency are judged only for `authorised`. Where a word contradicts the checkout (a `failed` meets `PAID` or `COMPLETED`, or an `authorised` meets `FAILED`, `EXPIRED` or `CANCELLED`), whether it is a call's own answer, met by a checkout that was settled while the provider was asked, or a notification, `status` is asked (once more) and only that answer is applied, so an old answer neither flags a reversal nor marks a failed payment paid. Where the second question after a `failed` of a paid checkout gets no answer, nothing is applied, and one `WARNING` activity entry per checkout (`cart_payment_reversal_unconfirmed`, with provider and reference) asks staff to look the payment up on the provider's own page; repeats write nothing more. After a call, a real reversal then shows in the provider's own notification or at the capture, which the provider refuses; a notification is answered 503, so that the provider sends it again (`pending` counts as no answer here). Where the second question after an `authorised` of an ended checkout gets no answer or says `pending`, money may have been taken, so the amount is noted (`cart_payment_reported`, once per amount and currency) and the checkout is flagged `payment_unclear` (a flag that is there stays, and a further amount is still noted). An answer that was asked for before the checkout was written again (another notification, a call, staff) may be the older word, so it is not applied: `status` is asked again, three times at most, and after that the word counts as not confirmed. For this a `failed` for an ended checkout, whether it is a notification or an answer to such a question, which changes nothing else, still writes its `updatedAt`. Where the checkout was made `PAID` or `COMPLETED` while an `authorised` was being asked about and no answer can be applied, that word is applied as it stands, so another amount or currency is flagged `payment_mismatch`; and where an answer that was not applied said `failed`, the warning above is written. Where staff settled the checkout by hand while the question was out, nothing is changed and the money is noted (below), with an answer or without one. It counts like `duplicate_payment` and `payment_mismatch`: no further payment of the basket, `payment_under_review`, no erasure. A later `failed` clears it; a later `authorised` goes the way of late money, which clears it where the checkout becomes `PAID` with its input. A reference that is not applied is written to the activity log (action `cart_payment_foreign_reference`: checkout id, provider, reference, amount, currency), once per reference, in the transaction of the flag.

**Late money.** Money that arrives for a checkout that ended without an order marks it `PAID`, so that an order follows. A `STARTED` checkout of the same basket is cancelled first. Where the basket has become an order, or another checkout of it is `PAYMENT_PENDING` or `PAID`, the status is left alone and the checkout is flagged `duplicate_payment`, for staff to refund; once flagged so, a repeated report changes nothing. `frozen_input` is rebuilt from the basket where it is still active and at the same version; else the checkout is `PAID` and flagged `input_gone`. No hold is made again.

Two cases are not covered: a checkout without an order that was deleted with its basket (by erasure, or 30 days after the basket expired) is not found any more, and a notification for a payment whose reference was never stored (the call died, and nobody called again) is answered 404.

**Notifications.** The signature is checked over the bytes as received before anything in them is read. The answer is a status code and never says why: 400 for a signature or a shape that does not hold and for a state nobody knows, 404 for a reference that no checkout of this provider has (also before it is stored, so the provider sends it again), 200 for everything understood, also where it was flagged. Notifications come late and out of order, so one that contradicts the checkout is not applied on its own word (above): the provider's `status` is asked first, outside any transaction, and 503 is the answer where a `failed` for a paid checkout is not confirmed (the warning above is written once for the checkout). Each question is waited for 20 seconds, and there are three at most, so one notification can wait about 60 seconds for the provider, beside the time of its own transactions. No question is asked for a checkout settled by hand, one flagged `duplicate_payment`, or a `failed` for one already flagged `payment_reversed`. While the question is out no lock is held: a checkout started on the basket then is cancelled by the confirmed money, or, once it is paying, keeps the basket, and the money is flagged `duplicate_payment`.

**Never stored and never logged:** the body, the headers, the signing secret and a provider's error text.

**What every real provider must meet** (`PaymentProvider`, `providers/payment.ts`):

- `start` is idempotent by `checkoutId` alone, also for simultaneous calls and where `returnUrl` or `hint` differ: it answers the same reference and takes no second payment. A reference is never that of another checkout, at any provider. It answers the reference, the state (`authorised`, `failed` or `pending`), the amount, the currency and, for a hosted page, a `redirectUrl`.
- `status(reference)` answers the state, the amount and the currency of the payment, and may answer a `redirectUrl` with which a customer can go back to a payment that is still pending.
- The amount and currency of an `authorised` answer are what was authorised. In other states they are not judged.
- `capture(reference, amount)` never takes more than was authorised, and repeated with the same amount takes nothing more. Success answers the amount and currency taken.
- `title` is the way of paying as staff read it on the order (the dummy's: "Test payment").
- `refund(reference, amount, key)` never returns more than was captured. `key` names one refund of that payment: the same key again, also at the same moment, is one refund and gets the first answer, also where that was a refusal; the same key with another amount is refused. A new attempt after a refusal takes a new key.
- `verifyNotification` takes the body as bytes, accepts only what the provider signed, compares in constant time, and answers the reference, state, amount and currency. A notification may be repeated, late or out of order.
- A code, never free text, says why a `capture` or `refund` was refused.

**The dummy** (`providers/dummy-payment.ts`) runs only where `IMS_INSTANCE_ROLE` names `stage`, `development` or `e2e`; on production, on a mistyped role and on an instance that declares none, every method throws, asked on every call. Without a `hint` it authorises, `fail` fails and `pending` stays pending. Its reference is `dummy_<checkoutId>`. A notification is JSON `{reference, state, amount, currency}` with the header `x-cart-payment-signature`: the HMAC-SHA256 of the body under the secret, in hex; without a secret every notification is refused. It remembers its payments in the process only, so after a restart `status` throws for an earlier one, which leaves that checkout `PAYMENT_PENDING`.

## Completion

`completeCheckout(checkoutId, now)` (`lib/domain/cart/checkout/complete.ts`) makes the sales order of a `PAID` checkout. The shop API's complete route and the recovery job call it. The service takes no owner, so the route judges whose checkout it is (`readCheckout`, `checkout/view.ts`). It answers `{ ok: true, orderId, orderNumber, replayed }`, where `replayed` says that the order was made before, or a refusal with a fixed message: `not_found`, `not_paid`, `failed` or `order_gone` (completed, and the order was removed since). What the order holds is described in `sales.md`, "Webshop orders".

**Not completed automatically.** A `PAID` checkout flagged `payment_mismatch`, `payment_reversed`, `duplicate_payment`, `payment_unclear` or `input_gone` is for staff: the call answers `failed` and changes nothing. A checkout with store credit is flagged `credit_not_supported` and not completed, because the credit is neither reserved nor captured yet.

**One transaction** takes the locks in the order above (customer, basket, checkout), judges the checkout again and writes the order (from the frozen quote and the frozen input, `checkout/order-from-quote.ts`), its paid state, its queued sales invoice, the checkout as `COMPLETED` (no `frozen_input`) and the basket as `CONVERTED`, without its contact details, addresses, VAT number, EORI and codes. So all of them exist or none does, and a second call answers the first order. A customer is found by the basket's owner; a guest's by the e-mail, or made, as for an imported shop order. The order number is committed before, so a try that fails leaves a gap in the numbers.

**A failure** leaves the checkout `PAID` with `completeAttempts` counted (at most once in each backoff period: a call inside it may try, and only a flag that no try can heal is recorded), `lastErrorCode` (`customer_erased`, `frozen_input_unreadable`, `regime_disagrees`, `invoice_not_queued`, `completion_failed`, or one that names a setting, "The invoice of an order") and `nextAttemptAt`, after 5, 10, 20, 40 and then 80 minutes (`RECOVERY_BACKOFF_MINUTES`). No later try can heal `customer_erased` or `frozen_input_unreadable`, and `regime_disagrees` not until a person has put a rate right, so those set `needsAttentionAt` at once. A completion that succeeds clears the flag. No error text is stored or logged; the log has the code, the error's name and the database's code.

### The VAT scheme of an order

The order's scheme is decided by the same resolver as an imported order's (`resolveEuVatRegime`), from the frozen quote and input alone (`checkout/regime-input.ts`), in `decide` mode: the quote's lines as goods (gift cards marked, fees and shipping left out), its tax per rate mapped to the IMS rates, its delivery address, and the exchange rate with its date and source that the quote's threshold was judged with. `stampEuVatRegime` writes it in the order's transaction before the invoice is queued. From it come `iossNumber` (the `shop_ioss_number` setting) and `deliveryTerm` (`IOSS_DDP` or `DDP`); a VOEC, domestic or EU business order has no term. An export with the duty paid is outside the EU scheme and gets `DDP` from the quote's treatment, unless nothing is shipped (downloads only). An IOSS order with no usable shop IOSS number gets the activity entry `shop_ioss_number_missing` once, as an imported one does.

The answer must be the quote's scheme: `eu_ioss` IOSS, `voec` VOEC, `eu_ddp` DDP, `eu_business` a skip with the VAT exemption, `domestic` and `export` a skip; a basket of gift cards only, which the quote names `eu_ioss` or `voec` without delivery terms, a skip; an `eu_ioss`, `voec` or `eu_ddp` quote whose tax is exactly 0.00 (free goods and shipping, or an amount too small to tax), a skip too. In every `eu_ioss`, `voec` or `eu_ddp` quote, taxed or not, goods or shipping with an amount on a 0% rate are refused like any other disagreement (`scheme_sale_at_zero_rate`, naming the rate); gift cards are no goods, free goods and free shipping pass, and fees are not looked at. The same question is asked in memory when a checkout is started, so that a disagreement is refused before payment (`cross_border_not_supported`; a domestic basket, which only the set-up of its rate can stop, is told that it cannot be checked out at the moment). The refusal is written to the activity log (`cart_checkout_not_started_vat`): one entry a day for each cause, which is the refusal code, the scheme, the tax rates of the quote and, for a code that depends on it, the country. The amount of tax in an entry's text is that of the basket that met the cause first. At completion a disagreement or a refusal (a rate without its scheme category or posting type, a missing VAT account) writes no order: the checkout stays `PAID`, flagged `regime_disagrees`, and the activity entry `cart_order_regime_disagrees` says why, once for each new code and reason.

Known differences: an `eu_ioss`, `voec` or `eu_ddp` order with no tax at all is stamped as the VAT rules say, with no scheme, so it stores no IOSS number and no delivery term of a scheme, as an imported order without tax does; its quote still says the scheme and the terms. A virtual product that is not a gift card is left out of the consignment's value by the quote and counted by the resolver, so a basket of goods and downloads that is over a limit only with the downloads cannot be checked out. Monaco has no rate of its own unless one is set up: the quote prices it on the French rate and the VAT rules refuse that (`rate_country_mismatch`), so its baskets are refused until Monaco has its own scheme rate. Whether a Norwegian business buyer should be charged VOEC VAT is open: it is charged today, like a private customer's.

**The delivery country at posting.** The Xero poster asks `movedDestinationPostingRefusal` before a `SALES_INVOICE` create and a `SALES_INVOICE_UPDATE`, for a stamped order with no imported WooCommerce link, on every route: the order as stored now is judged by `destinationRefusal`, and a refusal sends nothing. A row can wait while the addresses are edited; the address edit warns of it when a posting of the order is still waiting or failed.

**For an order made here the stamp is the truth**, also where the posted invoice says otherwise: an update, a credit note and a rebuilt invoice take the regime, the VAT account and the delivery country the order was sold for from the stamp and its basis, not from the posted invoice.

**The delivery country of a posted or queued invoice.** `treatStampedOrderInvoice` refuses, before anything is queued, an order now delivered to a country its invoice was not made for, so an edit or exchange that keeps the VAT total is rolled back too. The delivery country is read as the regime resolver reads it (shipping, else billing). A scheme order is compared with the stamp's destination (Monaco and Norway each their own); an EU business sale must stay in the EU-27. Any other order has no country on its stamp, so it is compared with the destination of the checkout's frozen quote: a home order stays in GB or the Isle of Man; one sold abroad may not move into them, nor from outside into the EU, Monaco or Norway, nor to no recognised country. Northern Ireland is GB, as in the resolver. Where no quote says a country, such an order is refused as unreadable. An erased order (`erasedAt`) is not compared: its addresses are gone, and "Build again" of it builds the invoice as it was sold. A delivered order's address can no longer be edited, so its refusal says that the invoice has to be entered by hand in the accounting system. An export line takes the resolver's zero rate; where that answer is a reverse-charge rate (one without a country), the line takes the store's zero-rated output rate instead. The comparison is the webshop's own: the importer's (`treatImportedOrderUpdate`) is part of that function and reads an import's evidence.

**What staff read** when an edit or an exchange is refused: "The edit was refused, so nothing was changed:" (or "The exchange ... nothing was recorded:"), the reason, then the way out (`SalesInvoiceTreatmentRefusedError.forStaff`). An edit of a webshop order moved to another country is told the country refusal also where the new country's VAT would change the total of a paid order (asked in front of that refusal). A stamp, tax or sold-for country that cannot be read ends by saying that an administrator has to look at the stored order. "Edit addresses and notes" saves another country and warns that it is refused later, naming whichever of a later edit, an exchange and "Build again" the order still offers (the edit and exchange rules of the order page, not counting an invoice still to be posted or a shipment picked or packed; "Build again" only where `rebuildableInvoiceRows` offers it on a failed row). Where none is offered, the warning states the reason alone, and for a dispatched order whose invoice has posted it says instead that the posted invoice stays as it is. A sold-for country that cannot be read gives the warning too, and is told in front of the paid total.

**No exchange on a posted scheme invoice.** On a stamped order without an imported WooCommerce link that has a scheme and a posted invoice, the exchange gate (`resolveReturnExchangeBlock`, `EXCHANGE_SCHEME_INVOICE`) refuses before anything is tried, so the refund dialog does not offer one. An order with nothing to post yet, an EU business order and an imported order are judged by the invoice treatment, as above.

**An order made by a checkout is never deleted** (`webshop_checkout_order`, `findSalesOrderDeleteBlocker`, under the order's lock): its checkout holds the record of the payment, and while a capture is out the order has no receipt yet, so nothing else need refuse. It is cancelled instead.

**The lines of an export** are quoted without a rate. The order stands each goods line on the zero-rated output rate the importer's resolver finds for it; where the resolver finds none (an EXEMPT product) or answers a reverse-charge rate, on the store's zero-rated output rate (`withZeroRates`, `lib/domain/cart/checkout/complete.ts`). A line without a rate would leave an invoice that cannot be posted.

**Gift cards are on No VAT** on every webshop invoice and credit note, whatever the order's treatment, domestic and export included (kind `gift-card-no-tax`). The line posts to the gift card liability account (**Gift Card Sales (gift cards sold)**), never to Sales: a sold card is money owed to its holder. While that account is not set, or is the Sales account, no order is made from a paid checkout that holds a card: the checkout stays paid, staff are told which setting it is, and trying again makes the order. A card is not one of an export's goods lines: the shipping of an export of zero-rated goods stays on the zero-rated output rate with a card in the order. The order line's own mark (`giftCard`) decides the account and No VAT, as for every order. The checkout also stores the products sold as gift cards in the stamp's basis (`giftCardProductIds`), for the VAT treatment of a webshop order; it names a line only where the line's mark says so too, and a clone of the order takes both. A credit note follows the invoice as posted, and where there is no usable record of one, the same stored list; a card that sits on the liability account is credited back to that account. A credit note of gift cards only names no scheme posting type and carries no VAT line. No amount changes. An order with goods and a gift card is therefore not taxed uniformly, an export and a zero-rated domestic order included, and a refund of an amount alone (not tied to lines) is refused for it.

**Selling across a border** needs the set-up below; `CROSS_BORDER_INVOICING_READY` is true, so a basket of every treatment is checked out, and the webshop as a whole stays off (`cart_engine_enabled`).

| Missing or wrong | Shopper | Staff |
| --- | --- | --- |
| One of the four `cart_duty_*` rows or `cart_eu_fee_settings` (the live sources; every basket, domestic too) | No quote: `not_configured`, `details.setting` | The same answer names the setting |
| The exchange rate of the basket's currency. For the EU and Norway also the rate of the limit's currency (EUR, NOK), where the basket is in another | Quote incomplete, `no_exchange_rate` | |
| A tax rate for the destination (and for the product's tax category): the UK, each EU country and Norway (Monaco without one is quoted on the French rate, see below). Exports are charged no VAT and need none | Quote incomplete, `tax_rate_missing` | |
| A duty quote that is due and cannot be had | Quote incomplete, `duty_unavailable` | |
| The scheme category and posting type on the destination's IMS rate (IOSS for the EU, VOEC for Norway); Monaco needs a rate of its own | `cross_border_not_supported` at the start | Activity entry `cart_checkout_not_started_vat` |
| The IOSS or DDP VAT account (asked by the VAT rules, whether or not sales invoices are queued) | `cross_border_not_supported` at the start | The same entry, `invoice_setup_ioss` or `invoice_setup_ddp` |
| The rounding account (every basket, on Xero), the EU fee account, or a posting type the stored Xero tax list does not prove (only while sales invoices are queued) | `cross_border_not_supported` at the start | The same entry, `invoice_setup_*` |
| The shop IOSS number (`shop_ioss_number`) | Nothing: the order is made | Activity entry `shop_ioss_number_missing` on the order |
| An active 0% sales rate of the Xero type `ZERORATEDOUTPUT` | Nothing: the order is made | A credit note for an EU business order is refused until the rate is set on the order |
| Two sales rates of different percentages on one Xero tax type (inactive ones count too) | Nothing: the sale goes through | A refund of it is refused. `npm run eu-vat:preflight` reports this as `XERO_TYPE_ON_TWO_IMS_RATES` for active rates on the types its declared rates carry; [the query in the rollout runbook](ops/cart-checkout-rollout.md#42-accounts-and-tax-types-for-sales-to-the-eu-and-norway) finds all of them. Clear them before switching on |

**What the warehouse is told** is what it is told of any order (`lib/domain/wms/order-push-sweep.ts`), and a webshop order needs no shopping link to be picked up. An IOSS order carries the shop's IOSS number where `mintsoft_send_ioss_number` is on; a VAT number held on the order is sent as `VATNumber`. **Not sent:** the EORI number, the delivery term (DDP or DDU) and the duty amounts. Whether the warehouse and its labels need them is a task of the webshop cut-over: settle, before a sale across a border is taken, how the warehouse learns that a parcel is to go duty paid (a courier service of its own, or a field), and how a business buyer's EORI reaches the customs documents.

**Identifiers on the order.** `customerVatNumber` and `customerEori` hold what the check accepted, in the form it was accepted in (`frozen_input.businessId`; where a late payment's input was rebuilt from the basket, the typed value in that form). A refused identifier is stored in neither. Where an EORI was accepted and the typed VAT number was not asked about, the VAT number is kept as typed; where the EORI is unchecked it is not. A private customer's or a non-EU business's VAT number is kept as typed. Both are personal data and are blanked by an erasure. The duty, import VAT and handling parts of a `duty_fee` line are stored on the order as for an imported one.

**Coupons and the invoice.** The order keeps the codes it was priced with (`discountStr`, lower case) and the `warrantyReplacement` stamp of the import. The checkout keeps the same codes in `coupon_codes`, written with the order; the first invoice is judged by those, not by `discountStr`, which staff can edit. Erasure keeps both. A checkout completed before `coupon_codes` existed has an empty list, which cannot be told from no coupon: an invoice of it made anew keeps its coupon discount netted in sales, and `discountStr` is not read instead. When the invoice of an order with a checkout is first queued it takes the day of `paidAt` (London) and, by the rule the importer uses (`orderTakesCouponDiscountShape`), the coupon-discount shape; a later build of the same invoice keeps the shape that was decided. A queued row that was abandoned (proven not posted, cancelled with no document, or settled as not posted) decides nothing: the invoice made anew takes the shape of the rules as they are then. Only the quote's coupon part moves to the discount account: the change of a discount rule stays netted in sales.

**The activity entry** (`created`, "from a webshop checkout") is written in the order's transaction.

**After the commit** the order is allocated, and the checkout's holds are deleted in the transaction that reserves the units, so that they are counted once (if no allocation commits, the holds lapse on their own); then the money is captured. A step that fails does not take the order back, nor does it stop the other.

**Capture** (`captureCheckoutPayment`, also called by the recovery job) is asked while `captureState` is `pending`, of the provider the checkout stores, and waited for 20 seconds. Money that is in question (a code of "Not completed automatically") is not captured. Neither is the money of a cancelled order: the checkout is flagged `order_cancelled` and stays `pending`. Success is `captured`, and the receipt (a payment of the order) is written in the same transaction. That transaction locks the order, the basket and the checkout, in that order, as an erasure does, and judges the checkout again: a code set while the provider was asked is kept, and reversed money (`payment_reversed`) gets no receipt. Where such a kept code hides a further reason, that reason's code is logged. A capture with nothing to report takes an older flag and code (for example `order_cancelled` of an order that was opened again) off the checkout. A refusal is `failed`, flagged `capture_failed`. `capture_not_recorded` and `capture_unknown_after_check` say that the money may be taken: neither is replaced by `capture_failed` or `order_cancelled`.

Where staff marked the checkout as checked while the provider was asked (the capture is then `closed`), money taken is recorded and flagged `captured_after_check`, and no answer in time is flagged `capture_unknown_after_check`.

**No answer leaves the money open.** A capture that gets no answer is left with the code `capture_unanswered` (not flagged by that: the job goes on asking), and so is one that another call recorded as refused while this one waited. It is written in one transaction under the checkout's lock, which also covers the capture that "Checked" closed. That code, `capture_not_recorded` and `capture_unknown_after_check` are replaced by no code that says the money was not taken: a later refusal tells nothing about the earlier request. A confirmed capture clears them.

Where the provider has answered and the IMS cannot write the answer down, the code `capture_not_recorded` is left on the checkout (best effort: what failed may fail here too).

The call answers what it did: `captured`, `failed`, `pending` (`no_provider`, `other_provider`, `timeout`, `provider_error`) or `skipped` (`not_due`, `held`, `order_cancelled`).

Captured money is never left without either a receipt or a flag. No receipt is written, and the checkout is flagged, where the answer is of another amount or currency (`payment_mismatch`), the order's paid date was taken away (`paid_date_removed`), the order already has a receipt, for example one recorded by hand (`receipt_exists`; credit-note payments do not count), or a payment in another currency has no exchange rate (`settlement_rate_missing`: record the receipt on the order by hand). An order cancelled while the provider was asked gets the receipt and the flag `order_cancelled`: refund it at the provider. Until there is a receipt the order is paid but the accounting system has not been told of the money.

**Never switch the dummy provider on where the accounting sync posts to the real ledger.** A completed checkout queues a sales invoice and, once captured, a receipt that the IMS registers in the ledger itself, although no money was taken.

### The invoice of an order

The queued sales invoice of an order with an EU VAT scheme record and no WooCommerce link is given the import's EU VAT treatment (`lib/domain/sales/stamped-order-treatment.ts`, called by the invoice queue), or it is not queued and the completion writes no order. A domestic order with no fee is untouched.

**Sales invoice posting must be switched on before the webshop sells.** With it off (or no accounting connector in use) a checkout completes and its order gets no invoice row. Switching it on later picks none of these orders up, and **Build again** cannot build for an order without a row: they show under the order list's "Not invoiced" filter and their invoices have to be raised in Xero by hand.

**Building it again.** A queued invoice that the poster refused (a setting changed, for example) can be built from the order again with **Build again** on /sync (`lib/domain/sales/invoice-rebuild.ts`). Whether it may is one pure function, `invoiceRebuildRefusal` (`invoice-rebuild-rule.ts`), asked by both the button and the action: only for a failed row the person was shown, of an order with a regime stamp and no imported WooCommerce link, and only when every sales invoice row of the order proves that nothing left IMS (a failed row without the number stamp, a never-claimed queued row, a row cancelled as not posted). It runs in one transaction under the order lock and the row locks, retires the old row by compare-and-set and queues the new one with the same invoice number and date and its own idempotency key. An order with no invoice row is refused.

**Every order made here is pinned to what was paid** (`sales_orders.ledger_total_pinned`). VAT is rounded once on the order and once a line in Xero (two lines of 0.03 at 20%: paid 0.07, Xero's own total 0.08), so its invoice always carries the order total plus the store credit used on it, and the poster adds one rounding line where needed, or refuses. `xero_round_to_order_total_enabled` has no say.

**Before payment**, a checkout is started only if the rounding account is there (on Xero's books) and, where the invoice would be treated, the accounts and, for a scheme, the posting type it needs (`treatmentSetupProblem`, the same check the treatment uses). Otherwise the start answers `cross_border_not_supported`, and the activity log gets `invoice_setup_ioss`, `invoice_setup_ddp`, `invoice_setup_fee`, `invoice_setup_rounding`, `invoice_setup_posting_type`, `invoice_setup_connector` or `invoice_setup_taxed_fee` (a fee carrying VAT on a sale outside the schemes). A rounding account is asked for at every start, whether or not this basket needs a rounding line; a domestic basket with no fee is asked for nothing else, and for nothing at all on a connector other than Xero. Nothing is asked while no sales invoice would be queued.

**After payment**, the same failure leaves the checkout `PAID` under a code that names the setting: `invoice_vat_account_missing`, `invoice_fee_account_missing`, `invoice_rounding_account_missing`, `invoice_shipping_account_missing`, `invoice_discount_account_missing`, `invoice_reverse_charge_type_missing`, `invoice_rate_scheme_incomplete`, `invoice_connector_unsupported`, `invoice_fee_taxed_outside_scheme` or `invoice_tax_code_missing` (a tax code a re-key retired or cleared) (each flagged at once), or `invoice_tax_type_unproven` (tried again by recovery). The account and tax-type settings the checkout's staff list points at are under Integrations, Xero, Accounts; the accounting connector is switched under Settings, System, Plugins; an incomplete IOSS or VOEC rate set-up is put right only by `npm run eu-vat:seed`.

**An EU business order** is written with the zero-rated sales rate of the Xero type `ZERORATEDOUTPUT` on its lines and shipping, as an export order takes its zero rate on its lines, so that a credit note has a VAT identity to post under. With no such rate set up the order is written without one, its invoice is unchanged, and a credit note for it is refused until the rate is set on the order.

## Recovery

`recoverCheckouts(now, limit)` (`lib/domain/cart/checkout/recovery.ts`) finishes what a lost browser, a lost notification or a crash left half done. The cron job `cart-checkout-recovery` (`/api/cron/cart-checkout-recovery`, every 5 minutes, off by default) runs it and does nothing while `cart_engine_enabled` is off. It changes no state itself but the counts and the flags: it calls the functions above, each of which judges the checkout again under its locks, so it may run beside itself and beside a shopper's own call.

One run, in this order, at most `limit` (50) checkouts of each kind, those never tried first and then those tried longest ago (paid ones: the earliest `paidAt` first). After 4 minutes (`RECOVERY_RUN_BUDGET_MINUTES`) a run begins no further checkout and leaves the rest to the next one; each checkout is handled with the time it is begun at. Paid checkouts and captures come before pending payments, so that a provider that hangs does not hold up what is paid.

1. **Spent holds** are deleted (`deleteSpentHolds`).
2. **`STARTED` checkouts whose hold has passed** end as `EXPIRED`. One that cannot be ended is tried again 5 minutes later, behind the others.
3. **`PAID` checkouts** paid 2 minutes ago or more are completed with `completeCheckout`, which counts its own failures; after the fifth (`RECOVERY_MAX_ATTEMPTS`) the checkout is flagged, with the code of the last failure.
4. **Captures** still `pending` 2 minutes after completion are asked again with `captureCheckoutPayment`. An answer that does not come (`no_provider`, `other_provider`, `timeout`, `provider_error`) is logged, counted in `completeAttempts` (which completion sets back to 0) and tried again after `RECOVERY_BACKOFF_MINUTES`; after the fifth the checkout is flagged `capture_unanswered` (also where every try found no provider to ask, so its sentence for staff names both), or `capture_not_recorded` where the money was taken and could not be written down, and `captureState` stays `pending`. One whose order is gone or which has no payment reference cannot be captured and is flagged `capture_not_possible`.
5. **`PAYMENT_PENDING` checkouts** started 2 minutes ago or more are asked again with `resumePayment`, of the provider the checkout stores, never the configured one; a payment that has just begun is left to the shopper's own call for 2 minutes. One that becomes `PAID` is completed in the same run. One still pending 24 hours after the checkout was started (no column holds when the payment began, which was within 15 minutes of that), whether the provider says so, does not answer or is not there, is flagged `payment_overdue`. A later answer of the provider takes that flag off again.
6. **Notices.** Every flagged checkout staff have not been told of, whoever flagged it, gets one notification to each active administrator; `attention_told_at` records it. The notifications and that record (for an unknown payment, the entry below) are written in one transaction: where one cannot be written, or there is no active administrator, nothing is written and a later run tries again. A run that has something to tell and finds no active administrator counts as failed, with one log line. Whoever changes the code of a flag, or clears it, empties that column, so a new reason is told again and the same report is not.
7. **Unknown payments** (below).

A flagged checkout is not tried again by the job. Each checkout is handled on its own: what throws is logged with the error's name and database code, and counted. The answer of the job holds counts: `completed` (orders made and captures), `retried` (completions and captures to be tried again), `flagged`, `expired`, `pendingResolved` and `failed` (steps that threw, which makes the run a failed one).

**Settled by hand.** `settled_by_hand_at` marks a checkout whose payment staff dealt with outside the IMS. No notification, `payCheckout`, `resumePayment`, completion, capture or job run changes it. `payCheckout` answers it as under review, without asking the provider and without the payment page's address. A notification that says something new, an `authorised` payment of another amount or currency, or where none had been taken, writes one `WARNING` activity entry (`cart_payment_after_dealt_with`, with provider and reference) per checkout, state and amount; amounts are compared as decimals, and a repeat of the payment that was dealt with writes nothing (`cart_payment_reported` holds what was reported before). A reference learnt only after the checkout was settled is stored, so that its later notifications are not those of an unknown payment.

## For staff

**Sync > Exceptions**, section "Webshop checkouts to check" (`lib/domain/cart/checkout/staff.ts`, `app/actions/cart-checkouts.ts`; what staff read about it is in `help-docs/cart-engine.md`). It lists, oldest first, 50 a page, every flagged checkout that is not settled, every `PAID` one whose `paidAt` is 60 minutes or more past, and every order whose EORI number is still to be checked (below), whatever the switch says. It holds ids, amounts, status, codes, the provider and reference and the order number, the EORI number where one is to be checked, and no name, e-mail or address. The list and the actions need `sales.process`, checked in the action (a reader without it gets no list); the actions need a fresh sign-in too. The rows are counted in the exception inbox and its banner. Unknown payments are not listed.

The sentence of each code, and what is offered, are in `staff-sentences.ts`, keyed by the typed list of codes in `codes.ts`, which every writer of `last_error_code` uses, so a code without a sentence does not compile. The server decides again from the row under its locks (order, basket, checkout), and refuses with a reason. "Payment dealt with" and "Checked" are also refused where the flag (code and time) is no longer the one that was shown.

| Checkout | Offered |
|---|---|
| No order, flagged | "Payment dealt with"; "Try again" where the code can heal and the checkout is `PAID`, or `PAYMENT_PENDING` with a reference |
| No order, not flagged, paid an hour ago or more | "Try again" |
| `COMPLETED`, flagged | "Checked"; "Try again" for `capture_failed`, `capture_unanswered`, `capture_not_recorded` and `capture_unknown_after_check`, while the money is not recorded as taken and there is an order and a reference. A `closed` capture only for the last: asking again takes nothing twice (the provider's contract) |

**Try again** is `completeCheckout`, `resumePayment` (never starting a payment) or `captureCheckoutPayment`, at once, whatever `next_attempt_at` says, with the tries counted from the start. It works with the engine switched off. "The money was not taken" is said, stored or shown only where the provider has just refused and nothing before left it open; where nobody was asked (a cancelled order, or "Checked" meanwhile) the answer says so. For a cancelled order whose money is open, the list and the answer say both. A success takes the flag off; a failure leaves it, with the reason as it now is, and sends no second notice, also where the retry made the order and it is its capture that is flagged. A notice does go out for money in question that a payment notification reported meanwhile, and for a flag raised after "Checked". A `PAID` checkout that was not flagged and that "Try again" cannot complete is flagged then, so that "Payment dealt with" is offered; the administrators get the job's one notice of it once the job runs (it does nothing while the engine is off). A flagged checkout is no longer tried by the job, also where it had tries left. Where the provider is to be asked (an open payment, a capture) and is not available, the call is refused before anything is changed.

**Payment dealt with** takes a reason and moves no money. In one transaction, compare-and-set on the flag: the checkout becomes `CANCELLED` (one already `FAILED`, `EXPIRED` or `CANCELLED` keeps its status), `settled_by_hand_at` is set, the flag, code, `attention_told_at`, the tries and `next_attempt_at` are emptied, its holds are deleted and `frozen_input` emptied, and one activity entry (`cart_checkout_payment_dealt_with`: who, when, checkout, old code, amount, currency, reason) is written. The basket stays, is no longer blocked and can expire and be erased.

**Checked** takes a reason. It clears the flag and the code, sets `captureState` `pending` or `failed` to `closed` (so the job does not ask for the money), and writes one activity entry on the order (`cart_checkout_checked`). It touches neither the order, its invoice nor its payments. A capture already on its way is not stopped: where the provider then answers that the money was taken, it is recorded (receipt and `captured`) and flagged again, `captured_after_check`, or with the flag for another amount or a receipt that cannot be written; where no answer comes, `capture_unknown_after_check`. Where the record cannot be written, the capture is `pending` again, flagged `capture_not_recorded`. An answer that it was not taken leaves `closed`.

The reason is free text in the metadata of the activity entry. As other reasons typed by staff, it is audit text that an erasure keeps, so the field asks for no personal data; nothing checks that.

**A payment nobody knows.** A notification whose signature holds, says `authorised` and names a reference no checkout of that provider has is answered 404 (the provider sends it again) and written to the activity log (`cart_payment_unknown_reference`: provider, reference, amount, currency). A notification can be ahead of its start, so staff are told only when the reference is still unknown 10 minutes later: by a repeat, or by the job, which looks at the entries of the last 7 days. Once per provider and reference: the entry `cart_payment_unknown_reference_told`, written under an advisory lock, decides it. A wrong signature writes nothing.

**EORI numbers to check by hand.** An order made from a quote with `businessIdUnverified` (only an EORI is ever accepted unchecked, see Business identifiers) gets the activity entry `cart_order_business_id_to_check` in the transaction that writes the order, and is listed while the checkout is `COMPLETED` with `business_id_to_check` (written at completion), has its order, the order is not erased and there is no `business_id_checked_at`. The column and the partial index `cart_checkouts_needing_staff_idx` mean that the list and its count do not read the quote of every completed checkout. A flagged one is one row with both reasons and both buttons. "EORI number checked" opens a dialog that asks for no reason and says that it ends the reminder; on confirming, `markEoriChecked` writes `business_id_checked_at`, `business_id_checked_by_id` and the entry `cart_checkout_business_id_checked`, and changes nothing else; a second press, also one at the same moment, changes nothing and says it was done already. The row names the order and shows the EORI number the order holds (`customerEori`).

## Expiry and erasure

**Expiry.** The cron job `cart-expiry` (daily at 03:23, off by default; `lib/domain/cart/basket/expiry.ts`) does nothing while `cart_engine_enabled` is off. An `ACTIVE` basket past `expires_at` becomes `EXPIRED`: contact name, e-mail and phone, both addresses, VAT number, EORI and codes are removed, an outdated `STARTED` checkout is ended and the `frozen_input` of every checkout of it is emptied. Its lines stay. An `EXPIRED` basket whose `expires_at` is 30 days or more past is deleted, by a later run than the one that expired it: checkouts without an order are deleted with it, those with an order stay, detached. A `CONVERTED` basket is never touched. A basket is left alone while it has a `STARTED` checkout with a live hold, a `PAYMENT_PENDING` or `PAID` one, or one that needs attention and has no order. Each basket is one transaction, judged again under its locks; one that fails is counted (`failed`), logged by its id and the class of the error, and does not stop the others. A run touches at most 500 baskets, half of them kept for deletion where that much is due for it, and answers `more: true` when a due basket was left for a later run.

**Erasure.** `eraseCartsInTx` (`lib/domain/erasure/cart-erasure.ts`) runs inside the personal-data erasure, before its first write, and imports nothing from the engine; what it does is in `erasure.md`. A basket is matched by customer, by the e-mail of a guest basket, and by `cart_checkouts.sales_order_id` of the orders being erased. Its refusal has the code `webshop_payment_open`. A former customer's `CONVERTED` basket gets `guest_token_hash = 'erased:…'`, as a row has exactly one owner and no token hashes to that. A basket write waiting on a basket that erasure deletes answers `not_found`.

## Shared sources for baskets

`shopQuoteDeps()` (`lib/domain/cart/quote/shop-deps.ts`) gives the sources that price a shop basket. They are those of `liveQuoteDeps` without the daily call budgets (a basket is never refused because a comparison used them up), and what they share is one for the whole process. The shop API's quote route uses them. The comparison run and the staff test quote keep their own sources, made new each time.

**Remembered** (`providers/remembered.ts`):

| What | How long |
| --- | --- |
| The shop's catalogue | 5 minutes |
| The shop's discount rules, as the rows it sends (they are judged anew for each quote, so a rule ends or starts on time) | 5 minutes |
| A customer's roles, for at most 1000 customers (the one read longest ago goes first) | 5 minutes |

So **a changed discount rule, product category or customer role is seen after at most 5 minutes**. From 4 minutes on a basket is priced with what is remembered while it is read again behind it. A read that fails is never remembered as a value: the same failure is answered for 10 seconds and then the read is tried again, so that while the shop is down not every quote starts a new wait. If the read behind fails, the old value is used until its 5 minutes are over and no longer. A read that has not answered after 75 seconds counts as failed (one log line, `[cart] a remembered read did not answer in time`) and a later answer is dropped. Coupons, store-credit balances and the fee settings are read for every quote. A restart of the IMS forgets what is remembered. The rules and the catalogue are read at their own times, so they can differ in age by up to 5 minutes: a new rule that names a brand-new category, brand or product applies without that name until the catalogue is read again.

**A provider that fails** (`providers/provider-guard.ts`, once for Calcurates and once for Dutify; VIES and EOS have one each too, see Business identifiers):

- Equal requests made at the same moment are one call. This matters for Dutify, which bills each one.
- A request that was sent and failed is not sent again for 120 seconds: the same failure is answered.
- A call that has not answered after 75 seconds, longer than any time limit of the two services, is given up as `timeout`.
- After 3 failures in a row that show the service itself is unwell (no answer in time, no connection, HTTP 5xx or 429) or that it refuses the key or the quota (HTTP 401, 402 or 403), the provider is left alone for 60 seconds. Every request that has no answer yet gets **`provider_paused`** at once: the quote is incomplete with `shipping_unavailable` or `duty_unavailable` (the trace names the code), never a total without that part. After the 60 seconds one request is let through; if it succeeds all go through again, if the service is still unwell the 60 seconds start again.
- A failure of one request (another HTTP 4xx, an unreadable answer, an unknown code) is held back for its 120 seconds but does not pause the provider. A refusal made before anything was sent (no key, incomplete address, missing weight, unknown product terms) is not held back: the completed basket is priced at once.
- The free shipping option does not come from the provider, so a basket that chooses it can be completed while Calcurates is paused. A duty answer stored within the last 24 hours is still given while Dutify is paused.
- One log line says when a pause begins (`[cart] duty provider paused: <code>`) and one when it ends. The state holds hashes and failure codes only.

## Shop API: access

The webshop talks to the IMS under `/api/shop/v1/`. The routes, their bodies, answers and error codes are in `shop-api.md`. Trying the checkout on a test installation, what has to hold before real shoppers use it and how to switch it off are in [`ops/cart-checkout-rollout.md`](ops/cart-checkout-rollout.md).

**The switch.** While `cart_engine_enabled` is off, every route answers 404, with or without a credential, and our code looks at nothing of the request. (A path or method that no route has keeps the framework's own answer.)

**A request** carries `X-Api-Version: 1` (else 426) and `Authorization: Bearer <token>`, the service credential of the shop (else 401, with `WWW-Authenticate: Bearer`; the word `Bearer` is taken in any case, the token exactly). It is checked in this order: switch, version, credential, request limit, body. Our code reads nothing of the body before the credential is checked, but the framework itself takes in up to 10 MB of it first, and waits for it, whoever sends it and also while the switch is off. **Before go-live the web server in front of the IMS must limit the request body of `/api/shop/`.** A basket that exists is asked for with exactly one of `X-Cart-Token` (a guest's token) or `X-Cart-Customer` (a customer id); both, neither or an ill-formed value is the same 404 as a basket that does not exist.

**Credential.** One token for the whole shop, made and revoked from the command line on the server:

```
npm run --silent shop-api:credential -- create --name <name> --by <who> --reason "<why>"
npm run --silent shop-api:credential -- list
npm run --silent shop-api:credential -- revoke --id <id> --by <who> --reason "<why>"
```

`create` prints the token once, alone on standard output (`--silent` keeps npm's own lines, which repeat the arguments, out of it). Only its SHA-256 is stored, so a lost token cannot be read back: make a new one and revoke the old one. A name is 1 to 60 characters on one line (no control, invisible or line-separator characters) and unique, also after revocation. Creating and revoking write an activity-log entry (who, why, name and id; never the token or its hash) in the same transaction. To replace a token without a break, create the new one, give it to the shop, then revoke the old one. `list` shows when each was last used (written at most once a minute).

**Limits.** 1200 requests a minute for each credential (429 with `Retry-After`; it only stops a runaway client, and requests go through while the limiter's store is down). A body is at most 128 KB and a JSON object in valid UTF-8, and each wait for its next piece is at most 10 seconds (else 400).

**Answers** are never cached (`Cache-Control: no-store`). A refusal is `{ "error": { "code", "message", "details"? } }`; `details` holds what the code says (`shop-api.md`), for example `faults` (`{ field, why }`), never an entered value. The text of an unexpected error is neither answered nor logged.

The codes and their statuses are listed in `shop-api.md`, "Error codes". One route takes no credential: the test payment provider's notification (`shop-api.md`), which is trusted by its signature.

## The staff test quote

**Sales → Cart test quote** (`/sales/cart-quote`; the help article is `help-docs/cart-test-quote.md`). `runTestQuote` (`app/actions/cart-quote-test.ts`) checks, in this order, the permission `sales.create`, the switch `cart_engine_enabled` (off is "not found"), and the request against a strict schema (unknown keys refused; at most 200 lines and 20 codes, quantities whole numbers from 1 to 100000). It then calls `runCartTestQuote` (`lib/domain/cart/test-quote.ts`). It stores no basket, quote or address and writes no log entry (live providers save their day's counts, and Dutify's answers for a day), and what it throws says nothing of the request or a cause.

- **Real, no shop data changed** (the helper plugin notes each signed read's one-time number in the shop's options table for a short time, and clears old ones): discount rules, coupons, customer roles, the catalogue (one read for each quote) and store-credit balances of the connected shop; products, exchange rates, VAT rates and settings of the IMS. A source that does not answer leaves the quote incomplete.
- **Shipping and duty:** with `providers: 'test'` the typed prices (option ids `test-1`, `test-2`, ...) and the typed duty quote (none typed is `unconfigured`, so duty is never 0 by default); with `providers: 'live'` Calcurates and Dutify (`useDailyBudget` true, each counted against its own daily allowance), one provider of each for each quote, and typed values are not used.
- **Typed:** what the business identifier check answers (`invalid` unless chosen).
- **Duty settings:** with live providers the stored ones (`readDutyConfig`, `lib/domain/cart/settings.ts`) once the row `cart_duty_ddp_countries` exists, else, and with typed values, test constants (DDP to CH and US, handling included, courier, no preferential rates, export from GB). The page says which apply to live quotes. EU fee settings: with live providers the stored row `cart_eu_fee_settings`, as the comparison run reads it (no row, or one that cannot be read: no setting, so an EU quote that needs it is `duty_unavailable`); with typed values `{}`. The page says which apply.
- The browser code imports only types from the cart engine.
- The time of a quote is the server's: the request carries none.
- `next.config.ts` sets `logging.serverFunctions: false`, so `next dev` does not print action arguments (typed codes and addresses) either.
- Beside a result the page shows what was priced, and says when the form has changed since. Rule and coupon discounts that could not be read, and a duty or customs fee that may be owed and is not listed, read "not known". Every trace code and incomplete reason has a sentence; a test reads the sources of `lib/domain/cart` to hold that.

## Switches

All are off by default, set with `npm run settings:set`, and need the administrator confirmation.

| Setting | Effect |
|---|---|
| `cart_engine_enabled` | Switches the cart engine on: the staff test quote and cart comparison pages and their menu links appear, the shop API answers, and the `cart-expiry` and `cart-checkout-recovery` jobs do their work when they are scheduled |
| `cart_comparison_enabled` | Switches on the comparison of its quotes with shop orders; needs the engine switch on |
| `cart_payment_provider` | Who takes a checkout's money: empty for none, or `dummy` (see Payment). Never `dummy` where the accounting sync posts to the real ledger |
