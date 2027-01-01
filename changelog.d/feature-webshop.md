### Cart engine (built, switched off)

- Two administrator switches, `cart_engine_enabled` and `cart_comparison_enabled`, both off by default and set with `npm run settings:set`. The comparison switch needs the engine switch on. No scheduled job uses them yet; the engine switch shows the staff test quote page. Both are off, so nothing changes.
- Lint and a test stop the rest of the IMS library code from depending on the cart engine.
- A first skeleton of the quote calculation and its types, described in `docs/cart-engine.md`.
- Cart lines are priced from the GBP list or sale price, and in another currency at the exchange rate plus a per-currency surcharge (`cart_currency_surcharges`, a reserved setting with no screen yet). The surcharge does not touch the accounting rate.
- A sale price counts only when it is below the list price, a rate of zero or less counts as no rate, and a negative price refuses the line.
- The quote applies discount rules (simple, quantity tiers, buy X get Y) as the shop does. Rules are not yet read from anywhere, so nothing changes.
- Buy X get Y rules count each basket line or the filtered lines together, as the shop's rule says; a rule with a date that cannot be read makes the quote incomplete instead of being dropped.
- The quote applies coupons (percent, fixed basket, fixed product, free shipping) as the shop does, checks expiry, spend limits including VAT and product restrictions, and keeps store credit for payment. Coupons are not yet read from anywhere, so nothing changes.
- Read-only WooCommerce reads for the cart engine: discount rules, customer roles, coupons, free-shipping methods and leftover fixed currency prices. Nothing calls them yet. Of a discount rule's conditions only the cart-products and user-role ones keep their options, so coupon codes and customer data stay in the shop. Rules, roles and fixed currency prices need onetwoInventory Helper 1.6.0 on the store, which the owner installs; the IMS release does not.
- The cart engine can turn the shop's discount rules, coupons, customer roles and store credit into its own facts, and compare the currency surcharge and free-shipping settings with the shop. A rule or coupon it cannot reproduce exactly is refused. Nothing calls this yet, so nothing changes.
- A fourth read-only cart reference route returns the structure of the shop's catalogue (product and variant ids with their language-copy group, category and brand ids; no names or prices), and the cart engine builds from it the maps from shop ids to IMS products. A rule or coupon naming a product the shop can no longer sell ignores it; one naming a sellable product IMS does not hold is still refused. Coupon category restrictions now count parent categories, discount rules only a product's own. Part of the same uninstalled 1.6.0 helper; nothing calls it yet.
- The cart quote lists shipping options and applies the chosen one, offers the shop's free shipping (minimum including VAT, or a coupon) beside them, and decides the tax treatment and delivery terms (UK, EU IOSS or DDP, validated EU-27 business, Norway VOEC, export; Jersey and Guernsey are an export, and an EORI that cannot be checked is accepted and marked). No provider is called yet and nothing is switched on.
- `cart_currency_surcharges` and the new `cart_free_shipping_methods` can now be set with `npm run settings:set` (administrator confirmation; the value is JSON, checked before it is written, and audited).
- A catalogue read with a variation that can be sold but has no parent product is refused.
- Stricter reading of shipping answers in the cart quote (more than 2 decimals, repeated or free-shipping ids are refused and every failure is explained in the trace); tax rates without a country no longer apply to export destinations, and the Isle of Man takes the GB rate where it has none; a free shipping setting naming an unknown country is refused. `npm run settings:set` no longer refers to a screen for the two cart settings.
- The cart quote adds duty and EU customs fees as the shop does: flat duty and Union handling fee up to 150 EUR, a single import duty line from a duty quote above it and for exports delivered duty paid. A duty quote that cannot be had leaves the quote incomplete instead of estimating. The EU customs fee rule now has one caller, the cart engine; no duty provider is called and nothing is switched on.
- The duty step of the cart quote explains every Duty Fee in the trace, refuses fee settings it does not know and country codes that are not ISO codes, and treats a 0% standard rate the same for every handling fee.
- The cart quote now ends with VAT (rounded once per order, as the shop's checkout does), the totals and store credit as payment, so a quote can be complete. Addresses in regions with their own VAT rates (Canary Islands, Ceuta, Melilla, Madeira, Azores) are not quoted with VAT. Nothing calls the engine yet, so nothing changes.
- A Spanish or Portuguese address is quoted with VAT only where a postcode or a known region shows which rates apply. A Norwegian export shows no VAT total while the goods are not wholly known, and fee settings or shipping prices of the wrong type are refused.
- The cart quote leaves a quote incomplete, rather than refusing a coupon or showing 0% VAT, while a VAT rate it needs is unknown; a configured rate that cannot be a rate counts as not configured; an unused store credit and a handling fee too small to charge are explained in the trace.
- The cart engine can now gather everything a quote needs from the database, the shop's reference data and the providers. A country with two differing VAT rates takes the one named for it (`ES VAT`), a country without a standard rate is not quoted at 0%, and a discount rule for a customer role refuses the quote when the roles are not known. No live provider exists and nothing calls it, so nothing changes.
- Cart quote corrections: a free-shipping minimum is not judged while a VAT rate it needs is missing; no duty quote or business identifier check is asked where it cannot matter; a fee without a VAT rate shows no rate instead of 0%; a coupon limited by an add-on plugin (brands, quantities, locations) is refused rather than applied without the limit. Nothing calls the engine yet.
- The store recorder (`npm run record:woo-store`) now writes a recording (schema 2) that also holds product prices, the catalogue structure, discount rules, the coupons used and customer roles, so that past orders can be priced again offline. It needs the webhook secret in its env file and helper plugin 1.6.0 on the store. Coupon codes are `coupon-<n>`; Spanish and Portuguese postcodes become a fixed one of the same VAT region. It has not been run.
- The cart replay reads orders as the shop writes them: a discount rule's own coupon (id 0), the record of a changed line price, PayPal without a payout currency. Where a coupon, rule or product of an order is gone, the order is skipped with its reason instead of quoted wrongly.
- The store recorder can record chosen past orders (`--orders`), stops on any failed read, records no cost or stock, and its final privacy check now looks for whole words in values, so ordinary words no longer block a recording.
- The store recorder keeps no meta entry and no order-only SKU that is not on its keep list, and writes only outside every git work tree. The replay accepts the shop's rounded line subtotals and prices of 3 decimals, and names a coupon line without a type as its own reason.
- Past WooCommerce orders can be turned into cart quotes and compared part by part (line prices, discounts, shipping, duty, fees, VAT, total) from a recording, without reaching the shop or any provider. An order that cannot be reproduced is skipped with a reason. Nothing calls this yet.
- Invented order cases are replayed by the tests and have to match the cart engine to the penny (sale item under a price rule and a coupon rule, buy X get Y, variant quantity tier, EUR before and after the surcharge change, free-shipping coupon). Nothing changes for users.
- Smaller corrections to the store recording and the order replay: a customer's own postcode is never recorded, tax rates limited to postcodes or cities are left out and counted, custom roles match between rules and customers, recorded line amounts keep their precision, a sale date that cannot be read skips the order, and a replayed case says where a rule or coupon was edited since or the VAT rounding cannot be told.
- A staff page, Sales → Cart test quote, shows what the cart engine would charge for a typed basket, with test values for shipping, duty and the business identifier check. It saves nothing. It exists only while the cart engine is switched on, which it is not.
- Cart test quote page: free shipping options stay during a calculation; Enter in the product search never submits; a result says what was priced and when the form has changed; unknown discounts and fees read "not known"; every reason and trace code has a sentence; codes are one per line; the Union handling fee can be typed; the time of a quote is the server's.
- The order replay marks a case as edited since the order only for rules and coupons that the order used.
- `next dev` no longer logs the arguments of server actions (`logging.serverFunctions` is off).
- The cart engine can ask Calcurates for live shipping prices, as the shop's plugin asks: with a time limit and a daily allowance of calls, and converting pound prices to the currency of the quote. The staff test quote page has a choice of where shipping prices come from. It needs a Calcurates website key, which is not stored yet, and helper plugin 1.7.0 on the store (shipping class and origin codes of each product, and whether it is virtual). Virtual products are left out of the shipping request, of import duty, of the EU customs fees and of the threshold values, and they do not decide the VAT rate of the shipping; a gift card is at 0% VAT to any destination; a basket of only virtual products needs no shipping. A shipping option that was chosen on the test page stays chosen when Calcurates does not answer. Nothing is switched on.
- Cart test quote with Calcurates prices, from its review: a plain-text additional text is read, an absurd cost is not a price, a basket with a broken quantity is not sent, the time limit covers the whole call, a refused key and too many requests say so, a product without a weight is named, and an option priced before a change is no longer shown with its old price. The helper plugin orders several shipping classes and origins by name, as WordPress does.
- The cart engine can ask Dutify for import duty as the shop's duty plugin does, keeping each answer for a day, with a daily allowance for tests and an alert to administrators when live use is high. Each request is billed by Dutify. It needs a Dutify API key, which is not stored yet. Nothing is switched on.
- The staff test quote page asks Dutify for duty when Calcurates shipping prices are chosen, with the stored duty settings once they are entered. The cart provider settings can be set with the settings command, and the two provider keys with a new command that reads the key from standard input.
- Cart engine corrections: a basket of gift cards only needs no EU or Norway threshold rate and has no delivery terms; a slow database no longer holds a duty quote; a stored duty answer is checked like a fresh one; the key command accepts printable ASCII only; the test quote page names the shipping price among what Dutify is told and says when the stored duty settings cannot be read. Kept duty answers are now deleted after 2 days.
- The rules that judge the cart engine against past WooCommerce orders are written: match, pass because a price, rule or coupon changed since (only with its own evidence), failure with its cause, or skip, and what of a quote may be stored (no address, name, coupon code or free text). Store credit no longer marks an order as edited since it was placed. Nothing calls them yet.
- Cart comparison rules, corrections from review: rule evidence also compares regular prices and each line by product, quantity and price; an order whose amounts cannot be read can be judged as skipped; an exempt Monaco order and a Norwegian order of vouchers only compare no tax scheme; a gift card basket of an accepted EU business has no delivery terms; reasons and trace codes that are not the engine's own words are no longer kept in a stored quote.
- The run that compares the cart engine's quotes with real shop orders is written, with two new tables for its results and for product prices seen over time, which hold no customer data. It excuses a price or a discount only with evidence for that very line or discount, and sets aside, counted, a new order it still cannot compare after seven days, and stops itself after a few faults in a row. Nothing calls it yet.
- The comparison run marks an order whose customer the shop no longer has, and counts its errors by step.
- The comparison of the cart engine with real shop orders can now be run: an hourly job (switched off) and `npm run cart:compare`, one run at a time, reading the shop with GET requests only. New settings for its cap per run, the trade roles and the EU customs fees. An export without a VAT rate of its own stays without one in a quote. Both cart switches are off, so nothing changes.
- A staff page, Sales → Cart comparison, shows how the cart engine compares with real shop orders: a go/no-go count with what still blocks it, the match rate, differences by cause, failing orders and one order side by side, and a button that reads the shop's surcharge and free shipping settings. It only reads, and exists only while the cart engine is switched on, which it is not.
- Comparison run corrections: a fault of the IMS's own is no longer counted as the shop's, a run stops when it loses its lock and refuses in maintenance mode, a VAT rate row with missing fields fails the read, and a rate of another tax category is not used.
- Cart comparison report, corrections from review: a replay that cannot compare an order no longer removes its earlier result; the clean days never start before the first new order that was compared; results that cannot be read, a missing start and orders without a creation date block the go-ahead; orders that were not compared are shown by reason; free shipping methods held only here are listed by the shop check.
- Cart comparison report: a trade order is counted once; the surcharge used and the shop's markup are shown side by side; the page shows whether the comparison is on and when it last ran; the shop check names a currency the shop does not have and methods it does not check; a run no longer blames the shop for a missing stored connection. One new column (`shopMarkup`, expand-only).
- A rollout runbook for the cart comparison, with the go/no-go rules and how to switch everything off (docs/ops/cart-comparison-rollout.md).
- Cart quote corrections from the final review: the quote holds the exchange rate it was priced at; no shipping price is asked for a quote that cannot be complete; refusals name the products, coupons or missing address part they are about, a shipping option that is not offered has its own reason and an unverified business id is marked in the quote; the staff test quote with live providers uses the stored EU fee settings or refuses; an exchange rate older than 7 days is no rate (a manual override excepted).
- Cart comparison: a new order given up after an error of the comparison now blocks the go-ahead until it is judged, with `npm run cart:compare -- --live --order <order>`. The report lists such orders and shows how many new orders were judged by an older version of the engine (the engine version is now 2).
- The dashboard layout reads the cart engine switch in the same settings read as the integration plugin switches, so it costs no query of its own.
- Documentation corrections: every new order given up after an error blocks the cart comparison, trade account or not; the WooCommerce help no longer says the reconcile sync makes up for every delivery refused during an upgrade.
- The cart comparison page and its help say that judging a given-up order again asks the shipping and duty providers, and that a duty request is billed.
- `npm run cart:compare -- --live --order` says what a given-up order lacks (shop link, creation date) when it cannot be judged again, instead of saying it was not given up.
- Two new tables for shop baskets and their lines (expand-only).
- `npm run cart:compare -- --live --order` names by its sales order id an order that cannot be judged again where its number names more than one order. The WooCommerce help says that cancellations and trashing reach only orders not yet despatched.
- A basket service on those tables: guest and customer baskets with a version per write, expiry 30 or 90 days ahead, checked input with a typed reason for every refusal, and quoting through the cart engine. No price is stored. Nothing calls it yet.
- The first part of a shop API under `/api/shop/v1/`: service credentials made and revoked with `npm run shop-api:credential` (only their hash is stored), a request limit, and `GET /api/shop/v1/meta`. It answers 404 while the cart engine is switched off, which it is. One new table (expand-only).
- Shop API tightened: a stalled or wrongly encoded request body is refused, the word `Bearer` is taken in any case, credential names refuse invisible characters, and creating or revoking a credential now needs `--by` and `--reason` and is recorded in the activity log. Run it with `npm run --silent`.
- The sources that will price shop baskets are written: the shop's catalogue, discount rules and customer roles are remembered for 5 minutes, equal provider requests made at once are one call, and a Calcurates or Dutify that fails is left alone for a short while (`provider_paused`) instead of being waited for by every customer. Nothing uses them yet.
- Small corrections before the basket endpoints: a duty answer another basket paid for a moment earlier is not paid for again, a duty request that cannot be built is not held against Dutify, a passed read failure no longer pushes remembered customer roles out, and the shop credential command refuses line breaks in `--by` and `--reason` and any value that holds a token.
- The shop API can now create, read and change baskets and quote them (`/api/shop/v1/carts`), described in docs/shop-api.md. It answers 404 while the cart engine is switched off, which it is.
- Shop API corrections: a basket line with an unknown key is refused, an incomplete quote holds no fees or shipping price, a missing version reads `required`, and coupons that could not be read say so (`not_readable`).
- Creating a sales order and queueing its sales invoice now live in the shared sales library, so that a webshop checkout can use them later. Nothing changes.
- A product on sale that also has a discount rule now sells at the lower of the two prices in the cart engine (owner's decision): a rule counts on such a line only where it beats the sale. The live shop still does the old thing and drops the sale price; the cart comparison passes an order that differs for this reason alone as `sale_price_kept`. The engine version is now 3. The engine is switched off, so no customer sees a change.
- The cart engine can start a checkout: the quote of a basket is frozen and stock is held for 15 minutes, seen by other baskets only (not by staff allocation or the live shop). Changing a basket cancels its started checkout. No route starts one yet and nothing takes payment. Adds two tables.
- A basket with a product that the shop does not say is virtual or not is no longer quoted complete: its shipping, customs value and voucher VAT would be a guess. Engine version 4.
- A shipping quote no longer waits without end when the read of its own time limit hangs: after 1 second the default limit applies.
- Cart comparison: only an order made in the shop admin is taken as a staff order. A price difference on an order of a missing or unknown channel now fails.
- Checkout start corrections: virtual goods hold no stock in any basket; a kit that cannot be expanded is refused with its lines; the hold runs from the time the locks are had; a repeated call made while the first is still being answered gets that checkout; a refused basket change says the payment status.
- Cart comparison: an order whose live quote cannot tell whether a product is virtual (helper plugin older than 1.7.0, or the product not in the catalogue) is no longer a shipping failure. It is left, tried again and after 7 days given up with its own reason, never passed.
- Corrections from review: the staff test quote names the virtual flag, the trace names the product that lacks it, a kit read that fails once no longer refuses a checkout, a checkout start no longer answers a basket that became another's while it was priced, and a new shop recording stores an unanswered virtual flag as not known.
- Old webshop baskets expire: a new daily job `cart-expiry` (off) removes contact details and addresses from a basket past its expiry and deletes it 30 days later. Personal-data erasure now covers baskets and checkouts, and is refused while a webshop payment is open.
- Corrections from review: basket e-mails outside ASCII are matched by erasure; the daily basket job keeps half its run for deletion, says when more is waiting and logs which basket failed; a mixed gift card order abroad whose virtual flag is unknown is left unjudged by the cart comparison instead of failing on a missing VAT rate.
- A webshop checkout can be paid in code, with a dummy payment provider that takes no money and refuses to run unless the instance is declared as not production (setting `cart_payment_provider`, none by default). Payment notifications that are repeated, late, unknown or of another amount are handled, and money that cannot become one order is flagged for staff. No route calls it and no order is made yet.
- Payment corrections: a refund carries a key, so that asking for the same refund again makes one refund; and where a payment that was reported as authorised for an ended checkout cannot be confirmed, the checkout is flagged for staff, the basket takes no further payment and erasure waits.
- A paid webshop checkout can be made into one sales order in code: with its paid state, queued sales invoice and allocation in the shop's warehouses, and the payment recorded once it is captured. Checkouts with store credit or with money in question are left for staff. No route or job calls it.
- Queueing a sales invoice no longer fails for a caller without a signed-in session.
- A fee line of a webshop order counts as never shipping, as an imported one does, so the deferred revenue of an order of virtual goods with a fee is released.
- This also holds for some imported orders: a fee line with a fee kind but no stored shop fee item id (orders imported between the two releases that added these) now counts as never shipping, which can release the deferred revenue still held on such an order.
- The capture of a webshop payment judges the checkout and the order again after the provider answers: money in question or of a cancelled order is not captured, a flag set meanwhile is kept, a receipt is never written twice, and captured money that gets no receipt is flagged.
- Completing a webshop checkout: the activity entry is written with the order, a later step that fails does not stop the others, a failure is retried after 5, 10, 20, 40 and 80 minutes, and one that cannot heal is flagged for staff at once.
- A webshop order keeps its coupon codes and the warranty stamp as an imported order does, and its first sales invoice is dated the day of the payment and posts the coupon discount as an imported order's.
- Webshop capture and invoice corrections: a capture that goes through takes an outdated flag off the checkout; a reason hidden by another flag is logged; an abandoned queued invoice no longer decides the shape of the next one; logs name an error by its name.
- Editing a webshop order leaves its VAT as it was, as for any shop order: it no longer counts as made by hand because it has no link to WooCommerce.
- A new job, Checkout recovery (every 5 minutes, off until switched on; does nothing while the cart engine is off), finishes interrupted webshop payments, orders and captures, ends checkouts whose time has passed, and notifies the administrators once of each checkout that needs a check. A signed report of a payment that no checkout holds is notified too, after ten minutes.
- The first sales invoice of a webshop order is judged by the coupon codes the checkout stored when the order was made, not by the discount field of the order, which staff can change.
- Checkout recovery handles paid checkouts before open payments and ends a run after four minutes; repeated calls no longer use up the five tries; a capture that could not be recorded, or cannot be made, is flagged with a reason of its own; a hold is released only when its order has reserved all of it.
- Sync > Exceptions has a section for webshop checkouts that need a person, with "Try again", "Payment dealt with" and "Checked"; the sync banner counts them. "Try again" on a payment still to be taken takes the customer's money; no button refunds.
- Webshop checkouts to check: the page says when the money may have been taken, when an order must be made by hand and when a payment must first be cancelled at the payment provider; money taken after a checkout was marked as checked, or a request left unanswered then, lists the checkout again.
- Webshop checkouts to check: once a request for the money has gone unanswered, neither a later refusal nor a cancelled order makes the page or the answer say that the money was not taken.
- Products have a new mark, "Sold free of charge" (product form, product page, export, CSV import and Edit by CSV; price permission needed to change it). The webshop refuses a product with a price of 0 unless it is marked; every product starts unmarked. Gift cards stay refused for now. The cart comparison leaves out, under its own reason, an order that would pass but for such a missing mark. Engine version 5. Adds one column (expand-only).
- Products have a new mark, "Webshop pre-order" (product form and page, export, CSV import and Edit by CSV). A webshop checkout of a sold-out product is refused as out of stock unless the product carries it; every product starts unmarked, and "oversell allowed" no longer decides this for the webshop. Adds one column (expand-only).
- The cart quote judges Norway's limit of NOK 3,000 by the dearest single item, as the live shop does, not by the whole basket: several cheaper items stay under VOEC, one item above it makes the order an export. The EU's EUR 150 is still the whole order. The invoice side is unchanged. Engine version 6.
- The shop API can check a basket out: start a checkout, pay it with the test payment provider (which takes no money, and runs only on an instance declared as not production), read it and complete it into a sales order. Off with the cart engine.
- The webshop now checks an EU business's EORI (EU EORI check) and VAT number (VIES) live. An EORI that cannot be checked because the EU service is not reachable is accepted and must be checked by hand; a VAT number that cannot be checked is not accepted and VAT is charged.
- Sync > Exceptions lists a webshop order whose EORI number could not be checked until somebody who processes sales marks it as checked; the order gets an activity entry. Adds two columns (expand-only).
- The cart quote keeps the exchange rate a threshold was judged with, its date and source, and marks gift card lines. Engine version 7.
- A webshop order records its EU VAT scheme, IOSS number, delivery term, duty parts and the accepted VAT or EORI number (new, expand-only column); the order page shows the two numbers.
- Goods or paid shipping on a 0% tax rate stop a checkout in every EU scheme sale, also when other goods of the basket are taxed (gift cards excepted).
- A webshop order's sales invoice and credit notes take the EU VAT treatment (IOSS, VOEC, DDP, EU business) that an imported order's do; a checkout whose invoice could not be built is refused before payment, and the missing setting is named.
- A setting that is missing when a paid webshop checkout is completed is now named on the checkout for every case (VAT accounts, shipping, discount, reverse charge, rate set-up, accounting connector), and a gift card on an EU business order keeps no VAT rate.
- /sync offers **Build again** on a failed sales invoice of a webshop order, when nothing can have reached Xero: the invoice is built from the order again with the corrected settings, under the same number.
- A new order or a draft whose sales invoice is refused now says that the order was not saved, or the draft not finalised, before the reason.
- A webshop checkout now accepts sales across a border: EU IOSS, EU duty paid, EU business, Norway VOEC and exports delivered duty paid, each with its VAT scheme, identifiers and one treated sales invoice for the amount the shopper was quoted. The warehouse is not sent the EORI number, the delivery term or the duty amounts. The webshop stays switched off.
- Gift cards sold in the webshop are on No VAT on every invoice and credit note, domestic and export sales included, and post to the gift card liability account. While that account is not set, a paid checkout with a gift card waits for staff under a message that names it. A clone of a webshop order keeps its gift card mark complete.
- The shipping of a webshop export order that holds a gift card keeps its zero rate, on its invoice and its refunds.
- A webshop order with goods and a gift card is not taxed uniformly, also when it is an export or a zero-rated domestic order, so a refund of an amount alone (not tied to lines) is refused for it: allocate the refund to the lines.
- A late or out of order payment notification of the webshop checks with the payment provider before it marks an ended checkout paid or a paid one reversed. An answer that is older than what happened to the checkout meanwhile is not applied, and a failed payment that the provider does not confirm for a paid checkout writes one warning to the activity log. A checkout paid while such a word was being checked is still flagged where the amount differs.
- An edit or exchange that would update the invoice of a webshop order for a delivery country the order was not sold for is now refused, also when the VAT total stays the same. Build again still works for an erased order. Editing the addresses of a webshop order warns where a later edit, exchange or Build again will be refused for the new country.
- A reverse-charge VAT rate without a country no longer leaves a webshop export order's lines without a rate.
- A refused edit or exchange of a webshop order now says that nothing was changed or recorded, why, and what to do, instead of speaking of an invoice out of step with its total.
- Erasing a person also blanks the reasons staff typed about that person's webshop checkouts.
- A webshop sales invoice refused for lacking its EU VAT treatment now says to use **Build again**, once the row shows Failed.
- The address warning of a webshop order names only what the order still offers (edit, exchange, Build again on a failed invoice row), says for a dispatched order with a posted invoice that nothing will update it, and is also given, as is the refusal of an edit that changes a paid total, where the country the order was sold for cannot be read.
- The list of parked shop refunds treats a gift card line as the recording of the refund does.
- Every order a webshop checkout makes is held to what the shopper paid: its sales invoice totals that amount, with a rounding line where needed, whatever the round-to-order-total setting says. A missing rounding account now refuses the checkout before payment, also for a UK basket. The refusal of a document that cannot be brought to its order total no longer speaks of WooCommerce. On a sales order that carries store credit, the queued invoice is checked against its full goods value.
- A webshop sales invoice or invoice update that waited in the queue is not sent to Xero when the order's delivery country has since been changed to one the order was not sold for. The row says so and how to put it right, and editing the addresses warns when such a row is waiting.
- A refusal about a tax type now tells a stored Xero tax-rate list that proves nothing (wait for the hourly refresh, then retry) from a type that Xero shows inactive or taxed.
- A webshop export of a product that is VAT exempt now stands on the zero-rated output rate, so its invoice can be posted.
- A webshop checkout of goods that are shipped now needs a street, a city and a postcode (no postcode or city where a country has none); an incomplete address is refused before payment as `address_incomplete`, naming the missing parts.
- An order made by a webshop checkout can no longer be deleted, also while its payment is still being taken; cancel it instead.
- The comparison of webshop quotes with past shop orders no longer counts equal amounts under another tax scheme as a match.
- The store recorder ends with nothing written where the shop has more order or tax-rate pages than it reads, and gives up on a read after a minute. The docs now say that signed reads of the helper plugin note a one-time number in the shop's options table; no shop data is changed.
- With Sales Invoices switched off, a webshop order whose invoice could not have been built now says so in its activity log.
- The list of sync rows reads an order further only where a webshop checkout made it, when deciding whether **Build again** is offered.
- The uncoded-extras refusal of a sales invoice now applies to manual orders only; an order linked by another connector than WooCommerce (none imports today) is no longer checked.
- A fee line that carries a landed-cost kind is never expected to ship, also on an imported order whose fee line names no fee item.
- The refund dialog no longer offers an exchange on a webshop order sold under an EU VAT scheme once its invoice is posted; it says to record a refund and raise a new order.
- An unused way to send a sales invoice to Xero outside the sync queue was removed.

### Credit notes and posting refusals

- A refund that counts as full but is not the invoice's total (a small shipping charge kept, or only what was paid beside store credit returned) posts its own credit note again, instead of being refused for missing the invoice's total.
- The PDF of a posted credit note that carries its invoice's total now shows the same total as the accounting system, not one a penny apart.
- A refusal for a tax type that a current Xero tax-rate list does not hold now also says to check the scheme posting type on the IMS tax rate, and the activity log entry for a sales invoice not queued says whether it was the invoice or its update.
- A credit note takes its invoice's total less often by mistake: a kept part of a refund is now counted with its VAT, and a deleted refund no longer counts against the one full refund or chargeback that follows it.
- A refusal for a wrong scheme posting type now says that the queued posting keeps the type it was built with, and what to do instead of retrying it.
- A paid webshop order that has not been shipped can be refunded and then cancelled, and a single refund of the whole order queues a credit note that totals what the invoice totals. The refusal of a refund on a cancelled order now says to credit only what is not credited yet, to return the rest of the money the way it was paid (in the shop, for an order from a shop), and no longer assumes the order has a task. The refusal of a credit note after a change of EU VAT settings now says which accounts and tax types a hand posting uses.
- The webshop checkout runbook and the Sales help now say that a failed invoice is not posted by waiting, and what to do if it turns out to be in the accounting system.

### Product editor (built, switched off)

- A switch for the product editor inside IMS, `product_editor_enabled` (off), and the map that says which system is the master of each group of product fields. Every group is mastered by WooCommerce and nothing uses the map yet; until the push reads it, the WooCommerce product direction setting alone decides what is sent to WooCommerce. Weight, the dimensions and the US tariff code belong to the customs group.
- The working copy of a product's text per language, with approval, and publication into unchangeable versions. Descriptions are sanitised on every save; square brackets that are not a known shortcode stay. A translation is marked stale when the English text it was made from has changed. Built and not reachable from any screen.
- A store for product pictures and downloads: PNG, JPEG, WebP, AVIF and GIF pictures (location and other metadata removed, smaller copies made), PDF and ZIP downloads, an upload and a staff preview route that answer 404 while the switch is off, and a guarded fetch by address for the import. New environment settings `PRODUCT_MEDIA_STORAGE_DIR` and `PRODUCT_MEDIA_PUBLIC_BASE_URL`; publications now name a product's pictures and downloads. Uploading the same file again puts back files that were lost; approval and publication are refused while a copy names a share picture that is gone.

### Brands, tags, category links and attributes (built, switched off)

- Brands, product tags, the categories a product is shown in (the category of a product stays the reporting category and is the primary one), a webshop text for each category per language, and typed product attributes with values and colour swatches. A publication now names them.
- While `product_editor_enabled` is off, the new screens under Inventory and the category's webshop text are not shown, and every action answers not found. While WooCommerce masters this data, saves are refused.
- The product form, the CSV imports, the WooCommerce import and the deletion of a category keep the primary category among a product's category links once it has any: the old primary's link is replaced, and clearing the category is refused on the product form and in Edit by CSV while the product is in other categories. The WooCommerce import never clears the category of a product that has category links.
- Two database migrations: the new tables with `products.brandId`, and an index on it built without blocking writes.
- A save, a CSV import row or an Edit by CSV row that names a category deleted in the meantime is refused saying so; in Edit by CSV the other rows of the batch are still saved. A delete of a brand, tag, attribute or value that is tried again and then refused no longer logs a deletion.

### What the product import stands on (built, not used yet)

- Helper plugin 1.8.0 with three signed reads for product data, translations and terms; no program calls them yet. The plugin on the shop is not updated by a release.
- Links between the shop's terms and the brands, tags, categories, attributes and values of the IMS (one database migration, a new table), and a way for the import to write them and what products hold without overwriting what the IMS masters.

### Import of product master data (built, run by hand)

- Only what is public in the shop (published, no password) is approved and gets a first publication; drafts and private products are saved as drafts, and a product with anything missing is not published until a later run completes it. Pictures are fetched only from the shop's host and hosts named in `product_import_picture_hosts`. A product the shop stops showing is marked as withdrawn and marked back when it returns (one database migration, a new column), slugs that two products exchange move together, and no first publication is made at an address another publication holds (the product that waits is listed with the holder and why it is not shown). A run that would withdraw more than 10 products and more than 5 percent of those shown writes nothing unless `--confirm-withdrawals` names the number. The slugs of one product move in all languages or in none. Where a copy a person edited has another slug than the shop, the plan names it and what waits for it, and no first publication is made of those products. A publication whose address is no longer the shop's is listed. A product whose SKU changed in the shop is listed, and withdrawn or shown again as the English shop product it is linked to says. Four indexes for the address lookup (one database migration). Exit code 6 says that something needs a person. Helper plugin 1.8.1 also says its version and whether a product has a password (never the password).
- `npm run product-master:import` reads products, translations, categories, brands, tags, attributes, search fields and pictures from the shop. Without `--apply` it only reports what it would do and what needs a decision; with it, it writes them into the IMS and makes a first publication. It only reads the shop, is refused while the product editor is off, and needs helper plugin 1.8.1 on the shop.
- The import makes no first publication of a product whose copy a person has edited and whose text is no longer the shop's, or that has an approved copy in a language the shop no longer shows; both are listed under `notPublished`.

### Product editor, server side (switched off, no screen yet)

- Actions to read, save, review, approve, unlock and publish a product's webshop text, to hide a product from the webshop, to set the discontinued rule, and to remove pictures and change their alt texts and titles. A preview page of a working copy for staff.
- A publication now also holds the alt texts and titles of its pictures and downloads.
- Several products can be published together, for products whose addresses were exchanged.
- The import's list of publications that are behind now covers texts, pictures, taxonomy and languages the shop no longer shows.
- A translation edited in the shop follows the shop; the import keeps only texts typed in the IMS. An approval alone holds nothing, and a save that changes nothing changes nothing.
- A language can be taken off a published page. A publication holds each picture's file, type, byte size and dimensions, so deleting a picture changes nothing that is published.

### Product editor, screens (switched off)

- A product has a second tab, Webshop page: the text in four languages with a formatted-text field, specifications, downloads, pictures, a preview, review, approval and publication.
- Inventory > Tags, and the webshop categories of a product.
- The product list has a Shop column and a visibility filter.

### Product editor: two corrections before the screens (switched off)

- The product import now lists, by SKU and language, an approval a person gave that it sets back to draft because the shop does not show that language.
- The staff preview loads pictures from the shop only under `/wp-content/`.

### Webshop page: publishing only what was shown

- Publishing takes what a plan showed; where a product changed since, nothing is published.
- A copy can be set back to draft, and a translation can be marked as checked against the English text.
- Webshop categories set by somebody else are not written over.
- The visibility filter lists under each label only what the label says.
- A dialog before every publication lists what goes out. Leaving the Webshop page with something unsaved asks also from the search, the top bar menus and the browser's Back.
- Toolbar buttons work on the text that is selected; lists keep the cursor; formatting that saving drops is named. A run of non-breaking spaces no longer freezes the field.

### Product import: what a trial with the shop's data showed (run by hand)

- A variation's choices for attributes its parent does not use for variations are ignored, as the shop ignores them, and counted per product.
- Terms of one attribute with the same English label become one value, linked to all of them.
- A variant gives way to a product that has its slug: its own is written with its SKU behind it.
- A picture the shop has no file for, or one refused for good, no longer holds back a first publication.
- Terms and values that are refused every time end the run with exit code 6 instead of 5.
- A video saved as a player around one link keeps the address of the link.
- Every refusal only a person can put right is in the plan and ends the run with exit code 6: an attribute that is in use and changed its type or use for variations, a category without its parent, a slug another brand, tag or category has.
- Where an attribute of a parent is refused, its variants are no longer tried with it and reported as failures.
- A value that a variant without a new value still has stays on its parent and is named, instead of failing every run.
- Names and texts the IMS does not take are named for a person instead of failing the run.
- A term renamed away from a value it shared with another becomes a value of its own.
- A refused picture redirect holds back a first publication.
- Also in a run of a part of the shop, a variant gives way to every product's slug.

### Webshop page: nothing typed lost, nothing published unseen

- Taking a language off the webshop page shows again what would go out where the product changed in the meantime.

- A category's webshop texts ask before unsaved text is closed away.

- In the product editor Back and Forward ask before unsaved text is left also on a page come back to, and one press of Back leaves it.

### Saving a product while its category is deleted

- The product form, the CSV import and the shop import lock the category before the parent product, so that deleting a category at the same moment waits instead of ending one of the two with a deadlock.
- Deactivating a product, a CSV status change or a shop sync of it at the moment its category is deleted no longer fails with a database deadlock.

### Webshop tab laid out like a shop's product editor (switched off)

- The product's second tab is now **Webshop**, in two columns with boxes that open and close: publishing, languages, pictures, categories, tags and brand at the side; name, address, descriptions and product data (search engines with a preview, specifications, attributes, downloads, discontinued, and what the Product tab holds) in the middle.
- Pictures are moved by dragging or keys and opened for their alt text. Categories are a searchable tick list; tags, brand and attributes can be set here; **Shown in shop lists** can be set, and the product list says where a published product is kept out.
- The language screens of brands, tags, categories and attributes show flags, open in English and say what is missing.
- The description has **Insert table** (rows and columns added and removed, by keyboard too) and **Insert picture** from the product's own pictures. The brand is searched and chosen; variants show their own VAT basis; what a picture dialog's action answers is said in the dialog.
- **Remove row** and **Remove column** ask first where a cell that would go holds something. **Delete picture** names the languages whose description shows the picture. A block put into text goes after the whole line it is in, and a row added under a table's headings goes into its body.
- The product editor takes typing only once it has started. Text typed into the page as it first appeared, or while it was being loaded anew after a link inside the application, was lost.

### Machine translation drafts of products (switched off)

- IMS can draft German, French and Spanish product texts from the approved English copy, hourly, within a daily spending limit. Every draft waits in review; a person approves it. Placeholders protect markup, names, SKUs and measurements, and each draft lists what its checks found.
- New settings (`product_translation_*`), an encrypted API key, the job `product-translate` (off by default) and two migrations (findings on a copy, translation memory, daily spend; the English text at which a translation was set back to draft).

### Component products in the webshop (switched off)

- A product with the lifecycle status **Component** is not shown by the webshop and gets no publication; the cart refuses it as a line of its own (`component`) and still sells a kit that holds it. It is left out of translation drafting.
- The product import cleans names, labels and values the way the product sync does, with the same function.
- A variation set to Component is neither sold nor shown by the webshop also where its Draft or Archived parent's status is the one it shows; otherwise the webshop goes by the status the IMS shows, read by the same rule also from a row not yet re-derived. The editor names the own status where it is what stands in the way, the publication preview refuses a Component as the publish does, the product list's Shop column says **Not shown**, and a new successor that the webshop hides is refused.
- The product import cleans category names with the function the category mirror uses, so that both arrive at the same path.
- Cart checkout notices open the checkout card of the sync exceptions page.
- A gift card sold by the webshop is marked as one on its order line, so the sales reports leave it out of sales as they do for a shop order's.
- A phone notification whose page address ends in a part of the page (`#...`) opens the page; before, it opened nothing.
- The Webshop tab of a Component says **Not shown** for a page it already has and offers no changes to publish.
- A basket with a gift card is refused before payment while the gift card liability account is not set or is the Sales account; a gift card line that carries VAT is flagged for staff at once under its own reason; a second line of a gift card added in the order form is a gift card line.
- A checkout refused because gift cards cannot be sold at the moment answers its own code, `gift_card_unavailable`.
- A checkout sells a kit no further than the figure the IMS shows for it: parts lying in different warehouses, or an archived part, make no kit. Only warehouses synced to the shop count, what other baskets hold and what other lines of the basket need is taken off, and every shortage of a basket is named at once.
- The publish bar names the product holding an address by name and SKU, the product editor orders variants like the other lists, the cart comparison shows a dash for an amount it cannot format, and a goods line added in an order edit takes its product's gift card mark.
- The webshop screens for staff (Webshop tab, product pickers, test quote, cart comparison) show a product name first with its SKU under it, list products by name, and show amounts as money, as the other screens do.

### Product translation review (switched off)

- The checks of a machine draft catch more added web addresses and unseen characters. A part refused before is asked again after the checks or the model change, and its finding says that it was not asked. A settings read that fails is no longer reported as a missing setting.
- A draft also proposes the alt texts and download titles a language lacks. They are written only when approved on the translations screen. One migration (`product_copies.media_texts`).
- New screen **Inventory > Translations** (only while both switches are on): the English beside the draft, what the checks found, approve, edit, send back and draft again. A draft with findings is approved only after they are ticked as looked at, here and in the product editor.
- Translations screen, after review: findings of picture texts go with their proposals and never refuse a person's own text; the editor leads to the screen wherever there are findings or proposed texts; typed picture texts are asked about before they would be lost; save and send to review are one step; at most two drafts by hand at once; the list says when a text last changed.

### Gift cards in the webshop go by the product's Gift card answer

- The webshop knows a gift card by the **Gift card** field of the product, no longer by "virtual and zero-rated". A card sent by post is a card too: it is no goods for customs (threshold values, duty request, flat EU fees) and has no say in the VAT rate of the shipping.
- A virtual product in the Zero tax category that nobody has answered for, and a marked card that is not in the Zero category, are refused before payment; the activity log names the product.
- Which lines are gift cards is decided when the checkout starts. A product ticked or answered differently between the start and the completion does not change the order; the activity log tells staff. A line added in an order edit takes its product's mark. Engine version 8.
- Translations screen, second review: after an unanswered action nothing typed is dropped by a reload; proposed texts are counted and described as an approval would write them, and an approval names those it could not write; a lost copy lock no longer ends the hourly run; long specification values wrap in half a column.
- The comparison with WooCommerce and the store recording now read the VAT number from the order field `VAT Number` too, as the order import does.
