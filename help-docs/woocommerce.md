# WooCommerce Integration

One Two Inventory connects to your WooCommerce store to automatically import orders, sync products, push stock levels, and keep order statuses aligned between both systems. Configuration is managed from the **Integrations** page when the WooCommerce plugin is enabled.

## Getting Connected

> **Only an administrator can set up or change the connection.** Entering or replacing the store URL, consumer key and secret, testing the connection, generating, replacing or revoking the webhook secret, and changing the erasure user name and application password need the **Administrator** role and a recent sign-in. A Manager sees the store URL, whether the consumer key and secret are each **Configured** or **Not set** (never any characters of them), and the connection status, and can still run syncs, change sync settings, set up webhooks with the saved secret and reset the cached product IDs.

1. Enable the WooCommerce plugin under **Settings > System > Plugins** if it is not already enabled
2. Navigate to **Integrations** in the sidebar and click the **WooCommerce** connector card
3. On the **Connection** tab, enter:
   - **Store URL** — your WooCommerce site address (e.g. `https://yourstore.com`)
   - **Consumer Key** — generated in WooCommerce under Settings > Advanced > REST API
   - **Consumer Secret** — shown once when you create the key in WooCommerce
4. Click **Save Settings**
5. **Click "Test Connection"** — sync remains disabled until you successfully run the connection test. The system stores a fingerprint of the saved credentials at test time; if you later change any of them, you must re-test before sync re-activates. See [Connection Test Gate](#connection-test-gate) below.

Once connected AND tested, a green "Connected" badge appears and the remaining tabs become available.

### How to get your WooCommerce API keys

The Consumer Key and Consumer Secret are generated inside your WooCommerce store, not the IMS:

1. Sign in to your WooCommerce site's **WordPress admin**.
2. Go to **WooCommerce → Settings → Advanced → REST API**.
3. Click **Add key** (or **Create an API key**).
4. Set a **Description** (e.g. "One Two Inventory"), choose the **User** the key acts as, and set **Permissions** to **Read/Write**.
5. Click **Generate API key**.
6. Copy the **Consumer key** (`ck_…`) and **Consumer secret** (`cs_…`) — the secret is shown **only once**, so copy it before leaving the page.
7. Paste both into the IMS connection form along with your store URL.

Official guide: <https://woocommerce.com/document/woocommerce-rest-api/>

> **Note:** The consumer secret is masked after saving. To change it, enter the full new value — the system detects and ignores the masked placeholder. The saved key and secret are only ever used with the saved store URL: to test or save a different store URL you must type the consumer key and secret in the same request.
>
> **Settings own the credentials.** `WC_STORE_URL`, `WC_CONSUMER_KEY` and `WC_CONSUMER_SECRET` in `.env` are used **once**, at install time, to seed these fields. After that the connection form is the only place that changes them, and editing the `.env` values has no effect. Rotate the key here, not in the file.
>
> **Base currency check:** the WooCommerce store currency must match the IMS base currency before credentials or sync settings can be enabled. Order currencies may still vary per transaction; the IMS converts them into its own base currency for reporting and valuation.

### Connection Test Gate

The connection test gate prevents sync from running with stale or wrong credentials. The flow is:

1. You save credentials → status `not tested`. Sync is disabled.
2. You click Test Connection → IMS calls the WooCommerce API with the saved credentials.
3. If the test succeeds, the system stores:
   - Test status: `success`
   - Tested-at timestamp
   - A fingerprint (hash of URL + key) of the credentials at test time.
4. Sync can now be enabled.
5. If you later change the URL, key, or secret, the fingerprint comparison detects the change and reverts the status to `stale`. You must re-test.

This means a credential rotation can't silently leave sync running with old (or broken) credentials.

### What happens to in-flight work when you rebind

Changing the URL, key or secret is a **rebind**. It clears every cached WooCommerce product id. The **stock sync** matches stocked products and kits again by SKU, only while the stock push is on and not held, in windows, so it can take several runs. The product sync does not match unchanged products again: it reads only what changed in the shop since its last run. Work that belongs to the old binding is then refused rather than applied:

- A product import or stock push that started before the rebind abandons its writes instead of writing the old store's ids over the freshly cleared cache.
- **Accepted limit: rebinding while webhooks are in flight.** The sending store of an order, refund or product delivery is checked when it is processed, and the import then writes under whatever credentials are current. A rebind (changing the store URL, key or secret) that lands between that check and the import's write can let that one delivery through for the old store. Rebinding is a rare admin action, so no lock is taken for it. When you rebind, pause WooCommerce webhooks (or turn sync off) first, and afterwards replay anything left under **Sync > Exceptions**; deliveries from the previous store are then refused as foreign.
- An **order or refund webhook sent by a store you are not bound to** (a staging clone that kept the webhook definitions, the secret and the delivery URL, or the previous store) is refused in the same way: acknowledged, never imported, and logged at ERROR as `wc_order_webhook_foreign_store` or `wc_refund_webhook_foreign_store`, naming the store that sent it and the store you are bound to. The signature only proves the sender holds the secret, not which store it is, and WooCommerce order ids collide between a clone and its source, so without this check a clone's order could overwrite a real one. If you see these, delete or disable the webhooks on the store that should no longer be sending. A delivery that names no store is refused as well. Orders and refunds are held, not accepted, when the sender cannot be proven to be exactly your store: if the Connection URL itself is missing or unreadable (checked first, whatever the delivery says), if the delivery only showed a location somewhere under your store's host (a permalink or sub-path link rather than the store's own address), or if the only thing naming the store is the `X-WC-Webhook-Source` header (it is outside the signature, so it proves nothing about who sent a signed body), the delivery is answered with a retryable error, logged at ERROR as `wc_order_webhook_held` or `wc_refund_webhook_held`, retried, and then appears under **Sync > Exceptions** (the dead-letter table lists store deliveries as well as warehouse events). **Replay** there re-queues the original delivery: it imports once the cause is fixed, for example the Connection URL repaired. A delivery held for weak evidence (under-the-store or header-only) carries that evidence for good, so a replay holds it again; those orders are picked up by the normal order sync instead. Nothing is imported or dropped meanwhile. A store without pretty permalinks (links of the form `?rest_route=/wc/...`) is recognised from its signed self-link too, so its deliveries are not held.
- A **product webhook sent by the previous store** is refused, and is acknowledged rather than retried — its payload describes that store, and no number of retries can make it describe the new one. Nothing is imported and no stock is corrected from it. These appear in the activity log at ERROR level, naming the store that sent the delivery and the store you are bound to. Nothing needs replaying by hand. The reconcile sync imports from the current store the products that change there after its last run; it does not import unchanged products again.

Every delivery is judged on **which store sent it**, taken from the store's own statement of its address in the delivery and compared against the store URL in your Connection settings. The statement is read from the **signed body first** (the product's own REST link or permalink) and only from the `X-WC-Webhook-Source` header when the body carries neither — the header travels outside the signature, so it never overrides what the signed body says about itself. The comparison includes the **subdirectory**, so two stores sharing one host (`example.com/store-a` and `example.com/store-b`, as in path-based multisite) are told apart. That is deliberately not the same as "did anything change since the delivery arrived":

- Rotating the key or secret **for the same store**, or pressing *Reset cached product IDs*, is not a rebind of the store. Deliveries keep flowing normally through both.
- A delivery that was already on its way when you changed the store URL is still recognised as coming from the old store, even though it lands afterwards.
- A delivery that does not say which store sent it is refused as well, rather than assumed to be current. If that happens for every delivery, something between WooCommerce and IMS is stripping headers.
- A handful of refusals immediately after an IMS upgrade is expected: deliveries accepted by the previous version during the changeover carry no store statement, so they cannot be shown to describe the current store. The reconcile sync makes up for much of this, not all of it. It imports the products that changed in the shop since its last run (only while product sync imports from WooCommerce). It reads the orders changed since its last run that are in the ticked statuses or a withdrawal status, and also **Completed** when webhooks are the main order feed. One that IMS does not hold yet is imported, unless it is in a withdrawal status: a withdrawn order IMS does not hold is not imported, and is named in the activity log (`wc_withdrawal_order_not_imported`). When webhooks are the main order feed, the refunds of the orders it imports or updates are recorded. A withdrawal is applied to an order IMS holds and has not yet despatched: the order is put on hold, or cancelled once the withdrawal is approved. Cancellations and trashing are applied to orders IMS holds and has not yet despatched: an order that is Shipped, Completed or Delivered in IMS is not cancelled. Apart from these, it does not change the status of an order IMS already holds, and it leaves an order linked by hand alone. It does not read an order that has since moved to a status outside that list, for example **Refunded** where that is not ticked. The refused orders and refunds are named in the activity log (`wc_order_webhook_foreign_store`, `wc_refund_webhook_foreign_store`), so they can be compared with the shop.

A burst of refusals after a store change is normal for a few minutes (the old store's queued deliveries draining). A burst that keeps going means the old store is still sending webhooks — remove the webhook in that store's WooCommerce admin.

## Order Sync

### Initial Import

Before ongoing sync begins, you must import your existing active orders:

1. Go to the **Orders** tab on the WooCommerce connector page
2. Click **Import Active Orders** — this fetches the statuses ticked under **Import order statuses**, which the Sync page prints before you press the button
3. A progress bar shows pages processed, orders imported, and orders skipped (already in the system)
4. Once complete, a green checkmark appears and the "Sync Orders Now" button becomes available

This is a one-time operation. Ongoing sync is blocked until the initial import finishes.

Per-order errors do not stop the import completing — the orders that did import are kept, and the
errors are listed on the card. There is **one exception**. If IMS declines to import an order and
then cannot write down that it declined it, the import is held: the message reads *"Import held —
… would be stranded behind the sync cursor"*, nothing is marked complete, and the sync cursor is
not advanced. That is deliberate. Completing would set the ongoing sync's starting point past an
order that has no record anywhere — no webhook will resend a historical order, and there is no
retry row for the fifteen-minute recheck to find. Press **Import Active Orders** again once the
cause is resolved; orders that already imported are skipped, so a retry costs nothing.

**Rounding differences.** WooCommerce rounds each line on its own, so an order total can differ from its lines, tax and shipping by a penny or so. IMS imports such an order when the difference is at most half a minor unit (half a penny) for each product, fee and shipping line, and never more than 3 minor units (3p). With store credit, the smallest credit on the order must also be at least 10 times the difference. Its sales invoice gets a **Rounding adjustment** line on the Xero Rounding account, so that it totals what the order totals. If no Rounding account is mapped, or the figure cannot be worked out, the invoice is not posted and no payment is registered: map the account and retry the sync row.

**Orders that need a manual import.** One kind of blocked order does not import by itself: an order whose difference is larger than rounding allows. That is an order with store credit whose lines, tax and shipping less the credit do not come to the order total, or an order with no credit whose total is below its lines, tax and shipping. The recheck would refuse it every time. These orders are listed for you to import by hand: under **Sync > Exceptions > WooCommerce orders — blocked from import** the row reads *Needs manual import: coupon does not reconcile* with the **difference** and the allowed tolerance in the order's currency (for example *Difference 0.015 EUR (allowed 0.005)*). On the first load the completion message and the progress card list every such order with its order number, the reason and the difference (the first 200 by name; the rest are counted, and all of them are on the Exceptions list), and the notice is a warning. The same list covers the ongoing sync and webhooks: each order is recorded once when it is first refused, with an ERROR `wc_coupon_import_refused` entry in the activity log that carries the same figures. **How to import one by hand:** check the order in WooCommerce, create the sales order in IMS yourself (with the credit as you decide it should be recorded), then on the Exceptions row press **Link hand-made order**, enter that sales order's id (the last part of its page address, `/sales/<id>`) and press **Check**. The dialog shows the WooCommerce order's number, currency, total and customer next to the sales order's. Link is only offered when the two are the same sale: the currencies must be equal, the totals within 0.01 of each other, and the customer emails equal when both are known (the server enforces the same rules). Linking needs the sync permission, the sales-order write permission and a fresh sign-in. It records the WooCommerce order on your sales order, marks the link as **handled outside import**, and resolves the row. **From then on changes to that WooCommerce order are not imported.** The 15-minute recheck, webhooks, the poll and every other sweep skip it entirely: no status change, no refund replay, no payment or receipt, no address or note overwrite, no store-credit review hold, no "edited in WooCommerce" exception, no warehouse push triggered by an import, and IMS writes nothing back to the WooCommerce order (status, tracking, invoice note). The order is yours to manage in IMS: **record any refund or payment by hand** on the sales order, and update its status there. It also takes an IMS invoice number like any hand-made order, since WooCommerce's invoice number is not captured. Its prices keep the basis you entered them in (VAT-inclusive prices stay VAT-inclusive on the invoice, the credit notes and the order page), and the partial-shipment notes are not posted to the WooCommerce order. **If the customer cancels or withdraws in WooCommerce, before or after the link**, IMS does not cancel your order, but it **holds it from the warehouse**: the change is listed under **Sync > Exceptions > Hand-linked orders — cancelled or withdrawn in WooCommerce** (and in the order's activity; the order page shows a badge), and the order is not sent to the warehouse while that row is open. The hold fails closed: if IMS cannot record the change the delivery is retried, and the warehouse push also re-reads WooCommerce for every hand-linked order, so a lost notification is still caught before the order is sent. When you link an order, IMS writes the hold in the same step from the status recorded for the WooCommerce order; if that status is not a cancellation or withdrawal (or cannot be read) the row says **WooCommerce status not verified** and stays until the live status is read, a later WooCommerce delivery carries an ordinary status that is newer than the hold (that clears it by itself and writes a note in the order's activity; a stale or undated delivery, and the statuses refunded, failed and trash, never clear it), or you mark it handled. If that order is already in the warehouse when you link it and the live status could not be read, IMS also raises the warehouse task ("check the order in WooCommerce first; stop it in the warehouse system if it is cancelled or withdrawn"), so the hold is not left as an Exceptions row alone. Decide what to do (cancel the order in IMS if it must not ship), then press **Mark handled** (it needs the sync permission, the sales-process permission and a fresh sign-in, like releasing a withdrawal hold) to release it. Mark handled keeps the row as resolved with who and when; the same status arriving again does not raise it again, but any other WooCommerce status in between re-arms it, so a later cancel or a second withdrawal is held again. **If the order may already be in the warehouse** when the change arrives (anything except an order that was never sent: a create in flight, a failed or uncertain create, a held or synced order), IMS raises an operator task headed *Cancelled in WooCommerce after it was sent to the warehouse: stop it in the warehouse system* (the warehouse-query list on the Exceptions page). IMS decides this under the order's lock, so an order that reaches the warehouse at the same moment is still caught, and if it gets there after the row was written the task is raised the next time the same status arrives and the order badge reads *Cancelled in WooCommerce — already sent to the warehouse: stop it in the warehouse system*. The same applies when the warehouse order was adopted by the legacy-bridge import (cut-over) after the cancellation: the task is raised at that moment, with the warehouse order's own id. This covers a row that says **WooCommerce status not verified** too (it is rewritten to say the order is in the warehouse and a check-it task is raised: check the WooCommerce status and stop the order there if it is cancelled or withdrawn), and a row you had already marked handled while the order was not in the warehouse (the task says that decision no longer holds). Nothing is raised when the adopted warehouse order is already cancelled. If the warehouse create had failed with an unknown outcome (a dead-lettered legacy sync), the task has no warehouse id and says to search the warehouse system by the order reference. If the create is still in flight when the task is raised, the task says the warehouse order id was not yet known and to search by the order reference; it is pointed at the real warehouse order as soon as the push records it, whether that is a completed create or an adopted parked create (no new WooCommerce delivery is needed). If that update fails, it is logged as a warning in the order's activity and the task stays open. The one-off backfill's summary counts only the tasks it actually raised and lists a "not verified" row that is in the warehouse as needing a manual check (it raises no task for it). IMS never cancels the warehouse order itself: stop it there, then mark the row handled. For the same reason the TrackShip refire, the tracking reconcile, the ledger invoice-PDF fetch and the EU VAT shadow check leave a hand-linked order out: IMS sends no tracking to its WooCommerce order and numbers its invoice itself. The reconciliation pack's VAT check (R12) still compares the refused WooCommerce order against the hand-made order (it needs that order's exchange rate for a non-GBP sale). A sales order that already has a storefront link is refused, and a link cannot be undone from the screen. **Do not leave a hand-made order unlinked:** the row would stay, and if the WooCommerce order were later edited so that it reconciles, it would be imported a second time (double revenue and VAT). If you fix the order in WooCommerce so it reconciles before you create anything by hand, the recheck imports it itself and the row clears. An order completed in WooCommerce (or otherwise outside "Import order statuses") keeps its row, with the same reason and difference: it does not expire, and you can still link it. The first load still completes over these orders.

**Blocked orders are never left behind.** Some orders are refused by a safety check rather than
imported in a degraded way: a line that would be taxed at the order's default rate because its
WooCommerce tax rate is not mapped, or a coupon that does not reconcile with the order total. Each
such order is written down before the import moves on: it gets a record in the same by-id queue
that the 15-minute recheck reads, and a row under **Sync > Exceptions** ("WooCommerce orders —
blocked from import") naming the order and what to fix. Because every blocked order is recorded,
the import still completes and the ongoing sync starts after them; the progress card shows how many
were *Blocked*, and the completion message says so. Fix the cause (for a tax rate, map it on the
**Tax Rates** tab) and the recheck imports the order by itself; nothing needs to be modified in
WooCommerce and nothing needs pressing in IMS. The recheck looks at up to 50 queued orders every
15 minutes, so a large backlog clears over several runs (about 1,000 orders in 5 hours); the
**Sync > Exceptions** section title shows how many blocked orders are still waiting. Orders held back only because their status is not selected for import (for example abandoned checkouts and failed or cancelled unpaid orders) are dropped from this recheck after 30 days (`WC_ADMISSION_REFUSAL_TTL_DAYS`); widening the selected statuses brings them back. Orders held because their status has no Status Mapping are never expired, because adding the mapping admits them. A status-only recheck row for an order that no longer exists in WooCommerce is retired after three checks in a row that each answered 404, spread over at least 24 hours; any other answer restarts that count. A pass in which every WooCommerce read answered 404 (a store-wide outage) counts for nothing and logs one warning, and blocked or currency rows are never retired on a 404 alone. Blocked orders are never expired. The same rule applies to the ongoing
sync and to webhooks: a blocked order is recorded once, does not make every sweep fail again, and
does not keep being fetched as an error. If a block cannot be recorded, the import is held exactly
as described above.

### Ongoing Order Sync

**Duty and tax results.** Each order update also refreshes what WooCommerce reported for duty and tax: the duty, import VAT and handling components and the per-line customs value override. They are copied as reported and never recalculated; a value WooCommerce stops reporting is cleared. They are shown read-only on the order page (see [Sales](sales.md)). Order lines and invoices are not rebuilt by this.

With the initial import complete, new and updated WooCommerce orders are imported automatically.

**Configuration options:**

- **Enable/disable** order sync with the toggle
- **Status filter** — choose which WooCommerce statuses trigger an import (e.g. `processing`, `on-hold`, `completed`). At least one status must be ticked: an empty selection is rejected when you save, because it is not a filter WooCommerce can be asked for. To stop importing orders altogether, turn **Enable order sync** off instead.
- **Stock pushed to WooCommerce counts orders IMS has not imported.** WooCommerce lowers stock when an order goes `on-hold` (for example bank transfer) as well as `processing`. Before each stock push IMS reads the store's `on-hold` and `processing` orders, and recent `completed` ones; any that IMS has not imported yet (and the not-yet-allocated part of imported ones) are subtracted from the stock it sends, so ticking or unticking a status never gives sold units back to the store. If WooCommerce's orders cannot be read (an outage or an unreadable answer), the push is skipped; if they cannot be proven fully read (a changing order list, or no order-sync cursor yet), only zero-stock pushes are sent for that run and shown as an error on the Sync page; WooCommerce's own figure is left untouched and the next run retries.
- **Sale prices follow WooCommerce.** When a sale ends in WooCommerce (its sale price becomes empty) the next product import clears the sale price in IMS, so a later IMS save no longer pushes the expired discount back to the store.
- **Polling cadence** — how often IMS sweeps WooCommerce is **not** set on this page. It is the
  **WooCommerce Reconcile** cron schedule (hourly unless you change it), edited in
  **Settings → System → Scheduler**. The sync page used to offer a "Polling interval (minutes)"
  box that nothing read, so setting it changed nothing; it has been removed rather than left to
  contradict the schedule.

**What happens when an order is imported:**

- A new sales order is created with all line items, prices, discounts, shipping, and tax
- **Cart coupons ride on the line items.** WooCommerce allocates coupon money *into* the lines — each line's total is already its subtotal minus that line's share — so IMS imports the coupon as a per-line discount and leaves the order-level discount field at zero. The coupon codes are still recorded on the order for display. Only money WooCommerce left unallocated (a coupon shape IMS does not model) is stored as an order-level discount, and that is logged as a warning when it happens. Storing it in both places made every downstream document — the accounting invoice, the credit note, the order totals — deduct the same coupon twice. Every order imported since the fix records `LINE_ALLOCATED` in its discount model field, which is what says the order-level amount is only the unallocated residual
- **Store credit is a payment, not a discount.** A Smart Coupons store-credit coupon (type `smart_coupon`) reaches the order like any coupon, but WooCommerce takes it off the order **total** without reducing a single line. IMS therefore never treats it as a discount: the credit is recorded separately on the order (**store credit**, gross, in the order currency), the order-level discount stays at zero, and the warehouse is pushed the full goods value. The type is read from what WooCommerce recorded on the order item (`coupon_info`, or the older `coupon_data`) and from the order's `smart_coupons_contribution` record, never by loading the coupon (Smart Coupons consumes it). Every other known type (`fixed_cart`, `percent`, `fixed_product`, `percent_product`, `acfw_bogo`; a loyalty-points voucher is a `fixed_cart` coupon) is a genuine discount handled as above.
  - **An unrecognised coupon type is never guessed.** If a coupon of a type IMS does not recognise (or one with no recorded type) left money that is **not** on any line item, the order is **not imported**: an ERROR `wc_coupon_import_refused` entry in the activity log names the order and the coupon, and the import returns the same text. Check the coupon in WooCommerce, then re-import the order. An unrecognised coupon whose money WooCommerce did put on the lines is harmless and is imported as before. The same refusal applies when a store-credit amount cannot be read, or when the lines, tax and shipping less the credit do not add up to the order total (the credit also reduced the lines, or the order carries an amount IMS has not modelled); that last refusal is listed for a **manual import** with its difference (see *Orders that need a manual import* above). A coupon whose recorded type is empty (WooCommerce writes a null type for coupons such as loyalty-points vouchers) is treated as *no type recorded*, not as an unreadable record: with no store-credit evidence on it, the order imports and the coupon is carried as a discount when WooCommerce put its money on the lines. A type record that is genuinely malformed (not a list, too short, or a type that is not text) still refuses the order. **Multi-currency stores:** with a currency switcher, WooCommerce records `smart_coupons_contribution` in the shop's base currency while the coupon lines and the total are in the order's currency. When the contribution does not equal the coupon line in the order currency, and ONLY when the order's currency differs from the shop's base currency, IMS compares it with the line's base-currency figures (`discount_amount_base_currency` plus `discount_amount_tax_base_currency`, within one minor unit), and the credit amount is still proved in the order's currency by the exact reconcile against the order total. A line without both base-currency figures keeps the refusal.
  - **Store-credit settlement (built, switched off by default).** With the system switch `xero_store_credit_settlement_enabled` on, the refusals below no longer apply to an order that carries store credit: the invoice is posted at the full goods value and the credit is settled by where it came from (a refund's credit note allocated to the invoice, or a marked No VAT line on Customer Credits 813 or Gift Card Sales 816), the customer's payment is registered for the order total, and an unknown origin is still refused with nothing sent. See *Store credit: settled, not refused* in the Xero sync help. Off (the default), everything in the next paragraph holds exactly as written.
- **No sales invoice is posted for an order with store credit yet.** The invoice would be at the full goods value and the credit has to be applied to it as a payment against the store-credit liability account (813 Customer Credits or 816 Gift Card Sales), which is not built. Until it is, IMS **refuses**, at the posting boundary and from the order itself (so a revived, retried or manually queued entry is refused too), a sales invoice (create or update), a credit note, a payment registration, the invoice email and the WooCommerce invoice note for such an order: the sync row fails with a `NOTHING WAS SENT` reason naming this, and the import writes a WARNING `wc_store_credit_invoice_withheld` entry. If an order like this must be invoiced now, check the ledger for an invoice already raised for it first, then raise it by hand with the credit applied as a payment. Orders imported before this change stored the credit as a discount and are **not restated** (the coupon backfill never moves money into the discount). Store credit is set **once, when the order is created** by the credit-aware import, and never changed afterwards. When an order IMS already holds is re-read from WooCommerce (a redelivery or a poll), its coupons are classified again; if they show store credit, or coupon records that disagree about store credit, that the stored order does not account for (an order imported before this change, or a coupon changed in WooCommerce after import), the order is put in **store-credit review** and an ERROR `wc_store_credit_review_required` entry says so. The review is also ordered against postings that are already under way: every posting guard (sales invoice create and update, credit note, payment registration, invoice email, WooCommerce invoice note) reads the order's store-credit state under the order's row lock, and the review transition takes the same lock and then **defers** (the whole WooCommerce update is rolled back and the delivery is retried, so the webhook answers an error and WooCommerce redelivers) while a posting for that order is claimed and in flight (at most 15 minutes). So either the review is committed first and the posting is refused, or the posting was already authorised and the review is recorded once it has settled; if that posting went out, check the ledger before acting on the review. A held order gets no sales invoice, credit note, payment registration, invoice email or WooCommerce invoice note from IMS, and is not pushed to the warehouse; nothing is restated and no credit is written. Orders imported before this change are never silently trusted: without the credit-aware import's provenance mark they fail closed wherever store credit is present. The reconciliation that proves the credit is not also inside the lines is **exact** (to a quarter of a minor unit) and is computed from WooCommerce's own line, fee and shipping figures, not IMS's rebuilt unit prices: an allowance of a whole minor unit could not be told apart from a credit of one or two minor units that is already in the line totals, so an order that is genuinely a penny out is refused for review. The sources that say what a coupon is (the item's `coupon_info` and `coupon_data`, and the order's `smart_coupons_contribution`) must agree: **any** disagreement involving a store-credit signal refuses the import, whether or not the money is on the lines. An order with store credit that was not created by the credit-aware import, or that is held for review, is **not pushed to the warehouse** and is parked with a reason, because its discount may still contain the credit; the warehouse order is created by hand at full value. The rule behind all of this is one invariant: **only a clean, fully parsed, fully reconciled credit is accepted; any other evidence of store credit is refused on import and holds the order for review on update.** Evidence includes a `smart_coupons_contribution` record in any shape that is not a non-empty `{code: amount}` map whose codes all have a coupon line; a credit coupon whose amount is missing, unreadable or negative; a coupon with no type record at all, with unreadable or disagreeing type records, or whose code or records say store credit / gift card / wallet while its type does not (a type slot that is null or blank is *no type recorded*, not unreadable: such a coupon with no other credit evidence is carried by the allocation check instead of refused); a wallet / gift-card value in order meta other than an absent key or a readable zero; a **fee line named for store credit / gift card / wallet** whose amount is negative or unreadable (wallet plugins apply credit that way); and a **`smart_coupons_contribution` amount that is not the gross (`discount` + `discount_tax`) of its coupon line(s)** to within 0.0025 (except on a non-base-currency order, where a contribution recorded in the base currency is accepted when it matches the coupon line's base-currency figures within 0.01; a coupon line of 0 beside a positive contribution, a line larger or smaller than the contribution, or a contribution of 0 beside a positive line are all refused, because IMS will not choose which figure was paid by credit). Separately, an order with **no** credit recorded is refused when WooCommerce's own lines + tax + shipping (less any order-level discount) exceed the order total by a quarter of a minor unit or more, because money was then taken off the total by a means IMS has no signal for (a higher total is not refused by this check). A store-credit record that no coupon line accounts for is refused too, so it can never be silently dropped: a non-zero (or unreadable) `smart_coupons_contribution` entry whose coupon line is missing (codes are matched ignoring case and surrounding spaces), or a non-zero wallet / gift-card value recorded in order meta (`_used_wallet_amount`, `_ywgc_applied_gift_cards_total` and the other keys the legacy sync plugin knows). On import nothing is created; on a later delivery the order is held for store-credit review. **Customer documents.** The invoice documents are refused for an order with store credit (or held for review): the manual *Send invoice* and the accounting invoice email (and the outbox, when it prepares a queued row, so a retry is refused too) and the on-the-fly invoice download all stop with a `NOTHING WAS GENERATED OR SENT` reason, because the local invoice would print the order total after the credit as its Total. The order confirmation and the sales-order PDF stay available and show the credit as its own **Store credit** line, so their figures add up. A stored invoice PDF is the accounting system's own document and is served as before; IMS never fetches one for a credit order. A refused import is not queued separately: the webhook answers 500 so WooCommerce redelivers, and the order sweep holds its cursor until the order imports.
- **Orders imported before that fix may still carry the duplicate discount.** Correcting them is a one-off administrator procedure, not something you do from the screens. On an order that was corrected this way, IMS will not raise the credit note for a payment reversal (chargeback) by itself, because it cannot know which version of the invoice the accounting system now holds. It stops, writes a warning to the activity log naming both figures and the invoice, and the credit note is raised by hand against the invoice as it stands in the accounting system. Orders that were never corrected keep raising their chargebacks automatically.
- The customer is matched by WooCommerce customer ID or email, or created if new
- Multi-currency orders are converted to the IMS base currency using the FX rate from `frankfurter.dev` (ECB) at import time. The same rate is stamped on the order's `fxRateToBase` field and forwarded to Xero as `CurrencyRate` on the resulting invoice — so the WooCommerce store, IMS, and Xero all see the same base-currency total for the order. See `docs/xero-sync.md` § Multi-Currency FX Rates.
- Tax rates are resolved using the tax rate mappings you configure (see Tax Rates below)
- **Shipping is taxed at its own rate, not the goods' rate.** A store that charges zero-rated postage
  beside standard-rated goods (or the reverse) would otherwise post an accounting invoice that does
  not total to the WooCommerce order — and the payment IMS registers for the order total would only
  part-settle it, leaving a balance in the ledger while IMS showed the order settled. The shipping
  line now takes the tax rate that reproduces the tax WooCommerce actually charged on shipping
- **A document that will not total to the order is NOT posted at all.** Before queueing the invoice,
  IMS checks the tax the accounting document will produce against the tax WooCommerce charged, per
  line and for shipping. When they disagree, the invoice is queued but the accounting connector
  refuses to send it: the sync row fails with the reason on it, no payment is registered, and an
  ERROR is logged against the order naming each component and both figures. This happens whether or
  not the order is paid.

  Posting it anyway is the worse option, and is what IMS used to do. Xero accepts a payment smaller
  than the invoice as a *part* payment, so an invoice built at the wrong total sits AUTHORISED with a
  balance for ever while IMS — comparing the order total it sent against the order total it holds —
  shows the order settled. A refusal you can see is recoverable; a receivable in the ledger at the
  wrong total takes a credit note to undo.

  **The remedy** is named on the failure: map the WooCommerce tax rate the order used (Tax Rates,
  below) and re-import the order. The rebuilt document posts normally.

  **"Disagree" is measured in the order's own currency.** The allowance is one posted minor unit
  either way — a penny in GBP/EUR/USD, a whole yen in a 0-decimal currency (JPY, KRW, ISK, CLP, VND),
  a fils in a 3-decimal one (KWD, BHD, JOD, OMR, TND) — and the figures in the message are printed at
  that precision. It used to be a penny in every currency, which was wrong in both directions: in a
  3-decimal currency a real ten-fils error read as "within a penny" and the invoice posted, and in a
  0-decimal one WooCommerce's own whole-unit rounding read as a mismatch and correct orders were
  refused.

  **One case has no mapping that will help.** WooCommerce can tax a single shipping line at several
  rates at once — a standard rate plus a regional surcharge, say — and an accounting invoice carries
  exactly one tax type on shipping. If those rates happen to add up to a rate IMS holds (15% + 5%
  where the order is 20%), the invoice is right and posts as usual. If they do not, no tax type
  expresses the charge, and the message says so rather than sending you looking for a mapping. Such
  an order has to be invoiced in the ledger by hand
- **A WooCommerce order that moved money on a tax rate IMS cannot use is not invoiced.** If the order used a WooCommerce tax rate that has no mapping, or is mapped to an IMS rate that is no longer active, the order still imports but its accounting invoice is refused (the failed entry under **Sync > Xero** names the rate ids) and no payment is registered against it. Map the rate on the **Tax Rates** tab, or reactivate the IMS rate, then re-import the order.
- **A fee the shop charged no tax on stays untaxed.** A WooCommerce fee with no tax is sent to the accounting system as a no-tax line, also when the invoice is re-queued or cloned; it never picks up VAT from the order's default rate.
- **An order you edited in IMS is no longer overwritten by the store.** An order update from WooCommerce normally writes its addresses, notes and shipping label onto the IMS order (and never rewrites the lines or total: a difference there is reported under Sync > Exceptions as *edited in WooCommerce after import*). When an operator edits an imported order in IMS (**Edit order**, or **Edit addresses & notes** after dispatch, each after the warning that WooCommerce keeps the original) the order is marked **edited in IMS**: later updates from WooCommerce no longer write those fields back over the edit, the difference your own edit made is not reported as *edited in WooCommerce after import* (IMS compares WooCommerce with the lines and total as they were before your first line edit), but a later change made in WooCommerce still is, and an address or notes edit hides nothing, and the order number, the VAT number and the paid state still follow WooCommerce. WooCommerce itself is never changed by an IMS edit. See *Editing an order* in Sales.
- **Refunding the shipping of an order you edited in IMS.** If the order discount was taxed per VAT rate (the admin switch `sales_order_discount_tax_apportion_enabled` was on when you saved the edit), the shipping charge is refunded with the VAT it was charged. If the switch was off and the edited order carries an order discount, IMS cannot separate the shipping VAT from the discount's VAT (the same is true of a discounted order created in IMS): the refund is not checked against the shipping VAT, and a parked WooCommerce refund in **Sync > Exceptions** cannot be allocated to shipping, so allocate it to the order lines.
- **A paid order whose total or currency differs from IMS is retried, then reported.** If WooCommerce says an order is paid but its total or currency does not match what IMS holds, no payment is recorded and a warning is logged. IMS now also keeps the delivery and retries it on every scheduled FX run, so correcting the IMS order records the payment without another webhook. After 60 retries it gives up, logs an ERROR and notifies the administrators.
- The order number uses your configured WooCommerce prefix (e.g. `WC-1234`, set in Settings > Company > Document Numbering)
- **The accounting invoice number comes from WooCommerce, not from IMS.** IMS reads `_wcpdf_invoice_number` — the number WooCommerce PDF Invoices & Packing Slips assigned and printed on the customer's PDF — and uses it *verbatim* as both the IMS invoice number and the `InvoiceNumber` on the Xero invoice. No prefix is added, so the Xero document, the customer's PDF and the WooCommerce order all carry the same number. The **Invoice Prefix** field for WooCommerce under Settings > Company > Document Numbering no longer affects it
- Stock is auto-allocated from warehouses marked **Sync to Store**

#### When WooCommerce has not numbered the invoice yet

The PDF plugin assigns `_wcpdf_invoice_number` when it first creates the invoice document, which can
happen slightly after IMS imports the order. When the number is missing, **IMS does not invent one
and does not post anything to the accounting system.** The order still imports normally; the
accounting sales invoice is held back and a warning appears in the activity log
(`sales_invoice_number_unavailable`), naming the order and the meta key it looked for.

This is deliberate. The accounting sales-invoice create is an *update-or-create on the invoice
number*, so a document posted under a stand-in number cannot be renumbered later — a second post
under the real number would create a **second invoice** rather than replacing the first. Holding the
order back is recoverable; a wrongly numbered document in a live ledger is not.

**It clears itself.** The invoice IMS would have posted is kept against the order, waiting for the
number. As soon as WooCommerce assigns one and the order resyncs — a webhook redelivery, or the next
order poll, which picks the order up precisely because writing that meta touches it — IMS records
the number and queues the accounting invoice automatically, using the payload it built at import
time (so the invoice date, tax treatment and payment registration are exactly what they would have
been). The activity log shows `sales_invoice_number_captured`.

There is nothing to do unless an order *stays* here. If one does, the order is not being resynced:
check that WooCommerce actually generated the invoice document for it, and that order sync is
running. You can always queue the sales invoice from the sales order by hand once the number shows.

One case is called out separately, because the release can be a no-op through no fault of the order:
if the accounting connector is disconnected, its sync is switched off, or Sales Invoices are set to
**off**, queueing the released invoice does nothing at all. IMS checks that the accounting sync row
really exists before it closes the hold, so the order stays held, its queue row says why, and the
activity log gets `sales_invoice_release_not_queued`.

**That one does not wait for the storefront.** Waiting for another order sync would be waiting for
nothing: the event that would have caused one — WooCommerce writing the number — has already
happened. Instead the WooCommerce reconcile job retries every held order that has a number and no
accounting document, on its own schedule, so switching the connector or the Sales Invoices setting
back on is enough — the invoices queue themselves on the next run without anyone touching the
orders. While orders are stuck this way you get one `sales_invoice_release_still_stuck` warning per
run naming the total, rather than one per order. Holds that can never be released — the sales order
was deleted, or it has since been invoiced another way — are closed with a reason instead of being
retried forever.

#### If WooCommerce changes an order's invoice number

IMS follows the storefront **until something has committed to the number** — that is, until an
accounting document exists for the order, or a sales-invoice sync has been queued for it. Before
that point a changed `_wcpdf_invoice_number` simply replaces the stored one (logged as
`sales_invoice_number_corrected`).

After that point the number is frozen and IMS keeps what it has, logging
`sales_invoice_number_correction_refused` with both numbers. Renumbering then is not a correction:
the accounting create is update-or-create on the number, so posting the new one would add a *second*
document rather than renumber the first. The order's invoice in the accounting system and the
customer's PDF have genuinely diverged, and somebody has to decide which is right.

The same applies to orders that have **no** number recorded but already carry an accounting
document — every WooCommerce order invoiced before this change is in that state, with a document
numbered `INWC-…` in Xero. IMS does not fill the blank for those either (logged as
`sales_invoice_number_capture_refused`): doing so would make the next invoice update try to renumber
a live document onto the storefront's number.

**How the order poll and reconcile page through WooCommerce.** They ask for orders modified since the sweep position, **sorted by modification time**, one page at a time, and move the position by the last order's modified time rather than by page number, so an order that changes or leaves the selected statuses while a sweep is running is not skipped, and one that changes after its page was read is read again at its newer time. Dates are sent to WooCommerce as GMT (`dates_are_gmt=true`, no time-zone suffix), so the window is the same all year, including during British Summer Time. The sweep position itself is the time the run **started** (less a two-minute overlap), never the time it finished; a webhook never moves it. A run ends only when WooCommerce returns an empty page.

**Adding a status to "Import order statuses" when the poll is not running.** A clean reconciliation normally hands its position on to the poll, so the poll never has to re-read what the reconciliation already read. After you add a status, the poll's saved position was earned without it, so the reconciliation first reads **only the newly added status** from the poll's position (from the earliest order IMS ever turned away, if that is older), importing what it finds, and only when that read has ended on an empty page does it hand over the position with the widened selection. It does not re-read what the reconciliation's own read already covered in the same run. This is read-only against WooCommerce, and it is a side read: if it fails, the reconciliation still saves its own position and liveness stamp, and only the hand-over waits (an activity entry `wc_order_sync_backread_failed`). The back-read gets a smaller page budget per run than the main read; when it runs out it saves how far it got (`wc_order_sync_backread_partial`, informational) and the next reconciliation carries on from there. If it cannot advance at all (one modified second holds more orders than the budget covers, or the store does not return orders oldest-modified first) it logs a WARNING `wc_order_sync_backread_stall` and is not retried for 20 hours (so the next daily reconciliation tries again). An exception during the back-read counts as a failure, like any other. After three stalls or failures the reconciliation's result carries a warning on every run until the hand-over succeeds, which the cron monitor shows as a failed run and which reaches alerting; it retries by itself, and to close the widening sooner turn off webhook-primary mode for one poll run (the poll handles the widening itself). Nothing changes while the selection is unchanged.

**WooCommerce "completed" orders** receive special handling: the system auto-allocates stock, creates shipments, applies any tracking information from the WC order meta (AST plugin), and transitions the shipments through to Shipped status.

**An order IMS sees for the first time already completed, shipped or delivered, or refunded.** This happens when an order was completed or refunded in WooCommerce before IMS ever saw it as `processing` (a counter sale marked completed straight away, or a despatch made by the previous system), when your Status Mapping maps a custom status onto Shipped, Completed or Delivered, and on the first reconciliation after go-live.

- **Where the first reconciliation starts.** After a first load that imported only open orders, the hourly reconciliation has no position of its own yet. It starts from the opening-stock instant (less the two-minute overlap) instead of walking the store's whole completed history, and the first load seeds that position when it finishes. If you later add a status to "Import order statuses", the next reconciliation reads that status's whole history once (only the added status, not the completed history again), even if IMS never turned any of its orders away. Only an install with no opening-stock instant on record (nothing loaded through the first-load apply) still reads the whole history on its first reconciliation.
- **Completed on or after the opening stock was taken.** IMS uses the instant the opening stock was extracted from Qoblex (the first-load manifest's `stockExtractedAt`, recorded once by the first-load apply). An order whose completion date (else its paid date, else its created date) is at or after that instant has left through the previous system and is not in the opening stock, so IMS books the despatch as one made outside IMS. It allocates, builds the shipment and ships it through the same path a WooCommerce completion uses, so on-hand goes down, the stock layers are consumed oldest first, the cost of sales is posted and the order becomes Shipped. Nothing is sent to the warehouse, and no warehouse order is ever created for it: the order is marked as settled outside IMS, which every warehouse push and both allocation sweeps respect. The stock level IMS pushes to WooCommerce is therefore the reduced one. A later WooCommerce `completed` for the same order changes nothing further. The activity log records `wc_import_first_seen_despatched` (INFO).
- **Completed before that instant, or no instant on record.** The opening stock already reflects the sale, so the order is recorded with its own status and no allocation, stock movement, cost or reservation (`wc_import_first_seen_historical`, INFO). If the instant is missing or an order's dates cannot be read, nothing is consumed. An install that was not loaded through the first-load apply has no instant, so first-seen completed orders there are recorded without touching stock, each with a WARNING in the activity log.
- **Not enough stock.** The despatch is not skipped, and it does not hold up the order sweep. The order is recorded, never sent to the warehouse, and listed under Sync > Exceptions as a refused completion; the withdrawal-sweep job (every 15 minutes) retries the despatch with a back-off: a row is checked again 15 minutes, then 1 hour, then 4 hours after the previous check, and daily after that, so about 17 checks fit in the 14 days. A check that finds nothing changed in what the despatch draws on skips the attempt: IMS compares the on-hand AND reserved quantities, per warehouse, of every component the order would reserve (kits and bills of materials are expanded the way allocation expands them). Nothing is reserved, released, synced or logged on a skipped check, and it does not count. An attempt is forced at least every 23 hours whatever that comparison says, and the comparison is only kept after an attempt that failed for want of stock (any other failure is tried again at the next check). The first check after stock arrives, or after other orders release their reservations, books the despatch and closes the entry. After 14 days (or 30 real attempts, a safety limit that the back-off does not normally reach) the entry is marked as given up and is no longer retried: receive the stock and ship the order by hand, or cancel it. An order that has no lines is retried in the same way, so that it is booked if lines appear; if none do, the text IMS records when it gives up says that the order has no lines (not that stock is missing). Sync > Exceptions shows that text. Add the lines with **Edit order** and update the order in WooCommerce to send the completion again (or fulfil it in IMS), or cancel it: a completion sent again books an order that has lines by now, also after IMS gave up, with fresh retry limits if the stock is short. If IMS has stock for only part of the order, the partial reservation and pending shipment are released and the order stays owed (same back-off and limits). A live read of the store that fails is also scheduled with the back-off.
- **The store reopens the order.** If, at a retry, the store shows the order cancelled or refunded, the entry closes and the order stays marked as settled outside IMS. If it shows the order back in processing, on hold or pending payment, IMS does NOT un-mark it: the store said the goods left, and a reopen (a payment dispute hold, an edit, a mis-click) does not prove they did not. The entry is parked under Sync > Exceptions as "store reopened - operator decision needed" (activity log `wc_import_first_seen_store_reopened`, WARNING), is NOT terminal: IMS re-reads the store about once a day. If the store completes the order again, the entry turns back into an ordinary owed despatch and the retry resumes with fresh limits; if the store cancels or refunds it, the entry closes (the fence stays). Later store events do not close it. The order stays fenced from the warehouse and from allocation until an operator presses "Confirm IMS may fulfil" on that row. The action asks you to confirm, then needs the sync permission and a fresh sign-in; IMS re-reads the store first and refuses if it now shows the order completed, shipped, delivered, cancelled or refunded. It clears the mark, closes the entry and records who did it (`wc_import_first_seen_outside_ims_fence_released`, WARNING). Check first that the goods have not already left: after the confirmation the warehouse may be sent the order. IMS posts no sales invoice for an order first seen completed, so raise one yourself if IMS ends up fulfilling it.
- **Limits of the completion date.** WooCommerce records no time for a status change. An order in a custom status that you mapped to Shipped or Delivered usually has no completion date, so IMS falls back to the paid date, then the created date, to decide whether it was despatched before or after the opening stock was taken. For an order paid long before it was despatched this can put it on the wrong side of that instant. IMS does not use the order's last-modified time instead, because any later edit moves it. Check such orders by hand.
- **Refunded.** The order is imported as Processing (not Cancelled, which would stop its refunds being recorded), with no stock allocated and never sent to the warehouse or allocated by the sweeps. The refund sweep then records the store's refunds against it, which raises the credit notes; once the full refund is recorded the order shows as fully refunded and holds no demand. If the store shows a completion date after the opening-stock instant, the goods are treated as despatched first (as above), and the refund restocks only what actually shipped. The activity log records `wc_import_first_seen_refunded` (INFO).
- **Invoices.** IMS queues no sales invoice for a completed, shipped or delivered first-seen order. Until the switchover the previous system raised it; after the switchover nothing does, so such an order's revenue and VAT are not posted by IMS: this is tracked separately.

This uses the same shared external-fulfillment path that future WMS plugins will use. WooCommerce does not bypass the IMS shipment model or dispatch stock directly at order level.

**A completion that cannot become a shipment is now reported, not swallowed.** There are three main reasons
IMS will refuse one, and they are handled differently because only the first clears by itself:

- **The order is on backorder** — there is no physical stock for IMS to consume, so nothing can be
  marked shipped. The webhook delivery is **retried**, because the refusal describes IMS stock at
  that instant and a receipt landing later is the fix. A warning is recorded against the order.
- **The shipment lines do not cover what was ordered**, net of refunds. The goods have already left
  the warehouse, so recording the smaller quantity would under-book stock movement and COGS
  permanently. Re-delivering the same order reaches the same conclusion, so the delivery is
  **acknowledged rather than retried**, and a warning naming the uncovered quantities is recorded
  against the order for someone to act on.

  This one is only decided **after the order's refunds have been read**. A delivery that carries both
  the completion and a refund — eight of ten shipped, two refunded, which is a complete dispatch —
  would otherwise be judged against demand that still counted the refunded units and be refused
  seconds before the refund was applied. The completion is therefore re-checked once the refund sweep
  for that order has finished, and only the second answer is recorded. If the refunds could not be
  read to the end, **or any refund that was read failed to apply**, nothing is recorded at all and the
  delivery is retried — a refund sitting in the store but not in IMS leaves exactly the same hole in
  the coverage check as one that was never read, and the failure is named in the delivery's own
  failure list.

- **The IMS order has no lines at all.** There is nothing to allocate or ship, so IMS does not mark
  the order shipped. The delivery is **acknowledged rather than retried** and the order is listed
  under Sync > Exceptions (see below).

Previously the first two took the same route and neither reached the caller at all: the store showed the order
as completed, IMS never created the shipment, the webhook was acknowledged, and nothing retried.

**An order still being built in the shop.** IMS does not create an order that is unpaid (or cancelled without ever being paid) and has no lines yet, for example one a member of staff is still typing into the WooCommerce admin. It is imported, with its lines, when WooCommerce next sends or lists it with lines on it or as paid.

### Webhooks (Recommended)

Webhooks deliver order changes to One Two Inventory in real-time, rather than waiting for the next poll. To set up:

1. In the **Orders** tab, find the **Webhook Secret** section
2. An administrator clicks **Generate Secret** — a random secret is created and saved immediately
3. **Copy the secret now** — it is only displayed once and cannot be retrieved later
4. Click **Setup Webhooks in WooCommerce** to auto-register the three required webhooks via the WC API:
   - `order.created` — imports new orders
   - `order.updated` — syncs status changes and refunds
   - `product.updated` — syncs product changes into IMS, unless product sync is switched off or the direction excludes WooCommerce to IMS; with sync off or IMS as product master the delivery is acknowledged and not imported

**Rotating the webhook secret.** Saving a new secret keeps the old one valid for **48 hours**, because every webhook already registered in WooCommerce keeps signing with the secret it was created with. After saving, click **Setup Webhooks in WooCommerce** again: it now also writes the new secret onto the existing webhooks (it no longer skips them), and once that has run nothing signs with the old secret. The helper plugin needs the new secret as well. After 48 hours only the current secret is accepted, so a webhook still signing with the old one is refused again.

**If the old secret leaked,** do not wait for the 48 hours: after saving the new secret, click **Revoke previous secret now** (next to the webhook secret in the WooCommerce settings, and it asks you to confirm). The old secret is refused immediately. Run **Setup Webhooks in WooCommerce** first so the existing webhooks sign with the new secret, otherwise their deliveries are refused too.

A delivery that keeps failing inside IMS (24 attempts) is not retried by WooCommerce, which was already told it arrived. It is shown under **Sync > Exceptions** as a dead-lettered store webhook delivery, where **Replay** re-queues it with its original payload.

Webhook deliveries are stored as soon as they arrive and processed within moments, rather than waiting for the next five-minute run of the **WooCommerce Webhook Inbox** job (that job stays as the backstop and drains anything left over). Deliveries received while sync is switched off are kept and imported once sync is back on, so nothing is lost across a pause.

Once the first webhook is verified, the sync page shows a "Last received" timestamp and the
**WooCommerce Reconcile** sweep becomes backup reconciliation rather than the primary route.
Webhooks and the sweep can coexist safely — order import is idempotent (duplicate imports are
silently skipped).

### Status Mapping

The **Status Mapping** tab controls how WooCommerce statuses translate to One Two Inventory statuses. Each WooCommerce status (e.g. `processing`, `on-hold`, `completed`) maps to an IMS status via a dropdown. Changes are saved automatically.

**IMS to WooCommerce** status pushes are automatic for:

| IMS Status | WooCommerce Status |
|---|---|
| Shipped | `completed` |
| Cancelled | `cancelled` |
| On Hold | `on-hold` |

Other IMS status changes are not pushed back to WooCommerce. This includes **Close without refund** on a partly shipped order whose invoice is gone: the IMS order becomes Completed but WooCommerce is not told (a `completed` would email the customer), and a later WooCommerce `processing` does not move the IMS order back. Releasing a hold in IMS is not pushed either: the WooCommerce order stays `on-hold` until you release it there.

The **Shipped** push fires when the order reaches Shipped in IMS — the last shipment on the order is shipped (in IMS or reported by the warehouse), or an operator sets the order to Shipped — and is sent **after** the shipment's tracking, so WooCommerce's completed email carries it. A partial shipment pushes tracking only.

The push is **queued with the shipment, not fired and forgotten**. It is saved in the same database transaction that marks the order shipped, attempted immediately after, and retried every 5 minutes by the `/api/cron/shopping-webhook-inbox` cron if WooCommerce is down or unreachable (8 attempts, about four hours). Every attempt re-reads the order from WooCommerce first. A job that runs out of attempts appears under **Sync > Exceptions**; fix the cause and press **Replay**. A shipment is never failed or rolled back because the storefront could not be reached.

**Split (multi-part) warehouse orders follow the same rule inside the helper plugin (1.3.1 or later).** Each despatched part is recorded on the WooCommerce order, but the plugin changes the order status (to `partial-shipped`, or to `completed` when the last part ships) only while the order is `processing` or `partial-shipped`. A `cancelled`, `refunded`, `on-hold`, `pending`, `failed` or already `completed` order, or one with any other custom status, keeps its status: the part is recorded, an order note says the status was left unchanged, and no customer email is sent. A store that runs a custom in-flight status can opt it in with the `oti_partial_shipment_status_eligible` filter, which must return the boolean `true` (any other value, including the string `'true'`, does not opt in). Plugin 1.3.1 must be installed on the store for this to apply; earlier versions change the status unconditionally.

**Which WooCommerce orders IMS will complete.** IMS completes an order WooCommerce still holds *in flight*: `processing`, any custom status your Status Mapping maps to an in-flight IMS status (Processing, Allocated, Picking or Packing), and our plugin's `partial-shipped` status for split orders. It leaves these alone, deliberately, and this applies to warehouse (Mintsoft) despatches as well as IMS shipments: `completed` (already done), `refunded`, `cancelled`, `on-hold`, `pending`, `failed`, an EU withdrawal status, and any custom status with no Status Mapping row (add a mapping for it if it should complete). A held order is retried for the retry window, so one that is put back to `processing` in time still completes; after that it appears under Sync > Exceptions. WooCommerce's own `cancelled`, `on-hold`, `pending`, `failed` and `refunded` statuses are always held, even if a Status Mapping row points one of them at an in-flight IMS status. If IMS cannot read the order's current WooCommerce status it does not complete it and retries. The completion is also retried (and held back) if the tracking push fails, so the completed email is never sent without the tracking; an order with no tracking to send is still completed. It is likewise retried when no WooCommerce connection is configured, and only counts as done once WooCommerce is completed, already completed, or finalised by hand. Each attempt is cut off after 2 minutes across all of its WooCommerce requests, and refuses to send the final status write if that time has passed or its job has been taken over, so a job older than 10 minutes means its sender has stopped. If the process that was sending a completion stops part-way, the job appears under **Sync > Exceptions** after about 10 minutes; press **Replay**, which re-reads the order first, so a completion that did land is not sent twice. One accepted limit: WooCommerce has no conditional update, so an operator edit made in the instant between IMS reading the order and writing `completed` can be overwritten. Before this change a warehouse despatch completed any order that was not already `completed`; refusing to resurrect cancelled, refunded or held orders is intended. Skips are recorded in the activity log as `wc_completion_skipped`, retries as `wc_completion_retry`.

**When IMS refuses a completed order.** If WooCommerce marks an order completed but IMS refuses to turn that into shipments because the shipment lines would not cover everything ordered (net of refunds), or because the IMS order has no lines at all, IMS acknowledges the notification (it will not be sent again), writes a `wc_completion_fulfillment_refused` activity entry and raises a row under **Sync > Exceptions** in **WooCommerce orders - completed in the store but not fulfilled in IMS**, naming the order and why. Put the shortfall right on the order or fulfil it in IMS. For an order with no lines, add them with **Edit order**, then update the order in WooCommerce so that the completion is sent again (or fulfil it in IMS); if the order should not exist, cancel it. A warehouse despatch of an order with no lines is not part of this: it fails as any despatch does and ends on the dispatch reconciliation list. The row clears by itself once the order is shipped, completed, delivered or cancelled, or if the store stops showing it as completed; there is nothing to acknowledge, and it is kept (never aged out) while it is open. A refusal that can clear on its own (for example a backorder) is not listed here: it is retried automatically.

**Cancelling, holding or releasing a hold in IMS** is queued exactly like the Shipped push: a `woocommerce/order.cancel`, `woocommerce/order.hold` or `woocommerce/order.release-hold` job is saved in the same database transaction that cancels or holds the order, attempted immediately after, and retried every 5 minutes by the same cron (8 attempts, about four hours, then **Sync > Exceptions**, where **Replay** starts again). It is only created when IMS itself makes the change: a cancellation or hold that arrived *from* WooCommerce (a storefront cancel, an EU withdrawal) is never pushed back. An order that is not linked to WooCommerce gets no job. Like completions, these retry (and dead-letter visibly) while no WooCommerce connection is configured, and they run whenever the WooCommerce plugin is enabled, even if inbound sync is off.

Every attempt, in this order:

1. **Re-reads the IMS order.** If it is no longer cancelled / on hold (you released the hold, or cancelled a held order) the job is dropped as *superseded*: it counts as done and sends nothing to WooCommerce. The check is repeated immediately before the write.
2. **Reads the WooCommerce order.** If the read fails, IMS does **not** write: it retries. (Before this change a failed read was ignored and the status was written blind.)
3. **Decides from what WooCommerce holds**, using your Status Mapping and the order state rules:
   - **`completed` or `refunded` are never overwritten**, however a Status Mapping row maps them. IMS leaves the order alone, records a **WARNING** in the activity log (`wc_status_push_left_alone`) saying that attempt did not change WooCommerce and the two systems may disagree, and the job counts as done. It is not an exception, so check those warnings if a cancelled IMS order still looks live in the storefront.
   - A hold is never pushed over a `cancelled` order.
   - **`partial-shipped` and the EU-withdrawal statuses are never pushed over automatically.** The job goes straight to **Sync > Exceptions** as *needs an operator*, with a message saying that attempt did not change WooCommerce: decide what a cancel or hold should mean for that order in the storefront and apply it there. Replay only re-checks the order.
   - An order whose WooCommerce status is literally `cancelled` (for a cancel) or `on-hold` (for a hold) is already done: nothing is sent. This is decided from the status itself, never from a Status Mapping row.
   - **A custom status you have mapped to the same IMS state** (for example a `voided` status mapped to Cancelled, when IMS cancels the order) is never treated as done and never overwritten: the job goes to **Sync > Exceptions** as *needs an operator*, because IMS cannot tell what your store does with that status. Resolve it in WooCommerce and press Replay. A custom status mapped to Cancelled when IMS *holds* the order is left alone with the WARNING described above.
   - A status IMS has no reading of (a custom status with no Status Mapping row) is retried; add a mapping and the push goes through. WooCommerce's own `processing`, `cancelled`, `on-hold`, `pending`, `failed`, `completed` and `refunded` are always read as themselves, even if a mapping row says otherwise (a `processing` order is always pushed, even if a row maps `processing` to Cancelled or On Hold; the same holds for completions, where `processing` is always treated as in flight).
4. **Writes the status**, unless the attempt's 2 minute deadline has passed, the job has been taken over, or IMS no longer wants it.

**Releasing a hold in IMS reaches WooCommerce too.** There is currently no button that takes an order out of On hold; this runs when the order's status is changed through the server action (any path that moves it from On hold to Processing, Allocated, Picking or Packing). When that happens a `woocommerce/order.release-hold` job is saved in the same transaction, attempted immediately after, and retried exactly like the cancel and hold jobs above (same 8 attempts, same re-reads, same Sync > Exceptions and Replay). Before this, a hold that had already reached WooCommerce stayed on-hold in the store for ever. It is created only when IMS itself releases the hold: a release that arrived *from* WooCommerce (the store reporting the order paid) is never pushed back, and an unlinked order gets no job. The job moves a WooCommerce order from `on-hold` to `processing` and from nothing else:
- **Only a hold IMS put there itself is released.** The store order must be `on-hold` AND IMS must have a record that its own on-hold push landed (the WooCommerce sync-log row that push writes for that order). WooCommerce also holds an unpaid order on its own (bank transfer, cheque), and `processing` means *paid* to WooCommerce (customer email, and possibly the warehouse), so such an order is never released automatically: the job goes to **Sync > Exceptions** as *needs an operator* saying IMS has no record of the hold.
- **Only IMS's most recent status push counts.** The hold must be the newest status IMS successfully pushed for that store order. If IMS held, then released, and WooCommerce later put the order on hold itself, the old hold is not proof, and the release goes to **Sync > Exceptions** as *needs an operator*.
- **A completed or delivered order whose store order is still on hold** (for example after a completion that was dead-lettered) gets a `processing` push from the release, so the customer receives a processing email.
- WooCommerce already `processing` (the hold never landed, or the store released it first): done, nothing is sent.
- **`completed`, `refunded` or `cancelled`**: never touched, however a Status Mapping row maps them. A **WARNING** (`wc_status_push_left_alone`) is logged and the job counts as done.
- **Any other status** (`pending` or `failed` because the order is unpaid, `partial-shipped`, the EU-withdrawal statuses, or a custom status): never pushed over automatically. The job goes straight to **Sync > Exceptions** as *needs an operator*, with the status named; IMS does not change WooCommerce.
- If you hold the order again or cancel it before the job runs, the job is dropped as *superseded* and sends nothing. If you ship it (or it is completed or delivered) first, the release still runs, so the store leaves on-hold before the Shipped push. A hold followed quickly by a release is safe: the release waits for the hold's request if one is in flight (one status write per order at a time), so WooCommerce ends on `processing`, never stuck on-hold.
- The PUT must be confirmed by WooCommerce's own answer: a reply that does not show `processing` is not counted as done and is retried. While the outbound-write hold is on, the release is shadowed (no job is saved) and a job queued before the hold is left untouched.

**One status write per order at a time.** Completion, cancel and hold jobs for the same order never run at the same moment: a job waits (untouched, no attempt used, picked up by the next 5 minute cron run) while another status job for that order is in flight, so a delayed hold can no longer land after a later cancel. Each job is claimed only when its attempt is about to start, and a cron run stops claiming new jobs after 4 minutes (the rest wait, untouched, for the next run), so a long queue behind a slow store can never leave a live job looking abandoned. Only a live job (inside the 10 minute lease) holds an order back; a dead sender never blocks it for ever. If IMS changes its mind while a write is in flight (a hold released, or a held order cancelled), that job is not reported done: it is retried, finds itself superseded, and the job for the latest status re-reads WooCommerce and writes it.

**Writes are confirmed.** A WooCommerce answer that is not an error is not enough: the order it returns must carry the requested status. If a store plugin rewrites or rejects the transition and still answers 200, IMS records nothing as pushed, logs `wc_status_push_unconfirmed`, and retries (the retry re-reads the order, so a status that did reach the target is recognised and not sent again); after 8 attempts the exception reads "WooCommerce answered with status X instead of Y". The same confirmation now applies to the `completed` push.

The *needs an operator* message names the actual cause: a part-shipped order, the EU-withdrawal status (submitted or approved), or a custom status your Status Mapping reads as the same state IMS is pushing.

If the process that was sending a cancel or hold stops part-way, the job appears under **Sync > Exceptions** after about 10 minutes with a message that it is **not known whether WooCommerce changed**: check the WooCommerce order first, then press **Replay**, which re-reads both systems, so a push that did land is not sent twice.

Accepted limits: WooCommerce has no conditional update, so an operator edit made in the instant between IMS reading the order and writing the status can be overwritten; and if a write times out, WooCommerce may have applied it anyway (the retry reads the order first, so it will not repeat it). Cancelling or holding in WooCommerce can fire WooCommerce's own emails (the on-hold email goes to the customer; the cancelled email goes to the admin by default): this depends on your store's plugins and is not verified here.

Activity log: retries are recorded as `wc_cancel_retry` / `wc_hold_retry`, giving up as `wc_cancel_dead_lettered` / `wc_hold_dead_lettered`, a dropped job as `wc_status_push_superseded`, an unreadable status as `wc_status_push_skipped`.

### Tracking Sync (IMS to WC)

Shipment tracking is pushed back to WooCommerce when:

- a shipment is first shipped in IMS, or
- tracking on an already-shipped shipment is edited later in IMS

The WooCommerce connector writes AST-compatible order meta to `_wc_shipment_tracking_items`, matching the same tracking source that IMS already reads inbound for completion and delivery-status flows.

Behavior notes:

- Tracking is pushed per shipped shipment where shipment records exist
- Current fulfillment is shipment-based. Historical order-level tracking fallback exists only for older records that pre-date shipment rows.
- Re-saving the same tracking is idempotent and does not intentionally create duplicate upstream entries
- Reflected WooCommerce `order.updated` webhooks from IMS-originated status/tracking pushes are explicitly suppressed

#### Retrying lost tracking pushes (off by default)

If IMS stops between saving a shipment and pushing its tracking to WooCommerce (a partial shipment, a tracking edit), the tracking would otherwise never reach the order. When the setting `wc_tracking_reconcile_enabled` is `true`, the 5-minute inbox job looks at orders shipped or edited in the last 72 hours that have no tracking push newer than the shipment, and pushes their tracking again (at most 25 orders per run; one that failed in the last 15 minutes waits). It writes nothing when WooCommerce already has the same tracking, and it leaves an order alone when WooCommerce already shows it as completed, cancelled, refunded, failed or trashed. Every push goes through the same outbound hold as any other tracking write, so nothing is sent while writes are held. The setting is off by default and has no checkbox yet: it is switched on by an administrator in the settings table.

#### Tracking provider mapping (off by default)

Advanced Shipment Tracking (AST) builds the customer's tracking link and branding from a provider slug such as `royal-mail`. By default IMS writes the courier's display name instead, which AST cannot resolve, so the link may show as plain text.

Tick **Map couriers to tracking providers** under **Sync > WooCommerce > Order Sync** (setting `wc_ast_provider_mapping_enabled`) and the tracking item IMS writes carries the AST provider slug instead:

- A courier in the warehouse courier table (Royal Mail, Parcelforce, Evri, DHL Express, UPS, Spring Global) is written with its slug. Spring Global is written as `usps`, the provider the store's Advanced Shipment Tracking resolves it to (it has no Spring Global provider of its own). The name must match the table exactly, including capitals and brackets: there are no aliases and no partial matches.
- An order the FedEx label plugin has labelled (it carries a `_fedex_tracking_number`) is written as **FedEx**, and an order forwarded to Click & Drop is written as **Royal Mail**, whatever courier name the warehouse reported. FedEx wins if an order has both. On an order with several shipments the label applies only to the shipment it identifies: the FedEx tracking number matches only that shipment's number, and a shipment with a table courier (for example UPS) keeps its own provider.
- A courier that is not in the table (Palletline, Local Collection, anything new) is written exactly as before, and each one is counted in the activity log as `wc_tracking_provider_unmapped` with the courier name, so you can see what is missing. IMS never guesses a provider.

If IMS cannot read the setting, it behaves as if it were unticked (the tracking is written as before and the failure is logged as `wc_tracking_provider_setting_unreadable`); tracking is never held up by it.

With the box unticked (the default) nothing changes: the tracking written to WooCommerce is identical to what IMS wrote before this setting existed. Turning it on affects tracking written from then on; an order whose tracking was already written is rewritten with the slug the next time its tracking is pushed. Like every WooCommerce write, it goes through the outbox and is held while WooCommerce is shadowed.

This does not change the customer's despatch email. That email is WooCommerce's own Completed email, sent when the order becomes completed; IMS writes the tracking first and completes the order afterwards, so the tracking is on the order when the email goes out. AST does not send anything when tracking is only written as order data. Tracking added to an order that is already completed does not trigger a new email. That the email renders the tracking correctly is still to be confirmed with a test order on the stage store. Partial shipments go through the companion plugin's partial-shipment route, which records the tracking number only and carries no provider.

#### TrackShip re-fire (off by default)

The customer-facing tracking page and the shipment-status e-mails stay with WooCommerce, Advanced Shipment Tracking and TrackShip: IMS stores the tracking and writes it onto the order, and never talks to TrackShip or sends the customer anything about it. TrackShip registers a shipment when an order completes, but that trigger has no retry of its own. An order that completes while the store's cache serves a stale read of its tracking is dropped for good: it has a tracking number but no TrackShip shipment, so there is no tracking page and no shipment-status e-mail. The old woo-mintsoft plugin found those orders and fired TrackShip again; IMS can now do the same.

**Before you switch it on, install the onetwoInventory Helper plugin 1.4.0 or later on the store** (this is a change to the store's WooCommerce plugin: deploying it needs the owner's explicit OK, and the IMS release does not deploy it) (Sync > WooCommerce shows where to download it). The re-fire goes through a new signed route in that plugin, `POST /wp-json/oti/v1/order/{id}/trackship-refire`, signed with the same webhook secret as the partial-shipment route. The request is signed over the timestamp, method, path (so the order id) and body with a single-use nonce, and is refused outside a 5 minute window. Each missing tracking number is judged separately: the route refuses an order only when every missing number was despatched more than 7 days ago or has no usable despatch date, and fires when a recent one is missing (TrackShip's action is order-wide, so an old missing number on the same order is re-registered with it), and IMS re-checks the 7-day window at the moment of sending, so a delayed or replayed job cannot fire late. The route compares TrackShip's shipment rows with the order's tracking numbers and, only for a number TrackShip holds no shipment for (or one still pending after an hour), fires TrackShip's own `send_order_to_trackship` action, the call the plugin made. An order TrackShip already holds is left alone, so asking again is harmless. Until the plugin is updated, each look fails with a message naming the version and is retried.

Set the setting `trackship_refire_enabled` to `true` to turn it on (anything else, or no value, is off, and while it is off nothing is looked at, queued or sent). The sweep runs inside the existing **WooCommerce Webhook Inbox** job (every 5 minutes):

- Every shipped, tracked WooCommerce order gets a re-fire record. Its first look is an hour after despatch.
- A look that finds TrackShip already holds every shipment ends the record (covered). A look that fires TrackShip waits at least an hour for TrackShip's own background job before the next.
- **Back-off, per order:** the wait between looks is 5 minutes, then 10, 20, 40 and so on, doubling up to a cap of 24 hours. The wait is kept in the database, so a restart does not reset it.
- **7-day window:** only orders despatched in the last 7 days are looked at. After that the parcel has arrived, and registering it again would e-mail the customer about a delivery they already had; the record is closed.
- An order still unregistered after 5 looks (usually a courier TrackShip does not take, or a TrackShip account fault) is reported once in the activity log as `trackship_refire_stuck`. IMS keeps asking, less often each time, until the window closes.

From the Mintsoft step of the switchover this sweep also takes over what the old bridge plugin's `/trackship/reconcile` did: each tick scans in passes of 50 orders (up to 4 passes) until it has caught up, so a backlog is worked off in a few ticks.

Like every WooCommerce write it goes through the outbox and is held while WooCommerce is shadowed: nothing is sent, the look is recorded as a shadow and is not spent. A failed request is retried (8 attempts, then **Sync > Exceptions**, where **Replay** asks again) and the order is not asked a second time while that job is waiting. Activity log: `trackship_refired`, `trackship_refire_retry`, `trackship_refire_dead_lettered`, `trackship_refire_stuck`.

### Withdrawal outcome written back to the store (off by default)

At the Mintsoft step of the switchover IMS takes over from the old bridge plugin the writing of what it did with a customer's EU withdrawal request onto the WooCommerce order: an admin order note (request received and the order put on hold, approved and cancelled, or the hold or cancellation failed) and, for a request that arrives after the goods have gone, the **rejection** of the customer's request through the withdrawal plugin (the order is a return). It is off unless the setting `wc_withdrawal_outcome_enabled` is `true`, it is held until the Mintsoft step's live-from time has passed (the writer checks that time itself, whatever the hold-enforcement setting says), and it needs the onetwoInventory Helper plugin 1.5.2 or later (deploying the plugin needs the owner's explicit OK). Each outcome is written once: a repeated webhook adds no second note. If the note cannot be written the withdrawal itself is still handled and the failure is logged as `wc_withdrawal_outcome_failed`. An approval that arrives after despatch is only noted, never turned into a rejection. A customer request filed before IMS's first outcome post is not known to the plugin, so its rejection raises an operator task ("reject the request in WooCommerce by hand") instead of being sent; a later request on the same order raises its own task even if an earlier one was closed.

### EU withdrawal requests

If your store uses the EU order-withdrawal button plugin, IMS follows its statuses (the defaults are `pending-wdraw` for a submitted request and `withdrawn` for an approved one; the names can be changed in settings if your plugin uses others):

- **Request submitted** — the order goes **On Hold** in IMS and shows a **Withdrawal hold** badge. IMS will not send it to the warehouse.
- **Request approved** — the order is cancelled, and nothing from the storefront can move it afterwards. If part of the order has already shipped, it cannot be cancelled and stays open: see [finishing a partly shipped order](sales.md).
- **Request rejected** — the storefront puts the order back to its earlier status, but IMS deliberately **keeps the hold** and writes a warning to the activity log. There is **no automatic release**, because releasing would put the goods back on the pick line off a customer-facing status change. Release it yourself with **Release withdrawal hold** on the order, then move it back to Processing. Until then the order cannot be marked as shipped. If all of it has already left in parcels, release the hold and then use **Mark as shipped**.
- **Already shipped** — a withdrawal is then a return, not a hold or a cancellation. IMS leaves the order's stage alone and writes a warning to the activity log; handle it as a refund and return.

Orders held for a withdrawal are re-checked every 15 minutes by the **WooCommerce Withdrawal Sweep** job (Settings > System > Scheduler), so a request is not missed if a webhook is lost. If a withdrawn order's shipment is later reported by the warehouse, it appears under **Sync > Exceptions** marked **Withdrawal standing** until the withdrawal is resolved.

**If the withdrawal plugin is not active on the store**, WooCommerce does not know the withdrawal statuses and refuses any order query that names them. IMS therefore checks the store's registered order statuses once per run (a read-only request) and leaves the unregistered withdrawal statuses out of the poll and reconciliation, so orders keep importing. It writes a **WARNING** to the activity log (at most once every six hours) naming the missing plugin and saying that withdrawal requests are not seen until the plugin is active, and it remembers that the statuses were skipped. The first run after the plugin is active again first reads every order currently in a withdrawal status, with no date limit, and imports each one the normal way (so an order already withdrawn is picked up whatever its age), and only then forgets that the statuses were skipped. If that read fails, the run is held and tried again next time. One accepted limit: that read finds only orders still in a withdrawal status; an order whose withdrawal was rejected during the gap is picked up by the ordinary sweep because its modified date is newer, and an approved one is still in the withdrawn status when the read runs. This only ever applies to the two withdrawal statuses: if a status you ticked under "Import order statuses" (or `completed` on the reconciliation) is not registered in WooCommerce, the run is refused with an error naming it. If IMS cannot read the store's registered statuses, it changes nothing and behaves as before.

## Product Sync

The **Products** tab controls bidirectional product synchronisation.

### Direction

- **WC to IMS** — product changes in WooCommerce are imported into inventory (name, description, images, weight, dimensions, GTIN, HS code, country of origin)
- **IMS to WC** — product changes in One Two Inventory are pushed to WooCommerce (name, prices, barcode; never the status, see [Product status](#product-status)). **This happens only when product sync is enabled AND the direction is IMS to WC or Both.** With product sync off, or with the default direction *WC to IMS* (WooCommerce is the product master), creating, editing or importing a product in IMS writes nothing to the storefront, so an edit in IMS cannot clear a live sale price. Archiving is the one exception (see *Archived products* below). The settings are read again immediately before the write, so turning sync off stops every push that has not yet been sent. **Accepted limit:** a request already past that last read completes, so a push in flight at the moment you turn sync off may still land once. If either setting cannot be read, nothing is pushed. **Never descriptions or pictures:** those are written in WooCommerce and flow one way, WooCommerce to IMS to the warehouse (see *Product content* below). An earlier version also pushed the description, and because IMS fills it from the storefront's short description that overwrote the storefront's long description; that is removed
- **Both** — sync runs in both directions

### What Syncs

**WooCommerce to IMS:**
- Product name, description (HTML stripped), image URL
- **Product content** (see below): short description, long description and the picture references
- Weight and dimensions (length, width, height)
- GTIN/barcode from WooCommerce's `global_unique_id` field (only written if the IMS barcode field is empty)
- HS code, country of origin and customs description from WooCommerce's native customs fields, falling back to the older product attributes per field (a store value replaces a differing IMS value; a field the store leaves out, or sends in a form IMS cannot use, keeps the IMS value; a field the store explicitly empties is emptied in IMS only when the store's hs-code-woo plugin has also recorded it as cleared (WooCommerce reports a never-filled and an emptied field identically, so an empty value alone changes nothing), no other source fills it, and the change is logged on the product; a variation that inherits a filled parent value is not emptied while the parent keeps it, but when the store clears the parent's field the variations that held that value by inheritance (IMS records this at each import) are emptied too, and a variation with a value of its own is left alone; barcodes are never emptied)
- **Categories** — the WC product-category tree is mirrored into IMS. Each WC category becomes an IMS reporting category with its WC parent chain preserved (so `Apparel > T-Shirts > V-Neck` arrives as a 3-level path). If the store marks a **primary category** (the SEO plugins Yoast and Rank Math record one), the product is linked to that category, provided it is one of the product's own categories and has been mirrored; otherwise it is linked to its **deepest** WC category. Variations take the category of their parent product. The mirror is cached for 5 minutes so per-product webhooks do not re-fetch the whole tree. If the WC categories endpoint is unreachable — or the category list cannot be read to its end — the product's existing category link is left alone rather than wiped or linked to a partial tree.
- **Shops with translations (Polylang)** — IMS takes categories from one language of the shop, the **source language** (English, `en`, unless the `wc_source_language` setting names another; no screen edits that setting, an administrator sets it in the database, and a change is picked up within 5 minutes).
  - Only the source language's categories become IMS categories. A category of another language stands for its source-language category, so a product that carries only German categories, or has a French primary category, still lands in the right one.
  - A translation with no source-language category behind it, and a category with no language on a shop whose other categories have one, is left out. A product with only such categories keeps the category it has. A source-language category placed under such a one is left out too, with everything under it: correct its parent in the shop.
  - If **no** category is in the source language, the setting is wrong: nothing is created, product categories are left as they are, and the activity log shows an error.
  - A product in another language is never **created** by the product pull or a product webhook (the pull logs how many). An IMS product that is already there is updated as before.
  - A shop without translations is not affected.
  - Categories that were made from translations before are removed with `tsx scripts/cleanup-translated-wc-categories.ts` (run by an administrator on the server). It only reads the shop, and on its own it only prints what it would delete. **Read that list**: a category made in the product form or by a CSV import and never used looks the same as one the shop sync made. The printout ends with a code; `--apply <code>` deletes exactly that list, and refuses if the list has changed since. It keeps a category that has products, has a category under it that stays, is named in a setting (such as a purchase order minimum margin), or was created or changed by a person; the printed list says why for each. It refuses to run if the shop's category list cannot be read completely.
- Variable products: all variations are synced as child VARIANT products linked to the parent

**Product content.** The short description, the long description and the pictures are kept in a separate hub copy beside each product (one row per product or variation), as plain text and as picture *references* — an address, the picture's WooCommerce id and last-modified stamp, and a checksum of the reference; the picture bytes are never copied. A re-import of unchanged content writes nothing, and a change is detected field by field. **A field WooCommerce sends empty is kept, not cleared**, so an emptied description in the store does not erase the copy IMS holds (the same rule as the trade fields); removing a description on purpose has to be done in IMS's copy once the editing screen exists. A WooCommerce variation has only a description and one picture, so its short description stays empty. From the hub copy the content goes on to Mintsoft; see [Warehouse (Mintsoft)](warehouse.md).

**Removing a picture.** The product image shown in IMS is cleared when WooCommerce says the product or variation has no picture any more (an empty picture list, or a variation with no image) **and** the image IMS holds is the one the last import took from WooCommerce; the stored picture reference is forgotten with it, the one exception to the rule above. An image you entered or imported in IMS yourself is kept, and so is every image when the store's data leaves the picture field out. A product imported before IMS kept picture references has nothing to show where its image came from, so it is left for you to clear.

**Removing a picture.** The product image shown in IMS is cleared when WooCommerce says the product or variation has no picture any more (an empty picture list, or a variation with no image) **and** the image IMS holds is the one the last import took from WooCommerce; the stored picture reference is forgotten with it, the one exception to the rule above. An image you entered or imported in IMS yourself is kept, and so is every image when the store's data leaves the picture field out. A product imported before IMS kept picture references has nothing to show where its image came from, so it is left for you to clear.

- Variation attributes are synced for the options panel

**Products IMS could not import.** If a WooCommerce product cannot be imported for a reason a retry will never fix (its GTIN belongs to another IMS product, its WooCommerce id is mapped to another IMS product, a product-structure conflict, or too many variations), the sync moves on so the rest of the catalogue keeps syncing, and logs one error naming the SKUs. IMS remembers those products (up to 5,000; if the list is ever full, the sync carries on, logs an error naming the extra products and keeps them in a separate overflow record, and those need a re-save in WooCommerce once fixed). On every product sync run it fetches up to 20 of them directly from WooCommerce, least recently tried first, and imports any whose conflict is gone, so once you have fixed the duplicate or the mapping in IMS you do not need to re-save the product in WooCommerce. A product that is still in conflict stays on the list quietly; one that no longer exists in WooCommerce drops off it. A product that is **Archived in IMS and not published in the shop** (draft, private, pending or in the bin) is not imported by this re-attempt: it drops off the list and off the Sync Exceptions page, and the activity log names it. If you publish it in WooCommerce again, the next product sync imports it and reports the conflict again if it is still there. The same rule applies to the product webhook and to the products a sync reads because they changed in WooCommerce: an Archived, unpublished product is not imported (so editing its draft does not report the conflict again, and other shop edits to it do not reach IMS through the product sync either), and the activity log names it. A re-attempt that fails for a passing reason (a store or database error) never holds up the product sync; it is counted, and after five failures in a row the activity log raises a warning. If more are waiting than one run takes, the activity log says how many were left for later runs.

**There is a supported size for a variable product: 1,000 variations.** A product's variations are
read in full *before* anything is written, and then applied in a single transaction, so a failure
anywhere leaves the catalogue exactly as it was. That transaction has a budget, and 1,000 variations
is what fits inside it. A larger product is **refused before the first write**, naming the count —
importing part of a product and reporting success would leave the catalogue silently incomplete. The
remedy is to split the product in WooCommerce; raising the limit means raising the write
transaction's budget with it.

Two related refusals come from the same place, and both are retried rather than needing a person. If
reading a product's variations takes longer than **five minutes**, the import gives up and comes back
later, so a slow store cannot leave a webhook in flight long enough for a second worker to pick the
same one up. And if the store serves **fewer variations than it says the product has**, the import is
refused rather than applied — a truncated variation list applied as if whole is the silent
incompleteness this connector exists to avoid.

**How the connector decides it has read a whole list.** Every paged read here ends on an **empty
page**, never on what the response headers say — variations, categories, tax rates and refunds, and
now the four bulk walks as well: the **product sync**, the **order import sweep**, the **historical
order import** and the **initial import**. A store that does not send a page count is
indistinguishable from one reporting a single page, and `per_page` is a request rather than a grant,
so a store that answers with its own smaller page size does so with no error at all. Ending on
either would silently import the first page of a list and report it as the lot. Each walk also has a
page ceiling so that a store ignoring the `page` parameter is not asked for ever; reaching that
ceiling is reported as an incomplete read, not treated as the end of the collection.

**A page that could not be read is the other kind of incomplete.** Ending on an empty page answers a
question about the *tail*. A page whose fetch fails after its retries is a hole in the *middle*, and
reaching an empty page later says nothing about it — so the two order backfills stop on the first
unread page rather than skipping past it, and record which page it was. Stopping is also what keeps a
store outage cheap: a walk that skipped would work its way through the whole page ceiling, three
attempts and a two-minute timeout at a time, to reach a conclusion the first unread page had already
settled.

The four bulk walks are the ones with something to lose from getting this wrong, because three of
them **move a cursor**. A read that did not cover the collection but looked clean would advance the
product or order sync cursor past everything it never asked for, and nothing re-reads behind a cursor
— so an incomplete walk is recorded as an **error**, which is exactly the condition those cursors
already refuse to advance on. The initial import goes further: an incomplete read **fails the pass
outright**, because that pass is what unlocks ongoing live order sync, and a backfill cut short at its
first page has still "imported at least one order".

**When the order or product sweep runs out of ceiling, it carries on from where it got to.** Both sweeps read
oldest-modified first, one keyset window at a time (every request is page 1 of "modified after this point", so an item
edited while the sweep runs cannot shift the pages and hide another item). If the window holds more items than the page
ceiling covers, the run moves the cursor to the newest point it fully read (less a safety margin of about an hour, so
items sharing the same modified second are read again) and records a WARNING in the activity log; the next run
continues from there, and the backlog clears over a few runs. It does this only when the items came back in ascending
modified order; if no progress is possible (more orders within that margin of one modified time than the ceiling
covers), it is raised as an ERROR naming the stuck cursor, because retrying then rebuilds the identical window: narrow
the window so the cursor can advance, or raise the ceiling for that store. Re-reading the margin is harmless: product
and order imports are idempotent (they update the item IMS already holds).

**Products that share a modified second, and bursts.** The product sweep reads a crowded window in the unique id order
(so no product sharing a modified second with others can be dropped), sizes the window from the store's own count for it
(one cheap count request, not a full page), and widens it again once it is sparse. A bulk edit or import is therefore
paged through over one or several runs, each run moving the cursor forward with a WARNING. The limit is about 50,000
products stamped in one single second, which cannot be read inside the page ceiling: raise the ceiling for that store.
A window that fits in a single page is checked with one count request; a window of several pages is always read a
second time, because a product trashed or edited out of the window between two pages shifts the later pages. The one
case that can still hide a product is a balanced one: during a crowded-window read, one product leaves the window and
another is created or edited into it at the same moment, so every count still agrees. That product is read by the
next full reconcile after it is next edited; re-saving it in WooCommerce stamps a new modified date.

**WARNING `wc_product_sync_window_count_mismatch`.** A crowded window held fewer distinct products than the store counted
for it. It is informational (products edited or trashed while the window was being read explain it); nothing was held
back. If it appears on every run, run a manual product reconcile.

**A product with no readable modified date is still imported.** WooCommerce can hold products whose modified date was
never set (drafts created by script or migration). The sync imports them, does not hold the cursor for them, and writes
one WARNING (`wc_product_sync_unplaceable_modified`) naming their ids. They are read again by every full walk. To
stop the warning, open each named product in WooCommerce and save it, which stamps a modified date. If a whole page of
products has no readable date, the run raises the ERROR `wc_product_sync_unordered_read` and falls back to the plain full
read for that run (see below); the same re-save clears it.

**A store that ignores the requested order is reported, and the run still completes.** If the product sync receives
products that are not in ascending modified order (a plugin that forces its own product sort, or a site whose local and
GMT modified dates disagree by more than an hour), it raises an ERROR (`wc_product_sync_unordered_read`) and falls back
for that run to the plain full read from the cursor (offset pages in id order, no partial advance), so product sync keeps
working. This read is the one product sync used before the keyset walk, so it has the same limit: a product trashed while
it runs can be missed until it is next edited, and a plugin that rewrites every product query changes this read too. To
clear the ERROR: disable the plugin that overrides the product sort order, or re-save the affected products so their
modified dates agree. If the plain full read itself runs out of ceiling, the stall ERROR above applies (narrow the window
or raise the ceiling).

**A historical import that did not read its whole window says so.** That job has no cursor to hold, so
the notification is the whole remedy — it reports as *incomplete* rather than complete, and tells you
to re-run the same dates.

### Label fields: manufacturer and origin

The product import copies the shop attributes `pa_manufacturer` and `pa_manufacturer-city` into **Manufacturer** and **Manufacturer city** on the product page. They are read only: nothing in IMS edits them or writes them to the shop. Only the product in the shop's source language (English by default) is read. An attribute removed in the shop is cleared at the next import of that product.

The scanner app prints these, with the country of origin, on the product label. A variant without its own value uses its parent's. The label never states a guessed origin: where the shop had none, the import stores China (CN) for customs, and that stand-in is left off the label.

**After the upgrade, run one full product sync.** The normal sync, and **Sync Products Now**, read only what changed in the shop since the last run, so products that have not changed stay without these fields, and an origin of China stored before the upgrade is not printed until the shop's answer confirms it. To make the next product sync read the whole catalogue: under **Sync > WooCommerce > Product Sync**, add an unused SKU to **Never create these SKUs from WooCommerce** and save, then remove it and save again.

### Product status

A product import makes a product **Active** when it is published in the store and **Draft** otherwise. A product set to **EOL**, **Archived** or **Component** in IMS keeps that status until it is changed in IMS. A variation takes its parent's status while the parent is not Active, unless its own status is stricter; the import records what the variation itself is set to (see [Variations follow their parent](inventory.md#variations-follow-their-parent)).

The product push never sends a status, so **Draft** and **Active** changed in IMS do not reach the shop in any direction. The only statuses IMS writes are for archived and Component products (below).

### Products the pull must never create

Some WooCommerce products are kept out of IMS on purpose. In **Sync > WooCommerce > Product Sync**, the box **Never create these SKUs from WooCommerce** takes one SKU per line (commas also separate; a JSON array is accepted), saved with **Save Settings** under the setting `wc_product_pull_excluded_skus`.

- The product pull and the product webhook will not create an IMS product for a listed SKU. A listed variable product is skipped with all its variations; a listed variation is skipped on its own while its siblings import.
- Matching is exact after trimming spaces and ignores case.
- It stops **creation** only. A product that already exists in IMS keeps being updated, so removing a product from IMS is a separate step.
- A skipped item counts as skipped, not as an error, and does not hold the sync position. Each run that skipped anything writes one info line to the activity log with the count.
- An empty box changes nothing.
- Removing a SKU from the list clears the product sync position, so the next pull is a full walk and imports it. Changes take effect from the next pull; a pull already running uses the list it read. If a SKU that such a pull skipped (or started with) is removed before it finishes, it does not save its sync position, so the next pull is a full walk.

### GTIN and MPN (flag, default OFF)

By default IMS pushes the barcode to WooCommerce's GTIN field whenever it is all digits, and pushes no part number. Setting `product_identifier_split_enabled` (**Sync > Products > Split product identifiers (GTIN / MPN)**, off by default) changes the IMS-to-WooCommerce write only: the GTIN field is then sent only for a real GTIN (valid length and check digit, fewer than four leading zeros), so a zero-padded counter such as `00000287` is no longer sent there, and the product's MPN is written to Yoast's product identifier **MPN** field (`wpseo_global_identifier_values`, or `wpseo_variation_global_identifiers_values` for a variation). WooCommerce itself strips letters from the GTIN field, which is why the part number cannot live there. The same switch governs the Mintsoft EAN/UPC write; see [Warehouse (Mintsoft)](warehouse.md) and [Barcode versus MPN](inventory.md#barcode-versus-mpn). Importing from WooCommerce is not changed by it.

### Tariff codes from WooCommerce (US HS code and per-country codes)

The product import also copies two sets of tariff codes that WooCommerce holds, into their own read-only fields on the product: the **US HS code** (the `pa_us_hs_code` attribute) and the **per-destination codes** the duty plug-in captured (`_dutify_hs_codes`, one code per destination country). They are kept **separately** from the product's own **HS code**, which stays the store's approved code (copied from the `hs_code` attribute as described above) and which IMS never overwrites from these. They follow WooCommerce on every import: a changed code updates, and a code removed in WooCommerce is cleared. IMS does not calculate or correct any of them, and nothing in IMS edits them.

### Archived and Component products

Archiving a product in IMS, or setting it to **Component**, writes its status (and nothing else) to the shop, whatever the product sync direction is. Such a product stays a draft in the shop (a variation: private): if the shop later shows it as published, IMS switches it off again and notes this in the activity log (the limits are in the linked section). A product the shop does not have is not created. See [Archiving and Component switch the product off in the shop](inventory.md#archiving-and-component-switch-the-product-off-in-the-shop).

### What the connector will NOT change

WooCommerce models two product shapes (`simple`, `variable`); IMS models six. A WooCommerce type is therefore an *absence* of information about everything else IMS knows, never an assertion that the product has none — so the import may set a product's type only when the existing IMS row is **SIMPLE**. On any other type the type write is dropped and everything else in the payload (name, price, images, dimensions, trade fields, category, WooCommerce mapping) still applies:

| Existing IMS type | Why the connector may not change it |
|---|---|
| KIT / BOM | Composition is IMS-owned and WooCommerce cannot express it. Flattening to SIMPLE left the component rows in place and stopped in-flight orders expanding into components |
| VARIABLE | Other rows carry its id as their `parentId`, and a parent must be VARIABLE. Flattening it orphans its children and leaves its option rows behind |
| VARIANT | A variant must stay attached to a variable parent. The import writes `type` but never `parentId`, so a detach would leave a SIMPLE row still carrying a parent |
| NON_INVENTORY | Means "not stock-tracked" (a service or fee). Converting it silently gives it stock levels, allocation and COGS |

A brand-new product still takes its type from WooCommerce: a row that does not exist yet has no structure to protect.

Two further refusals apply to rows the table above allows the connector to change:

- **A product that is in use is not restructured.** Before turning a SIMPLE row into a variable parent, or into a variation of one, the import runs the same checks the product editor runs: a product carrying stock, reserved stock, or open sales / purchase / manufacturing / stock-transfer documents is left exactly as it is. The exception row names what is blocking it — "stock on hand (5.00)", "1 open sales order line" — so the fix is the same one the editor would ask for. The structural write itself re-asserts that condition, so an order placed or stock received *while the import was running* still refuses the change rather than sneaking past a check that had already been answered.
- **A product that is already somebody's variation never becomes a parent.** If the IMS row carries a parent of its own, no variations are attached to it, whatever its type currently says.
- **A product that already has child rows is neither flattened nor promoted.** Only a variable product may have children, but nothing in the database enforces that, and older versions of this connector could leave a flattened product with its variants still attached. The import asks whether other IMS rows point at this one — it does not take the type's word for it — and if they do while the type says otherwise, it changes nothing: it will not price the row as a standalone product (which would bury the problem), and it will not turn it into a variable parent (which would silently adopt rows WooCommerce never mentioned). Repair it in the product editor — detach or remove the child rows, or make it a variable parent — and the next sync goes through.

When a refusal applies, the row is left **structurally and commercially** untouched: its type, its own regular/sale price and its variation options all stay as they are. Only the fields WooCommerce genuinely owns — name, description, images, dimensions, trade fields, category, status, WooCommerce mapping — are still written.

A variation is also only matched to an existing IMS row when that row is genuinely the one the WooCommerce variation owns: not mapped to a different WooCommerce object, not already a child of a *different* IMS parent, not itself a parent, of a type that can sit under a variable parent, and not carrying stock or open documents. A bare SKU match is not enough.

When a refusal means WooCommerce data goes **unimported**, the import is reported as failed, the product is not marked synced, and a row appears in the **Sync > Exceptions** inbox. Resolve it in IMS or in WooCommerce; the next successful sync clears the row by itself. There are four ways to reach that state, and they are one rule — *the two systems disagree about whether the row is a variable parent*, asked of the row's **type and its actual child rows**, not of its type alone:

- a **variable** WooCommerce product paired with an IMS row that cannot be a parent (a kit, a row that is already somebody's variation, a row that already has child rows its type does not allow, or a row carrying stock or open documents) — none of its variations are imported;
- a **simple** WooCommerce product paired with an IMS **VARIABLE** row — its type and its price are not applied, and the IMS variants stay where they are. The connector will not delete IMS children that WooCommerce never asked it to remove;
- a **simple** WooCommerce product paired with an IMS row that has child rows while its type says it cannot — the same disagreement, reached through a row that is already invalid. Its type and price are not applied either;
- a single variation whose SKU resolves to an incompatible IMS row.

A kit or BOM paired with a **simple** WooCommerce product is **not** one of these. That is the ordinary bundle pairing: neither side claims the row is a parent, WooCommerce simply has nothing to say about composition, and nothing goes unimported — so the sync is clean and the product keeps receiving its price and status updates.

**IMS to WooCommerce** (only when the direction allows it, see above):
- Product name, regular price, sale price
- GTIN (only if purely numeric)
- Never the status, the description or pictures

### Stock Sync (IMS to WC)

Stock levels are pushed from One Two Inventory to WooCommerce. Enable this in the **Products** tab under "Stock Sync".

- Only warehouses with **Sync to Store** enabled contribute to the stock count (configured per-warehouse in Settings > Inventory)
- Available stock = on-hand quantity minus reserved quantity, less any **channel buffer** set for that product at that warehouse (never below 0), summed across all synced warehouses. With no buffer set anywhere the figures sent are exactly as before. See *Channel buffer* in the Inventory help. The buffer applies only to this push: the warehouse-system (Mintsoft) stock alignment and IMS order allocation use the real stock
- **Include COGS** — optionally pushes the oldest FIFO cost layer unit cost to WooCommerce's native COGS field (requires WooCommerce 9.2+ or the WC COGS plugin)
- Stock is pushed in batches of 100 products via the WC batch API
- **Include estimated back-in-stock date** (Sync settings, **off** by default) — for a product whose pushed stock is 0, also writes the earliest date committed supply is due as the `_oti_eta_date` product meta (variations too), in the same push as the stock number. Nothing is sent for this while the setting is off. The date comes only from purchase orders that were sent, shipped or part-received (never a draft or quote) with units still to arrive, and from open warehouse ASNs: an ASN's expected arrival wins over the order's date where it has one, otherwise the line's own expected delivery, otherwise the order's. A **late** (past-dated) supplier date and an **undated** order are never shown: the meta is left empty, because no date is better than a wrong one. The meta is cleared as soon as stock is back, the supply is received or cancelled, or the date lapses (the hourly reconcile catches a lapse). Bundles and kits never carry a date. IMS only writes the meta; showing it on the product page needs the storefront side (see `docs/woocommerce-back-in-stock-date.md`). The date shown is the supplier date **plus a buffer of 3 days** (Sync settings, *Back-in-stock buffer (days)*, `wc_back_in_stock_date_buffer_days`, default 3, 0 shows the raw date). Whether a date is late is judged on the supplier date, before the buffer. Turning the setting off stops further writes but does not remove meta already on the store. Like every WooCommerce write it is subject to the outbound write hold.

Use **Push Stock Now** for an immediate sync. While it runs, a live count shows how far it has got (for example "Synced 300 of 1,200 products"), and any errors are counted beside it. Stock is still primarily event-driven from IMS changes, but the WooCommerce reconcile job also performs a forced stock catch-up and drains queued retry jobs as a safety net.

**Kits with non-inventory components.** A kit's stock is the number of kits its stock-tracked components can make. A non-inventory component (a service, leaflet, gift wrap or fee) has no stock and does not limit the kit: with no warehouse connector enabled, a kit of 1 mug plus 1 gift wrap with 50 mugs in stock shows 50, and orders for it allocate the mug only. The packing slip still lists the gift wrap under "Also pack (not stock-tracked)", naming the kit, so the packer adds it. **With a warehouse connector (Mintsoft) enabled such a kit stays at 0 in the shop:** a non-inventory part has no warehouse product link, so the warehouse bundle cannot be built, and the warehouse does not read order comments, so the order could not be fulfilled there. A kit cannot be saved (editor, CSV import or its preview) with a variable product as a component (choose a specific variation) or with only non-inventory components (make it a non-inventory product instead), and a BOM cannot be converted to a kit while its components would be refused. A kit that already has such a component keeps pushing 0 until it is fixed.

**Stock baseline (optional).** On the Products tab, under the stock push, **Stock baseline** is the moment you counted or opened IMS stock for this store. Set it to when you counted opening stock; leave it empty if you are unsure (the default: nothing changes). IMS reads the store's completed orders before a push, and a completed order IMS never imported (completed orders are not imported by default) keeps IMS from remembering that its completed history is settled, so it re-reads all of it on every push. With a baseline set, a completed order that WooCommerce completed strictly before that moment is treated as already reflected in your count, so it no longer prevents that. Orders completed at or after the baseline, or with no completion date, still do. Enter it as a UTC time ending in `Z` (for example `2026-06-01T09:30:00Z`) or with an explicit offset such as `+01:00`; a time without one is refused. It has its own **Save baseline** button (**Save Settings** never changes it), needs the company-settings permission and a recent sign-in, and any change, including clearing it, makes IMS re-read all completed orders on the next push. The baseline cannot be in the future, it belongs to the current store connection (reconnecting to another store clears it until you set it again), and a transaction reset leaves it in place. If the full read of completed orders cannot be proven because of its size or a missing total, IMS retries it at most every 6 hours; a read that fails only because orders changed during it is retried on the next push.

**Stock pushes stay current, and kits and variations are covered fully.** Each batch of a long push re-reads current availability just before it is sent and only ever lowers the figure, so a slow "Push Stock Now" cannot overwrite a newer, lower number a sale has just pushed. A change to a component re-pushes every kit above it, however deeply kits are nested. When a variation's WooCommerce id has to be looked up again (after a cache reset), every page of the parent's variations is read once per parent, not only the first 100. A parent with more than 2,000 variations, or whose variation list cannot be read, is skipped for that run and reported in the activity log; it does not hold the daily catch-up.

**A failed product push is retried.** When IMS pushes a product's name or prices to WooCommerce and the push fails before the store accepts it (an error answer, a network error or a timeout), IMS records one open FAILED `Product` row in the WooCommerce sync log (with the error). The reconcile job pushes the product again after the stock work, with a growing wait per product (1 hour, 2 hours, 4 hours and so on) for up to 7 days; the row closes when a push succeeds. If WooCommerce accepted the push but did not store an identifier (MPN) or clear the old GTIN, the row is recorded as a permanent failure for an operator and is not sent again. Pushes the Sync settings or the outbound write hold skip are not recorded.

**Changes that move no stock.** Saving a kit with a changed recipe (different components or quantities) queues a stock push for that kit and the kits that contain it. Saving a warehouse that enters or leaves the storefront stock (**Sync to store**, **Active**, or a change of type to or from quarantine while the condition check on returns is on; also deactivating it with the delete button) asks for a full stock pass, which starts at the next **WooCommerce Reconcile** run; a pass already part-way through starts again. One limit: the full pass covers kits and products that have a stock record in a storefront warehouse, so a product whose only stock record is in a warehouse you have just removed keeps its old shop quantity. Check those products and correct them in WooCommerce.

**The stock catch-up works through the catalogue in windows.** It takes the products 150 at a time, in a fixed order, and stops for the run once about 20 seconds are used, then carries on from where it stopped on the next run. To let a large catalogue finish within a day, the **WooCommerce Reconcile** job now runs **hourly** instead of daily. On an installation that was set up before this change the old daily schedule stays until the schedule is saved: open **Settings > System > Scheduler** and press **Save & Apply** once. A window with a product that failed for a reason that may clear (a failed lookup or push) is retried on the next run and logged as a `stock_reconcile_window` warning. A product whose problem will not clear by retrying (a variant whose parent has no SKU in IMS, an ambiguous SKU, a kit cycle, an external id collision) is still listed in the result but no longer holds the pass, so the products after it are reconciled; fix it in the catalogue; the pass is only counted as done when the last window finishes cleanly. A rebind of the store or a reset of the cached product ids restarts the pass.

**An order deleted in WooCommerce.** When IMS releases or deletes an order it keeps re-reading that order from WooCommerce on every stock push, and until WooCommerce no longer holds it only stock levels that cannot be too high (zero) are pushed. If the order was hard-deleted in WooCommerce (not just trashed) IMS cannot tell that from a failed read, so the hold would never end. IMS now asks WooCommerce for the order by id; when WooCommerce answers "no such order" (HTTP 404 with the order-id error, not a timeout, a server error or a missing route) it records that on the entry and lists it under **Sync > Exceptions** as **WooCommerce orders that no longer exist**. Pushes stay held. Each row shows the last status WooCommerce showed for the order and its lines (SKU x quantity). An administrator checks WooCommerce and presses **Confirmed deleted in WooCommerce** (a recent sign-in is required); the entry is cleared and positive pushes resume. Deleting an on-hold, processing or completed order does not give its units back to the store, so for those (and for an order IMS never read) the administrator must first tick that the units are physically back in stock or that IMS stock was corrected by a stock adjustment; the server refuses the clear without it, and the status, lines and acknowledgement are recorded in the activity log. A row clears on the single confirm only when its last status was one WooCommerce already restores (cancelled, refunded, failed, pending). If WooCommerce later returns the order, the flag is removed by itself; orders in the trash are not flagged. The press is recorded in the activity log as `wc_stock_dirty_order_confirmed_deleted` with the person and the time. IMS never clears these entries itself, and anyone who is not an administrator sees the list but not the button. If IMS releases the same order again, the confirmation is reset and asked for again.

Turning "Push stock levels to WooCommerce" on is refused until an administrator has recorded the owner's confirmation that the Qoblex stock push is stopped (the Owner confirmations page at `/sync/writer-confirmations`, administrators only). Two systems pushing stock would overwrite each other. Turning it off, or leaving it on when it already is, is not affected by that refusal; but IMS will not PUSH stock either until the confirmation is recorded, even if the setting was already on (the push is held, not lost, and goes out once the confirmation exists).

The manual push runs against the **saved** setting: ticking "Push stock levels to WooCommerce" takes effect only after **Save Settings**. Until then the Push Stock Now button is blocked with a hint. If a push is refused server-side anyway (sync disabled, missing credentials, or no Sync-to-Store warehouses), it reports a red error — e.g. "Stock sync is disabled in settings — nothing was pushed" — rather than completing quietly.

### Text from the shop

Product names, variation options, descriptions and order line text are stored as plain text: HTML codes (`&nbsp;`, `&ndash;`, accented letters) are decoded and tags removed. A name is one line; a description keeps its paragraphs, line breaks and lists. When IMS pushes a product to the shop, a name that is the same as the shop's once the shop's is cleaned this way is left out, so the shop keeps its own formatting. A changed name is sent with `&`, `<` and `>` written as HTML codes, so the shop shows them as text and reads none of them as markup. Descriptions are never pushed.

Products imported earlier can be cleaned once with `tsx scripts/refresh-shop-text.ts` (lists what would change; `--apply` writes in IMS only). A name or description edited in IMS, or changed in the shop since it was imported, is listed and left alone.

## Tax Rates

The **Tax Rates** tab maps WooCommerce tax rates to One Two Inventory tax rates. This ensures imported orders have the correct tax treatment.

1. Click **Import from WooCommerce** to fetch all tax rates from your WC store
2. The system links a new store rate to the oldest ACTIVE IMS rate of that name with the same percentage (and, for a non-zero rate, a matching or blank country; a 0% store rate of any country matches the UK zero-rated rate, GB or global with Xero type ZERORATEDOUTPUT; a rate with no country matches only a global or GB IMS rate). It creates a matching IMS tax rate when no rate of the name has that percentage and country, so "VAT" 20% UK and "VAT" 19% DE become two rates. A mapping that already exists is never moved by the import: an inactive rate behind it, or a namesake that does not fit, is listed in the import's errors instead, as is a mapping that was changed by someone else ("not written, its mapping was changed by someone else") or removed ("its mapping was removed while the import ran") while the import ran; run the import again for those. A rate the import creates is kept only when its mapping is written
3. Review the mapping table — each row shows the WC rate name, ID, country, percentage, and the linked IMS tax rate
4. Use the dropdown to change the target IMS tax rate if needed
5. Delete mappings that are no longer relevant. Deleting is also how you clear a stale row the readiness check lists, for a store rate that no longer exists (after confirming in WooCommerce that the rate is gone and no order uses it). Rows the IMS tax-rate writer kept when it deleted a store rate are expected and are accepted by the check (after an update that adds the refresh marker, run **Import from WooCommerce** once before relying on the readiness check). Do not delete one while imported orders still use that WooCommerce rate id: they resolve their tax through the row
6. Changing the dropdown is recorded in the activity log. A changed mapping is no longer confirmed: confirm it again under **Confirm matches** (below) before the readiness check passes. The go-live readiness check lists every mapping that is not adopted or names an inactive, replaced or unusable IMS rate; `npm run tax:mapping-repoint` fixes inactive or replaced rates in bulk by swapping to a true duplicate (see the installation guide). A row whose IMS rate has another percentage than the store rate (or, for a non-zero rate, another country) cannot be swapped that way: pick the matching rate in the dropdown, then confirm it again

**Store rate mapping (link a store rate to an IMS rate you already have).** The **Store rate mapping** card at the top of the **Tax Rates** tab (Sync > Tax Rates) lists your store's tax rates, read from WooCommerce (read only), one row each with the store rate id, label and percentage. Pick an existing IMS tax rate in the dropdown on a row to create its mapping; pick another to re-point it; the bin button removes the mapping. It creates no IMS tax rate and writes nothing to WooCommerce, so use it instead of **Import from WooCommerce** when your IMS rates are already set up (a clean install, or a store with many EU rates). Only an active IMS rate that is not purchase-only can be chosen; a rate a tax re-key replaced is swapped for its replacement. Each store rate id can have one mapping; a second create for the same id is refused and the existing mapping is left alone. If the store cannot be read, the card says so and still shows the mappings IMS holds; use **Add by rate id** (rate id, store label, optional percentage, IMS rate) to map an id by hand. Every create, change and removal is recorded in the activity log and needs the **sync** permission. A created or re-pointed mapping is not confirmed until you confirm it under **Confirm matches** (below).

**Confirm matches.** The **Confirm matches** card on the **Tax Rates** tab (Sync > Tax Rates) is where you confirm that each mapped store rate really is the IMS rate beside it. Until then the dashboard warning says the store's tax rates are not linked correctly.

1. Press **Show matches to confirm**. The store's tax rates are read only when you press it. Only mappings that are waiting for a confirmation are listed: never confirmed, made for another store address, or changed in the store since. A store rate with no mapping is not listed; map it under **Store rate mapping** first.
2. Compare the two sides: percentage, country, state and class. The IMS percentage is the one IMS computes tax at (for a rate made of components, their combined effective percentage, not the rate's own rate figure). A row marked **Clear** agrees. Any other row says what is unclear or in conflict (for example a different percentage, two store rates on one IMS rate, or an IMS rate that is switched off).
3. Press **Confirm** on a row, or **Confirm all clear matches**. An unclear row is never included in the bulk button: confirm it on its own, after you accept what it says.
4. If the store or IMS side of a row changed after the list was shown, that row is refused and the list is read again.

Confirming is recorded in IMS only, with your name, in the activity log. Nothing is sent to WooCommerce. A confirmed store rate is treated as that IMS rate, so it matters later if IMS is switched on to update the store's tax rates: a confirmed rate that differs from IMS is then corrected, and a spare one removed. Only an administrator can confirm; anyone with the **sync** permission can see the list. The dashboard warning goes away after the next hourly check.

**Re-pointing mappings that name inactive rates (administrators).** `npm run tax:mapping-repoint` swaps a mapping to an active IMS rate that is a true duplicate of the one it names now. If the old rate simply has no reporting category and no country (a rate imported before those fields existed) and the owner has chosen the active rate for it, run the command with `--accept-category-difference`: it also accepts a target that differs only by a reporting category of DOMESTIC where the old one had none, and by country GB where the old one had none. Rates marked IOSS, VOEC or OSS, and any difference in percentage or Xero tax type, are still refused. The dry run lists every accepted difference, and each applied mapping is recorded in the activity log with it. An inactive rate that must be used again is switched on with `npm run tax:rate-set-active -- --id <tax rate id> --operator <your email>` (dry run first; `--apply` writes), which does what the active switch on Settings > Accounting > Tax rates does and sends nothing to Xero or WooCommerce.

### Tax fallback policy

When a WC order line arrives with a tax rate ID that has no IMS mapping, the system falls through to the IMS tax-rate resolver. If the resolver finds a matching rate based on country and product category, that rate is used.

If the resolver also can't find a match, the system would fall back to the order-default tax rate. This is the point where things get dangerous: a misconfigured default could silently apply the wrong VAT to imports.

The system handles this two ways:

- **Non-zero fallback → import BLOCKED.** If the order-default rate is non-zero (most common case) and a line would use it, the order is not imported. A `tax_rate_fallback_blocked` activity log entry is written once, with the order details and the lines that hit fallback, and the order is recorded under **Sync > Exceptions** ("WooCommerce orders — blocked from import") and in the by-id recheck queue, so the initial import and the ongoing sync can move past it without losing it.
- **Zero-rated fallback → import allowed, but logged.** If the fallback is to a zero-rate, the import proceeds but a `tax_rate_fallback` warning activity entry is written so operators can review.


### Orders on which the shop charged no tax

This applies when WooCommerce reports zero tax everywhere on the order: the order's tax total, every product, shipping and fee line, and every tax line.

- **Marked VAT exempt** (`is_vat_exempt`, as on an EU business sale with a VAT number) and sent to the EU or outside the UK and the EU: every product line, the order's VAT rate, and shipping that names no rate take your active 0% sales rate whose accounting tax type is `ZERORATEDOUTPUT` (the same type the EU business treatment posts on). A 0% or reverse-charge rate that a line names itself is kept. A destination's rate above 0% is never used.
- **Marked VAT exempt, but with a UK destination or no such rate set up**: IMS cannot tell which zero-rate treatment applies, so the invoice is **held** (`wc_invoice_tax_does_not_reconcile`) with the reason, also when another 0% rate would make the tax agree. It is not held when every goods line names a mapped 0% or reverse-charge rate of its own. Correct the order in WooCommerce and re-import it, or post the invoice by hand.
- **Not marked VAT exempt**: nothing changes. The ordinary rate is resolved and the invoice is held for the same mismatch.

Orders imported earlier are not rewritten.

### Shipping tax on orders in another currency

The shop rounds tax in pence and then converts it, so on an order in another currency the shipping tax can be a little further from *net x rate* than the currency's own rounding allows. IMS accepts a gap of up to half a penny times the order's exchange rate, plus the currency's own rounding, when the line's own rate or the order's default rate is the only rate that fits. The sales invoice is then made to total the order with one **Rounding adjustment** line, so the **Rounding difference account** has to be set in the Xero settings; without it the invoice is refused at posting. Orders in the base currency are unaffected. Tax on product and fee lines is not given this wider allowance.

### WooCommerce status changes, cancellations and edits after import

- **A WooCommerce status never moves an IMS order backwards.** IMS applies a status WooCommerce reports only where the IMS order status flow allows it. A shipped, completed or delivered order stays where it is when a late or repeated update still says `processing`, `on-hold` or `pending`, and an order IMS has already allocated, picked or packed keeps that progress while WooCommerce still says `processing` (IMS pushes `processing` only to release a hold it put there itself, never as fulfilment progress). The skip is recorded in the activity log as `status_sync_skipped_backwards`.
- **A held, unpaid order reported straight as `completed` is released, then completed.** A gift card or other virtual-only order never passes through `processing`. If IMS still holds the order as Pending payment and the delivery carries WooCommerce's paid date, IMS releases it exactly as it does for `processing` (status, allocation, order confirmation) and then completes it. Goods follow the normal completion rules (stock, shipment, Shipped). An order with nothing physical on it (only non-inventory products and fee lines) gets no shipment and becomes Shipped. A goods line that is not matched to an IMS product is not treated as "nothing physical". With no paid date the order stays Pending payment, the delivery is acknowledged rather than retried, and the order is listed once under Sync > Exceptions as a refused completion; once it is paid, update the order in WooCommerce so it is sent again. On-hold and draft orders are not released this way. This applies to the order webhook: the order poll and reconcile do not apply a `completed` status to an order IMS already holds.
- **Cancellations are re-read by their own backstop.** Besides the order webhook, every run of the WooCommerce reconcile job (the `wc-reconcile` cron, hourly by default and configurable under Settings > System > Scheduler, and whatever the order sweep is doing, including webhook-primary mode where the full order reconciliation is daily) reads the orders WooCommerce holds as `cancelled` and `trash` that changed since the last completed backstop run, and cancels the matching IMS orders. The first run has no previous position and reads them all, so older cancellations are caught too. The backstop keeps its own position and does not touch the order sweep's. Orders IMS has never imported are not imported by this, and your "Import order statuses" selection is unaffected. A failed read leaves the position where it was, so it is retried on the next run, and the run reports the error. A lost cancellation webhook is therefore corrected within one reconcile interval (an hour by default).
- **Orders edited in WooCommerce after import are listed, not rewritten.** IMS keeps the lines and total it imported (it allocates, sends to the warehouse and invoices from them). When a later update shows a different line, quantity or total, the order appears under **Sync > Exceptions** as "WooCommerce orders — edited after import" with what differs, and a WARNING `wc_order_edited_after_import` is written to its activity log. Amend the IMS order or the warehouse order by hand, or undo the edit in WooCommerce; the row clears itself when a later update shows the two agree. Accepted limit: IMS does not re-apply such edits automatically unless you turn on the switches described below (rewrite of an unpaid order; reductions and increases on a paid order), and a deleted (not just trashed) order raises no webhook, so IMS learns of its trashing only through the sweep.

**To unblock a blocked order:** import the missing tax rates from WC, ensure the relevant country + category combination resolves, the blocked order is then imported by the recheck, which handles up to 50 orders every 15 minutes (it clears from Sync > Exceptions when it imports). You do not need to retry it by hand.

The Sales Settings page surfaces recent fallback events as a widget so you can spot misconfigurations early.

### Reporting orders edited in WooCommerce (flag, default OFF)

The edit list above notices a changed line, quantity or total. Turning on `wc_order_divergence_detection_enabled` (**Sync > Orders > Report orders edited in WooCommerce**, off by default) adds a fuller, read-only comparison each time WooCommerce reports an update to an order IMS already holds. With it off nothing changes.

- **What is compared:** each line (matched on the WooCommerce line id) for SKU, quantity and unit price excluding tax, plus items added or removed in WooCommerce; then shipping, discount, tax total and order total (including tax), all in the order's currency.
- **Refunds are taken out, not reported.** An item or quantity that WooCommerce shows as gone, and that IMS has already refunded in full for that line, is one event handled by the refund, so it is not listed as an edit (its share of the tax, discount and total is taken off the IMS side before comparing). If the update names a refund that IMS has not recorded yet, the comparison waits for the next update, so a refund is never held up or mistaken for an edit.
- **Rounding:** a difference of up to half a penny (half of the currency's smallest unit) is rounding and is ignored; a one-penny difference is listed. Where a refund explains only part of a line, one whole penny is tolerated.
- **What is not compared:** cancelled or erased orders, an order whose currency differs, the discount on an order that carries store credit (or was imported before discounts were allocated to lines), and any figure the update does not state.
- **Where it shows:** Sync > Exceptions, **WooCommerce orders that no longer match IMS**, one row per order with a link to it and one line per difference naming the field, for example "Quantity of RED-M changed in WooCommerce: WooCommerce 3, IMS 2". A WARNING `wc_order_diverged` is written to the order's activity log when a new difference appears. The row closes itself when a later update matches the IMS order again.
- **It only reports.** IMS changes nothing: not the order or its lines, not WooCommerce, not the warehouse, and the order is not queued for the warehouse because of it. Check the order, decide which side is right, and tell the warehouse yourself if it already holds the order. If the report cannot be written the update is still imported normally.
- **When IMS cannot compare or decide.** A comparison that could not be made (WooCommerce named a refund IMS has not recorded yet) or a decision IMS could not take (`wc_order_amendment_write_enabled` is on and the warehouse state cannot be read) is kept and retried: IMS re-reads the order from WooCommerce when an order sweep has saved its position (in the ordinary poll that is every sweep; in webhook-primary mode the full order reconciliation, and so this, runs daily), within a short time limit, up to 20 successful reads or 14 days. A read that fails or times out does not use up those 20; it has its own limit of 48 failed reads, which only drops the row once it has also been waiting 72 hours, counted from when the comparison was first deferred (not from the first failed read) (reads that fail fast, such as a rejected key, would otherwise use them up in about two days). Only one drain runs at a time (the scheduled sweep and a manual reconcile do not both read the same rows), the time limit is checked before each new read (a single comparison already under way is not interrupted, so a run can overshoot it by that one step), a read that times out is cancelled rather than left running, and a drain that fails is reported as a warning on the sweep's result instead of only in the server log; the WooCommerce reconcile cron job reads that warning as a failed run, so it shows red in the cron monitor and reaches alerting (the sweep's own work and its position are already saved, and the rows stay for the next run). IMS no longer drops such an order silently. If it gives up because the reads kept failing (at the 48-failure limit, or at the 14 days with its latest reads still failing and none succeeding since), or because the warehouse state stayed unreadable, Sync > Exceptions shows a **Refused or stalled action**, *WooCommerce order change not acted on: IMS could not decide*, for the order. This applies with the report alone on as well (a comparison lost to failing reads is shown even when `wc_order_amendment_write_enabled` is off). IMS changed nothing; check the order in WooCommerce and decide. A comparison that was only waiting for a refund that never arrived, and never failed to read, is dropped quietly as before. The row closes itself when a later delivery is decided or the order no longer needs it.

### Acting on orders reduced in WooCommerce (flag, default OFF)

`wc_order_amendment_write_enabled` (**Sync > Orders > Act on orders reduced in WooCommerce**, off by default, needs the report above to be on) lets IMS act on part of what the report finds. With it off nothing changes.

- **Latest edit wins, line by line.** An order nobody edited in IMS follows WooCommerce. On an order edited in IMS, a line keeps the IMS value unless WooCommerce changed that line after the IMS edit: IMS remembers what WooCommerce showed at the first IMS edit and compares with that (a change WooCommerce made before the edit, which IMS had not acted on, does not beat the later IMS edit; a line WooCommerce never changed stays as IMS has it; the order's modified time is not used, because IMS's own status and note updates move it).
- **A reduction on a paid order goes through the refund path.** The reduced units, still unshipped, are recorded as an IMS refund (credit note, stock released, shop-refund task, and the usual refund note for an order the warehouse holds). The paid amount is never edited. Units already shipped are not taken off this way; they stay on the exceptions list. Two deliveries for the same order never refund the same units twice. An order with an order-level discount is not refunded automatically: IMS raises a task for a person instead. A stale (older) delivery is ignored by this step.
- **A reduction that WooCommerce later undoes leaves the refund standing.** IMS never reverses its own refund automatically; when WooCommerce shows units again that IMS already refunded, a warehouse task asks a person to decide. The task is raised even though nothing then differs between the two orders (IMS recognises its own refunds by a marker on the refund, not by the reason text).
- **Nothing flows to the warehouse once picking has started.** If the order is picking or packing in IMS, or the warehouse order is no longer open for changes, IMS sends nothing, **refunds nothing** (a reduction on a paid order included) and raises the warehouse task *Order edited in WooCommerce after picking started*. If IMS cannot read the warehouse order's state just now it also refunds and sends nothing, but it does not raise that task (picking may not have started) and tries again at the next delivery. Two deliveries with the same modified time (WooCommerce counts in whole seconds) that show different quantities cannot be put in order: IMS acts on neither until a later delivery settles it.
- **An increase on a PAID order changes nothing in IMS; a task says so.** If WooCommerce shows more units than IMS holds, an added item, or a higher unit price excluding tax on an order IMS has recorded as paid, IMS does not change the order (the payment and any invoice were made for the original). It raises the operator task *Paid order changed in WooCommerce* (a task about the money, not a warehouse change: the extra must not ship until the difference is collected) naming each line and the difference, including how much higher the order total is in WooCommerce (for example "RED: quantity is 7 in WooCommerce against 5 in IMS (2 more)"), so a person can collect the extra, undo the edit in WooCommerce or add a line. Latest edit wins applies: on an order edited in IMS, an added item counts only if WooCommerce did not already show it at the IMS edit, and a unit price carries no baseline, so after an IMS edit a price difference raises no task (it stays on the report). This is part of `wc_order_amendment_write_enabled` (the switch for everything done to a paid order), not the unpaid-order switch below. An order with no warehouse order to carry a task shows the same text as a **Refused or stalled action** instead (*WooCommerce order change not acted on*).
- **An order WooCommerce shows as paid that IMS has not recorded as paid** (a paid date on the update, or a receipt waiting in a paid-block) is a different case, because IMS cannot tell which total the payment gateway charged: the old one or the new one. When such an order is changed in WooCommerce (more or fewer units, an added item, a different unit price, or different shipping, discount or tax), IMS changes nothing and raises the same task with different wording: *WooCommerce shows it paid at X; IMS holds Y. Check what the payment gateway charged. If it charged the new total, edit the IMS order to match WooCommerce (the payment is then recorded). If it charged the old total, collect or refund the difference or undo the edit in WooCommerce.* A **reduction** on such an order gets this task too (it is no longer shown as "order not paid" and silently left on the list), and so does a shipping, discount or tax change on its own (a bigger discount counts as a reduction, more shipping or tax as an increase; after an IMS edit these figures cannot be attributed and stay on the report). A reduction in units also tells the warehouse (*Order edited in WooCommerce after picking started*) once picking has started, as for any order. If the warehouse state cannot be read just now, the money task is raised at once and only the warehouse notice waits for the next live re-read. It needs `wc_order_amendment_write_enabled`: with only the unpaid-order rewrite switch on, a WooCommerce-paid order gets nothing (it is never rewritten, and the paid-order handling is the other switch's).
- **A deposit or part payment IMS holds** (payments recorded in IMS against an order that is not marked paid, and WooCommerce does not say it is paid) is a third case: there is no gateway charge to check. When such an order is changed in WooCommerce, IMS changes nothing and raises the same task with its own wording: *IMS holds payments of P against a total of Y; WooCommerce now shows X. Decide whether to collect the difference, refund what is over, or edit the IMS order to match.* Only payments received count: the payment rows of credit notes (refunds) do not, and a payment a chargeback has taken back to nothing does not either.
- **One live task per order.** Each *Paid order changed in WooCommerce* task states the whole difference WooCommerce shows at that moment, so when a new one is raised for an order IMS closes the order's earlier ones that are still open (marked Done by the system, `system:wc-paid-increase-superseded`): follow the newest task only, never two that disagree ("2 more, collect" and "2 fewer, refund"). If WooCommerce goes back to a state that already had a task, even one a person marked Done, a fresh task is raised for it; the same state delivered again raises nothing.
- **Not done, still listed for a person:** on an order paid in IMS, a price reduction, shipping, discount and tax changes; on an unpaid order, everything unless the unpaid-order rewrite below is on. An authorised but not yet captured payment (WooCommerce shows a transaction id but no paid date) is NOT treated as paid: IMS reads a payment from the paid date only, exactly as the importer does, so such an order is handled as unpaid until WooCommerce stamps the paid date.
- **IMS never writes order lines or totals back to WooCommerce.** WooCommerce stays the authority for what the customer agreed. An order edited in IMS is not copied back to WooCommerce as lines or totals (so there is nothing to echo and nothing that could swallow a refund); IMS-edited orders are marked as edited so a later WooCommerce delivery does not overwrite the IMS address, notes or shipping.

### Rewriting unpaid orders edited in WooCommerce (flag, default OFF)

`wc_order_amendment_unpaid_rewrite_enabled` (**Sync > Orders > Rewrite unpaid orders edited in WooCommerce**, off by default, needs the report above to be on, and is independent of `wc_order_amendment_write_enabled`) makes IMS take over an edit made in WooCommerce to an order that is NOT paid yet. With it off nothing changes.

- **What it does.** When an unpaid order is edited in WooCommerce before the warehouse picks it (a quantity, a price, an added or removed item, a discount, shipping or tax), IMS rewrites its own order to exactly what WooCommerce shows: WooCommerce's line totals, tax, shipping, discount and order total are stored as WooCommerce states them. IMS never re-derives or re-prices them with its own rounding (only the base-currency amounts are converted, at the order's own booked rate). Lines that continue keep their row (so a later itemised refund still finds them), removed items are deleted, added items created, the stock reservation is released and made again, and the order's last-changed time moves. An unpaid order normally has no warehouse order yet (the push waits for payment), so there is usually no warehouse amendment; the draft (pending) shipments drawn from the released reservations are retired with them. The order's activity log gets `wc_order_unpaid_rewritten` with what changed, and the report row for the order closes.
- **At or after picking it raises a task instead.** If the order is picking or packing in IMS, or the warehouse order is no longer open for changes (the same check an IMS edit makes), IMS rewrites nothing and sends nothing; it raises the warehouse task *Order edited in WooCommerce after picking started* naming what WooCommerce now shows. With no warehouse order it shows a **Refused or stalled action** (*WooCommerce order edit not applied: IMS could not take it exactly*) instead. A warehouse that cannot be read just now rewrites nothing and is tried again shortly.
- **It refuses rather than guesses.** IMS writes nothing and shows a **Refused or stalled action** under Sync > Exceptions (*WooCommerce order edit not applied: IMS could not take it exactly*, with the reason) when it cannot take the edit exactly: a SKU IMS has no product for; tax that does not add up (the items' and shipping's tax against WooCommerce's tax total, or WooCommerce's tax lines against it) or a line whose tax rate cannot be mapped; an order total that does not equal items plus shipping plus tax less any order-level discount; store credit or a coupon whose discount is not on the lines; fee lines (duty, handling); an order edited in IMS where WooCommerce has since changed a quantity or added or removed an item (latest edit wins: a person decides); an order edited in IMS that now also differs from WooCommerce in a unit price, the product on a line, the shipping or the discount (IMS keeps no record of those figures as WooCommerce showed them at the IMS edit, so it cannot tell whose change it is: it refuses and a person decides, and it records that refusal and its warning once for each such difference, not on every WooCommerce delivery of it; a tax or total difference alone follows from the lines and is left alone quietly, as is an IMS-edited order whose quantities WooCommerce has not changed); a line whose total is above its subtotal; (an order in another currency than the IMS order is not compared at all, so it never reaches the rewrite); an order that already has an invoice (posted, held, owed or numbered), invoice document, accounting entry, shipment, refund or return; or a line IMS cannot match to a WooCommerce item. The next WooCommerce update tries again (a product created, a tax mapping fixed) and closes the refusal when it succeeds.
- **It never touches a paid order**, including one WooCommerce shows as paid (a paid date on the update, or a receipt still waiting to be recorded) that IMS has not recorded as paid yet. An order paid in IMS follows the paid-order rules above (a reduction through the refund path, an increase as a task); an order paid in WooCommerce only gets the *check what the gateway charged* task. The rewrite never writes anything to WooCommerce. Where the WooCommerce update carries no shipping line, the order's shipping method is cleared along with its shipping total.
- **Accepted limit.** An unpaid order that IMS has already invoiced (an invoice queued or posted in the accounting system, which is normal for an order imported as processing) is refused, not rewritten: IMS does not yet update a posted invoice from a WooCommerce edit. Such an order stays on the report for a person; pending-payment and on-hold orders, which have no invoice yet, are the ones this rewrites.

### Releasing the stock held for unpaid orders (switch, default OFF)

An order WooCommerce still holds as **pending payment** is imported as Pending payment and its stock is reserved straight away, before the customer has paid. That does not change. WooCommerce itself only holds stock for an unpaid **checkout** order for the **Hold stock (minutes)** period (WooCommerce > Settings > Products > Inventory) and then cancels it; it does **not** cancel orders that were not created through the checkout (admin, REST or pay-for-order orders). `wc_release_unpaid_pending_reservations_enabled` (set with `npm run settings:set`, off by default, switched on at the owner's request) makes IMS give the reservation back at the same point.

- **When.** The `wc-withdrawal-sweep` job (every 15 minutes) looks at unpaid WooCommerce orders that still hold a reservation, have no shipment (draft or otherwise) or payment, and were created longer ago than the hold period plus 10 minutes. For each one it reads the order from WooCommerce by id (read-only). Only if WooCommerce shows it was created through the **checkout**, still `pending` or `failed`, with no paid date, and its own clock (the later of created and last modified, which is what WooCommerce's cancel job measures) plus the period plus 10 minutes has passed, IMS releases the reservation.
- **What is released.** The reservation is released exactly as **Deallocate** does it (the reserved stock, any draft shipments drawn from it). The order is **not** cancelled: it goes back to **Pending payment** and stays open. The order's activity log gets `wc_unpaid_reservation_released`, and the storefront stock is queued to be updated.
- **Straight after a release** IMS reads the order once more; if WooCommerce now shows it processing or on hold (a payment landed in between), the order is reserved again at once. A released order that WooCommerce later moves to **On hold** (a payment under review) is reserved again by the status sync, as an order imported on hold is; if that fails, the reallocation sweep retries it (the order carries a release marker until it is reserved again).
- **While it is unpaid** an imported order keeps its reservation and stays **Pending payment** (it is no longer advanced to Allocated), shows an **Awaiting payment** badge, and cannot be shipped from IMS. Orders that an earlier version had already advanced to Allocated are put back by `npm run orders:return-unpaid-to-pending` (dry run; add `--apply` to write; stock and allocations are kept, one activity entry per order).
- **If the order is paid later.** WooCommerce reports it paid, the order moves to Processing as usual, and the reallocation sweep reserves its stock again (if the stock is gone it is a backorder, as for any order).
- **Left alone.** Orders that were not created through the checkout keep their reservation. An order with any shipment, or that a person allocated or processed (and did not deallocate again) is never touched: that is an operator's decision, kept on the order itself (it does not expire). An order that no longer exists in WooCommerce (WooCommerce answers 404 with its "invalid ID" code; a 404 for a missing route is a failure, not a deleted order) keeps its reservation and gets one warning entry `wc_unpaid_order_gone_from_store` on the order; cancel it in IMS if it is abandoned. An order WooCommerce now shows as paid, processing, on hold or completed is not touched (the ordinary sync moves it). A cancelled order is released by the ordinary cancellation, not here. An order that cannot be read from WooCommerce is left for the next run.
- **The period.** IMS reads `woocommerce_hold_stock_minutes` from the store (read-only), keeps it in the setting `wc_hold_stock_minutes_cache` and re-reads it at most every 3 hours; if a read fails the last known value stays in force for up to 24 hours, then nothing is released. If it was never read, or WooCommerce has it blank or 0 (it never holds or cancels), nothing is released. With the switch on, a period that was never read or has been unreadable for over 24 hours turns the `wc-withdrawal-sweep` run red (check that the API key can read Settings > Products), so a switch that does nothing is never silent.
- **Writes nothing** to WooCommerce, the warehouse or the ledger.

### Pending FX retry queue

WooCommerce orders in a currency for which IMS has no stored FX rate are queued rather than failed. The system writes a `PENDING` shoppingSyncLog row with the full order payload and a `wc_order_fx_pending` activity log entry.

When the next FX rate fetch succeeds, the queue is drained automatically and the queued orders are imported. If the queue grows beyond 5 entries (configurable via `WC_PENDING_FX_ORDER_NOTIFY_THRESHOLD`), an admin notification is sent.

## Refund Sync

Refunds created in WooCommerce are automatically synced to One Two Inventory:

- **A refund of an order cancelled in IMS** is not recorded: it is held on Sync > Exceptions for a person (see *A refund of a cancelled order* in [Sales Orders](sales.md)). This also applies when the cancellation and the refund arrive together.
- **Line-item refunds** (with quantities) create itemised refund lines. Units that have not shipped are cancelled first, unless a logged return covers them (see *Which units a WooCommerce refund cancels* in [Sales Orders](sales.md)). **Log a returned parcel BEFORE refunding in WooCommerce if the customer still wants the rest of the order.** The returned units are restocked to the default return warehouse (exactly one is set, Settings > Warehouses; the owner's choice is the Quarantine warehouse, so refunded goods wait there for inspection and are moved to Restock afterwards). **If no active default return warehouse is set, the refund is still recorded but nothing is restocked and no cost of goods sold is reversed** (nothing is raised when every unit was cancelled or was already restocked): the order's activity shows a warning ("no active default return warehouse is set") and an operator task, "Refund with returned units, but no default return warehouse is set", appears under the warehouse tasks. Set the warehouse; if the goods came back, add them with a stock adjustment (it does not reverse the shipped cost of goods sold, which needs a separate cost correction)
- **Monetary-only refunds** (no quantities) create a single refund line with the full amount and the WC refund reason
- **Amount-only goods lines beside other lines.** A refund line with no quantity but money on it (a partial-price refund of a goods line) that comes with a quantity line, a refunded shipping line or a refunded fee is recorded automatically as its own refund line on the same order line (no stock, no cost reversal; its net and stated VAT are credited). If it cannot be linked to an order line (an order edited in IMS), or carries VAT but no net, the refund is parked on Sync > Exceptions for you to record by hand; the money has already been returned in the store.
- **Refunded fees are matched by the fee's WooCommerce item id.** IMS stores the WooCommerce fee item id on each fee line when it imports an order, and a refunded fee is linked to the order fee through the refund line's `_refunded_item_id`. Two fees with the same name refunded separately therefore each credit the right fee, and a fee renamed in WooCommerce still links. Only an order imported before this was stored (its fee lines carry no id) is matched by name, and only when exactly one fee on the order has that name. A refunded fee whose id the order does not hold, or that cannot be matched by name, is **quarantined** under Sync > Exceptions with a message naming it; record that refund by hand, crediting the fee line.
- **A typed price refund is treated as including VAT.** WooCommerce fills a line's VAT only when its quantity changes, so a price typed on a line (5.00 on a 20% line) arrives with total 5.00 and VAT 0. IMS reads that as the gross amount at the order's VAT rate (4.17 net, 0.83 VAT) and the credit note totals exactly what the store refunded. Some figures cannot be reached from a two-decimal net (0.15 at 20% would become 0.16): the Xero credit note and its PDF then carry one "Rounding adjustment" line for the penny, which needs the Rounding Difference account to be mapped (without it the credit note posts a penny out, as before). Where such a refund is the one that closes the order, the credit note totals what is left of the invoice instead (see the Xero guide). This applies to refunds imported from now on. If the order's rate cannot be established, the refund is parked on Sync > Exceptions (the message says no VAT was stated; the money has already been returned) for you to record by hand. On an EU-scheme order (IOSS, VOEC or DDP) a typed price is still parked for you to record by hand. Lines that state VAT and zero-rated lines are unchanged.

**Recommended setup when refunding returned goods in WooCommerce: enter the refunded quantity and untick "Restock refunded items" on every refund (it is ticked by default).** WooCommerce's own stock is then not raised (no back-in-stock emails), and IMS books the return itself: into the default return warehouse, or as a return expectation in transit when the admin switch `refund_returns_in_transit_enabled` is on (see Sales, "Returned goods in transit"). IMS then pushes its own stock level to the store. A money-only refund (quantity 0) moves no stock. 

"No early stock, no back-in-stock emails" holds only with `refund_returns_in_transit_enabled` on, or when the default return warehouse does not sync to the store: with the switch off IMS restocks into the default return warehouse at refund time and forces a stock push, so if that warehouse syncs to the store the store shows the units (and may send back-in-stock emails) before the parcel arrives.

Refunds are deduplicated by WooCommerce refund ID, so they are safe to re-process.

**Refunds of orders sent before IMS started (switch, off by default).** IMS does not hold an order that was sent before the opening stock was counted, so a later refund of it changes nothing in IMS. With `wc_prestart_refund_tasks_enabled` on (`npm run settings:set`), IMS lists each such refund under Sync > Exceptions for a person to check whether goods came back; with `prestart_refund_booking_enabled` on too, the goods can be booked in from the task. With `prestart_refund_divert_historical_enabled` on, a refund of an old order IMS holds as history gets the same task instead of being recorded on the order, so IMS asks for no credit note. See [Refunds of orders sent before IMS started](returns.md#refunds-of-orders-sent-before-ims-started).

**IMS-initiated refunds are not pushed to WooCommerce.** A refund recorded in IMS on a WooCommerce order creates no refund record, no status change, no order note and no money movement in WooCommerce. IMS raises one **Refund in WooCommerce** operator task (Sync > Exceptions) and shows a badge on the order; a person refunds the customer in WooCommerce. IMS never maps a refunded or partly refunded order to a WooCommerce status.

**The matching WooCommerce refund is linked, not imported twice.** WooCommerce refunds are normally deduplicated by refund ID, but the refund a person makes later has a new ID. IMS writes no marker to WooCommerce, so on an order with an open Refund in WooCommerce task it cannot tell the refund a person made for an IMS refund from a separate refund that began in WooCommerce with the same amount. It therefore **never links on its own**: it records nothing and parks the WooCommerce refund, quarantined, with the figures (see Parked refunds below). On the parked row a person chooses **Confirm this WooCommerce refund settles IMS refund (credit note)** (one transaction under the refund and order locks: the WooCommerce refund ID is set on the IMS refund, the task and the row are resolved, an activity entry is written and **no second credit note is raised**), or records it as a separate refund as for any WooCommerce refund. Orders with no open task are imported as before. The optional order meta flag from the original design is not built; no WooCommerce write path was added.

**WooCommerce restocks first.** WooCommerce raises its own stock for a refunded line inside the refund request, before IMS hears of it. IMS is the stock master, so once the `order.updated` delivery has applied a refund, IMS force-pushes its own absolute stock level for the refunded products (reason `IMS_CHANGE`, `force`), through the normal stock job: behind the producer seam and the outbound hold, so it is a recorded shadow while `woocommerce.stock` is not IMS's to write. It follows the refund sweep, so the level already reflects what the refund did in IMS; with refund-returns-in-transit on, the returned units are not back yet and WooCommerce is lowered to IMS's level until they arrive. The push cannot undo what WooCommerce already did at the moment of the refund (a flip to in-stock and any back-in-stock mail); only a store-side change (not restocking refunded items) prevents that. Backstops: the `product.updated` webhook correction and the stock reconcile. The reservation-release backstop pushes the released unshipped units the same way.

**All of them, not the first ten.** WooCommerce returns refunds ten at a time unless asked for more, so an
order with many separate refunds used to sync only its ten most recent. Every page is now read. If a page
cannot be read, the sync keeps what it got and logs `wc_refund_read_incomplete` (WARNING) naming the order
and how far it reached — until the rest arrive, that order shows a smaller refunded amount than the store
does, and a 3PL despatch for it can be refused as uncovered. The next sweep re-reads the order from the
first page, so it clears itself.

### Parked refunds, and a refund parked against the wrong order

A refund the system cannot apply safely is **parked** and appears in **Sync → Exceptions** under
"WooCommerce refunds — parked". The refund, its credit note and its restock have not posted. **Retry**
re-fetches that order's refunds fresh from WooCommerce and re-attempts it.

A WooCommerce refund belongs to exactly one order, so a park recorded against the *wrong* order is an
anomaly the system deliberately refuses to resolve by itself — it will not move one order's refund
evidence onto another. Retry cannot fix it either: it re-fetches the order the park is sitting on,
and that order does not have the refund. Meanwhile the refund's real order cannot have it applied,
and neither order can be deleted.

Use **"Wrong order"** on the parked row. It offers two things, and checks both with WooCommerce
before changing anything:

- **It belongs to another WooCommerce order** — give the WooCommerce **order ID**, which is the
  `id=` in the address bar with that order open in WooCommerce (or the refund's own `parent_id`), and
  is *not* necessarily the order number shown to the customer. The two are the same on a plain store
  and differ wherever order numbering has been customised — and the wrong one addresses a different
  order or none. One Two Inventory asks WooCommerce which refunds that order actually has, right now,
  and refuses if this refund is not one of them. If it is, the park moves to that order and becomes
  retryable there. The refund itself has still not been applied — retry it from its new order.
- **WooCommerce no longer has it on this order** — for a refund that has since been deleted in
  WooCommerce. One Two Inventory asks WooCommerce which refunds *this* order has and refuses if the
  refund is still one of them. Dismissing only clears a park WooCommerce contradicts; it does not
  apply the refund anywhere, so if money did leave the business, reassign it instead.

Either way the WooCommerce answer it acted on — the order asked, the refunds returned, and the time —
is recorded in the activity log alongside who did it.

Both checks need WooCommerce's answer to be **complete**, because "this refund is not on that order"
is what they turn on. One Two Inventory reads every page of an order's refunds and works out where
the collection ends **from the pages themselves**. It does not take the store's page-count header for
an answer, since a store that sends no header is indistinguishable from one reporting a single page.
Nor does it compare a page against the size it *asked* for: `per_page` is a request, and a store
configured to serve fewer (a hosting limit, a security plugin, a proxy) answers a request for a
hundred with its own smaller page and no error at all — so "shorter than we asked for" would end the
walk on the very first page of such a store and call a tenth of the refunds the whole list.

**Only a page that comes back empty ends the walk.** A short page ends nothing, however short: the
size a store serves is not fixed, and a page trimmed by a proxy or by a plugin shedding load looks
exactly like the last page of a list. So the check keeps asking until a page comes back with nothing
on it. That costs **one extra request** for any order whose refunds do not happen to fill their last
page, and it is deliberate — a refusal can be retried, but a park dismissed over money that has
already left the business cannot be undone.

As a second guard, if the store states how many refunds the order has (the `X-WP-Total` header) and
serves fewer than that, the check is refused: that is the signature of a page trimmed in transit,
which no rule about page lengths can catch.

**And a list that changes while it is being read is refused as well.** WooCommerce serves refunds a
page at a time *by position* — "rows 100 to 199 of whatever is there when you ask" — so a refund
created or deleted on that order in the middle of the read shifts every later row along, and a refund
can slip through the gap between two pages without any page looking short. Nothing in the pages
themselves reveals it, and the totals do not either: the list still carries the refund that was
deleted, so it is one too long by exactly as much as it is one too short.

Two things catch it. If the same refund is served twice, on different pages, the read is refused —
that only happens when the list has moved. And **before a park is dismissed, the whole list is read a
second time and the two answers must match**, refund for refund. The refund that goes missing goes
missing because another one was deleted, and the store cannot serve that deleted refund again, so the
two reads disagree and the dismissal is refused. If it keeps happening, that order is being refunded
right now; leave the park alone until it settles.

This is only required for **dismissing** a park, and doubles the requests that check makes.
Reassigning is allowed by WooCommerce *listing* the refund on the order you named, and a list that is
short can only fail to show something — it can never invent it. Dismissing is allowed by the refund
being *absent*, and a list that is short produces absence out of nothing.

If the read cannot be completed — the store errors, an order carries more refunds than the check will
read, the list never ends within the pages the check reads, the store serves fewer refunds than it
says the order has, the list changes while it is being read, or a refund comes back with no readable
id — the recovery is **refused and nothing is changed**, rather than treating a list that might be
short as proof the refund is missing.

## Invoice Notes and Customer PDF Downloads

When an invoice is generated for a WooCommerce order, the system pushes invoice metadata to the WC order. The customer-facing invoice PDF download is then handled by the **OneTwoInventory Helper** WordPress plugin via a server-to-server handoff.

### Invoice note rules

- The invoice note and the link to the accounting invoice are written to the WooCommerce order **once per invoice**. A retry never adds a second note: the order's notes are read first, to the last page the store reports, or, when it reports no page count, until nothing new comes back. If they cannot be read to an end, no note is added.
- **IMS's own invoice note is off until the Xero step of the switchover.** It has its own switch, `wc_invoice_note_enabled`, which is off unless set to `true`: until then Xeroom writes the order note and IMS queues and sends none, so the order never carries two. It does not follow the Xero document switches. A note that was already queued when the switch was turned off is not sent: its row is settled as cancelled with one warning in the activity log, and it is not sent later if the switch is turned back on (re-queue it by hand if it is wanted).
- **Nothing is sent for a cancelled order.** If the order was cancelled in IMS, the invoice email and the WooCommerce invoice note are not queued when the invoice posts, and one that was queued before the cancellation is dropped as Cancelled when it comes to run (the reason is in the activity log). The invoice PDF copy is still saved.
- **Showing the invoice in My Account is not yet switched on.** IMS can tell the storefront to show the stored invoice in the customer's My Account, but this is off (setting `wc_invoice_document_enabled`) and nothing is sent for it. The helper plugin shows the **Invoice** button only on an order whose `_ims_invoice_pdf_available` meta is `yes`, and only IMS's invoice publication writes that flag. While the setting is off, an order that was never published has no Invoice button, so do not point a customer at it; send the invoice by email instead. The download steps below apply once publication is switched on. The order of switching things on at the switchover (IMS first, the old invoice plugin off right after, two buttons for a short while), the check list and the rollback (turn the setting off and clear the order meta) are in the **Customer invoice in My Account** runbook (`docs/ops/invoice-documents-switchover-runbook.md`).
- **Orders from before IMS held an invoice.** About fourteen thousand older orders have no stored invoice. They are not fetched in advance: when a customer first asks for one, IMS queues the fetch and tells the plugin the invoice is **being prepared**; the next click, after the scheduled fetch has run (about a quarter of an hour), downloads it. IMS asks Xero at most a few hundred times a day for this, so a rush of customers is told to try again later rather than spending Xero's shared daily allowance. IMS writes nothing to those older orders in WooCommerce, so their Invoice button depends on the helper plugin showing it for orders that carry the old invoice number.
- **Credit notes are their own document.** A customer can download the credit note of a refund of their own order (a separate download, never the invoice); a refund of another customer's order is refused. It is off until credit note documents are enabled.
- **The invoice e-mail.** With publication switched on, the invoice e-mail attaches the same Xero PDF the customer downloads; with it off, it attaches the invoice IMS renders itself, as before.

### How customer PDF downloads work

1. WC customer logs into their account and visits the My Account → Orders page (or the order detail page).
2. The helper plugin renders an **Invoice** button. The button URL is a WordPress nonce-protected REST endpoint on the WC site, NOT a direct IMS URL.
3. The customer clicks the button. The helper plugin:
   - Verifies the WC customer is logged in and owns the order (WordPress nonce + capability check).
   - Calls the IMS endpoint `POST /api/shopping/woocommerce/invoice-pdf` with an HMAC-signed payload containing the order ID, customer ID, timestamp, and nonce.
4. IMS verifies the HMAC signature, checks the order ownership, and streams the invoice PDF back to the helper plugin.
5. The helper plugin proxies the PDF to the customer's browser.

This means the customer never sees a direct IMS URL, no reusable token leaves the IMS, and order ownership is verified at both the WC and IMS layers.

### Shared secret

The customer PDF requests are signed with their **own** key, the invoice PDF secret (`wc_invoice_pdf_secret`), which is a different value from the **WC webhook secret** (`wc_webhook_secret`); never reuse the webhook secret for it. Paste the invoice PDF secret into the helper plugin's settings page (WP admin → Settings → onetwoInventory), next to the HTTPS base URL of IMS.

Rotating it requires updating it in BOTH places, IMS and the WP helper plugin, or customer invoice and credit note downloads break. Webhooks are unaffected.

### Admin-only links

When the invoice is also synced to Xero, the system pushes an admin-only WC order note with a "View in Xero" link. This link is stored as WC order meta (`_accounting_invoice_url`) and is only visible to WC admin users.

## onetwoInventory Helper WordPress plugin

A single companion WordPress plugin provides every WC-side hook IMS uses. The plugin is **installable directly from the IMS sync page** — go to **Sync → WooCommerce → Connection** and click **Download plugin (.zip)**.

### What it does

- **Invoice buttons** (Customer My Account orders list, customer order detail, wp-admin order screen meta box). Shows the PDF button when the order meta `_ims_invoice_pdf_available` is `yes` (written by IMS's invoice publication) and the accounting link when `_accounting_invoice_url` is set. HPOS-compatible.
- **FX rate receiver (RETIRED in plugin 1.3.0)** — `POST /wp-json/oti/v1/fx-rates` still exists and is still signature-checked (an unsigned request is a 401, which is what **Check helper plugin** relies on), but a signed push is refused with **HTTP 410 and the code `oti_fx_push_retired`** and NOTHING is written (no Aelia option, no `oti_fx_*` option). Aelia is the exchange-rate master (owner ruling 2026-10-24), so the store itself fences every IMS push, whatever state IMS's own lock is in. Plugin 1.3.0 also **no longer hooks the `wc_aelia_currencyswitcher_exchange_rate` filter** (the hook is removed, not made a pass-through), so IMS-stored rates can never override Aelia's on the store, stale or not; it no longer flushes Aelia's caches either. The options earlier versions left (`oti_fx_rates`, `oti_fx_base_currency`, `oti_fx_last_push`) are untouched and nothing writes them any more; a site admin can delete those three options (for example `wp option delete oti_fx_rates`) whenever they like, or leave them. IMS treats the refusal as terminal: one request, no retry, a `SKIPPED` row in the push log (never FAILED, no WARNING), and **Push Now** reports it.
- **Aelia rate read (plugin 1.3.0)** — exposes `GET /wp-json/oti/v1/aelia-rates`, a READ-ONLY endpoint (it writes nothing) signed the same way as the other endpoints (HMAC-SHA256 of the empty body in `X-OTI-Signature`). It returns Aelia's base currency and, per currency, `rate`, `markup` (Aelia's `rate_markup`), `set_manually`, `decimals` when Aelia holds one, and Aelia's own last-update time. It reads Aelia's settings option `wc_aelia_currency_switcher` (`exchange_rates`) and the store currency (`woocommerce_currency`).
- **Answers are never cached (plugin 1.5.4)** — a page cache on the store (LiteSpeed keeps REST answers, "not found" ones included) could serve an old signed answer again, also to a request with no signature. From 1.5.4 every answer the helper's routes give, including refusals and unknown helper addresses, and the invoice PDF carry `Cache-Control: no-store, no-cache, private`, tells LiteSpeed Cache not to store it and sets `DONOTCACHEPAGE`. **The plugin has to be updated on the store for this to apply.** IMS also adds a new random `oti_nc` query parameter to each read (Aelia rates and the incumbents probe), so a read is not answered from an entry stored earlier, whatever plugin version the store runs. The parameter relies on the store's cache not being set to ignore unknown query parameters; if it caches REST answers, exclude `/wp-json/oti/` from the cache as well. Answers a store cached before the update stay in its cache until they expire or the cache is purged, so purge the store's cache once after installing 1.5.4.

- **Cart reference reads (plugin 1.6.0; 1.7.0 adds shipping classes, origins and virtual products)** — four GET-only routes for the cart engine (no shop data is changed; the helper plugin notes each signed read's one-time number in the shop's options table for a short time, and clears old ones), which is switched off unless an administrator switches it on (see below).

### Cart reference reads (plugin 1.6.0 and 1.7.0, used only by the staff test quote)

The IMS can read, without changing anything in the shop, what its cart engine needs to copy the shop's prices. Only the engine's test quote and its comparison with shop orders call these reads, and neither runs while the engine is off. Every request is a `GET`.

| Read | Where it comes from | What is returned |
|---|---|---|
| Discount rules | helper plugin, `GET /wp-json/oti/v1/cart-reference/discount-rules` | The enabled, not deleted Woo Discount Rules rows: the columns that decide a price or show that a rule cannot be copied, and `usage_limit_reached` (yes or no). A condition keeps its options only when it is of type `cart_item_products`, or `user_role` (operator and role slugs only); any other condition is passed on as its type alone, so coupon codes and customer data named in conditions stay in the shop. No description, author, used coupons or usage count. A title is sent (`cart_title`) only for a cart rule that shows no cart label: the shop then shows the title to the customer as the coupon's name |
| Customer roles | helper plugin, `GET /wp-json/oti/v1/cart-reference/customer-roles?ids=` | Role slugs of at most 100 user ids per request. No name, e-mail address or login |
| Coupons | WooCommerce REST API, `coupons?code=`, one request per code | The fields a coupon is judged by. E-mail restrictions are reduced to yes or no inside the reader; `used_by` is not asked for; the code is not passed on |
| Free shipping | WooCommerce REST API, shipping zones with their locations and methods | The `free_shipping` methods of every zone, the rest-of-the-world zone included. `min_amount` is in GBP |
| Fixed currency prices | helper plugin, `GET /wp-json/oti/v1/cart-reference/fixed-price-products` | Which products and variants (drafts and private ones too, not trash) still hold an Aelia fixed price in a currency other than GBP: id, parent id and currency. No price. One database read, because the REST product list is filtered by language; a stored value that cannot be decoded fails the read |
| Catalogue map | helper plugin, `GET /wp-json/oti/v1/cart-reference/catalogue-map` | The structure of the catalogue, so that the ids in rules and coupons can be turned into IMS products: every product and variant that is not in the trash (id, parent id, whether it is a variant, SKU, language-copy group (taken from the term relationships, not from the stored group list, which can be stale), whether it can be sold, its own category and brand ids, and from plugin 1.7.0 its shipping class and the Calcurates origin codes of its `origin` terms, a variant taking its parent's, and whether it is virtual, which a variant does not take from its parent) and every category and brand (id, parent, group), plus the shop's default language. No name, slug or price. Read from the database in a fixed number of queries; a failed query, a group that cannot be decoded or an item in two groups fails the whole read, and IMS also refuses an answer with no products or no categories. IMS waits up to 60 seconds for it, 15 for the others |

The four helper-plugin routes are signed with the webhook secret over the timestamp, method, path and a single-use nonce, inside a 60 second window; on the roles request the `ids` are signed with the path. **They work only after the owner has installed plugin 1.6.0 on the store**; the IMS release does not install it. Until then the reads answer `helper_too_old`. Like every answer of the helper plugin's routes, theirs are never cached (see plugin 1.5.4 above). The coupon and free-shipping reads use the WooCommerce API key IMS already holds. A coupon code is part of the request address, so it can appear in the shop's own web server log.

### Product master reads (plugin 1.8.1, for the product import)

Three more `GET` routes of the helper plugin, signed like the cart reference reads (the `page` of the paged ones is signed with the path), from which the product import of the IMS (`npm run product-master:import`, run by hand) takes its data. **They work only with plugin 1.8.1 installed on the store**; the IMS refuses an older version by name, once, before it asks for any product. They change nothing in the shop (apart from the one-time number of a signed read) and return no customer, order or user data.

| Read | What is returned |
|---|---|
| `GET /wp-json/oti/v1/product-master/translation-groups?page=` | The products that are not in the trash, grouped with their translations: the English one and the copies, ids and language codes. 100 groups per page |
| `GET /wp-json/oti/v1/product-master/product/<id>` | One product or variation: type, parent, status, whether it has a password (never the password), visibility, SKU, GTIN, texts, pictures, categories, brands, tags, attributes and variation values, swatch settings, search fields, the time of the last change, and, for a translated copy where the translation helper plugin is active, whether it still equals its machine translation and whether that was made from the present English text |
| `GET /wp-json/oti/v1/product-master/terms?page=` | Categories, brands, tags and attribute values with language, translation group, parent, names, description, order, swatch settings and search fields, 200 per page; the first page also lists the attributes and the names of the registered shortcodes |

### Recording for the cart replay (schema 2)

`npm run record:woo-store` (see [Installation](installation.md#replaying-a-recording-of-the-real-store)) writes a recording that holds enough of the shop to price its past orders again offline. Its requests are GETs and no shop data is changed (the helper plugin notes each signed read's one-time number in the shop's options table for a short time, and clears old ones). It has not yet been run against the shop. It needs helper plugin 1.6.0 and the webhook secret. Schema 1 recordings still work for the import rehearsal; the cart replay refuses them, because they hold no prices.

| Added in schema 2 | What is kept |
|---|---|
| Products (line products and variation parents) | Regular and sale price (GBP) with the sale dates and change time, category ids, whether it is virtual, weight and sizes, HS code and country of origin, tax and shipping class. No name, description, stock or cost. A product the shop answers 404 for is listed as deleted |
| Catalogue structure | The catalogue map read above, SKUs replaced as on the order lines |
| Tax rates | Rates for a country or region. A rate limited to postcodes or cities is left out; only the number left out is recorded |
| Discount rules | The rule rows; a cart label becomes `rule-label-<n>` (with `&` added where the label holds a character that changes how the shop writes it; an empty label and `0` are kept), and any text that is not an identifier, number or date is blanked. A role the rule names that is not a standard one becomes `role-<n>` |
| Coupons used by the orders | The fields a coupon is judged by, under `coupon-<n>`. Of e-mail restrictions only whether there is one; no `used_by`, no description |
| Customer roles | Per placeholder customer: `customer`, `subscriber`, `wholesale`, anything else as the same `role-<n>` the rules use |
| Spanish and Portuguese postcodes | One fixed postcode per VAT region. Where the customer's own is that postcode (Portugal: its four-digit part), none is recorded. So an ES or PT order with no recorded postcode was placed with the fixed one (Portugal: the same four digits) or with none |
| Order meta | Also the gateway's fee and net amount (`_paypal_*`, `_stripe_*`) and Stripe's payout currency (PayPal stores none). No cost of goods. Meta that is not on the keep list is dropped, name included; only the number dropped is recorded |
| Order line SKUs | Kept where a product of the recording has that SKU, otherwise a placeholder |
| A line's price record (`_wdr_discounts`) | Unit price before and after the rules, the saved amount, and per applied rule its id, type and figures. No title or label |
| Coupon lines | Whether `coupon_info` holds id 0 (a discount rule's own coupon, named `rule-label-<n>`) or a real coupon's (replaced). The shop is asked only about real ones |

Personal values and coupon codes shorter than 4 characters are not searched for by the final privacy check; they are protected only by the field-by-field replacement.

### Partial-shipment signature (plugin 1.5.3)

The partial-shipment route used to check an HMAC of the request body only. The order id (in the URL) was not covered and there was no timestamp or nonce, so a captured signed request could be replayed for ever, or pointed at a different order. Plugin **1.5.3** closes that: it **requires** `X-OTI-Signature-V2`, an HMAC-SHA256 of `timestamp \n POST \n /wp-json/oti/v1/order/{id}/partial-shipment \n nonce \n body` (headers `X-OTI-Timestamp` and `X-OTI-Nonce`), refuses a timestamp more than 300 seconds from the store's clock, and accepts each nonce once. The old body-only `X-OTI-Signature` is ignored by 1.5.3.

**This is a change to the store's WooCommerce plugin: deploying it needs the owner's explicit OK, and the IMS release does not deploy it.** Owner decision 2026-11-18: the stage store first, verified, then live in a quiet window. IMS sends BOTH signatures from this release on, so it works against a plugin of either age:

1. Release IMS (it sends the new headers and still the legacy `X-OTI-Signature`; an un-upgraded plugin keeps accepting the legacy one and ignores the rest).
2. Owner-approved: install plugin 1.5.3 on the **stage** store. Send a partial shipment from IMS (stage) and check it is accepted and a repeat of the same request (same nonce) is refused with `oti_ps_replayed`.
3. Owner-approved, in a quiet window: install plugin 1.5.3 on the **live** store and repeat the check with a real partial shipment.
4. Only when every store runs 1.5.3 or later: remove the legacy `X-OTI-Signature` from the IMS sender (`signPartialShipmentLegacy`). Until then the old signature is still sent and an un-upgraded plugin stays replayable.

Install 1.5.3 on the store before relying on the protection: IMS cannot tell which version the store runs. A store on 1.5.3 with an IMS that predates this release refuses every partial shipment (401 `oti_ps_missing_sig`), so release IMS first.

### Aelia as the FX master (flag, default OFF)

Owner ruling 2026-10-26: Aelia, the WooCommerce currency switcher, is the exchange-rate master and `fx_rates` is IMS's central copy.

- **The flag.** Settings → Accounting → **FX Rates → Exchange-rate source** (setting `fx_rate_source`): `ECB (frankfurter)` is the default and changes nothing. `Aelia` makes the scheduled FX refresh (and **Update now**) READ Aelia through the helper plugin instead of fetching frankfurter, makes the health check judge Aelia's freshness (Aelia's own last-update time, warning after 36 h) instead of the last frankfurter fetch, and **disables the IMS → WooCommerce rate push** (with the flag OFF the push code still runs, but plugin 1.3.0 refuses it, see the receiver above; nothing at P1 relies on it: the ownership map has the P1 and P2 owner of `woocommerce.fx-rates` as `aelia` and the producer hold keeps IMS from writing it, so the refusal is harmless. The IMS-side push code is kept, flag-gated, and not removed) (the toggle and **Push Now** on the sync page, the push after a fetch, and the push log gets a notice). The frankfurter and push code stay in place for the ECB source. Switching it back to ECB restores both.
- **The pre-markup rule.** Aelia stores a `rate` and a `rate_markup` per currency. The markup is an absolute amount Aelia adds to the rate for storefront prices (a price uplift, not an exchange rate). IMS stores the `rate` **exactly as Aelia holds it** (`source = aelia`) and never `rate + markup`; the endpoint returns the markup separately only so it can be seen and checked. Xero, documents and the ledger therefore convert at the exchange rate.
- **Dating.** Each stored row's time is Aelia's own last-update time, not the time IMS read it, so re-reading the same Aelia update writes no second row. A rate that changes under the same update time is refused.
- **What is refused (nothing stored, nothing substituted: never 1, never frankfurter).** A missing rate; a rate that is not a plain positive number; a rate with more than 8 decimals (it would be rounded, so the row would not equal Aelia's); a base currency different from IMS's (the whole read); a missing or future update time (the whole read); a currency Aelia lists that IMS does not know; an active IMS currency Aelia does not list. Refusals show as a partial or failed refresh in FX health and in the activity log, and the existing rates stay in use.
- **The cutover (the lookup is source-aware).** Switching to Aelia records the instant (setting `fx_rate_source_since`) together with the source, under the exclusive FX table lock. From that instant every rate lookup (documents, accounting, the FX gain/loss report) may use only Aelia rows and manual overrides: a newer ECB row is never used, and a currency Aelia has not given is refused (`no_rate_from_selected_source`), never answered from an old ECB row. Lookups dated BEFORE the instant are unchanged, so past documents keep their rates. Switching back to ECB records its own instant and restores the plain latest-row rule (Aelia rows already stored stay valid rates; nothing can be stored from Aelia after the switch back). While the switch happens a rate push in flight finishes first, no push is sent after it, and an ECB refresh that was in flight stores nothing.
- **Old Aelia rates are warned about, not refused.** If Aelia's own last-update time is more than 48 hours old when IMS reads it, the refresh also writes a WARNING to the activity log and notifies every administrator ("Aelia exchange rates are old"). The warning refuses nothing by itself: IMS keeps using the latest rates it has stored, and rates older than those are refused (`aelia_update_regressed`). It is repeated by each refresh that still finds them old (daily with the default schedule, and on **Update now**). Check the currency switcher's rate update on the store, and that the plugin is 1.5.4 or later with the store's cache purged. The health check's 36 hour freshness warning is separate and unchanged.
- **Manual overrides** keep working: a pinned currency is skipped by the Aelia read, and a pin is ranked over any Aelia row like any other row. Clearing a pin under the Aelia source takes Aelia's rate (before markup), dated by the clearing action so that it supersedes the pin.
- **A new currency** added under the Aelia source gets its rate at the next scheduled read (frankfurter is not asked).
- **The switch reads Aelia first.** Choosing **Aelia** reads the store once and stores the answer, all inside the one step that commits the switch (under the exclusive FX table lock, so there is no window), and the switch is made only if every currency enabled in IMS has a valid rate (before markup) from that read (stored now, already stored, or pinned by a manual override). If the store cannot be read, the answer is refused, or a currency is missing, the switch is **refused**: the source stays ECB, nothing is stored, and the **Exchange-rate source** card shows what is missing. The read is abandoned after 20 seconds and the whole step is rolled back after 45 seconds, so the exclusive lock is held at most about 45 seconds (normally under a second) and rate pushes, CSV imports and refreshes wait that long at worst. Switching back to ECB needs no read. "Has a valid rate" is decided by the real rate lookup: with the new source and instant written in that same step, every enabled foreign currency is looked up at the switch instant, and each must resolve to an Aelia rate or a manual override, or the whole step is rolled back and the failures are named. A switch is also refused outright when Aelia's last-update time is later than the switch instant (the message says by how many seconds the store clock is ahead). The regular scheduled read tolerates an Aelia time up to 5 minutes ahead and stores that row; until the clock reaches it the lookup does not see it (it uses the previous Aelia row, or a manual override, or refuses `no_rate_from_selected_source` for a currency with none), and it takes effect by itself afterwards.
- **Before switching the flag on.** The helper plugin **1.3.0 or later must be deployed on the store, with the shared secret set, by the owner (owner-approved deploy)**; IMS does not install it. Until it is there the Aelia read fails visibly (404 from the store) and the old rates stay in use. After switching on, the newest ECB row is newer than Aelia's last update, so the stored Aelia rates take effect once Aelia's next update lands.

### Installation

1. In the IMS, go to **Sync → WooCommerce → Connection** and click **Download plugin (.zip)**.
2. In WordPress admin, go to **Plugins → Add New → Upload Plugin**, choose the zip, and click **Install Now**.
3. Activate the plugin.
4. In WordPress admin go to **Settings → onetwoInventory** and paste the same shared secret used for WC webhooks (visible in the IMS Sync → WooCommerce → Orders tab).
5. Back in IMS, on the same Connection page, click **Check helper plugin** to verify the connection. Do not rely on **Push FX rates daily** or **Push Now**: helper plugin 1.3.0 refuses every rate push (see above), so they only record a skipped row.

### Aelia Currency Switcher

The store (Aelia) owns the exchange rates. IMS cannot push rates to the store: helper plugin 1.3.0 refuses every push and no longer overrides Aelia's rate, so Aelia's own rates and markups apply on the storefront exactly as you set them in Aelia. Reading Aelia's rates into IMS is built but **not yet switched on** (the Exchange-rate source setting stays on ECB until you are told otherwise); until then IMS takes its rates from the daily ECB fetch.

### Other multi-currency plugins

Helper plugin 1.3.0 does not feed exchange rates to any currency plugin on the store, so no adapter is needed or possible. Set rates in your multi-currency plugin (Aelia, CURCY and so on) as usual; IMS does not write to them.

## Storefront erasure request (Anonymise)

Setting `wc_erasure_request_enabled` (default off; Sync > WooCommerce > *Storefront erasure request*) makes **Anonymise** on a contact with a storefront account or orders call the o3d-privacy plugin first: `POST /wp-json/o3d-privacy/v1/erasure-requests`, one request per address: the contact's email, the account email the shop holds for the contact's own storefront account, and order emails that are the same mailbox as those (module `erasure-api`, plugin 0.4.0 or later, enabled on the store). Auth is a WordPress application password (`wc_erasure_api_user`, `wc_erasure_api_password`, encrypted at rest) of a user who passes both `erase_others_personal_data` and `delete_users` (core's erasure screen needs both; the first is a meta capability core maps to `manage_options`, so a role holding only that primitive does not work). In practice this is an Administrator-equivalent user (or a custom role granted `manage_options` and `delete_users`) with its own application password; treat the stored credential as shop-admin. **The password is bound to the storefront it was entered for:** saving it records the shop address, and Anonymise refuses to send (nothing is sent) when that is not the shop IMS is connected to now. A password saved before this check existed has no binding and is refused the same way, with a message to enter the application password again and save (Sync > WooCommerce > Storefront erasure request). The WooCommerce consumer key does not authenticate plugin routes. The plugin creates or reuses a `remove_personal_data` request, confirms it without emailing the person (the operator's click is the identity confirmation), runs Woo's and its own erasers, and answers with the request id and per-eraser results. IMS (`lib/domain/erasure/storefront-erasure.ts`, `lib/connectors/woocommerce/erasure-request.ts`) records the request id and outcome on a retained activity-log row (`gdpr_storefront_erasure_requested`, no email) and erases locally only when every request completed; a held, timed-out or failed call erases nothing and is safe to retry (the endpoint is idempotent). It is a storefront write: it asks the producer seam (ownership-map operation `woocommerce.erasure-request`) and the egress barrier, so stage and a held destination send nothing. IMS does not separately propagate to Mintsoft, Fulfillable or Click & Drop: the plugin's cross-system erasure and IMS's existing storefront-anonymisation detection do that, as for a customer-initiated request. Contacts with no storefront account or orders are erased locally only.

## Sync Log

The **Sync Log** tab shows the last 100 synchronisation events. Each entry includes:

- **Direction** — From store (import) or To store (push)
- **Type** — the entity the row is about: for example SalesOrder, Product, StockLevel (older rows and a few flows use ORDER or SalesOrderEdit)
- **External ID** — the storefront entity ID
- **Status** — PENDING (queued or in flight), SYNCED, FAILED, or QUARANTINED (a refund IMS parked on purpose until a person resolves it)
- **Error** — details if the sync failed

Use this log to troubleshoot sync issues and verify that orders and products are flowing correctly.

## When IMS is not allowed to write to WooCommerce (producer-side hold)

On an installation where the producer-side hold is switched on for WooCommerce (`PRODUCER_HOLD_ENFORCED_DESTINATIONS` names `woocommerce`; see "Producer-side hold" in the installation guide) IMS reads from the store as usual but **writes nothing to it** until the store is granted and the live-from instant has passed. This is separate from, and in addition to, the outbound-write hold at the HTTP boundary.

What you see while it is held:

- **Stock.** Stock changes do not queue a push, and **Push Stock Now** and the daily reconcile do not send anything. Push Stock Now reports the single-sourced sentence beginning "Not sent by IMS: writes to WooCommerce are held on this installation" followed by "nothing was pushed". The daily reconcile does **not** record itself as done, so the first run once writes are allowed catches the store up. The setting "Push stock levels to WooCommerce" still has to be on for a push to happen at all: with it off you get the usual "Stock sync is disabled in settings" and no shadow is kept.
- **Order status, tracking, partial shipments, the WMS-status note, product details, exchange rates and webhook registration.** None is sent. The buttons that trigger them (Register webhooks, Push exchange rates now, the helper-plugin check) show the same sentence. An order that ships, is cancelled or is put on hold in IMS still does so: it simply has no storefront job, and the storefront is not told.
- **Nothing is queued for later.** What IMS would have sent is kept as a *shadow record* (what it was, which order or product, how many times it was produced) and is **never** delivered afterwards. Once writes are allowed, IMS starts from the current state rather than replaying what was held. A shadow is not a failure: nothing is retried, nothing dead-letters, and nothing appears in the sync exceptions list for it.
- **Jobs that were already queued** before the hold was switched on stay exactly as they were. The stock, order-completion, cancel and hold queues stand down: they claim nothing and spend no attempt.
- **A shadow does not say the storefront is unchanged.** The sentence names who owns the operation in the current phase (for example the WooCommerce-Mintsoft plugin, or Qoblex for stock). IMS did not send it; check WooCommerce before acting on the assumption that the store has, or has not, been updated.

## Cron Jobs

WooCommerce is now webhook-first. Scheduled jobs exist for backup reconciliation, retry draining and the withdrawal backstop, not as the primary intake path. Three jobs belong to WooCommerce, all on by default and all on **Settings > System > Scheduler**: `wc-reconcile` (hourly), `shopping-webhook-inbox` (every 5 minutes: processes stored webhook deliveries, including product and refund ones, and retries queued order completions) and `wc-withdrawal-sweep` (every 15 minutes: re-checks orders IMS refused, by order ID).

### Primary scheduled endpoint

Use `/api/cron/wc-reconcile` as the scheduled WooCommerce endpoint. By default it runs hourly (see the stock catch-up above); the order and product backup reconciles still keep their own once-a-day gate while webhooks are the main route.

What it does:

1. Reconciles orders if order webhooks are not active or the daily backup reconcile is due
2. Runs the cancellation backstop (a cancellation or trash WooCommerce holds but no delivery brought) and retries releases of sales invoices held back for their WooCommerce number
3. Reconciles products if **product sync is on** and its direction is WooCommerce to IMS or both, and product webhooks are not active or the daily backup reconcile is due
4. When stock sync is on: records the stock corrections refunds still owe the store, drains queued stock retry jobs, and (once every 24 hours, in windows) force-pushes current stock

Order reconcile also backfills orders that were intentionally skipped while `wc_initial_import_completed` was not yet `true`. The reconcile path uses its own `last_wc_order_reconcile_at` cursor, so the first reconcile after initial import completion can import those missed live orders.

**A product that can never import does not stall the rest of the catalogue.** Each product sync
carries a cursor — the point in WooCommerce's own modification history the next run reads from — and
it only moves forward on a run with no failures a retry could fix. A failure that *no* retry can fix
is treated as the opposite: a duplicate GTIN, a WooCommerce id already mapped to a different IMS
product, or a product-structure conflict is **counted and named at ERROR level, and the cursor moves
past it**. Holding the cursor for those was a stall, not caution — every later run re-read the whole
catalogue from the same watermark, re-imported all of it, and re-failed on the same product, for
ever.

The log line names each blocked SKU, and the manual product sync shows them as **blocked (needs an
operator)** separately from the error count, because re-running is the one thing that cannot help.
That line and the cursor move are written together: if the line cannot be recorded, the cursor does
not move either, so products are never skipped past with nothing naming them.
One thing to know when you fix one: if the remedy is on the IMS side — clearing a product's external
mapping, or resolving a structure conflict under **Sync > Exceptions** — WooCommerce's
own record of the product has not changed, so the cursor has nothing to find. **Re-save the product
in WooCommerce** after fixing it and the next sync picks it up.

The cron endpoints require a `CRON_SECRET` header for security. Cron setup is usually handled by your administrator during deployment.

## Historical Order Import (Forecasting)

Separately from the order sync, you can import past completed WooCommerce orders for **demand forecasting** from the Analytics page. This creates stock movement records (not sales orders) used by the forecast algorithm. See the [Analytics documentation](analytics.md) for details.

## Warehouse Configuration

Stock sync and order allocation use warehouses marked with **Sync to Store**:

- Stock push aggregates available quantities across all synced warehouses
- A product's **channel buffer** at a synced warehouse is held back from that aggregate
- Imported orders are assigned to the first synced warehouse that is also marked as default
- Configure this per-warehouse in **Settings > Inventory**

## A stuck stock push job

If the process that was pushing a product's stock to WooCommerce crashes or is killed, its job stays "processing" in the outbox. IMS never re-runs such a job on its own, because a second send could land an older quantity after a newer one.

- **What you see.** Once the job has been processing for more than ten minutes, the stock sync run (which runs every few minutes) or the next stock change for that product, whichever comes first, writes a `stock_sync_parked_row` WARNING to the activity log. It names the product's SKU and the stuck job, and it appears once per stuck job. The latest stock is queued at the same time as a new, forced job, so the store is brought up to date within the next run instead of waiting for another change or the daily reconcile (while the stock push is on and not held).
- **What to do with the parked job.** Nothing is urgent: it no longer blocks the product. Open it in the integration outbox admin, check the product's stock on the store, and when satisfied dead-letter it so it stops showing as processing. Later stock changes do not revive it.
- **Older jobs are closed.** If an older job for the product is retried or requeued while a newer one exists, IMS closes it as superseded instead of sending its older quantity.

## Troubleshooting

| Issue | Solution |
|---|---|
| Orders not importing | Check that order sync is enabled, the initial import is complete, and the relevant WC statuses are selected |
| Webhooks not received | Verify the webhook secret matches in both systems (after a rotation, re-run "Setup Webhooks"; the old secret is accepted for 48 hours only). Check the Sync Log for entries. Try "Setup Webhooks" again. |
| Wrong tax on imported orders | Import tax rates from WooCommerce and verify the mappings on the Tax Rates tab |
| Stock not updating in WC | Ensure stock sync is enabled and at least one warehouse has **Sync to Store** checked |
| Duplicate orders | Order import is idempotent — a delivery for an order IMS already holds is recognised and not imported again (it writes no new order). Check the order's own Sync Log entries and its WooCommerce order ID. |
| Consumer secret rejected | Re-enter the full consumer secret (not the masked version). Generate a new key in WooCommerce if needed. |
