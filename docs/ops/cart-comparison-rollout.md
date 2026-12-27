# Cart comparison rollout and go/no-go

Puts the cart engine's comparison with the live shop to work, and says how the owner decides on the result. The engine and the
comparison are described in [`docs/cart-engine.md`](../cart-engine.md); the report page in
[`help-docs/cart-comparison.md`](../../help-docs/cart-comparison.md).

Nothing here changes what a customer pays. The comparison reads the shop, prices its orders a second time and stores the differences.

**Marks used below.** **[writes IMS]** changes a setting or stores results in this system. **[billed]** can send a request that
Dutify charges for. **[shop]** changes the shop: the helper plugin is installed, and where the test installation has no API key
for the shop yet, one is made and later revoked. Nothing else in this runbook changes the shop.

## Before you start

| Needed | How to tell |
|---|---|
| The IMS is in full use and the owner has said to start | The owner's word |
| The installation that will run the comparison imports the shop's orders, and holds its products (with shop links, counted in step 2; GBP prices, weights, sizes, HS codes, countries of origin), its VAT rates and current exchange rates | Open a few recent orders and their products |
| The owner agrees to the Dutify budget: 25 calls a day on one installation, for its comparison run and test quotes together; administrators are told above 100 calls a day for webshop baskets, which are not cut off (see the [checkout rollout](cart-checkout-rollout.md)) | The owner's word |
| Calcurates: the account setting that blocks rates after an unusual number of requests is off | Read it in Calcurates |
| The Calcurates website key and the Dutify API key are to hand in the password store | Do **not** generate a new Calcurates key: it replaces the old one and the shop stops quoting shipping |
| The plugin versions on the shop have been read again, and the duty plugin's and the free shipping settings with them | The engine's duty fees follow duty plugin 1.1.9 |

