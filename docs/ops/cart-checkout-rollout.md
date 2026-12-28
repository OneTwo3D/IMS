# Cart checkout: switching it on and off

**Never switch the test payment provider (`dummy`) on where the accounting sync posts to the real ledger. It takes no money, and IMS would still book a sales invoice and a payment.**

**Commands** run on the IMS host, as `ims`, from a checkout at the running release, with the installation's environment (`set -a; . <env file>; set +a`).

Before anything else, look which organisation is connected:

```bash
psql "${DATABASE_URL%%\?*}" -c 'SELECT connector, "tenantName", "tenantIsDemo" FROM accounting_tokens'
```

The `xero` row must read `t` under `tenantIsDemo`, and the name must be a demo organisation you know. Anything else (`f`, empty, another name): **stop**. No row means that no ledger is connected: connect a demo organisation first.

This runbook tries the webshop checkout on a test installation, lists what has to be true before real shoppers may use it, and switches it off again. The technical description is in [`docs/cart-engine.md`](../cart-engine.md), the webshop's calls in [`docs/shop-api.md`](../shop-api.md), the staff's page in [`help-docs/cart-engine.md`](../../help-docs/cart-engine.md).

**Not built.** Each of these is a task of the webshop or of the cut-over:

- real payment providers (the only one is the test provider)
- redeeming real gift card or store credit balances
- customer accounts
- confirmation e-mails for cart orders
- reporting orders to EAS
- the EORI number on shipping labels
- counting the uses of a coupon that has a usage limit: the shop is not told that the webshop used one, so such a coupon is accepted again and again while the shop's own count is below the limit, until the bridge to the shop records the uses
- what an order gets from its shop link, which a webshop order does not have: the TrackShip tracking e-mail and the mobile push notification are not sent, the fulfilment analytics count the order under the channel "manual", and the Xero payment reconciliation reports it as suspect while its capture is pending

**Marks.** **[writes IMS]** changes this system. **[books]** writes into the demo ledger. **[billed]** can send a request that Dutify charges for. **[outside]** asks a public service.

## 1. Before you start

