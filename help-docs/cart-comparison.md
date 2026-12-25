# Cart comparison

**Sales → Cart comparison** shows how the prices of the new cart engine compare with real orders of the shop, and how far the engine is from being ready to use. It is for judging the engine while it is being built.

The page is **off by default**. It exists only while the cart engine is switched on (an administrator setting, `cart_engine_enabled`), for people who may see sales orders. While it is off there is no menu link and the address answers "not found".

The page only reads. It starts no comparison, marks no failure as dealt with and resets no count. The orders are compared by the hourly job `cart-comparison` or by an administrator's command, both switched off until `cart_comparison_enabled` is on. No name, address, e-mail address or coupon code is shown.

## Words used on the page

- **New order (live):** an order placed after the comparison started, compared once, with the engine as it was at that time. A result is not worked out again. Only an order that was given up after an error, and so has no result, can be compared again.
- **Replayed order:** an older order, priced again with its own prices and shipping. Replaying it again replaces the earlier result.
- **Same amounts:** lines, discounts, shipping, duty, fees, VAT and total are equal to the penny.
- **Passed:** the amounts differ, and a price, discount rule or coupon has changed since the order. With the order's own prices and discounts the engine gets the same amounts. An order that staff made in the shop's admin passes the same way with its own prices; an order whose channel is missing or unknown is not taken as one.
- **Passed: a sale item with a discount rule.** The new engine charges the lower of the sale price and the rule's price. The live shop still drops the sale price, so it can charge more. Such an order passes when this difference alone explains it.
- **Failed:** the amounts differ and nothing explains it as a change since the order. It also counts as failed when this system could not work out the whole price (for example no shipping price or no duty), when it cannot price the order at all, and when only VAT, discounts or the total differ by a few pence.
- **Not compared:** the order cannot be compared, for the reason shown. It counts neither way.

## Ready or not ready

At the top the page says whether the comparison of new orders is switched on, and when a new order was last compared. If it is off, or the date is old, a **Ready** rests on a comparison that has stopped.

The count looks at the last 30 days (London days, today included). It reads **Ready** only when all of these hold:

- 30 days in a row without a failure. A new order counts on the day it was placed, a replayed order on the day it was replayed. The days are never more than those since the first new order that was compared (skipped orders and trade accounts do not start them), even where an older replayed order failed.
- At least 20 live orders each for the United Kingdom, EU private customers and the United States.
- At least 20 orders each, new or replayed, for EU business customers, Switzerland and Norway. An order compared both ways counts once.
- No order has waited more than two days to be compared, and none waiting is dated in the future.
- No order of the shop that came into this system after the comparison started lacks its creation date.
- The start of the comparison is recorded and can be read.
- No new order of the last 30 days that was given up after an error of the comparison is still unjudged. Such orders are listed under **Given up after an error**.
- Every result can be read. A result with an unknown status or kind, a compared order without a region, or a date ahead of now is listed under **Results that cannot be read**.
- The currency surcharge setting of this system agrees with the currency plugin of the shop in the latest compared new order of each currency.

What is not met is listed under the heading. Orders of trade accounts are shown separately and are not counted. New orders that could not be compared and were given up (at once when they are more than seven days old) are counted on the page. Those given up because a provider or the shop did not answer, a balance could not be read or the shop no longer has the order do not stop the result from reading **Ready**.

An order given up after an error of the comparison does stop it, because a difference could be hidden behind the error. Waiting does not clear it before the order is more than 30 days old. An administrator puts right what failed and compares the order again with `npm run cart:compare -- --live --order` and the order number; the result then takes the place of the give-up. The command asks the shipping and duty providers, and a duty request is billed.

**Ready** is information only. Nothing is switched on by it: the owner decides whether the engine is to be used.

## Limits

- A new order's result stays as it is, even when a later version of the engine would price the order differently. Such results still count. The page says how many new orders of the last 30 days were judged by an older version of the engine.
- A replayed order's failure disappears when a later replay of the same order passes, or when a later replay marks it as a trade account. A later replay that cannot compare the order leaves the earlier result as it is, and such an order is tried again by each later replay of its dates.
- A surcharge difference leaves the list after 30 days even when no later order in that currency was compared.

## What else the page shows

- **Match rate** for new and for replayed orders, never rounded up.
- **Orders that were not compared**, near the top and beside the match rate: their number and share for new and for replayed orders, by reason. eBay orders are named apart, as they are not meant to be compared. They do not stop the result from reading **Ready**: how large a share is acceptable is for the owner to judge.
- **Linked orders without a creation date**, and the order of the last failure, however old it is.
- **Differences by cause**, failures first.
- **Failing orders.** The order number opens the comparison of that order: the amounts of WooCommerce and of this system for each part, and how this system worked them out. From there a link opens the sales order. At most 200 orders are listed; the page says how many there are.
- **Currencies and prices:** orders where this system holds another exchange rate than the order, the surcharge used per currency beside the shop's markup at the time of the comparison (**not recorded** where the result holds no markup), and the products of the orders that differ because of a fixed price in another currency.
- **Shop settings now.** The button **Check the shop settings now** reads the shop's surcharges and free shipping methods and shows where the settings here differ. Nothing is changed. Where the shop does not answer, it reads **could not be read**, which does not mean that there is no difference. A free shipping method that is only in the setting here, or is disabled in the shop, is listed as a difference. A method of the shop's "rest of the world" area is named as not checked. A currency the shop does not have reads **Not in the shop**; one that cannot be judged because there is no exchange rate here reads **Not known: no exchange rate**.