Keys and commands run on the IMS host, as `ims`, from a checkout at the running release, with the installation's environment
(`set -a; . <env file>; set +a`; on production see the
[tools checkout](../../deploy/README.md#tools-checkout-on-the-production-host)). The installation must run a release that has
the pages and the job named below.

## Which installation does what

Two installations take part. **Decide which is which before step 2.**

- **Test installation:** tries the settings, the quotes, the one billed duty call and the first run. Steps 2 to 5.
- **Live installation:** carries the 30 days. Its database holds the count; restoring or reinstalling that database can lose it.
  Steps 6 to 9.

Settings, keys, the start of the comparison, results and the day's call counters are rows of one installation's database. **Each
installation needs its own settings and keys, and counts its own calls.** The 25 Dutify calls a day are per installation: with both
comparing, up to 50 a day are billed. So the test installation is switched off before the live one starts (step 6).

## The test installation

Everything that is only for the test installation is here. It runs steps 2 to 5 first.

**Before step 2**, in this order:

1. **Its writes to the shop are held.** With the live installation's webhook secret it can sign calls that the live shop accepts,
   writing ones included.

   ```bash
   npx tsx --env-file=<env file> scripts/outbound-status.ts --expect-held
   ```

   The line for WooCommerce must read **HELD (no grant)**. The command exits 0 only where Mintsoft and Xero are held too, so
   another exit code can be all right: read the line. The command judges only the file and environment it is given: also confirm
   that no other environment file or service setting of the running installation sets `WC_WRITEBACK_ALLOWED_ORIGIN`. While it is
   unset, every request to the shop other than `GET` and `HEAD` is refused before it is sent, the signed calls that write
   included (exchange rates, partial shipments, TrackShip re-fire, withdrawal outcome). The signed reads of step 1 still pass.
   Do not go on until this holds.
2. **Give it the live installation's webhook secret** (the owner, from the password store). The screen cannot take an existing
   secret, so it goes into the installation's environment file as `WC_WEBHOOK_SECRET`, typed in an editor, never on a command
   line. The file may have that line already (the installer writes one): then **replace its value**, and keep the old value in
   the password store. Never add a second line, as the later one wins. Restart the installation. The environment value is used
   instead of the stored one.
3. **Do not press Regenerate Secret on the test installation** (Integrations, tab **Orders**): that stores the secret in use,
   which is now the live one, in the test database. If it was pressed, press **Revoke previous secret now** there.

**At step 2:** where the test installation has no connection to this shop yet, make it a REST API key of its own with **Read**
permission (WooCommerce → Settings → Advanced → REST API) [shop].

**At step 5:** where it gets no new orders, replay three older ones instead (step 7's command with `--max 3`).

**When it is finished with** (step 6), in this order:

1. Do both steps of [Switching everything off](#switching-everything-off).
2. Put its environment file back: the old value into the `WC_WEBHOOK_SECRET` line, or the line removed where there was none.
   Remove the live secret from any copy made of the file, and restart the installation.
3. Where a REST API key was made for it above, revoke that key in WooCommerce [shop]. A key it had before stays. Leave the
   connection as it is in the IMS: revoking the key changes nothing there.

## 1. Install the helper plugin on the shop [shop]

**Only with the owner's OK.** The version is **1.7.0** (header of `onetwoinventory-helper.php`).

1. In the IMS open **Integrations**, tab **Connection**, and under **onetwoInventory Helper plugin**, "1. Install the plugin",
   press **Download plugin (.zip)**.
2. In WordPress: **Plugins → Add New → Upload Plugin**, choose the zip, **Install Now**, and activate it (over an older version,
   replace it).
3. In WordPress, **Settings → onetwoInventory**, the shared secret must be the webhook secret of the **live installation**
   (see [Which installation does what](#which-installation-does-what)). The shop holds one such secret and checks every signed
   call with it, so **this runbook never changes it**. Do not press **Regenerate Secret** on the live installation either. Where
   the shop holds no secret, or another one than the live installation's, stop: the owner has to put that right first.

The cart engine uses these reads of it, all `GET` under `/wp-json/oti/v1`, signed with the webhook secret:

| Read | Gives |
|---|---|
| `/cart-reference/discount-rules` | the discount rules |
| `/cart-reference/customer-roles` | the roles of named customers |
| `/cart-reference/fixed-price-products` | products with a fixed price in another currency |
| `/cart-reference/catalogue-map` | the shop's product, category and brand ids; from 1.7.0 also each product's shipping class, origin codes and whether it is virtual |
| `/aelia-rates` | the currency plugin's markup per currency |

Orders, coupons, VAT rates and shipping zones are read with the WooCommerce REST API.

## 2. Connection, product links, settings and keys [writes IMS]

### The shop connection

**Integrations**, tab **Connection**. **Keep the connection and key the installation already has** where they are for this shop:
press **Test Connection** and change nothing. Only where there is none, enter **Store URL**, **Consumer Key** and
**Consumer Secret** and press **Save Connection**, then **Test Connection**.

> **Warning: a changed connection unlinks every product.** **Save Connection** with a Store URL, Consumer Key or Consumer Secret
> that differs from the stored one, a new key for the same shop included, removes the shop link of every product. So does
> **Reset cached IDs** on the tab **Products**. Where the stock push is on and not held (the live installation, normally), the
> stock sync links stocked products and kits again by SKU, in windows over several runs: wait for it and count again (below)
> before importing anything. Where the stock push is off or held (the test installation), the links do not come back by
> themselves; run the full import below.

A run also needs the webhook secret (step 1; tab **Orders**). Where one of the four (`wc_url`, `wc_consumer_key`,
`wc_consumer_secret`, `wc_webhook_secret`) is missing, it stops as `unconfigured`. Change nothing about the secret on the live
installation.

### The products are linked to the shop

The comparison finds an order's products by the shop link of each IMS product. Count them (reads only):

```bash
psql "$DATABASE_URL" -c 'SELECT type, count(*) AS products, count("externalProductId") AS linked FROM products WHERE active GROUP BY type ORDER BY type'
```

Where `psql` refuses a parameter of the address (`invalid URI query parameter`), leave out everything from the `?`:
`psql "${DATABASE_URL%%\?*}"`. Where the database insists on encryption, set `PGSSLMODE` (and `PGSSLROOTCERT`) too.

The products the shop sells must be linked (mostly the types `SIMPLE` and `VARIANT`). Where none are, or far fewer than the shop
sells, run the **full product import** [writes IMS], on the live installation only with the owner's OK:

1. **Integrations**, tab **Products**. Tick **Enable product sync** where it is not ticked, and note that it was not: the button
   and the line **Last product reconcile** show only while it is ticked.
2. The import reads **every** product of the shop only where the IMS holds no product at all or there is no **Last product
   reconcile**; otherwise it reads only what changed in the shop since that time. To clear that time: add a made-up SKU on its
   own line to **Never create these SKUs from WooCommerce**, press **Save Settings**, take the line out again, press **Save
   Settings** and reload the page (taking an entry off that list clears the time). This clears the position of the scheduled
   product sync too: where that sync is on, its next run may also read every product.
3. Press **Sync Products Now**. Wait until it has finished and read its errors.
4. Where product sync was off before, untick it and press **Save Settings**. Count again.

What it writes in the IMS: for each shop product with a SKU it links the IMS product of that SKU and overwrites its name,
description, picture, weight, sizes, prices and other product data with the shop's (see
[`help-docs/woocommerce.md`](../../help-docs/woocommerce.md)). Where no product has the SKU it creates one, unless the SKU is on
the never-create list. Shop products without a SKU are skipped, and a variable product without a SKU is skipped with all its
variations, those with a SKU included: they stay unlinked.

### The settings and keys

**The two keys** are entered by the owner and have **no settings screen**. They are piped in on standard input from the password
store, never typed as an argument or pasted into a chat:

```bash
<command that prints the key> | npm run cart:secret:set -- --key calcurates_website_key --by <name> --reason "<text>"
<command that prints the key> | npm run cart:secret:set -- --key dutify_api_key --by <name> --reason "<text>"
```

| Key | If it is missing |
|---|---|
| `calcurates_website_key` | A LIVE run stops as `unconfigured` before the first order; the test page says Calcurates is not set up |
| `dutify_api_key` | Every run stops as `unconfigured`; the test page says Dutify is not set up |

**The plain settings** have no screen either, the two switches included. Each is set with:

```bash
npm run settings:set -- --key <key> --value '<value>' --by <name> --reason "<text>"                        # shows the change, writes nothing
npm run settings:set -- --key <key> --value '<value>' --by <name> --reason "<text>" --confirm-admin --yes  # [writes IMS]
npm run settings:get -- --key <key>                                                                       # reads it back
```

The switches. Both are off until a step below turns them on:

| Key | Form | While it is not `true` |
|---|---|---|
| `cart_engine_enabled` | `true` or `false` | The two cart pages do not exist, and nothing runs |
| `cart_comparison_enabled` | `true` or `false`; `true` only while the engine is on | The job answers `switch_off` and `cart:compare` refuses; the pages still work |

Required before a run (a run refuses, naming the key, even where the value would be the default):

| Key | Form and example | If it is not stored |
|---|---|---|
| `cart_eu_fee_settings` | A JSON object, for example `{"uhfOverThreshold":"dutify"}`. `{}` is allowed and means the built-in values. Read the shop's values on the day; the keys are listed in [`docs/cart-engine.md`](../cart-engine.md#duty-and-fees) | The run stops as `unconfigured` |
| `cart_duty_ddp_countries` | Country codes separated by commas, for example `CH,US`: the destinations outside the EU and Norway thresholds quoted delivered duty paid. May be stored empty | The run stops as `unconfigured` |
| `cart_duty_transport_mode` | `postal`, `courier` or `freight`, for example `courier` | The run stops as `unconfigured` |
| `cart_duty_preferential_rates` | `true` or `false`, for example `false` | The run stops as `unconfigured` |
| `cart_duty_include_handling` | `true` or `false`, for example `true` | The run stops as `unconfigured` |

Needed for a true comparison:

| Key | Form and example | If it is empty |
|---|---|---|
| `cart_currency_surcharges` | A JSON object of percentages as text: `{"EUR":"2","USD":"2","NOK":"2"}` while the currency plugin holds 2%. Read the plugin's markups on the day | No surcharge. Test quotes in another currency are too low, and the report says the surcharge differs and does not read Ready. The comparison itself takes each order's own rate and markup |
| `cart_free_shipping_methods` | A JSON array; the form and the zones as last read are in [`docs/cart-engine.md`](../cart-engine.md#free-shipping). Read the shop again, with the labels in the four languages and the courier service of a free order | No free shipping is offered, and every order that had it fails as a shipping difference |
| `cart_comparison_trade_roles` | Role slugs of the shop separated by commas. Read the names from the shop on the day | No order is marked as a trade account, so trade orders are counted |

Optional. Leave them unless there is a reason:

| Key | Default |
|---|---|
| `cart_comparison_max_orders_per_run` | 25 (1 to 200) |
| `cart_shipping_timeout_ms` | 10000 (milliseconds) |
| `cart_shipping_daily_call_budget` | 50 Calcurates calls a UTC day; 0 stops them |
| `cart_duty_timeout_ms` | 8000 (milliseconds) |
| `cart_duty_daily_call_budget` | 25 Dutify calls a UTC day; 0 stops them |
| `cart_duty_live_alert_calls` | 100 (webshop baskets only) |
| `calcurates_base_url` | `https://api.calcurates.com`. No screen or command sets it; leave it unset |

`cart_comparison_started_at` is not entered by hand: the first LIVE run writes it.

## 3. Switch the engine on and try one quote [writes IMS]

1. `cart_engine_enabled` to `true` (with `settings:set`, as above). The pages **Sales → Cart test quote** and
   **Sales → Cart comparison** appear.
2. On **Cart comparison**, under **Shop settings now**, press **Check the shop settings now**. No currency should read
   **Differs** and no free shipping difference should be listed; correct the settings until that is so. **Not in the shop** is a
   currency set here that the shop does not have: remove it unless it is meant. **Not known: no exchange rate** is not put right
   by a setting: the IMS needs a current exchange rate for that currency. A method named as not checked belongs to the shop's
   rest-of-world zone.
3. On **Cart test quote** press **New test quote**, add a product, give a UK address with a postcode, leave **Shipping prices
   from** on **Typed here (test values)**, type a price in **Shipping price 1** (already chosen in a new form; without a price
   there is no shipping option and the quote is incomplete) and press **Calculate**. This reads the shop and calls no other
   service.
4. Press **New test quote**, choose **Calcurates, with duty from Dutify** and press **Calculate**. A UK quote asks Calcurates
   only. Press **New test quote** again, choose one of the options under **Chosen shipping option**, press **Calculate** and
   compare with the shop's checkout.

Each live test quote uses Calcurates calls of the day's 50, which the comparison run draws on too.

## 4. One billed duty call [billed]

**Only with the owner's OK.** Make one test quote to a destination that `cart_duty_ddp_countries`
names, for example the United States, with **Calcurates, with duty from Dutify**. The first **Calculate** lists the shipping
options and asks no duty. Press **New test quote** again, choose an option and press **Calculate**: that sends **one** request to
Dutify. Check the duty line against the shop's checkout for the same basket. The same consignment again within a day is answered
from the stored copy.

## 5. The first run [writes IMS] [billed]

1. `cart_comparison_enabled` to `true`. It is refused unless the engine is on.
2. Run a first LIVE run with a small cap:

   ```bash
   npm run cart:compare -- --live --max 3
   ```

   It records the start of the comparison. Only orders created from that moment on are compared as new orders, so **this run
   normally compares nothing**. The script prints the Dutify calls left today first.
3. When a few new orders have been imported, run the same command again. Do this the same day or the next: a new order that
   waits more than two days blocks the count. One that is older than seven days **and cannot be judged at that try** (a provider,
   the shop or a balance did not answer, or an error) is given up at once. A give-up after an error
   blocks the count until the order is judged: see [Go or no-go](#go-or-no-go).
4. **Read all three results by hand** on **Cart comparison** (the order number of a failing order opens its parts) and beside
   the order in WooCommerce. A run that ends with `stopped` or with errors: see the table below. Do not go on until the three
   are understood.

**`--max` is not a limit on paid calls.** It counts the orders judged or skipped. An order left for a later run does not count:
a LIVE run tries up to four times the cap, a replay reads up to 1000 orders, and while a provider does not answer each order can
cost up to three failed paid calls. Only the daily budget limits the cost (25 Dutify calls, then the run stops as
`budget_spent`; 50 Calcurates calls).

## 6. Move to the live installation [writes IMS] [billed]

1. **Finish with the test installation** (see [The test installation](#the-test-installation)). Calls it already made today
   were billed; with the live installation's own 25, up to 50 can be billed on that day.
2. On the live installation: all of step 2 (connection, product links, settings and keys).
3. Switch the engine on and check the shop settings (step 3, points 1 and 2).
4. Do step 5 there, in full.

## 7. Replay 50 older orders [writes IMS] [billed]

On the live installation: replayed orders count in its go/no-go.

```bash
npm run cart:compare -- --replay --from <YYYY-MM-DD> --to <YYYY-MM-DD> --max 50
```

The dates are those of the shop's order creation (UTC), both days included; `--regions` takes `GB`, `EU_PRIVATE`,
`EU_BUSINESS`, `US`, `CH`, `NO`, `OTHER`. A replay uses the order's own prices, shipping, exchange rate and markup (the
currency plugin's older form before 2026-12-23 13:56 UTC is taken into account) and asks no Calcurates; duty is asked where it
is due. Where the daily Dutify budget is spent, run the same command the next day: orders never replayed come first.

Do this early: **a failure of a replay counts on the day it was replayed** and sets the clean days back to 0. A later replay of
the same order that passes removes it.

Optional: a recording of chosen past orders makes replay cases for the test suite (`npm run record:woo-store`, read-only key,
files outside the checkout; no shop data is changed, though the helper plugin notes each signed read's one-time number in the shop's options table for a short time, and clears old ones; see [`docs/woocommerce.md`](../woocommerce.md)).

## 8. The report page, on screen

On the live installation. **Open step: not yet done.** The report page has not been looked at in a running application with a
login. Open **Sales → Cart comparison** at desktop width and at phone width, open one failing order, and note what cannot be
read or used.

## 9. The hourly job [writes IMS] [billed]

On the live installation only.

**Settings → System**, tab **Scheduler**, group **Cart engine**: switch **Cart comparison** on and press **Save & Apply**. Where
the button reads **Save**, the server's crontab is kept by hand and has to get the job (`17 * * * *`) too.

The job compares new orders, up to the cap, once an hour. Watch the first days: the line **Waiting more than two days to be
compared** on the report page, the runs that failed, and the Dutify calls. Where orders wait because a daily budget is spent,
raise that budget (the Dutify one only with the owner's OK).

## What a difference means and who acts

Failures:

| Cause on the page | Look at | Who |
|---|---|---|
| Only VAT, discounts or the total differ, by no more than 0.02 | How the order's VAT was rounded | Developer |
| The shipping price differs, or none could be worked out | The products' weights, sizes, shipping class and origin; the helper version; the Calcurates rules; the free shipping setting | Whoever looks after shipping; developer if the wrong option was matched |
| Duty or customs fees differ, or could not be worked out | HS codes and origins; the fee and duty settings; the Dutify key | Whoever looks after customs data; developer |
| The VAT treatment differs, or a VAT rate is missing | The IMS VAT rates, the customer's VAT number or EORI, the address | Accounts; developer |
| The cart engine cannot price this order | The rule, coupon or basket named in the order's detail | Owner: change the rule in the shop, or ask for it to be built |
| The amounts differ and no reason is known | The order's detail | Developer |

**An order is not judged where the only thing missing is that the shop catalogue does not say whether a product is virtual**
and the goods prices and discounts agree with the order's. Where they differ, or the engine cannot price the order for another
reason too, it is judged and fails as any other order. An order that is not judged is no failure and no pass:
it waits and is tried again like an order a provider did not answer for, and after 7 days it is listed as given up ("the shop did
not say whether a product is virtual"). Check that the helper plugin is **1.7.0** or newer (step 1) and that its catalogue can be
read, and that the product is linked. Do this early: an order already older than 7 days is given up at its first try.

A price, rule or coupon changed since the order, a fixed price in another currency and an order placed by staff in the shop's admin count as passed. An order whose channel is missing or unknown is not taken as a staff order.
So does an order with a product on sale that also had a discount rule: the live shop drops the sale price there, the new engine
keeps the lower price (the owner's decision). The shop itself is not changed by this.
For orders that differ because of a fixed price the page lists **all** their products, not only the ones with a fixed price:
look in the shop which of them has one. The owner can decide to remove it.

A run that stops:

| `stopped` | What to do |
|---|---|
| `unconfigured` | Enter the setting or key it names. Where it names `cart_comparison_started_at`, the stored start cannot be read or lies ahead: no command sets it, so ask a developer |
| `budget_spent` | Wait for the next UTC day, or raise the budget |
| `provider_refused` | Check the key and the account of Calcurates or Dutify |
| `provider_unavailable`, `shop_unreadable`, `errors` | Check the provider, the shop connection, the helper plugin and the sync log; run again |
| `lock_lost` | The database connection dropped; run again |

## Go or no-go

**The evidence** is the report page. **The owner decides.** **Ready** is information only and switches nothing on.

The count reads **Ready** when, over the last 30 days: there have been 30 days in a row without a failure; at least 20 new
orders each for the United Kingdom, EU private customers and the United States, and at least 20 (new or replayed) each for EU
business, Switzerland and Norway, were compared; no order waits more than two days or is dated ahead; no linked order lacks its
creation date; the start and every result can be read; and the surcharge setting agrees with the currency plugin.

- **Where the clean days start:** never before the first new order that was compared. Skipped orders and trade accounts do not
  start them, and neither do replays or days without any order before it.
- **What resets the clean days:** a failure of a new order (on the day it was placed) or of a replay (on the day it was
  replayed).
- **What blocks:** anything in the list above. The page names it under the heading.
- **Given up after an error:** a new order that was given up after an error of the comparison blocks, and is listed on the
  page under **Given up after an error**. Put right what failed, then run `npm run cart:compare -- --live --order <id or order
  number>` (repeatable; it uses providers, so it can be billed).
- **What does not block:** orders that were not compared (skipped), orders given up for another reason (a provider, a balance or
  the shop did not answer), and trade accounts (shown apart).
- **eBay** orders are not meant to be compared and are named apart.
- **Open decision:** whether a high share of skipped orders should block. The owner decides; look at the share and the reasons
  before saying go.

**Exchange rates, before a switchover.** A new order is compared at the exchange rate the order holds, so a **Ready** says
nothing about the rates of the IMS, and after a switchover prices follow the IMS's rate. Before anyone relies on the comparison
to switch, every "exchange rate differs" flag of the window has to be explained. The report page shows them in two places: the
section **Currencies and prices** gives the number of orders of the window compared with another rate, and the detail of such an
order says, in bold, which rate the order has and which the IMS holds. The page does not list the orders, and most of them are
not failing ones; this query does (it only reads):

```bash
psql "${DATABASE_URL%%\?*}" -c 'SELECT "salesOrderId", currency, "recordedFxRate", "imsFxRate" FROM cart_comparison_results WHERE "fxRateDiffers" AND "orderCreatedAt" >= now() - interval '"'"'30 days'"'"' ORDER BY "orderCreatedAt";'
```

**Stop point.** The engine may go on being built on its long-lived branch whatever the count says (owner, 2026-12-24). The count
holds back **switching on**: the engine pricing a checkout or a public shop. A **no-go** leaves the comparison running as a check
on WooCommerce, with nothing further switched on.

## Known limits

- A recording of the shop holds no free shipping, fee, duty or threshold settings.
- The shop's shipping method of an order is matched by its label while the order stores no courier key.
- Spanish and Portuguese orders without a usable region or postcode cannot be given a VAT rate, and fail.
- A zero-rated product sold to an EU country, or to Norway under VOEC, has no VAT rate in the IMS, so the order fails.
- A replayed order that a later replay cannot compare keeps its earlier result and its place at the front of the replay queue.

## Switching everything off

1. **Settings → System**, tab **Scheduler**: switch **Cart comparison** off and press **Save & Apply**.
2. `cart_comparison_enabled` to `false`, then `cart_engine_enabled` to `false` (in that order: the engine cannot be turned off
   while the comparison is on).

Stored results may stay; there is no data to undo. The helper plugin may stay installed: its cart reads change no shop data (the helper plugin notes each signed read's one-time number in the shop's options table for a short time, and clears old ones).

**A run already in progress is not stopped** by the switches: they are read when a run starts, so it goes on to its end or its
cap. To stop further provider calls at once, set `cart_duty_daily_call_budget` and `cart_shipping_daily_call_budget` to `0`; the
run stops as `budget_spent` at its next call that would be counted. A run that needs no further call (a replay of orders that owe
no duty, or answers already stored) goes on to its cap: it costs nothing, but reads the shop and stores results. Put the values
back before the next start.

**The start of the comparison stays** (`cart_comparison_started_at`). Orders placed while it was off are waiting when it is
switched on again: they are priced at the later day's prices, those for a duty country are billed, those older than two days
block the count until compared, and those older than seven days that cannot be judged are given up (those given up after an
error block the count too).