**Note how these are set before you change them:** `XERO_WRITE_ALLOWED_TENANT`, **Enable Xero Sync**, **Sales Invoices** and the job **Accounting Sync Queue**. [Section 5](#put-the-test-installation-back) puts them back.

**Look at the accounting queue before you grant the demo organisation or switch on the sync and the job.** Work already queued, or held back earlier for want of a grant, is then sent too: into the demo ledger, mixed with the walk-through. This only reads:

```bash
psql "${DATABASE_URL%%\?*}" -c "SELECT connector, type, status, count(*) FROM accounting_sync_logs WHERE status IN ('PENDING','PROCESSING') GROUP BY 1,2,3 ORDER BY 1,2"
```

`(0 rows)` means that nothing is waiting. Otherwise look at the entries first (Xero screen, tab **Sync**, **Sync Log**).

**Then set up what this table lists:**

| Needed | How to tell |
|---|---|
| A **test** installation, never production. Its environment has `IMS_INSTANCE_ROLE` set to `stage`, `development` or `e2e` | `echo "$IMS_INSTANCE_ROLE"`; also read the running service's environment file |
| It can use only a demo ledger: `XERO_REQUIRE_DEMO_ORG=true` in its environment | the query at the top shows `t` |
| It may write to that demo ledger and to nothing else: `XERO_WRITE_ALLOWED_TENANT` holds the demo organisation's id; `WC_WRITEBACK_ALLOWED_ORIGIN` and `MINTSOFT_WRITE_ALLOWED` are unset | `npm run outbound:status`: WooCommerce and Mintsoft read **HELD (no grant)**, Xero reads **GRANTED to tenant** and the demo id. **Mintsoft must be held: a test order must never reach the warehouse** |
| Xero is not held back on IMS's own side | the same command: no line under **Producer-side hold** says **HELD PHASE** for Xero. While one does, no invoice is sent |
| The shop connection, the product links, the cart settings and the Calcurates and Dutify keys | Steps 2 and 3 of the [comparison rollout](cart-comparison-rollout.md) **[writes IMS]** (step 3 there already switches the engine on), including what it says about [the test installation](cart-comparison-rollout.md#the-test-installation) |
| Current exchange rates for EUR and NOK, and IMS VAT rates for GB, DE and NO | a quote of step 3 is complete |
| The EU VAT set-up of [section 4.2](#42-accounts-and-tax-types-for-sales-to-the-eu-and-norway) | that section |
| A test product: in stock in a warehouse the webshop sells from, price below 100 GBP, with weight, sizes, HS code and country of origin, linked to the shop | the product page |
| In Xero's screen (**Integrations**, Xero): tab **Sync**: **Enable Xero Sync** and **Sales Invoices** on; tab **Accounts**: all accounts set; tab **Tax**: the Xero tax rates read today | the screen |
| **Settings → System**, tab **Scheduler**: **Accounting Sync Queue** on | the screen |

**Use only made-up names, addresses and e-mail addresses.** Quotes send the address to Calcurates and, where duty is due, the goods to Dutify.

## 2. Switch on [writes IMS]

1. A payment account for the test provider. Xero screen, tab **Accounts**, card **Payment Account Mapping**, **Add Row**: method `dummy`, currency **Any (*)**, a bank account of the demo ledger. **Save Settings**. Without it the order is made, but the payment is not booked and the activity log says that no bank account is mapped.
2. A shop credential. The token is shown once; this keeps it in the shell without showing it:

   ```bash
   TOKEN=$(npm run --silent shop-api:credential -- create --name "walk-through-$(date +%F-%H%M)" --by <name> --reason "checkout walk-through")
   npm run --silent shop-api:credential -- list
   ```

   You should see a line for `walk-through-<date>-<time>`, ending `active`. The date is in the name because a revoked credential keeps its name, and a name cannot be used twice.
3. The test provider's signing secret (random; nobody needs to know it):

   ```bash
   openssl rand -hex 32 | npm run cart:secret:set -- --key cart_dummy_payment_secret --by <name> --reason "checkout walk-through"
   ```

   You should see `cart_dummy_payment_secret is stored, encrypted. Audit entry written.`
4. The provider, then the engine:

   ```bash
   npm run settings:set -- --key cart_payment_provider --value dummy --by <name> --reason "walk-through" --confirm-admin --yes
   npm run settings:set -- --key cart_engine_enabled --value true --by <name> --reason "walk-through" --confirm-admin --yes
   ```

   The engine is on by then, from step 3 of the comparison rollout, so the second command prints `cart_engine_enabled is already true; nothing written, no audit entry added.` A command that changes a value prints `Set ... Audit entry written; read back OK.` (without `--confirm-admin --yes` the command only shows what it would do).
5. **Settings → System**, tab **Scheduler**, group **Cart engine**: switch on **Checkout recovery** (`cart-checkout-recovery`) and **Basket expiry** (`cart-expiry`), press **Save & Apply**. Where the button reads **Save**, the server's crontab is kept by hand and has to get both jobs too.

## 3. One basket of each treatment [writes IMS] [books] [billed]

### The calls

Set the address you open IMS at, and define one helper:

```bash
B=https://<the test installation>/api/shop/v1
GUEST=
api() { curl -sS -H @<(printf 'Authorization: Bearer %s\n' "$TOKEN") -H 'X-Api-Version: 1' -H 'Content-Type: application/json' ${GUEST:+-H "X-Cart-Token: $GUEST"} "$@"; echo; }
api "$B/meta"
```

You should see `"apiVersion":1` and the currencies.

Then, for each row of the table below (`<id>` of the product is the last part of its page's address):

```bash
GUEST=; api -X POST "$B/carts" -d '{"currency":"GBP"}'
# copy cart.id and guestToken from the answer
CART=<cart.id>; GUEST=<guestToken>
api -X PUT "$B/carts/$CART/lines" -d '{"version":1,"lines":[{"productId":"<id>","quantity":1}]}'
api -X PATCH "$B/carts/$CART" -d '{"version":2,"contact":{"name":"Test Buyer","email":"buyer@example.com"},"shipTo":<address>}'
api -X POST "$B/carts/$CART/quote" -d '{}'
# the quote is "incomplete" with "shipping_not_chosen": pick an id from shippingOptions
api -X PATCH "$B/carts/$CART" -d '{"version":3,"shippingOptionId":"<id of the option>"}'
api -X POST "$B/carts/$CART/quote" -d '{}'
# "status":"complete": check scheme and deliveryTerms against the table, and note amountDue
api -X POST "$B/carts/$CART/checkout" -d '{"expectedTotal":"<amountDue>","expectedCurrency":"GBP"}'
CO=<checkout.id>
api -X POST "$B/checkouts/$CO/pay" -d '{}'
api -X POST "$B/checkouts/$CO/complete" -d '{}'
```

You should see, in turn: `"status":"STARTED"`; `"status":"PAID"`; an `orderNumber`. Each change raises the basket's version by one; where an answer says `conflict`, send its `currentVersion`. Do not restart IMS between paying and completing: the test provider forgets its payments, and that checkout stays unfinished.

### The baskets

| Treatment | Basket | `<address>` | Quote reads `scheme`, `deliveryTerms` |
|---|---|---|---|
| UK | quantity 1 | `{"country":"GB","postcode":"CB1 1AA","city":"Cambridge","line1":"1 Test Street"}` | `domestic`, `null` |
| EU private, up to 150 EUR | goods clearly below 150 EUR | `{"country":"DE","postcode":"10115","city":"Berlin","line1":"Teststrasse 1"}` | `eu_ioss`, `DDP` |
| EU private, above | raise the quantity until the goods are clearly above 150 EUR | the same | `eu_ddp`, `DDP` |
| EU business | quantity 1; add `"customerType":"business","vatNumber":"<number>"` to the `PATCH` that sends the contact. This asks VIES about a real number [outside]: do [4.7](#47-the-first-real-calls-to-the-business-number-services-outside) first | the DE address above | `eu_business`, `DDU` |
| Norway | each single item below NOK 3,000 | `{"country":"NO","postcode":"0150","city":"Oslo","line1":"Testgata 1"}` | `voec`, `DDP` |
| Export, duty paid | a country named in `cart_duty_ddp_countries`, for example the US | `{"country":"US","state":"NY","postcode":"10001","city":"New York","line1":"1 Test Street"}` | `export`, `DDP` |
| Export, duty unpaid | a country not named there, not in the EU, not Norway | `{"country":"CA","state":"ON","postcode":"M5V 2T6","city":"Toronto","line1":"1 Test Street"}` (if `CA` is not named) | `export`, `DDU` |

### What to check for each

1. **The order** (**Sales Orders**, the `orderNumber`): the total equals `amountDue`; it is paid by **Test payment**; no name or address other than the made-up ones.
2. **The invoice** (the demo organisation in Xero, within a few minutes): one invoice whose reference is the order number, total equal to `amountDue`, and its payment in the bank account of step 2.1.
   - UK: VAT as on any UK sale.
   - `eu_ioss` and `voec`: goods and shipping on the zero-rated scheme tax type, the VAT as one line on the account **EU IOSS/VOEC VAT collected**.
   - `eu_ddp`: the VAT as one line on **EU DDP charges collected**.
   - Fees (where the quote lists any): on **EU landed-cost fees**, without VAT.
   - EU business and both exports: no VAT.
3. **Sync** (**Integrations**): no failed entry for the order.

A refusal or an incomplete quote names what is missing ([`docs/shop-api.md`](../shop-api.md)); `cross_border_not_supported` also writes an activity-log entry that names it.

### Recovery: a shopper who does not come back

Do one UK basket and stop after `pay` (do not send `complete`). Within 7 minutes the job **Checkout recovery** makes the order: `api "$B/checkouts/$CO"` then reads `"status":"COMPLETED"` and the order number.

### A completion that fails

1. Xero screen, tab **Accounts**: note the account under **Shipping Income**, set it to **— Not set —**, **Save Settings**.
2. Do one UK basket up to `pay`, with a shipping option that costs money. Do not send `complete`. The payment has gone through; the order cannot be made.
3. Wait 7 minutes and open `/sync/exceptions`. Under **Webshop checkouts to check** you should see the checkout with this text, the buttons **Try again** and **Payment dealt with**, and no order: *"The order could not be made: the shipping account is not set (under Integrations, Xero, Accounts), so its invoice would leave the shipping out. Set it, then try again."* The active administrators have one notification of it.
4. Put the account back under **Shipping Income**, **Save Settings**.
5. Press **Try again** (it needs the permission to process sales and a recent sign-in). You should see the order made, the row gone, and the invoice in the demo ledger.

## 4. Before the webshop may take real traffic

Every point has to hold. None of them is checked by switching on.

### 4.1 Invoices to the ledger are on

**Sales Invoices** (with **Enable Xero Sync**) must be on before the first sale, because an order completed while it is off gets no invoice row, and no button builds one later. **Check:** the Xero screen; after a first sale, the order list, filtered to **Not invoiced** (the **Invoicing** filter), holds no webshop order. Such orders have to be invoiced in Xero by hand.

### 4.2 Accounts and tax types for sales to the EU and Norway

A checkout is refused, or an invoice or refund later fails, without them.

| What | Set by |
|---|---|
| On the IMS VAT rate of each EU country, Monaco and Norway: the scheme posting type and the category (IOSS or VOEC) | `npm run eu-vat:seed` (shows its plan), then `npm run eu-vat:seed -- --apply --confirm <digest>` **[writes IMS]**. It sets only these two, and only on rates a WooCommerce tax mapping already names |
| **EU IOSS/VOEC VAT collected**, **EU DDP charges collected**, **EU landed-cost fees**, **Rounding Difference**, **Shipping Income**, **Discounts Given** | the Xero screen, tab **Accounts** |
| The reverse-charge sales tax type | the Xero screen, tab **Accounts**, card **Reverse-charge tax types** |
| The shop's IOSS number (without it orders are made, but carry no number) | **Integrations**, the Mintsoft screen, **IOSS number on order push**, field **Shop IOSS number** |
| Sending that number to the warehouse, on **before the first sale to the EU**. While it is off the warehouse is not sent the number, and the buyer may be charged the VAT again at the border. Orders already in Mintsoft are not changed by switching it on later | the same screen and section, checkbox **Send the IOSS number to Mintsoft** (off unless switched on; a change is saved at once). On the test installation it has no effect, because writes to Mintsoft are held |
| The fee and duty settings `cart_eu_fee_settings` and the four `cart_duty_*` (without them nothing is quoted) | `npm run settings:set`, as in the comparison rollout |
| An **active 0% sales VAT rate** with the tax type `ZERORATEDOUTPUT` (without it a credit note of an EU business order is refused) | **Settings → Accounting**, tab **Tax** |

**Check:** `npm run eu-vat:preflight` (only reads) reports no error. It compares with the accounts written in `lib/tax/eu-vat-seed.json`, so a demo ledger with other account codes reports differences there.

**Check of the IOSS number**, on the live installation: the first IOSS order (`eu_ioss`) shows the shop's IOSS number on the order in Mintsoft.

**Two VAT rates on one Xero tax type.** Two rates of different percentages that share one accounting tax type make a refund fail. The preflight finds this only for the tax types its declared rates carry, not for rates typed in by hand on other types. This query finds all of them (it only reads; inactive rates count too):

```bash
psql "${DATABASE_URL%%\?*}" <<'SQL'
SELECT btrim(accounting_tax_type) AS tax_type,
       string_agg(name || ' = ' || rate || CASE WHEN active THEN '' ELSE ' (inactive)' END, ', ' ORDER BY rate, name) AS rates
FROM tax_rates
WHERE "usedFor" <> 'PURCHASE' AND btrim(coalesce(accounting_tax_type, '')) <> ''
GROUP BY 1 HAVING count(DISTINCT rate) > 1
ORDER BY 1;
SQL
```

It must return no row. Give the rates of a returned type tax types of their own under **Settings → Accounting**, tab **Tax**.

**Import settings while invoices wait.** The treated invoice of a webshop order (a scheme, business or fee-carrying sale) is held where the settings it was prepared under have changed, and these include the importer's: changing the import mode while such invoices are waiting refuses every one of them when it is sent, and each then needs **Build again**. **Check** before changing them: the Sync Log shows no waiting sales invoice of a webshop order.

**No webshop order with hand-made links only.** An imported order that lost its imported link and was linked again by hand would be invoiced as a webshop order. This query (it only reads) must return no row:

```bash
psql "${DATABASE_URL%%\?*}" <<'SQL'
SELECT o.id, o."orderNumber"
FROM sales_orders o
WHERE o.eu_vat_regime_stamped_at IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM cart_checkouts c WHERE c.sales_order_id = o.id)
  AND EXISTS (SELECT 1 FROM shopping_order_links l WHERE l."orderId" = o.id)
  AND NOT EXISTS (SELECT 1 FROM shopping_order_links l WHERE l."orderId" = o.id AND NOT l."handLinked");
SQL
```

### 4.3 A VAT rate for every country sold to

A rate is needed for the UK, each EU country, Monaco and Norway: a basket for one of the UK, the EU or Norway without a rate cannot be quoted. Exports are charged no VAT and need no rate. **Monaco needs a rate of its own**: without one it is quoted on the French rate, and then refused at checkout. **Check:** quote one basket for each country the shop will offer.

### 4.4 The payment account of the real provider

Without a row in **Payment Account Mapping** for the provider's method and the currency, payments are not booked in the ledger. **Check:** one row for each, and after a first sale the invoice shows its payment.

### 4.5 The web server in front of IMS

- **Body size.** IMS's own limit is 128 KB, but the framework behind it takes in up to 10 MB before that check, also while the switch is off. Limit the request body of `/api/shop/` in the web server. **Check:** `head -c 300000 /dev/zero | curl -s -o /dev/null -w '%{http_code}\n' --data-binary @- https://<IMS>/api/shop/v1/carts` prints `413`.
- **Guessing.** Wrong credentials are not rate limited (the limit of 1200 requests a minute counts per valid credential). Limit `/api/shop/` by address, or let only the webshop's server reach it. **Check:** many quick calls without a token end in `429` from the web server, or a call from another machine does not connect.
- **The payment notification** (`/api/shop/v1/payments/dummy/notify`, and later a real provider's) takes no credential. IMS limits it by address only where a trusted proxy is configured (`TRUSTED_PROXY_IPS` or `TRUSTED_PROXY_CIDRS`); otherwise the web server has to.
- **Builds** on the server need `IMS_BUILD_MAX_OLD_SPACE_MB=8192` in front of the deploy command. **Check:** the build finishes.

### 4.6 The webshop's own server

- **Per visitor.** IMS sees one caller, the shop. The shop's front end needs a limit per visitor, and a cap on how many business number checks run at once, because every check is a call to an EU service.
- **Its own time limit** must be longer than 8 seconds more than a normal quote: two such checks can take that long when both services are down.
- **No AI agent and no browser ever gets the service credential**, because with it any customer's basket can be read. **Check:** the token appears in no page, script or app the shop sends out.
- **It says what cannot be sold:** goods that pass the EU or Norway limit only together with a download (not a gift card) are refused before payment (`cross_border_not_supported`). **Check:** the shop shows the shopper a sentence for this refusal.

### 4.7 The first real calls to the business number services [outside]

The IMS code for VIES (VAT numbers) and EOS (EORI numbers) has not been run against the real services. Make one call to each by hand, with the owner's agreement, using the shop's own public EU numbers (or ones whose holder agrees). Great Britain numbers are not asked: the IMS refuses them for EU destinations before any call.

```bash
curl -sS -i -X POST https://ec.europa.eu/taxation_customs/vies/rest-api/check-vat-number \
  -H 'Accept: application/json' -H 'Content-Type: application/json' \
  -d '{"countryCode":"<two letters>","vatNumber":"<digits without the letters>"}'

curl -sS -i -X POST https://ec.europa.eu/taxation_customs/dds2/eos/validation/services/validation \
  -H 'Content-Type: text/xml; charset=utf-8' -H 'SOAPAction: ""' \
  -d '<?xml version="1.0" encoding="UTF-8"?><soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:ev="http://eori.ws.eos.dds.s/"><soapenv:Header/><soapenv:Body><ev:validateEORI><ev:eori><EORI number></ev:eori></ev:validateEORI></soapenv:Body></soapenv:Envelope>'
```

A good answer:

- **VIES:** HTTP 200, `"valid": true`, `"userError": "VALID"`, and `"countryCode"` the one you sent.
- **EOS:** HTTP 200, and inside `Envelope`, `Body`, `validateEORIResponse`, `return`, `result`: `status` `0` (`1` means not valid) and `eori` the number you sent.

Compare these with what the code expects, and give a developer any difference before go-live:

- the two addresses above are the ones the IMS calls
- the form of a member state's fault (the code reads `userError`, or `errorWrappers[0].error`)
- the `vatNumber` in the answer: the IMS ignores it, because VIES may correct a number
- the `countryCode` in the answer is the number's own country
- the EOS status values and where they sit in the answer
- a Greek number, if one is to hand: VIES is asked with `EL`, EOS with `GR`

### 4.8 The warehouse

The warehouse is sent the shop's IOSS number only where **Send the IOSS number to Mintsoft** is on ([4.2](#42-accounts-and-tax-types-for-sales-to-the-eu-and-norway)). It is **not** sent the EORI number, whether a parcel goes duty paid or unpaid, or the duty amounts. **Before sales across a border open**, find out how the live shop tells the warehouse about duty-unpaid and duty-paid parcels, and do the same or agree another way. **Check:** the owner has it in writing.

### 4.9 Products and the shop's plugin

- The shop's onetwoInventory Helper plugin must be **1.7.0** or newer (older ones do not say whether a product is virtual or where it ships from). **Check:** WordPress → Plugins.
- A product given away free needs the mark **Sold free of charge**; one sold before it is in stock needs **Webshop pre-order** (both on the product form). Without the mark the basket is refused. **Check:** quote such a product.

### 4.10 The first real payment provider

It must take the money **once** when the IMS asks twice to capture the same payment, because a lost answer is asked again. Check this in the provider's test system, with the other rules under "Payment" in [`docs/cart-engine.md`](../cart-engine.md#payment).

Before it is connected, limit repeated notifications for one payment reference, in the web server or the adapter: a repeated notification that contradicts its checkout costs a question to the provider each time (up to three). The provider's own resends end after a time, so after that a failed payment it never confirmed shows only as the activity log warning `cart_payment_reversal_unconfirmed`: somebody has to watch for it. **Check:** the limit is in place, and the person who reads the warnings knows this one.

### 4.11 Look at the screens

Nobody has looked at these in a browser yet. Signed in, on a computer and on a phone: **Webshop checkouts to check** on `/sync/exceptions`, **Build again** on a failed invoice on **Integrations**, the two marks on the product form, and an order made by the walk-through.

### 4.12 Duty calls cost money

Dutify bills every call. For shop baskets there is **no daily cut-off**: administrators are told once when a day's calls pass `cart_duty_live_alert_calls` (100 unless set). `cart_duty_daily_call_budget` (25) stops only the comparison and the staff test quote. An answer is kept for 24 hours. **When the Dutify account or its settings change,** old answers can still be used for that day; no button or command removes them, so wait a day or ask a developer to delete them from the database (the `settings` rows whose key starts `cart_duty_cache:`).

### 4.13 Paying a customer back

A paid webshop order that has not been shipped is refunded first and cancelled after, while return cases are switched off:

1. Open the order, press **Refund**, enter every unit and tick **Refund the shipping charge** where the order charged shipping, all in the one refund. An order can read **Fully refunded** with a very small shipping charge still unrefunded, and **Refund** is then no longer offered. Leave **Return to Warehouse** as **No stock return**.
2. Once the order shows **Fully refunded**, set it to **Cancelled**.
3. Return the money to the customer at the payment provider.

Part refunds can together credit a few pence more or less than the invoice, so refund everything in one refund; if parts were already refunded, compare the credit notes with the invoice. While the order is being picked or packed, tell the warehouse to stop before you refund. With return cases switched on, the order page does not offer Refund this way: use **Open return or refund** on the order; the case's refund raises the credit note when it is marked as paid, and only an order refunded in full can then be cancelled.

**Invoice not in the accounting system yet** (queued, failed or being sent): **Refund** is not offered. Either wait until the invoice has been posted and then follow the steps above, or set the order to **Cancelled** now (IMS then does not send the invoice) and return the money at once at the payment provider: nothing in IMS reminds anyone, and a cancelled order cannot be refunded in IMS. While the invoice is being sent, Cancel is refused for at most 15 minutes. **Waiting does not post a failed invoice:** it is not sent again by itself. Check first that it is not in the accounting system (IMS does not check). If it is not there, either correct the cause and retry it on the **Sync** page (or **Build again** where a setting was wrong), then wait and follow the steps above, or cancel as above. If it is there after all, do not retry it (a retry can create a second invoice): set the order to **Cancelled**, return the money at the payment provider, and credit that invoice in the accounting system by hand.

The refund raises the credit note. **Open until payments send refunds themselves (the payments plan):** IMS does not pay the customer, and no task tells staff to, so the money is returned by hand at the payment provider.

**Check:** refund and cancel a paid, unshipped order of the walk-through: the credit note is raised for the invoice's total, the order is cancelled, and the money is returned at the payment provider.

### 4.14 Before real traffic

- **A rate limiter outage** lets shop calls through and logs a row for each request. Log it once a minute instead.
- **The e-mail match of baskets** (used by erasure) has no index. Add one on the basket's contact e-mail, lower-cased and trimmed.

**Check:** a developer confirms that both are in the release.

### 4.15 Product pictures and downloads

Needed before the product editor or the webshop shows pictures.

- `PRODUCT_MEDIA_STORAGE_DIR` is set to an absolute folder that exists, that IMS can write (under the service's `ProtectSystem=strict` it is also named in `ReadWritePaths=`), and that the backups include.
- `PRODUCT_MEDIA_PUBLIC_BASE_URL` is set to the address that serves that folder, read only, with folder listing off. The server that serves it:
  - sends `X-Content-Type-Options: nosniff`;
  - sets the content type from the file extension;
  - sends `Content-Disposition: attachment` for `.pdf` and `.zip`;
  - serves nothing whose path has a part beginning with a dot (uploads are prepared in `.staging-*` folders inside the served folder);
  - answers under a host name that shares no cookies with the shop or the IMS.
- The upload route takes at most 10 MB; a larger download needs `experimental.proxyClientMaxBodySize` raised in the application first.

**Check:** a developer uploads one picture and opens its public address.

## 5. Switching off

### In the normal way

1. **Stop new payments:**

   ```bash
   npm run settings:set -- --key cart_payment_provider --value '' --by <name> --reason "<text>" --confirm-admin --yes
   ```

   Payments already taken go on: the recovery job still completes them and takes their money.
2. Leave the jobs and the engine on for at least an hour. Then look at **Webshop checkouts to check** and run:

   ```bash
   psql "${DATABASE_URL%%\?*}" -c "SELECT status, capture_state, last_error_code, count(*) FROM cart_checkouts WHERE status IN ('PAYMENT_PENDING','PAID') OR (status = 'COMPLETED' AND capture_state = 'pending') OR needs_attention_at IS NOT NULL GROUP BY 1,2,3"
   ```

   You should see `(0 rows)`. A row means that money may be taken and something is not finished: deal with it on the page, or at the payment provider, first. A row with `PAYMENT_PENDING` may not be on the page yet: it appears there 24 hours after its checkout was started (while the engine and the job are on), and **Payment dealt with** is not offered before. With the test provider, a restart of IMS leaves such a row for each payment not yet finished, and there is no provider to ask: on a test installation you may go on without waiting, and the checkout stays in the database as it is.
3. **Switch the engine off.** Where the comparison is on, switch `cart_comparison_enabled` to `false` first.

   ```bash
   npm run settings:set -- --key cart_engine_enabled --value false --by <name> --reason "<text>" --confirm-admin --yes
   ```

   Every shop call now answers 404.
4. **Settings → System**, tab **Scheduler**: switch off **Checkout recovery** (`cart-checkout-recovery`) and **Basket expiry** (`cart-expiry`), **Save & Apply**.
5. Revoke the credential, with the id from `list`:

   ```bash
   npm run --silent shop-api:credential -- list
   npm run --silent shop-api:credential -- revoke --id <id> --by <name> --reason "<text>"
   ```

### At once

Step 3 alone stops everything. What happens to checkouts already paid:

- The recovery job does nothing while the engine is off.
- **Webshop checkouts to check** still lists every flagged checkout, and every paid one without an order once it was paid 60 minutes ago. **Look again an hour after switching off.** **Try again** works with the engine off.
- A payment still pending, or money of an order not yet taken, is not listed unless flagged: the query of step 2 shows it.

### Put the test installation back

Set each of these as you noted it in section 1:

- `XERO_WRITE_ALLOWED_TENANT`: where you added the grant, remove it from the environment file and restart the installation. **Check**, in a new shell with the environment loaded again (loading the file again does not unset a variable whose line is gone): `npm run outbound:status` reads **HELD (no grant)** for Xero.
- **Enable Xero Sync** and **Sales Invoices** (Xero screen, tab **Sync**).
- The job **Accounting Sync Queue** (**Settings → System**, tab **Scheduler**, **Save & Apply**).
- The payment account row for `dummy`: Xero screen, tab **Accounts**, **Payment Account Mapping**, the bin button of the row, **Save Settings**.
- The signing secret stays stored: no command removes it. It is random, and only the test provider uses it.
- Where you followed the comparison rollout's part for [the test installation](cart-comparison-rollout.md#the-test-installation), do its **When it is finished with** too: it takes the live shop's webhook secret and the REST key away again.

### What remains

Orders already made, their invoices and payments, in IMS and in the ledger. Switching off reverses nothing. Baskets stay too, with the contact details and addresses of those not expired: **Basket expiry** does nothing while the engine is off. On a test installation they are made up.
