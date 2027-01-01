# Sales Orders

Sales orders track customer purchases from creation through to allocation, multi-shipment dispatch, and completion. Orders can be created manually or imported automatically from WooCommerce.

## Sales Order List

The sales order list is a paged overview of all orders (50 per page). Search, the filters, the sort and the page number are in the address, so a view survives reload and Back and can be bookmarked or shared, and the line above the table says "Showing 1-50 of N sales orders".

- **Search** looks across **every** order in the database, not just the newest ones: order number, the storefront's order number, customer name, customer email, tracking number (on the order or any shipment) and the SKU of any line. Press nothing; the list updates a moment after you stop typing.
- **A search always includes Completed, Delivered and archived orders.** An archived order carries an **Archived** badge.
- **Hide completed** (ticked by default) keeps finished work out of the everyday list, and the line above the table says how many Completed and Delivered orders that hides. Untick it to see them. Choosing **Completed** or **Delivered** in the status filter shows them too.
- **Include archived** shows orders that data retention has archived (old Completed and Delivered orders). Archiving only hides an order from the default list; it is still searchable, and it changes nothing a report counts.
- **Sort** by clicking a column heading: **Order**, **Customer**, **Status**, **Total** (compared in your base currency), **Warehouse**, **Created**, **Items**, **Shipped**, **Payment** or **Shipping**. Click the same heading again to reverse it; the arrow shows which column and direction is in use. The sort covers the whole list, not only the page shown, and starts again at page 1. The list opens newest first. On a phone, use the **Sort** list above the orders. Other columns cannot be sorted.
- **Filter by status** to focus on orders at a specific stage
- **Filter by invoicing** — the **Invoicing** filter shows orders that are **Not invoiced**, **Partially invoiced** or **Fully invoiced** (pick one or several). It is separate from the status filter and combines with it. Picking an invoicing state includes Completed and Delivered orders, because a shipped order that was never invoiced is exactly what it is for; archived orders stay hidden unless you tick **Include archived**. See [Invoicing state](#invoicing-state).
- **Quotes tab** — the **Quotes** button above the search shows only quotations (see [Quotations](#quotations)); **All orders** goes back. A quote carries a **Quote** badge, and an **Expired** badge once its validity date has passed.
- **Filter by a custom field** — when [custom fields](#custom-fields-on-orders) exist for orders, a drop-down lists every text field that has fixed choices, and every yes / no field, with each choice. Pick one to see only the orders holding that value (for example *Process stage: Pack*). Orders that have no value for the field are not matched by any choice. The filter is in the address, so it combines with search, status and the other filters and can be bookmarked.
- **Export to CSV** for reporting or use in external tools
- **Columns** — the **Status** column shows the order's stage. Use the column picker to add more, for example **Invoice** (Pending, Invoiced, Paid, or the refund state), **Stock Status**, **WMS Status** and **WMS Dispatch**. Your choice is remembered in your browser.
- **Refund state** — an order's refund state is separate from its stage (see [Order Statuses](#order-statuses)). On the list it shows in the **Invoice** column as **Part. Refunded** or **Refunded**.
- **WMS status** — when an order ships from a warehouse bound to a WMS (e.g. Mintsoft), a chip shows the WMS's fulfilment state (e.g. new, picking, dispatched, cancelled). The order detail page refreshes it live and deep-links to the order in the WMS admin; the list shows the most recent cached value. An order only pushes to the WMS once it is paid and ready to fulfil and dispatch push is enabled (see Settings → System → Scheduler). On an installation that is not yet allowed to write to the warehouse (the producer-side hold is switched on for it), nothing is pushed: the order stays as it is, the **Replay** and **Re-push** buttons say "Not sent by IMS: writes to Mintsoft are held on this installation" and change nothing, and IMS keeps only a record of what it would have sent. That record does not say whether the warehouse already holds the order (another system may have created it), so check the warehouse before acting. If you hold or cancel an order that Mintsoft has already started picking (or that Mintsoft has merged into another order), IMS cannot cancel it there: the order shows under **Sync → Exceptions** as "Hold not honoured" / "Cancel not honoured" and a **Raise a warehouse query** task is added under Exceptions for you to pass on to the warehouse (IMS writes no note on the Mintsoft order: the warehouse does not read them). IMS keeps watching the order, so if it ships after a hold the shipment is recorded as normal; if it ships after a cancel IMS does not record it for you and the order appears in the stuck-despatch list for you to decide what to do with the goods. An order whose creation timed out is linked to the order Mintsoft already holds for it once Mintsoft's own reference proves it is the same order; otherwise Replay on the "Create outcome unknown" row does the same check. The **WMS Dispatch** column shows whether IMS has sent the order to the warehouse (Queued, Pushed, Held, Cancelling, Cancelled, Failed or Payload invalid). See [Warehouse (Mintsoft)](warehouse.md) for how the warehouse connection works.

### Bulk actions on the list

Tick the box at the start of a row to select an order, or the box in the header to select every order on the page. A bar above the table shows how many orders are selected and offers three actions. Selection is per page: changing page or filter clears it.

- **Allocate** runs the same auto-allocation as the **Allocate** button on the order page, for each selected order that is in **Processing**. An order that is already allocated (or picking or packing) is skipped as "Already allocated"; a draft, on-hold or waiting-for-payment order is skipped as not ready; a finished or cancelled order has nothing to allocate. If stock is short the row says how many units wait on backorder.
- **Advance status** moves each selected order one step forward along the same flow as the order page's workflow button: Draft or Pending Payment to Processing, Processing to Allocated (the allocation above), Shipped to Completed, and Completed to Delivered (only when delivery tracking is on). It never ships, cancels or holds an order, and it queues nothing the single-order button would not queue. Orders in Allocated, Picking or Packing move on through their shipments, so they are skipped as "Not in a state that can advance"; so are archived orders and orders with no next step.
- **Print packing slips** opens one combined PDF with a slip per selected order (each starting on a new page), drawn exactly as the order page's packing slip. Draft and cancelled orders get no slip; a closing "Not printed" page lists them.

Each order runs on its own, one after another, using the same checks and permissions as its single-order button, so one order failing never stops the others and nothing is rolled back. When Allocate or Advance finishes, a result panel lists every selected order as **Done**, **Skipped** (with the reason) or **Failed** (with what to do), with totals at the top. You need the **sales.process** permission (Admin, Manager and Warehouse roles) to run Allocate and Advance; printing needs only sales access. At most 100 orders can be selected for one action; a page holds 50.

## Custom fields on orders

If your company has set up order fields in **Settings > Custom fields**, a **Custom fields** card appears at the bottom of the order page, grouped by the field's group name. Use it to record things IMS has no column for, such as a process stage or an internal reference, without a software change. Values are validated on the server by the field's type (text, dropdown choice, whole or decimal number, yes / no, date, date and time in UTC, JSON, link) and nothing is saved if any value is refused.

- **Who can change them.** The permission that lets you edit an order's notes (create sales orders). Anyone with sales access can read them. Changes are written to the **Activity Log**, which names the fields that changed but never their values.
- **Orders from WooCommerce start with no values.** Nothing is filled in automatically when an order is imported; operators enter them in IMS. They are not read back from the store.
- **Internal only.** Custom field values are never sent to WooCommerce, Mintsoft or Xero, and do not appear on invoices or other documents.
- **Personal data.** A free-text field can hold something about the customer. Custom field values on an order are **erased** with the order when the customer or order is erased (see [Personal-data erasure](erasure.md)), and an erased order can no longer be given values.
- **Hidden fields.** When an administrator hides a field it disappears from the card and the list filter, but its values are kept and return if the field is shown again.

## Creating a Sales Order

To create a new order manually:

1. Click **New Sales Order**
2. Search for and select a customer
3. Add products by searching your inventory (SKU, name, barcode or MPN across the whole catalogue; up to 20 matches; variable parents and non-inventory items are not offered)
4. Set quantities, prices, and any discounts
5. Add notes if needed
6. Save the order

A product answered **Yes** for **Gift card** is recorded on the line as a gift card: its sale posts to the gift card liability account, not Sales, and the line must carry no VAT (see *Gift Card Products* in the Inventory help).

A gift card line added by hand starts on the **No VAT** rate: on the order form, when editing an order, as a replacement added with a return, and on a clone of an order whose card line carried VAT (the price stays as typed and the VAT is dropped). You can still choose another rate on the line, but the invoice is not posted while a gift card line carries VAT, and the form says so. The No VAT rate is the one active 0% sales VAT rate with the accounting tax type NONE (not reverse charge). If there is none, or more than one, IMS does not guess: the line gets the usual VAT rate and the form says why. Shipping does not take its VAT rate from gift card lines: where the only products charged are gift cards, choose the order's **VAT Rate** before charging shipping. An order from the shop keeps the shop's VAT.

A Draft can be changed afterwards with **Edit order** (see *Editing an order* below).

The totals at the foot of the form read from top to bottom: **Subtotal** (quantity times price, before any discount), **Line discounts**, **Order Discount**, **Shipping**, **Fees** and **Total**. With prices without VAT, the VAT lines are added above **Total**; with prices that include VAT they are listed under it as "of which VAT".

The **Ship From** warehouse is only the first choice for allocation. When a line asks for more than it has available, a note under the product name says so. If the other warehouses that can fill the order hold the rest, the note says the rest can be allocated from another warehouse. Only when all of them together are short does it say how many units are short and whether they will be **Backorder** (the product is set to "Continue selling") or stay **Unallocated** ("Stop selling"). The warehouses counted are the ones allocation uses: active and available for sale, for a shop order also synced to the shop, and no quarantine warehouse while the condition check on returns is on. For a kit, the figure is the whole kits each warehouse can build from its parts. The note looks at each line on its own. A VAT rate warning is written in the same place.

The order form shows an estimated **COGS** per line, **Est. COGS** and **Est. Margin** to Admin, Manager and Finance users only; other roles do not see unit costs.

The **Ship From** warehouse is pre-selected with your default warehouse (the first warehouse if none is marked default); change it if the order ships from elsewhere. The stock figures beside each product are for the selected warehouse.

**VAT and "Incl. VAT".** The order has one default VAT rate and one setting for whether the prices you type include VAT. If prices include VAT, choose the order's default VAT rate: the VAT is taken out of the prices you typed, the order totals are what you typed, and the invoice goes to the accounting system as VAT-inclusive at those same prices. Ticking **Incl. VAT** while the default rate is **No VAT** and a line carries VAT (from its product's tax category or a rate you chose on the line) is refused, because the prices could be read two ways: choose the default rate, or untick **Incl. VAT** and enter net prices. The **Incl. VAT** box is always shown, even when the rate is **No VAT**. A draft saved earlier in that state cannot be moved out of Draft; cancel it and create a new order. Clones made and shipped before this was fixed have no invoice and need one raising by hand.

**VAT on shipping for an order created in IMS.** Shipping (fees included) is taxed at the order's **VAT Rate**. You can leave that box on its first choice when every product line that charges something is on the same VAT rate: shipping then takes that rate, the box reads **From the products**, the form names the rate under the shipping amount, and the order stores it. When you chose a rate yourself the form says so there instead. Saving is refused, with the reason, when the products are on different VAT rates, when a product line has no VAT rate, when no product line charges anything, or when the products are reverse-charged: choose the order's **VAT Rate** (for reverse charge, rather charge shipping as a product line on the reverse-charge rate, which is sent on the reverse-charge tax type as the goods are). Because the rate is stored as the order's VAT rate, an order discount is taxed at it too.

**Editing.** An order that stores a VAT rate opens with that rate selected, whether you chose it or it came from the products, and saving keeps it: changing the lines or the customer does not change it. When it is not the one rate all the charged products are on, the form says so ("Shipping uses ..., the products use ...") and still saves; for goods going to a zero-rated export destination it says that shipping still has the saved rate. Choose **From the products** in the **VAT Rate** box to have the rate taken from the products again. If the stored rate has since been renamed or switched off and the order charges shipping, the products' rate is used as long as it is the same percentage; when it is a different one, an order with a posted invoice cannot be saved until you choose a rate (or **From the products**), and any other order is saved on the products' rate with a warning that the form also shows on opening. With **Incl. VAT** ticked, choosing another rate in the **VAT Rate** box keeps the shipping amount before VAT, so the figure in the **Shipping** box changes with the percentage; when the stored rate is gone, the amount before VAT is worked out from the percentage the order was saved with, so choosing a rate with that same percentage (for example the renamed one) leaves the figure as it is. An order with no stored rate opens that way; if it was saved earlier with shipping and no VAT on it, it gets that VAT the next time you save it through **Edit**: the form shows the old and new total before you save, and IMS says it again after saving. **Edit addresses & notes** changes no amount. An edit of an order with a posted invoice is refused if the invoice update would send shipping or the discount with no accounting tax type. Orders from your shop, and shipping to an export destination that is already zero-rated (see **VAT Rates** in Settings), are not affected.

**CSV import.** Imported orders follow the same rule: a file with shipping and no tax rate on its rows takes the products' rate, and an order whose products do not share one is refused. The dry run reports it.

**Shipping and discount accounts must be set.** An order with shipping, or with an order discount, can only be saved or finalised once the matching account is set under **Settings > Accounting**. Otherwise the invoice would leave that amount out and not match the order total, so IMS refuses with a message such as "This order has shipping of ... but the shipping account is not set in the accounting settings" (or "... order discount ... the discount account is not set ..."). Nothing is saved, allocated or queued. Set the account and try again.

**An invoice that would not match the order is refused.** When a live order is created, IMS builds the invoice it would send and checks that it totals the same as the order (within a few pence of rounding). If it does not, the order is not saved and the message shows both totals.

**Design note: the invoice and the allocation are separate.** Creating a live order saves the order and queues its sales invoice in one step: either both exist or neither does. Allocating stock is a separate step after that and may legitimately leave the order unallocated or short (a backorder), exactly as a WooCommerce order is invoiced when it is imported, before any stock is allocated. When that happens IMS tells you: the create screen shows "The order was created, but: stock was NOT allocated ..." (or how many units are on backorder), the order's activity log carries an `allocation_failed` or `backorder_recorded` entry, and the order's allocation panel shows what is unallocated. The order is picked up again when stock arrives or when it is paid and moves to Processing (the backorder allocation and the reallocation sweep).

**Order discount VAT per rate (off by default, admin switch).** Normally the VAT on an order-level discount is worked out at the order's default VAT rate, which is wrong for goods at another rate. When an administrator turns on `sales_order_discount_tax_apportion_enabled` (it has no settings screen; an administrator sets it with `npm run settings:set`), the discount of an order you create or edit afterwards is spread over its lines in proportion to their value and each share is taxed at its own line's rate; a discount larger than the goods is capped at the goods and can no longer make the order's VAT negative. The sales invoice then carries one discount line per VAT rate (all on the discount account), a refund gives back each rate's share of the discount under that rate, and the VAT report shows each rate's VAT net of its share. Orders created before the switch was turned on keep the old treatment, and so do their refunds. Lines with no VAT rate of their own (no rate is set up for the product and the order's default VAT rate is not set or not active) are grouped together at the order's own VAT percentage, which is not necessarily 0% (it can be 20%), and take their share of the discount at that percentage. Every group of the discount is posted on the accounting tax code of its own VAT rate, and the no-rate group on the accounting tax code of the order's default VAT rate, so each needs one. An accounting tax code of NONE does not count: a discount line cannot be posted on it. When a group has no usable code, the order is refused with a message that names the group: when you create it as a live order or edit a confirmed one (choose an order default VAT rate that has an accounting tax code, or give those lines a tax rate that has one, or save it as a draft instead), and when you finalise a draft (map the VAT rate to an accounting tax code in the tax rate settings, or edit the draft to choose an order default VAT rate that has one, then finalise again). A rate you map after saving the draft counts straight away: the code is read from the VAT rate when the draft is finalised, so the draft does not have to be saved again. Once the invoice has been posted, this changes: a refund or credit note reverses the invoice's goods lines, its discount (each rate's share, or the single discount line) and its shipping on the accounting tax codes the invoice was posted with, so a VAT rate you re-map to another code afterwards does not move that invoice's VAT between codes (or VAT boxes); the new mapping applies to invoices not yet posted. IMS reads the VAT rate's current code instead, as before, when it has no usable record of how the invoice was posted: an order with no posted invoice, an invoice posted by Xeroom or linked by hand (no sync record), a newest invoice record that is still in flight (an update accepted but not yet confirmed falls back to the rate's current code even though the ledger may still hold the older version), operator-asserted, not proven absent or no longer readable (an older version is never read in its place; a shadow or a never-sent failed update is skipped and the record before it is used), an EU scheme or B2B zero-rate invoice (its lines were retyped and no longer name their rate), and a goods line with no tax rate (it takes the order default code as it is now). IMS's record of how an invoice was posted is its sync log. The confirmed invoice and invoice-update rows of an order are never deleted by sync-log retention, and at the normal window their payload is reduced to the tax-code fields (the posted codes and the rate each came from, plus ids, dates and amounts; customer names, emails, line text and the reference are removed), so this record outlives the window; an order with no such row (an invoice posted by Xeroom or linked by hand) has none. When a refund of an invoiced order has to use the tax rates' current codes for a line (IMS has no usable record of the posted codes, the newest invoice update is still in flight, or the line names no tax rate), IMS writes one warning on the order's activity log, `refund_used_current_tax_codes`, naming the lines, the codes used and why. The refund is still recorded; check the credit note's VAT against the invoice, because if a tax rate was re-mapped after the invoice was posted the credit note may sit on a different code. A draft, including every order imported from a CSV file, can still be saved; it is checked against the VAT rates as they are when it is finalised. The check is skipped while accounting sync is switched off, because no invoice is queued then. The VAT report and the reconciliation pack read the split differently on purpose: the pack prices each discount line the way Xero does (to the penny, per tax code) and is the figure that reconciles with Xero, while the VAT report uses the VAT stored with the split (four decimal places), so a rate's row can differ from Xero's pennies by about half a penny (in the order's currency) per discount line per order. Do not turn it on before your accountant has confirmed the treatment, including how Xero rounds the VAT of a negative discount line.

**Cloning.** **Clone** makes a new **Draft** with the same lines, prices and VAT basis. A draft holds no stock and has no invoice; move it out of Draft (for example to Pending Payment or Processing) when it is ready and stock is allocated and the sales invoice is queued then, exactly as for any new order. Allocating a Draft directly is refused. Finalising a draft is **one step**: the status change, the stock allocation and the queued sales invoice all succeed together or none of them does, so a failure (no stock, an invoice that does not match the order, a missing shipping or discount account) leaves the order as the draft it was. It also checks that the invoice that would be sent totals the same as the order (within a few pence of rounding); if it does not, for example because shipping is taxed at a different rate from the order's default rate, the draft is not finalised and the message shows both totals. A clone of a WooCommerce order whose shipping has its own rate hits this, because the order does not store the shipping rate. A clone of a WooCommerce order is always treated as an exclusive (net) document, because WooCommerce orders are stored net whatever the store displays; a clone of a manual order keeps its **Incl. VAT** setting.

### WooCommerce Integration

When WooCommerce sync is configured, orders are imported automatically into the system. These orders display a **WooCommerce link** that takes you directly to the order in your WC admin panel. This link only appears for orders that were synced from WooCommerce (i.e. those with a WC Order ID).

WooCommerce orders always enter the IMS as **Processing**. When WooCommerce marks an order as **completed**, the IMS treats that as the external dispatch signal: it auto-allocates stock, creates shipment rows if needed, advances those shipments through the internal `PICKING -> PACKED -> SHIPPED` workflow, and stores any tracking information received from WooCommerce. See the **WooCommerce Integration** guide for details on sync configuration.

**EU withdrawal requests.** If your store uses the EU order-withdrawal button plugin, a customer's request puts the order **On Hold** in IMS and shows a **Withdrawal hold** badge on the order. While it is held, IMS does not send the order to the warehouse. If the request is approved the order is cancelled. If it is rejected, the hold is deliberately **kept**, because a rejection only moves the storefront order back to its earlier status, and releasing it automatically would put goods back on the pick line. When you are satisfied, use **Release withdrawal hold** on the order (it asks you to confirm); the order stays On Hold, and moving it back to Processing then sends it to the warehouse again. Once an order has shipped, a withdrawal is a return, not a hold. See [WooCommerce](woocommerce.md#eu-withdrawal-requests).

### Duty and tax from WooCommerce

WooCommerce works out duty, import VAT and the delivery terms; IMS **never recalculates them**. For a WooCommerce order the order page shows a read-only **Duty and tax** panel, labelled "from WooCommerce", with what the store reported: the **IOSS number** and **delivery term** (IOSS_DDP or DDP) IMS recorded from the order's EU VAT treatment, the **duty**, **import VAT** and (when there is one) **handling fee** the store recorded, and any **customs value per unit** set on an order line in WooCommerce. A value the store did not report is simply not shown, and the panel does not appear when there is nothing to show. These values cannot be edited in IMS. When the order is edited in WooCommerce they follow on the next order update; if the store removes one, it disappears here too. Orders imported before this feature show nothing until WooCommerce next updates them.

## Webshop orders

The IMS's own webshop is not open: its cart engine is switched off (see the cart engine settings), and nothing creates such orders yet. Once it is, a paid checkout becomes one sales order, much like an imported shop order that arrived paid:

- **Status** Processing, then Allocated where there is stock in a warehouse that serves the store (active, available for sale and synced to the store). What is short stays as a backorder.
- **Paid**, with the payment recorded once the money is captured. An order that shows as paid without a payment is usually one whose capture is still outstanding, and the payment appears by itself: **record it by hand only when the checkout is flagged for it** (the capture failed, or there is no exchange rate for the currency), after checking the money with the payment provider. A checkout is also flagged when the captured money does not fit the order: another amount or currency, a paid date that was removed, a payment already recorded, or an order cancelled meanwhile. A cancelled order's money is not captured.
- **Gift cards** bought at checkout are marked as gift cards on their order lines, so the sales reports leave them out of sales, as they do for a gift card of a shop order.
- **Amounts** are those the customer was shown at checkout. The unit price is after any price rule, the line discount is the coupon's share, and a line can differ by 0.01 from unit price times quantity, because pennies are shared between the lines so that they add up to the total. Fees (for example EU duty or handling) are lines of their own without a product.
- **Customer:** the signed-in customer, or the one with the same e-mail, or a new one.
- **VAT scheme, delivery term and numbers:** the order records its EU VAT scheme (IOSS, VOEC or DDP) as it was priced, the IOSS number and delivery term where they apply, and a business customer's accepted VAT or EORI number. An order with no tax at all (free goods and shipping) records no scheme, as an imported one. The order page shows the VAT number and EORI number, also the VAT number of an order imported from the shop where one was given.
- **EU VAT on the documents:** the invoice and credit notes of an IOSS, VOEC, DDP or EU business order are treated as an imported order's are (see the Xero sync help, "EU VAT treatment of webshop orders"). An EU business order's lines and shipping carry the zero-rated sales rate of the Xero type `ZERORATEDOUTPUT`, where one is set up.
- **Another delivery country.** An edit or an exchange that would update the invoice of a webshop order for a country the order was not sold for is refused, also when the total stays the same (see the Xero sync help, "EU VAT treatment of webshop orders"). Set the country back, or refund the order and place a new one. *Edit addresses and notes* saves another country and warns that it will be refused later, naming whichever of an edit, an exchange and **Build again** the order still offers.
- **Sales invoice** queued as the order is written, where the accounting sync is on. It is dated the day of the payment (London), and its coupon discount is posted as an imported order's: on the discount account where that setting is on.
- The order keeps the **coupon codes**, and a goods line that a warranty coupon makes free is marked as a warranty replacement, as on an imported order. The invoice is judged by the codes as they were at checkout, also where the discount field of the order is changed before the invoice is queued.
- It has **no shop order number** and no link to WooCommerce: nothing about it is sent to the store. Its activity log says that it came from a webshop checkout.
- **Editing it:** it is a shop order. Its VAT is left as the checkout worked it out: shipping does not take the goods' rate when no VAT rate is chosen. Editing only its addresses checks the destination as for an order made by hand: moving it out of an export destination warns you that its VAT rates were not chosen again. An order you make by hand, and one you joined to a shop order by hand, behave as before.
- **E-mails:** no order confirmation is sent yet; the webshop's own e-mails have to do that before the shop opens. The invoice e-mail goes to the customer as for any order with an e-mail address, where it is switched on.

### Orders placed in another language

Staff always read order lines in English. What goes to the customer uses the language of the order.

- The order's language comes from the shop. An order that is not in English shows **Order language** in its header.
- A line linked to a product carries the product's English name. The customer's own wording is kept beside it: the small button with the language code (for example **DE**) shows it. A line with no product keeps the shop's wording.
- Order and dispatch e-mails, and the order, quote, invoice and credit note documents IMS makes, print the customer's wording. The accounting system, the warehouse, picking, returns, exports and reports use the English text. The fixed texts of the documents are not translated; those of the order and quotation e-mails are when **Settings > Sales > Customer e-mail language** is on (see Documents and e-mail).
- Editing a line's text or product removes the stored wording for that line.

Orders imported earlier can be given their language once with `tsx scripts/backfill-order-language.ts` (lists what would change; `--apply` writes). It reads the shop and never writes to it. An order with an accounting invoice, a queued or held posting, or a refund gets its language only; none of its lines is changed.

## Quotations

A **quote** is an offer you send a customer before they order. In IMS a quote is a **Draft** order with a quote flag, a validity date and (once sent) the time it was queued for sending. It is not a new status, so every rule that applies to a Draft applies to it unchanged:

- **It reserves no stock.** A quote is never allocated, exactly like a Draft. Stock you quote is still available to everyone else.
- **It is not sent to the warehouse**, not invoiced, and not mirrored to WooCommerce.
- **Prices are held on the quote only for show.** Nothing is recalculated when the quote is converted.
- WooCommerce orders are never quotes.

**Creating a quote.** On **New Sales Order**, fill in the order as usual, set **Quote valid until** (it starts 30 days ahead) and click **Save as quote** instead of Save as Draft. The date must be a real date that is not in the past. A quote can be changed with **Edit quote** (its date too); an order that is not a quote cannot be turned into one, and a quote cannot be saved as a live order.

**The quote document.** The order's **Quote PDF** (the ⋮ menu) is the sales order document with a **QUOTE** heading and the line "Valid until ...". It prints no payment terms. Its wording comes from **Settings > Company > Documents > Quote**: until you save one it uses a built-in default that states this is a quotation, not an order or an invoice.

**Sending a quote.** Download the PDF and send it yourself, or switch on **Settings > Company > Documents > Email quotes to customers** (off by default). With it on a quote shows **Send quote**, which puts a branded email with the quote PDF on the same email queue as order confirmations. It is **queued, not sent at that moment**: the queue delivers it under your SMTP settings and the suppression list, so an installation with no SMTP configured mails nobody. An expired quote cannot be sent (edit its date first). The detail page shows when the quote was queued. Switching the setting off also stops a quote already waiting in the queue: it ends Failed with the reason and nothing is sent.

**Converting a quote to an order.** **Convert to order** clears the quote flag in one click. The order is then an ordinary **Draft** with the same lines and prices; you confirm it through the usual flow (**Process**), which allocates stock and queues the invoice. A quote cannot be processed, put on hold or invoiced before it is converted (it can be cancelled). If the validity date has passed, IMS asks for a note saying why the prices still stand; the note is added to the order's internal notes, and converting without one is refused.

**Cloning** a quote makes an ordinary Draft, not a quote.

## Customer Turnover

For how customer records are joined into one person, company grouping and the customer timeline, see [Customers](customers.md).

A customer's lifetime value, this-year sales and the Invoiced turnover card on the customer page use the same invoiced basis as the dashboard and reports: only orders that have an invoice count (an IMS-posted Xero invoice or, during the parallel phase, the Xeroom invoice number), paid or not, excluding cancelled and draft orders, with refunds netted in VAT-inclusive terms (a refund recorded ex-VAT is converted from its lines' stored tax). Where a refund cannot be converted exactly the figure is marked **≤** (at most), or **≈** (approximate, could be higher or lower) when the credit that could not be placed is zero, negative or mixed-sign. Each total (all time, this year, each year) is marked from only the orders it adds up, and one marked ≤ is rounded **up**.

## Order Statuses

Sales orders use the canonical sales order workflow documented in `docs/workflows.md`. User-facing order stages include:

| Status | Description |
|---|---|
| **Draft** | Order created but not yet confirmed |
| **Pending Payment** | Order awaiting payment |
| **On Hold** | Order paused, awaiting further action |
| **Processing** | Order confirmed and being prepared |
| **Allocated** | Stock has been allocated from warehouses |

### Awaiting payment (shop orders)

A shop order that the storefront still holds as unpaid is imported as **Pending Payment** and its stock is reserved straight away. It **stays Pending Payment** while it has no payment recorded: allocating it (on import, **Allocate** / **Re-Allocate**, the sweeps) reserves the stock but does not move it to Allocated, so it never looks ready to fulfil. An **Awaiting payment** badge shows beside the status on the order page and in the sales list.

- **Fulfilment is refused until it is paid.** **Create Shipments**, **Start Picking** / **Mark Packed** / **Ship**, and the order's **Mark as shipped** button are disabled (the tooltip says why) and the server refuses them too. Warehouse-reported progress is still recorded.
- **When payment arrives** (the store reports the order paid, or you record the payment) the order moves to Processing and is allocated again at once, taking the normal Allocated status. Recording a payment that covers the total, or **Mark paid**, does the same.
- **Orders made in IMS** (manual or B2B orders on invoice or credit terms) are not shop orders and are not affected: they are fulfilled without a payment as before. So are orders you hand-linked to a storefront order.
- **Cash on delivery or a bank transfer the store never marks paid:** record the payment (or **Mark paid**) so the order can be fulfilled.

While an order is Allocated, Picking or Packing and has shipments, a second chip beside the status shows fulfilment progress derived from those shipments: **Ready to pick**, **Picking (1 of 2 parcels)**, **Packed 1 of 2 parcels**, **Packed — ready to ship**, **Partially shipped 1/3** or **Dispatched 2/2 parcels**. It appears on the order page and in the sales list; it is not a separate status and nothing is stored for it.
| **Picking** | Items are being picked from the warehouse |
| **Packing** | Items picked, being packed for dispatch |
| **Shipped** | Order has been dispatched to the customer |
| **Completed** | Order fulfilled and closed (also where a partly shipped order was closed without a refund; see below) |
| **Delivered** | Order confirmed as delivered (requires delivery tracking module) |
| **Cancelled** | Order cancelled, stock reservations released |

**Draft is a starting point only.** An order can leave Draft (to Pending Payment, Processing, Allocated, On Hold or Cancelled) but nothing moves back to Draft: once finalised, an order has been priced, allocated and invoiced. To change a finalised order use **Edit order**. A draft cannot be refunded (delete it instead). An order still waiting for payment can be refunded once a payment or receipt has been recorded against it; with nothing recorded there is nothing to refund, so delete the order if it was created in error. A cancelled order cannot be refunded in IMS, so refund a paid order before you cancel it where Refund is offered. A paid order whose invoice is not in the accounting system yet (queued, failed or being sent) offers no Refund before it ships: either wait until the invoice has been posted and then refund and cancel, or cancel now (IMS then does not send the invoice) and return the money at once, the way it was paid, because nothing in IMS reminds anyone. An order from a connected shop is cancelled and refunded in the shop. While the invoice is being sent, Cancel is refused for at most 15 minutes. Waiting does not post a failed invoice: it is not sent again by itself. Check first that it is not in the accounting system (IMS does not check). If it is not there, correct the cause and retry it on the Sync page, or, for a webshop order where a setting was wrong, use **Build again**; or cancel as above. If it is there after all, do not retry it (a retry can create a second invoice): cancel the order, return the money, and credit that invoice in the accounting system by hand. **An order whose invoice has already been posted to the accounting system cannot be cancelled by hand** until it has been refunded in full: cancelling does not void the invoice or raise a credit note, so the receivable would stay in the ledger. Refund it in full (that raises the credit note), then cancel (see [Refunding an order before anything is sent](#refunding-an-order-before-anything-is-sent)). An order still in Pending Payment with no recorded payment and no invoice number cannot be refunded yet: move it to Processing first, then refund it, then cancel it. This covers an invoice IMS posted and one an operator recorded as posted by typing its document id (the message names that document, and so does the task, unless part of the order was already credited: the task then lists what was credited and what is left). For an operator-recorded document, check first that it stands in the accounting system. If it does, refund as above, then allocate the credit note to that document there: IMS does not allocate it (if the invoice is already paid, record the repayment against the credit note instead). If the typed id is wrong, or the document was voided or deleted there, do not refund for that reason alone, because the credit note would credit nothing; IMS cannot correct the recorded id yet. An invoice recorded as **not** posted does not block. Voiding or deleting a posted invoice does not by itself let a manual cancel through (the exception is an order whose revenue was deferred from that invoice and IMS has seen it go). **IMS cannot see an invoice raised by the old invoicing plugin**: the invoice number on a store order does not show that one exists, so such an order is cancelled without a refusal and without a task. Before you cancel an order the old plugin may have invoiced, look for its invoice in the accounting system; if there is one, credit it there, or refund the order in full first: a shop order is refunded in the shop, because the order page does not offer Refund for most unshipped shop orders (check that the accounting system then holds one credit note, not two). After a store cancellation of such an order, check the accounting system the same way. If the store cancels an order with a posted or recorded-as-posted invoice, or an approved EU withdrawal cancels it, IMS follows the store, records a warning on the order's activity log and raises an operator task on the order (Sync > Exceptions, "Cancelled order with a posted invoice"): a cancelled order cannot be refunded in IMS, so raise the credit note against the invoice in the accounting system by hand and allocate it there, then mark the task done. For an operator-recorded document that does not stand there (wrong id, voided or deleted), raise no credit note and mark the task done. The order's revenue deferral and inventory allocation journals also stay until they are reversed by hand. A refund line must name a line of the same order.

**Units you already shipped are not sent to the warehouse again.** When IMS creates the warehouse order (or changes it while it is still New), each line is sent as the ordered quantity less the units refunded and less the units already shipped outside the warehouse: a shipment you marked Shipped by hand, or one made before the order was pushed. Ordered 5, 2 shipped by hand: the warehouse order asks for 3 (the unit price stays per original unit). A refund is taken off as well, but a unit you shipped, that came back and was refunded, is taken off once (as refunded), not also as shipped: ordered 5, 2 shipped by hand, those 2 returned and refunded, the warehouse order asks for 3. Only units the return was recorded for (a refund that put the goods back into stock) count as returned; a refund without a return to stock, or a chargeback, leaves the shipped units counted as shipped. If a refund was booked as returned to stock but the stock return is not recorded yet, IMS cannot tell whether the units came back and treats the order like one whose shipped units cannot be counted (below). The optional refund-remainder task (a task asking the warehouse to send units IMS still owes after a shipped unit came back) works from what the warehouse order was actually sent, so it raises nothing for units already covered by the quantity sent, such as the hand-shipped, returned and refunded example above. A line that has shipped in full is left out. What the warehouse itself despatched for the current warehouse order is not subtracted. A hand shipment made after the order was pushed is taken off at the next change of the order that is still New at the warehouse. A kit counts as the whole kits its shipped components make up; a quantity that is not a whole number is never sent once shipped units have been taken off it. If IMS cannot count the shipped units (a shipment it cannot read, a kit whose shipped components do not make up whole kits, or goods the line is not made of) it sends nothing for the lines and says why: a new order is parked (Sync > Exceptions) and a change to an order already at the warehouse raises a standing row there; fix the shipment and the next sweep carries on. An order with every unit refunded is not sent either, even while the order is only partially refunded (its shipping charge not yet given back): a new order is parked on Sync > Exceptions with that reason. One already at the warehouse and still New has the refunded items taken off it; IMS does not cancel the warehouse order until the order is fully refunded, so cancel it in the warehouse system if nothing is to be sent. **Money refunded without items** (an amount typed in the shop or in IMS rather than units) does not reduce the quantities sent. Once such amounts add up to what was charged for the goods neither refunded by unit nor shipped (fees and shipping are not goods, shipping and discount refunds do not count, and an order discount lowers what was charged, while store credit used on the order does not, because it is a payment), a new warehouse order is not created: it is parked on Sync > Exceptions. If the goods should not go, refund the rest and cancel the order; if they should still go, send them by hand with **Create Shipments**, then **Ship** (**Mark as shipped** is not offered while units are still to ship). If the order is already at the warehouse, IMS changes nothing there and raises a warehouse query task telling you to cancel the warehouse order if the goods must not go (when the refund that reaches this also refunds units, the same task asks for the refunded units to be removed if the order still goes). A smaller amount (goodwill) changes nothing. A parked order that never reached the warehouse leaves Sync > Exceptions once it is cancelled, fully refunded, shipped (for example sent by hand), delivered or completed. An order with every unit shipped is not sent at all. If it was already pushed, IMS does not cancel the warehouse order: it raises a HIGH row telling you to cancel the warehouse order in the warehouse system, and changes to the address or shipping service still reach the warehouse order on the lines it already holds (the same applies when the shipped units cannot be counted). For an order split across warehouses, the part sent to the warehouse is net of the units shipped by hand from THAT warehouse; units shipped from another warehouse are that warehouse's own part (a line IMS holds no stock for is net of every warehouse's shipments). If everything allocated to the warehouse has already shipped, the part is empty and the order is shown as needing a person. IMS records the quantity it actually sent for each line, and the no-refund close below compares the warehouse's despatch with that quantity, so a hand shipment before the push does not stop an order closing once the warehouse has despatched what it was sent.

**Closing a partly shipped order without a refund.** When part of an order has shipped and its accounting invoice has since been voided in Xero or deleted in IMS (the order's revenue was deferred from that invoice), the order cannot be cancelled (a dispatched shipment refuses it) and a refund would credit an invoice that no longer exists. The order page then offers **Close without refund** (it needs the `sales.process` permission, like every other order status change). It appears only when ALL of these hold: the order is Processing, Allocated, Picking or Packing; at least one shipment has been dispatched and every dispatched shipment has been journaled by the daily accounting run; no shipment is being picked or packed (dispatch it, or reopen it for repack and discard it, first); the order's deferral was made from its invoice and that invoice is gone (a re-issued, live invoice is credited by a refund instead); the warehouse holds no live order for it. A push that was cancelled at the warehouse, or that failed or was parked before any create was ever dispatched (no warehouse order and no create call on record as possibly sent), does not block. A warehouse order does not block once IMS can show that everything the warehouse was SENT has been despatched: for each sent line, per component (a kit ships as its components), the units the warehouse's own despatches shipped cover what was sent (the quantity the warehouse was last SENT for that line, as IMS recorded it when it created or amended the warehouse order, which is the ordered quantity less the units refunded at that moment, so a partly refunded line does not block the close, a refund made or deleted afterwards changes nothing, and an amendment the warehouse refused does not move it; for an order sent before IMS recorded the quantity, it is the ordered quantity less the units refunded at least a minute before the last send, and when that cannot be established the close keeps refusing), and nothing the warehouse refused or could not yet take is outstanding (a frozen scope, an amendment in flight or of unknown outcome; for a split-warehouse push also any part change not yet sent). The "warehouse line ids not trusted" mark that a create or adoption leaves when IMS could not read the warehouse's lines back does not block once everything sent has been despatched (it only says the recorded warehouse line ids cannot be trusted, and nothing is left there to pick); while the despatch is partial or unproven, it still blocks. For a whole-order push the "scope changed" mark that every despatch sets is not held against the close: the despatch records are what prove it. Only shipments that a warehouse despatch recorded against the order's push link count, in both modes (whole-order pushes and split-warehouse pushes). For a whole-order push the record exists only once the warehouse has despatched the whole warehouse order and the despatch was applied without refusal; it belongs to ONE warehouse order (the one whose despatch was applied; a despatch applied after the order was pushed again records nothing, with a warning): when the order is pushed again (for example after a Sync Exceptions "missing in warehouse" re-push) or the warehouse order is replaced or adopted, the earlier warehouse order's records no longer count and the close keeps refusing until the new warehouse order has been despatched. It covers the shipments that despatch shipped and any shipment from the same warehouse already marked shipped since the last time the current warehouse order's lines were read back (every applied amendment reads them again; even a shipment marked shipped by hand after that point counts), but never a shipment from before that, from another warehouse, or when the order's warehouse cannot be determined. If a record cannot be written the order's activity log shows a warning and the close keeps refusing until a later poll writes it. Units that later came back (a return) are not subtracted from what shipped: the despatch still counts in full. A despatch applied before IMS recorded this is picked up the next time the warehouse's despatch is polled, which writes the record again for the shipments it accounts for, provided IMS holds a read-back of the warehouse order's lines (an order without one keeps blocking: check with the warehouse and cancel or clear its order there); until then the order keeps blocking (or, if the warehouse no longer reports it, check with the warehouse and cancel or clear its order there). A warehouse order still open, one that was parked after a create may have reached the warehouse, or one whose despatched part leaves sent units undespatched blocks the close with "check with the warehouse first" (let it finish or have it cancelled there); something is left unshipped to release (judged per component: a kit owes its components, and refunded units are not owed; an order with nothing left to release or ship is refused and completes through its shipments instead); and the order is not fully refunded, on hold or archived, and has no EU withdrawal request that is not approved (after a rejected or otherwise resolved request, use **Release withdrawal hold** first). Closing it, in one step: the order becomes **Completed**; the units that have not shipped are released back to stock (the allocation keeps only what the dispatched shipments cover, and pending shipment drafts are retired); the Allocated Inventory still held for the unshipped part is reversed (DR Inventory / CR Allocated Inventory), never more than what is still open after shipments, refunds and earlier reversals; any pending sales-invoice post for the order is retired; the close is recorded on the order (it stays closed if the order later becomes Delivered, and a repeat is harmless); and an entry is written to the order's activity log. **No refund and no credit note is created.** The units that shipped keep the revenue recognised for them and end with no receivable, because the invoice is gone: that is the accounting consequence of closing rather than refunding, and the unshipped part never earns revenue. A later invoice for the order does not put revenue back into Unearned Revenue. **Nothing is sent to WooCommerce**: IMS pushes only Shipped, Cancelled, On Hold and the release of a hold it put there (`processing`), and a WooCommerce `completed` would email the customer, so the storefront order keeps the status it has and a later WooCommerce `processing` does not move the IMS order back. Because the storefront order stays open, the storefront stock figure keeps counting the released units as held for that order until you complete or cancel it in WooCommerce. If the Allocated Inventory reversal is refused (no ledger, accounts not mapped, a relief that cannot be read, a dispatched shipment not yet journaled), the order is still closed and the reservation released; the activity log says why and says to fix the cause and post nothing by hand, because the nightly unwind is the only path for the reversal and retries it for a closed order too. The **Stranded Allocated check** stops reporting the order once the debit is reversed.

**Server checks on order money.** Shipping, fees, the order discount and line discounts cannot be negative, and the order's default VAT rate is always the value of the rate you named (a stale value in the form is replaced by the rate's current value).

**Refund state is shown separately.** Refunds no longer change an order's stage. An order that has been refunded keeps its stage (for example **Delivered**) and carries a second badge beside it: **Partially refunded** (orange) or **Fully refunded** (red). So the order detail page can show two badges, the order status and the refund status. Orders that used to read "Partially Refunded" or "Refunded" now show their real stage plus the refund badge, and the stage filter on the list has no refund entries. A fully refunded order takes no further payments.

**When an order counts as fully refunded.** The order's net total includes any store credit the customer paid with (see [An order paid partly with store credit](#an-order-paid-partly-with-store-credit)). It is fully refunded when the net amount (without VAT) still left to refund is no more than 0.1% of the order's net total, at least 0.011 and at most 0.05 in your base currency. The allowance is for rounding only: a shipping charge or any other amount above 0.05 keeps the order **Partially refunded** until it is refunded too, so **Cancel** still waits for it where the invoice is posted. For an imported shop order, refund the rest in the shop. An order already marked **Fully refunded** with more than that left is reported by the daily check as money still to refund; IMS does not change it by itself. Its order page still offers **Refund** (not on a cancelled order), and the dialog says how much is left before VAT (see *Refunding the shipping charge*).


### Invoicing state

**Invoicing is shown separately from the stage**, like the refund state. The order detail page carries a badge beside the status: **Not invoiced**, **Partially invoiced** or **Fully invoiced**. An order can be Shipped and Not invoiced, or Cancelled and Fully invoiced: a cancelled order keeps the invoicing state it had, so its invoicing history stays visible. The sales order CSV export has the state as its last column (`invoicingState`).

IMS works the state out itself from the order's invoices; you never set it. An order counts as **invoiced** when any of these holds:

- IMS has **queued or posted** a sales invoice for it (the moment the invoice is queued, the order reads invoiced; a posted invoice stays counted);
- the accounting invoice is **linked** to the order (it carries the accounting system's invoice id);
- during the parallel phase, the invoicing incumbent (Xeroom) has **raised the invoice** and its number is on a WooCommerce order: IMS reads that number, so the order reads invoiced.

What does **not** count: an invoice that failed without reaching the accounting system, one that was cancelled before it posted (for example, the order was cancelled first), and an invoice IMS only *recorded as a shadow* while writes to the accounting system are held. When the last invoice an order had is retired like that, the order goes back to **Not invoiced**.

**Credit notes and refunds do not un-invoice an order.** A fully refunded order that was invoiced stays **Fully invoiced**; the refund state shows the credit.

**Partially invoiced** means the invoice IMS holds covers fewer units than the order now holds. IMS invoices a whole order (there is no per-shipment invoice), so this is rare, for example units added to the order after its invoice was raised. An invoice IMS cannot read (one raised by Xeroom, or whose stored detail has been trimmed) reads **Fully invoiced**: IMS does not guess a shortfall it cannot measure.

When IMS is upgraded to this version, existing orders that already have invoice evidence are set to **Fully invoiced** by the upgrade itself. An order IMS could now find to be only partly covered is corrected by running `npm run sales:invoicing-state:recompute` once (add `-- --dry-run` to see how many orders it would change). It is safe to run again at any time: it only rewrites a state that is wrong.

The exact allowed transitions are kept in the canonical workflow reference so UI help does not drift from the enforced state-machine rules.

## Stock Allocation

Stock allocation determines which warehouse(s) will fulfil each order line. When you allocate a short line by hand, the warehouse picker starts as the default warehouse (or the first active one when none is flagged). The system uses an **OrderAllocation** model to track per-line, per-warehouse allocation.

### Auto-Allocation

The smart auto-allocation algorithm minimises the number of shipments by consolidating warehouses. It analyses stock availability across all warehouses and assigns lines to as few warehouses as possible.

When re-allocating after a partial shipment, the algorithm only allocates the **remaining unfulfilled quantity** — items already committed to active (non-PENDING) shipments are excluded automatically.

Allocation rows also record the **recipe version** of the line's product. If a kit's component list
(or its Kit/BOM type) changes afterwards, those rows describe a recipe that no longer exists, and
Confirm for Picking, Start Picking and dispatch all refuse them and ask you to **Re-Allocate** the
order. See *Kit / Bundle* in the Inventory guide for what moves the version.

The allocation rows themselves still **cover those commitments**: an allocation row records the order's whole claim on a warehouse — what is still to be picked plus what has already been picked, packed or dispatched from it. So a row does not shrink when a shipment goes out, and the allocation panel keeps showing the full allocated quantity. Two things are read off it: the stock still *reserved* for the order (allocated minus dispatched — dispatch is the point at which stock and reservation are actually released), and the quantity still *to ship* (allocated minus every non-PENDING shipment). Because the row keeps covering its shipments, a warehouse can only be changed, and a row only reduced, while nothing has shipped from it — dispatched quantity stays with the warehouse it shipped from.

For Kit / Bundle products, allocation works from the underlying components rather than the virtual parent SKU. Bundle quantities are expanded into their component requirements, and shipment lines are created for those component rows.

### Draft Shipments and Allocation Changes

A shipment stays in **Pending** until someone starts picking it, and while it is Pending it is only a
draft built from the allocation rows behind it. So whenever those rows change — a manual allocation
edit, a re-allocation, a deallocation, or an automatic release after a stock decrease — any Pending
draft the new allocation no longer covers is **retired** in the same step. Drafts the change still
covers are left exactly as they are, including any tracking number and shipping service already on
them.

Retirement is recorded in the activity log with the shipment's id, warehouse, line count, quantity
and tracking number. The record is written in the *same database transaction* as the deletion, so
there is no window in which a draft can disappear without leaving its identity behind. If a retired
draft already carried a tracking number, the label was bought outside IMS and IMS no longer
references it — **cancel it with the carrier if it was not used**. Once the allocations are right
again, run **Confirm for Picking** to rebuild the drafts.

Because a retained draft is genuinely harmless, an order carrying nothing but Pending drafts is still
eligible for automatic backorder allocation — that is what repairs a kit whose sibling component was
trimmed by a stock decrease. An order holding a Picking, Packed or Shipped shipment is not.

Shipments that are already Picking, Packed or Shipped are commitments, not drafts: they are never
retired this way, and allocation edits that would leave them uncovered are refused instead.

A re-allocation that computes exactly the same set writes nothing at all — no allocation churn, no
reservation movement, no accounting change — but it still checks the drafts. If it finds one that an
*earlier* change had already left unbacked, it retires it there and then, rather than leaving it for
Start Picking to fail on.

### Allocation Panel

The order detail page includes an allocation panel that shows:

- **Allocations grouped by warehouse** -- see which warehouse fulfils which lines
- **Units not allocated** -- each short line says how many units are short and why (shows remaining qty, not full order qty, when partial shipments exist):
  - **Unallocated** (grey): stock is free but not allocated to this order, for example because you reduced an allocation to ship part now
  - **Backorder** (yellow): not enough free stock, and the product is set to "Continue selling"
  - **Unallocated** (red): not enough free stock, and the product is set to "Stop selling"

  Free stock is counted only in the warehouses allocation uses for the order, and a kit only where one warehouse holds all its parts. When it cannot cover the units, the top of the order page also shows **Backorder: N units short** or **Unallocated: N units short**, counting only the units no free stock can cover.
- **Manual edit** -- override allocations manually if needed; the warehouse list shows what each warehouse has available

Units already on a shipment that is past Pending are marked **Already in a shipment**. **Create Shipments** is disabled when every allocated unit is on one.

While an order is partly shipped, the page shows **COGS (shipped units only)** and no margin, and the order list shows no margin for it; the margin appears once every unit has shipped.

The order's **Margin** (order page and order list) is worked out on the goods sold excluding VAT, after discounts: shipping, duty and fee charges (also those collected under IOSS, VOEC or DDP), gift cards and VAT are not counted as revenue. It is the same basis as **Est. Margin** on the order form. Refunds are not taken off this per-order figure.

In the line table, **Shipped** is the units of each line on shipments marked Shipped (an order marked shipped with no shipment recorded shows the ordered quantity), and **Returned** is the units refunded against that line. A refund recorded without its order line is counted only where the order has one line of that product.

The panel is **refund-aware**: units that have been refunded are no longer outstanding demand, so a refunded line is not offered for allocation and does not show as a backorder.

The allocation panel reappears whenever there are unfulfilled order lines, even after some shipments have already been created or shipped. This enables the partial fulfillment workflow described below.

### Pegging an order to a purchase order

When stock is being bought for one particular customer order, **peg** the order line to the purchase order. Stock received on that purchase order is then allocated to the pegged order **first**, up to the pegged quantity; whatever is left over follows the normal rule, oldest order first. This replaces holding other orders back or deallocating them by hand and undoing that after the receipt.

- **Peg to PO.** On the order page, the **Pegged to purchase orders** panel lists each line with a **Peg to PO** button (open orders only: Pending payment, On hold, Processing or Allocated). It opens a picker of the open purchase-order lines for that product that still have quantity that has not been received and is not already pegged to another order. Choose a line and a quantity. A line that has a peg shows a **Pegged** badge.
- **What is refused.** A peg larger than the unreceived quantity of the purchase-order line (less what other orders have pegged to it), or larger than what the order line still lacks (ordered, less refunded, less allocated, less other pegs), is refused with the figure. A kit line cannot be pegged. Only a purchase order that has been sent and is still expecting goods can be pegged to.
- **How it behaves.** The stock that has landed for a peg is held for the pegged order: the reallocation sweep, the backorder allocation after any receipt and every other automatic allocation leave it alone, so an older order cannot be handed pegged stock (the hold sits in the warehouse the units were actually received into, which can differ from the purchase order's destination, and the pegged order's first allocation after a receipt draws only on stock received there), and automatic allocation never takes stock away from a pegged allocation to give it to another order. Receipts count however they arrive: receiving by hand, a warehouse ASN alignment, or a warehouse book-in. When stock is lost and reservations have to be released, a pegged order is released last. Stock is still shared between orders by quantity: pegging controls who is allocated first, it does not label individual units. Allocating by hand is unaffected.
- **Refunds.** Refunded units are not owed, so nothing is held for them and they cannot be pegged. A refund of shipped goods with no return logged counts as cancelled units; one of units that shipped and came back does not reduce what is still owed. While refunded shipped goods are still on their way back (in transit, or their restock not yet booked) they count as cancelled for now: the hold drops, but the peg does not end because of them, and it holds again once they are booked back. A fully refunded order holds nothing. A peg with nothing left to wait for ends at the order's next allocation or the next reallocation sweep, and after a refund its activity entry says nothing more is owed. It does not come back by itself: if you delete the refund, peg the line again.
- **When a peg ends.** A peg ends by itself when the order line is fully allocated, when the order is cancelled or fully refunded (a fully refunded order holds nothing from that moment), when the order moves on to picking or beyond, when the purchase order is cancelled or closed, or when the purchase-order line is received without covering the peg (for example it was edited down). The end and its reason are written to the activity log of both the order and the purchase order. Deleting either line removes its pegs and records that in the same way. You can also remove a peg yourself (**Remove**); the stock it held then goes to the oldest waiting order.
- **Permission.** Creating or removing a peg needs **sales.process**, the same permission as allocating by hand (Admin, Manager and Warehouse). Everyone who can see the order sees the pegs.

Pegging is entirely inside IMS: nothing is sent to WooCommerce, the warehouse or the accounting system.

### Shipment-Only Fulfillment

The IMS no longer supports direct order-level dispatch. Orders must be fulfilled through shipment rows:

- allocate stock
- confirm allocations to create shipments
- progress each shipment through `PENDING -> PICKING -> PACKED -> SHIPPED`

This same shipment workflow is used for both manual fulfillment and external fulfillment signals coming from storefront or WMS integrations.

## Partial Fulfillment

When not all products are in stock, you can ship what's available now and fulfil the rest later:

1. **Allocate** available stock — the system allocates what it can, with backorder lines shown for items that are out of stock
2. **Confirm allocations** to create shipments for the allocated items
3. **Ship** those shipments — the order stays at **Allocated** status (not Shipped) because unfulfilled lines remain
4. **Deallocate** remaining allocations if needed — the order stays at Allocated (not reverted to Processing) because active shipments exist
5. When new stock arrives, the **allocation panel reappears** for the remaining lines
6. **Re-allocate** the remaining items and confirm to create new shipments
7. **Ship** the final shipments — the order auto-transitions to **Shipped** once all shipments are shipped

Services and fees on an order (a delivery charge, for example) never need a shipment, so they never hold an order back: the order moves to **Shipped** once every physical item has shipped.

**Dispatching from the app.** A shipment of an order that is still a **Draft**, **On Hold** (for any reason) or **Pending payment** cannot be dispatched: nothing is recorded and no stock is taken, and the message tells you what to do next (finalise the draft, release the hold, or record the payment). If the order is **Processing**, dispatching the last shipment moves the order to **Shipped** in the same step, and an "Order shipped from a non-fulfilment status" warning is added to its activity log. The dispatch and the order change are saved together: if the order cannot be moved, the dispatch is not recorded at all.

**A held order does not move.** While an order is **On Hold**, **Confirm allocations** (Create Shipments) is refused, so it can no longer lift the hold by moving the order to Allocated, and its shipments cannot be moved on through Picking or Packed in the app (the message says to release the hold first). A progress report from the warehouse is still recorded, because it describes what has physically happened.

**A return of goods that already shipped does not cancel the rest.** If part of a line has shipped and some of those shipped units come back (a refund that restocks them), the units still to send stay owed: the remainder can still be packed, dispatched and counted, and the order is not closed as complete. A refund that returned nothing (for example the cancellation of units that never shipped) still reduces what is owed. A chargeback ends what is owed altogether (see *Chargeback on a partly shipped order*).

**Finishing an order that was only partly shipped.** An order that still owes units cannot be set to **Shipped**: IMS refuses and names the units. Doing it would leave their allocated stock value and deferred revenue open in the accounts.

1. If the rest will be sent, ship it (**Create Shipments**, then **Ship**). The order moves to Shipped by itself.
2. If the rest will never be sent, use **Refund** on the order for those units (it is offered on a partly shipped order that is Processing, On Hold, Allocated, Picking or Packing, and needs the permission to refund) and answer that the goods did **not** come back. This creates a credit note and releases the stock.
3. Then press **Mark as shipped**. The button appears once every shipment has left and nothing is owed. It needs the permission to process sales. The customer may get a dispatch e-mail. For a shop order IMS also asks WooCommerce to complete it; nothing is sent while sending to WooCommerce is on hold, and an order that is cancelled or fully refunded there is left as it is. The button is not shown on an archived order.

**Mark as shipped** is also offered when such an order is **Processing** or **On Hold**, under the same checks. There is no direct step from those statuses, so IMS moves the order to Allocated and then to Shipped in one go; if the second step is refused, nothing changes. On an On Hold order this **releases the hold**. For a shop order IMS first asks WooCommerce to take the order off hold, which it does only for a hold IMS put there: an order WooCommerce holds by itself (for example an unpaid bank transfer) stays On Hold there and the completion appears under *Sync exceptions*. It is not offered, from any status, while an EU withdrawal hold on the order has a request that is not approved; the page says so where the button would be, and a status change to Shipped is refused too. After a rejected (or otherwise resolved) request, use **Release withdrawal hold** first. Sending the last parcel is refused too, so the order stays Allocated until the request is decided and, if it was rejected, the hold has been released with **Release withdrawal hold**. On a **Processing** order in this state **Allocate** has nothing to do, and the page says so.

**Every unit refunded before anything was sent.** When all the goods of an order have been refunded before any was shipped, but something else is left on it (a service or fee line, or a delivery charge), there is nothing to put on a shipment. **Mark as shipped** is offered for such a partly refunded order too, under the same checks; the next daily batch then releases the revenue still deferred on it. It is refused while any unit is still owed or a refund is waiting for its accounting. A shop order completed in WooCommerce in this state is not completed in IMS by itself: mark it as shipped here.

**After an approved withdrawal.** An approved EU withdrawal request normally cancels the order. If part of it had already shipped, the cancellation is refused and the order stays open. Refund the units that will not be sent, then **Mark as shipped**, under the same checks. IMS does not ask WooCommerce to complete such a shop order or to take it off hold, so it keeps the status the approval gave it there, or one it had before, such as On Hold or Processing. A **warning** on the order's activity says to check the status in WooCommerce and correct it there if needed. Tracking numbers are still sent: if that fails, a second warning says so, and you add them in WooCommerce. This also applies when the order becomes Shipped because a parcel that had already left is recorded again, or a warehouse despatch is retried; a despatch that WooCommerce itself reported is not sent back to it. A finished order no longer shows the **Withdrawal hold** badge or its release button (IMS keeps the record of the withdrawal). The parts that did ship are a return: handle them as one.

Marking an order as shipped also drops an order confirmation that was still waiting for the order to be released, so the customer is not sent one after despatch.

Marking an order as shipped copies the tracking numbers of its parcels to the order (several are separated by commas; a number the order already holds is kept) and dates the order's despatch with the latest parcel's.

If a refund on the order still has accounting to finish, the order cannot be marked as shipped yet. IMS retries it by itself every 15 minutes while accounting sync is on; **Retry Accounting** does the same at once (the button needs the permission to refund and an accounting connector).

A partial refund of an amount only (no quantities) does not reduce what is owed.

A webshop order with goods and a gift card is not taxed uniformly, because the card is on No VAT. This holds for an export and a zero-rated domestic order too. A refund of an amount alone, not tied to lines, is refused for such an order: allocate it to the lines.

**Closing an order gives back its unshipped reservation.** When an order is set to **Shipped**, **Completed** or **Delivered** while its allocation is larger than what shipped, the unshipped part of the allocation is released and the stock becomes available again. What a picked or packed shipment still holds is kept. If the release cannot be made the status change still goes through and the allocation is left as it was.

**Despatches reported by the warehouse (Mintsoft).** The goods have already left, so IMS records what it can. If the order is **On Hold** or **Pending payment** and already has shipments, the shipments are marked shipped and stock and cost are booked as normal, but the order itself is left exactly as it is (it is not marked Shipped, the hold is not released, nothing is sent to the storefront), and an administrator gets a "Despatch on an order that is not ready to ship" notice and an activity-log warning. Review the order by hand. It keeps its status: at present there is no button on the order page that marks such an order as shipped, also after it is paid or moved to Processing. If the order is a **Draft**, or has no shipment yet, IMS does not record the despatch (doing so would finalise the draft or lift the hold): it appears as a stuck despatch under **Sync > Exceptions** for you to decide what to do.

This flow works seamlessly with the multi-shipment system. Each round of allocation and confirmation creates new shipments without affecting previously shipped items.

## Multi-Shipment System

Orders can be shipped in multiple shipments, each from a different warehouse. The system uses **Shipment** and **ShipmentLine** models to track each shipment independently.

### Shipment Workflow

Each shipment progresses through its own lifecycle:

```
PENDING --> PICKING --> PACKED --> SHIPPED
```

A shipment can only move forward, and only while its order is live. **A cancelled order's shipments
cannot be picked, packed or dispatched** — dispatching one would ship goods for a sale that no longer
exists, and recognise costs that nothing reverses. Cancelling an order normally deletes its pending,
picking and packed shipments in the same step, so this rarely arises; if one is still attached, open
the order and use **Discard shipments**. That deletes the remaining non-dispatched shipments, keeps
any already-dispatched one (reverse those with a refund), records what it removed — including
tracking numbers — in the activity log, and is safe to repeat.

#### Releasing leftover allocation on a completed order

A **completed** order can be left holding allocation for units that never shipped, or a draft (pending)
shipment that was never dispatched. The Stock Allocation panel does not show on a completed order, and
the nightly Allocated Inventory reversal for that order keeps waiting ("needs a person") until nothing
is left to ship. **Admin and Manager** users see **Release leftover allocation / discard drafts** on
the completed order's page, but only when there is something to release or discard. It lists exactly
what will change (the draft shipments to delete, and per line, product and warehouse the allocation to
release), asks for a **reason** (required, kept in the activity log) and a confirmation. It then, in
one step: deletes the order's draft shipments, and releases each allocation row down to **everything
committed to shipments from it, shipped or in picking or packing**, back to stock, through the same
release a refund of unshipped units uses (one shared routine, so the stock and the Allocated Inventory reversal move exactly as they do there). The release itself may queue the **DR Inventory / CR Allocated
Inventory** reversal for the released units (the nightly run then finds nothing left to wait on and does
not reverse them a second time); do not post it by hand.

Kit and bill-of-materials lines are released across every component row, each row trimmed down to what is committed to shipments from it (not as one unit). If the kit's component recipe was edited after the order was allocated, the release still goes ahead on a completed order: the "re-allocate this order" refusal that applies to open orders is not applied here, because a completed order cannot be re-allocated and nothing will be built from its rows again.

A kit line that shipped only **some of its components** (for example one component of a two-component kit, because the shipment was reduced by hand) is released the same way: each row is trimmed to what shipped from it. The kit's whole-recipe check ("complete component set", "matching quantities") can no longer hold for such a line, so on a completed order that check is relaxed to "nothing that shipped has been un-reserved"; every row stays at or above what shipped. The activity-log entry for the release says when this happened and names the lines. A shipment that is not covered by its allocation row still refuses the release.

It **refuses as a whole, changing nothing (neither drafts nor allocation)**, when the warehouse could
still pick goods for the order. A warehouse order counts as finished when it was cancelled there, when a
push provably created nothing, or when it is synced (or merged) and everything that was sent has been
despatched and recorded in IMS with no amend or push pending for it (a despatch always leaves the push
record marked "changed"; on a completed order that mark means nothing and is ignored, except for a
split-warehouse push, which the sweep still examines). It refuses while a warehouse order is still open,
a create is in flight or of unknown outcome, an amend is in flight or of unknown outcome, a change was
frozen, the push was parked with an order that may exist, or part of what was sent is not yet despatched.
It goes ahead when no warehouse order was ever created. One case can be confirmed by the operator: while
warehouse writes are held on this installation and IMS has no push record for the order, the store plugin
may have created a warehouse order IMS cannot see. Check the warehouse system, tick **"I have checked the
warehouse system: the warehouse order for this order is fully despatched or cancelled"**, and the action
goes ahead, with that confirmation written to the activity log beside the reason. The confirmation never
overrides a refusal that rests on an IMS push state.

One refusal has no confirmation at all: an order whose warehouse link is **synced but carries no record of
which lines were sent** (the link was made before IMS kept that record, was adopted by hand, or its record was
cleared). IMS cannot show that everything sent was despatched, so it says it has "no record of which lines were
sent". Check in the warehouse system. If its order for this one is cancelled, have the warehouse push for the
order cancelled in IMS so the link shows Cancelled, then try again. If it is fully despatched, ask an engineer to
record the lines that were sent on the link (or re-push the order), then try again. Do not clear the draft or
the allocation by hand while the warehouse may still pick.

It also refuses, naming the product and warehouse, when the stock level's reservation would no longer
cover what other orders, production and this order's own picked or packed units hold there, because
releasing would take stock they rely on. There is no screen to correct a reserved quantity: an engineer
must correct it, and the Analytics Stock Allocations report shows the difference. A shipment in picking or packing is never touched, and
allocation behind it stays, so the nightly run keeps waiting on such an order until it is dispatched.
The confirmation is tied to the list you were shown. If the order changes while the dialog is open (for
example a shipment in picking or packing is reopened for repack, or an allocation is edited), confirming
refuses with "The order changed since you opened this dialog", changes nothing, and the dialog reloads the
current list so you can review it and confirm again.
Safe to repeat: with nothing left it does nothing.

#### Reopening a picked or packed shipment

A shipment can only move forward, but a **picking or packed** one can be sent back to a pending draft
with **Reopen for repack**, next to it in the Shipments panel. Use it when a shipment can no longer go
out as packed — most often when a **partial refund lands after packing**, which IMS refuses to
dispatch because it would ship goods the customer has been refunded for.

Reopening:

- turns the shipment back into a **pending draft** and keeps its tracking number and carrier, so a
  label you already bought is not thrown away;
- **re-allocates the order**, which nets the refund into the reservations, releases the refunded
  units' reserved stock, and retires the draft when it no longer matches what the order owes;
- records a **warning in the activity log** — the goods are physically in a box in the warehouse, and
  reopening the record does not unpack them.

Those steps are **all or nothing**: they share one database transaction, so an interrupted recovery
leaves the shipment exactly as it was rather than a draft whose stock has not been re-netted. If the
re-allocation cannot run at all — no warehouse is available for sale, say — the reopen is rolled back
and IMS tells you nothing changed.

There is **one deliberate exception**. If the order carries *another* picking or packed shipment, the
re-allocation is refused (IMS will not re-net an order that still has committed stock elsewhere) and
the reopen is kept. It has to be: with two packed shipments, rolling back would refuse each one
because of the other and neither could ever be reopened. **Reopen the second shipment too** — every
shipment on the order has to be back to a draft before the refunded units' reservation can be
released.

**When the order carries a dispatched shipment**, the order cannot be re-allocated: a dispatched
shipment can never go back to being a draft. So **Reopen for repack** is offered only on a picking or
packed shipment that holds units a refund removed, which could not be dispatched anyway. Reopening it
turns it back into a draft and, in the same step, releases the refunded units' reservation. Then unpack
the parcel and use **Create Shipments** to build what is still owed. It is refused while a refund on the order still has accounting to
finish: IMS retries it every 15 minutes while accounting sync is on, or use **Retry Accounting** first (the button needs the permission to refund and an accounting connector). Any other shipment on such an order
is not offered the button: it can be dispatched as it is.

Once nothing committed is left, the draft shows a **Finish repack recovery** button, which runs the
missing re-netting and releases the refunded units' reservation. It is a different button from
*Reopen for repack* on purpose — nothing is unpacked and no shipment is changed by it.

That button appears **only where there is something to finish and finishing it can work**: the order
still has an unresolved refund-reservation release recorded against it (the durable trace the
recovery leaves behind) **and** no shipment on the order is still committed. It disappears once the
recovery has run. It is also the way to repair an order left part-way through a recovery by an older
version of IMS — **including one whose release has been retrying for so long that IMS gave up on it**
and marked it permanently failed on the Sync Exceptions page. Nothing else will ever retry such a
row, so this button is the only thing that can release that stock; pressing it clears the failed row
along with the reservation. **"Create Shipments" is not a substitute** — it rebuilds the draft from the
already-netted quantity without releasing the stale reservation.

**Do not dispatch the second shipment instead of reopening it.** A dispatched shipment still counts
as committed for this check *and* can never be reopened afterwards. After that the order cannot be
re-allocated, and only a shipment that holds refunded units can still be reopened. A draft already
reopened then shows no **Finish repack recovery** button. The refunded units' reservation is **not**
left stranded by this: a refund on an order whose other shipment has been dispatched releases the
refunded units' unshipped reservation automatically, without any action from you.

If a release row has a status this version of IMS does not recognise (typically written by a newer
version before a rollback), IMS cannot finish it and shows no button for it. Dispatch is refused and the
refusal names the unrecognised status. The row is listed under **Integration outbox** on the Sync
Exceptions page, marked as needing an administrator, and counted in its total. It cannot be cleared from
the app: deploy the version that recognises the status, or escalate it to whoever runs IMS deployments.

**Unpack the parcel first, then press "Create Shipments"** in the Stock Allocation panel to rebuild
the shipment to what actually remains. If every unit was refunded there is nothing left to build and
IMS says so rather than creating an empty shipment.

**Create Shipments** takes each refunded unit off once. If the reservation release after the refund has already
reduced the allocation, the units left are all drafted; if the release has not run, the refunded units still
allocated are left out of the draft. A line with less stock allocated than it is owed is drafted at what is
allocated.

A **dispatched** shipment cannot be reopened — the goods have gone, and the way back is a refund or a
return. A refund on an order that has a dispatched shipment releases the refunded units' unshipped
reservation automatically; no reopen is needed for that. A **cancelled** order uses **Discard shipments** above instead.

### Shipment Features

- Each shipment gets an **independent tracking number**
- Select a **shipping carrier** from the configurable carrier dropdown
- **Tracking links** open the carrier's website when delivery tracking is enabled
- Multiple shipments can be in different stages simultaneously

## Delivery Tracking

When the delivery tracking module is enabled (in **Settings > Sales**), the system supports:

- **Carrier selection** from a configurable list of shipping carriers (Royal Mail, DPD, DHL, FedEx, UPS, and others)
- **Tracking URLs** for 13 pre-configured carriers with a 17track fallback
- **Delivery status updates** via WooCommerce (AST plugin) or TrackShip API
- **DELIVERED status** becomes available as the final order status

See [Settings > Sales](#delivery-tracking-settings) for configuration details.

## Dispatch Email (direct orders)

Direct (non-storefront) orders can optionally email the customer a branded dispatch notification when the order transitions to SHIPPED. It includes the dispatched items, carrier and tracking number(s), and a tracking link, and is queued at most once per order. Storefront orders are excluded — the storefront sends its own dispatch email once IMS pushes tracking back.

Off by default; enable in **Settings > Sales > Dispatch Email**. See [Documents & Email](documents-email.md) for details.

## Returns (RMA)

Return cases have their own section, switched off until it is released: see [Returns (RMA)](returns.md).

## Refunds

**Log a returned parcel BEFORE refunding in WooCommerce, if the customer still wants the rest of the order.** A WooCommerce refund does not
say whether the goods had shipped. IMS cancels units that have not shipped first. If a parcel is logged first (Returns inbox or scanner), IMS
treats those units as returned, and the rest of the order still ships. See *Which units a WooCommerce refund cancels*.

To process a refund:

1. Open the sales order and select **Refund**
2. Choose the items and quantities being returned. The **Refundable** column shows what is left on each line; a larger quantity is refused in the dialog
3. Select the **return warehouse** where the stock will be received back (it starts as the default warehouse, or the first active one when none is flagged; with the condition check on, quarantine warehouses are skipped)
4. Optionally pick a **Return reason** (the dialog shows the field only when return reasons are configured in Settings > Inventory), and type the free-text **Reason**, which stays required
5. Confirm the refund

The return reason is one structured value **per refund** (not per line): it is what the Returns report counts and totals. The free-text reason is kept exactly as before and is a separate field. A refund imported from WooCommerce takes a return reason only if the store's refund reason text matches an active return reason name (ignoring case); otherwise the return reason stays empty and the text is kept as the free-text reason. The refund's return reason shows on the order page under Refunds.

Returned stock is added back into the selected warehouse's inventory automatically.

**Condition of returned items (switched off by default).** With the **condition check on returns** switched on (an administrator switch, `return_condition_check_enabled`; its status is on Settings > Sales), a refund that returns stock also asks for the **Condition of returned items**: **Sellable** goes to an ordinary warehouse, **Unsellable** to a quarantine warehouse, where the units are kept at their cost but never allocated, counted as available or pushed to the store. The stock and the journal are the same as without the check; only the warehouse differs. Storefront refunds (imported, or a parked one recorded by hand) are not asked and restock to the default return warehouse as before. With returns in transit also on, the dialog asks no condition (the parcel's restock from the returns inbox asks it) and does not offer a quarantine warehouse. See *Quarantine: unsellable returns* in [Stock Control](stock-control.md).

The refund dialog shows, for each line, the **net**, the **VAT** and the **credit note amount including VAT**, and below them the credit note total. If the order had an **order-level discount**, the dialog adds a separate **Order discount reversed** row: IMS gives back the refunded share of the discount itself (you never enter it), so a full refund of a discounted order credits exactly what was paid. The share is worked out on the server when you confirm; if an earlier refund landed first and the recorded figure differs from the preview, the dialog shows the recorded figure. A refund entered by hand can only contain order lines (and the order's shipping charge), never a discount line of its own.

### An order paid partly with store credit

An order of 60 paid 45 in money and 15 with store credit can be credited for **60**: the store credit counts in what can be refunded. Refunds are given back **money first**, up to what was paid in money (45), and the rest as **store credit** (15). The order is **fully refunded** only when all 60 is credited; after 45 it is partly refunded.

- The refund dialog states the two apart, under the credit note total: **Give back: 45.00 in money, 15.00 as store credit**. Do not pay more in money than it says.
- The **Refund in WooCommerce** task states the two apart too, and asks only for the money share in money. If IMS cannot work out the VAT of a refund it says that the split is not known and gives the most that can still go back in money. A WooCommerce refund is matched to the money share. The task is marked done with that refund, so give the store credit in WooCommerce as well.
- Marking a waiting refund as paid with no amount records the money part as paid and leaves the credit note whole. A stated amount above the money left is refused and nothing is recorded, whether you type it or it comes from a WooCommerce refund. Leave the amount empty when the money part was paid and the rest given as store credit: a lower stated amount lowers the credit note.
- A payment recorded against the order's refunds is refused when the money paid back, including refunds the shop paid with no payment record in IMS, would be more than was paid in money.
- A WooCommerce refund that would take the money paid back above what was paid in money (45), counting the payments and shop refunds IMS already knows of, is not imported by itself. It is parked under **Sync > Exceptions** with both figures. Check in WooCommerce what was really paid back; if the refund is right, use **Record manually** on the row. This is checked whatever the accounting switches are, and a WooCommerce refund that states no amount is parked too. A refund parked for another reason that would also go above what was paid in money is not recorded on the first **Record manually**: the row then shows the figures, and pressing **Record manually** again records it. If the figure has grown since it was shown, the row shows the new one first. A figure that was shown stays on the row, and in its message, when the shop refund is read again; after **Wrong order** moves the row, or if the order's currency differs, it is shown afresh before anything is recorded.
- Where the shop paid less than asked and you answer that the rest follows, the button and the second request state the whole amount still to give back, money and store credit apart. Confirming that a parked WooCommerce refund settles an IMS refund records its amount as the money paid; the credit note is not changed.
- Store credit counts only when the import **assessed** it. Credit held for store-credit review, or never assessed, keeps the lower limit, and a refused refund says why.
- Store credit is not paid back by IMS: give it where the customer holds it (on a WooCommerce order, in WooCommerce).

**Rounding on a refund.** An order holds each line's net and VAT rounded separately, so a credit note worked out from the net can come to a penny more than was paid (20.83 net at 20% is 25.00 with VAT, against 24.99 paid). The two checks that hold a refund to what the customer paid, VAT included, allow for that rounding: for a line, one unit of the order's currency; across the order, half a unit plus the VAT on it for each line, shipping charge or discount rate refunded. Neither allowance is ever less than 0.005 or one unit, and shipping counts once however many refunds give it back, even if its VAT rate changed between them. More than that is refused.

**An order a penny below its parts.** An imported order's total can be a penny less than its lines and shipping (less its discount) with their VAT, such as a line of 20.83 + 4.17 on an order of 24.99. Where the difference is no more than one unit of the currency for each line, shipping charge and discount (and never more than 1.00), the refund limits are raised by exactly that, so the order can be refunded in full. The limits without VAT and with VAT are each worked out from the order's own figures. A larger difference raises nothing, and nor does an order with store credit that is not counted.

**The last refund takes what is left.** When a refund you enter in IMS takes the last of the order, its figure **including VAT** is the order's total (store credit included, where it counts) less what the earlier refunds came to: four lines of 24.99 refunded one at a time on an order of 99.96 show 25.00, 25.00, 25.00 and then **24.96**. An earlier refund counts at the figure it states, else at what was recorded as paid for it, else at the VAT of its own lines. This happens only when the difference is rounding (one unit for each refunded line of the order, never more than 1.00), and a figure **above** the refund's own is given only when nothing without VAT is left to refund. The dialog shows the adjusted figure and says so; pay back that figure. If the server records the refund with a different figure, or without one, the dialog says which. It is worked out each time and stored nowhere, so deleting an earlier refund can move it. Xero is told separately what is left **of the invoice as it was posted**, which can differ by pennies from this figure where the invoice was not rounded to the order total: see [the credit note that closes an order](xero-sync.md).

There is no adjusted figure, and the refund shows the VAT of its own lines, in these cases:

- an order from a shop (WooCommerce): its **Refund in WooCommerce** task asks for each refund's own figure, and the dialog asks for the same;
- a refund with an exchange, so the difference to settle is worked out from the credit note's figure;
- a refund made from a return case;
- a refund under the EU one-stop-shop scheme, or after one.

**The credit note is not changed by this.** Each credit note still posts its lines and rounds its own VAT, so it can show 25.00 where the dialog showed 24.96, and with many separate refunds the credit notes can add up to a few pence more or less than what was paid.

For Kit / Bundle sales, refunds reverse the component-level stock movements. Returned stock, FIFO cost restoration, and shipment reversal all happen against the underlying component products.

### Refunding the shipping charge

The refund dialog offers **Refund the shipping charge** whenever some of the order's shipping has not been refunded yet, on shipped orders too. The box is never ticked for you: whether the customer gets shipping back is your decision. When the refund takes the last of the units and the box is not ticked, the dialog warns that the shipping will not be refunded, and still lets you confirm. To refund shipping alone, leave every quantity at zero and tick the box; no goods come back, so the dialog asks nothing about a return and nothing goes to stock. It never offers more than is left of the shipping charge, or of the order as a whole, so on an order whose total is a penny less than its parts the shipping offered can be a penny less than the charge. That amount is worked out before the units you pick: where the total is short, refund the goods first and the shipping afterwards. The refund does not pay the customer: return the money the way it was paid (for a webshop order, at the payment provider).

On a shop order with an order discount, a shipping refund can still be refused by the shipping VAT check: the VAT IMS reads for the shipping does not match the rate its tax code posts at. The refusal says which figures differ.

An order marked **Fully refunded** that still has more than the rounding allowance left (marked so before the allowance was limited in money) offers **Refund** again, and the dialog states what is left. What is left can be refunded there as units not yet refunded or as shipping. An amount that belongs to neither cannot be refunded in this dialog, and the dialog says so.

This changes what the dialog offers, not where the **Refund** button appears: an imported shop order is still normally refunded in the shop.

### Refunding an order before anything is sent

An order whose invoice is posted can only be cancelled after a full refund. For an order that no connected shop can refund (entered by hand, including one linked to a shop order by hand, or placed through the webshop checkout), **Refund** is therefore offered before anything has shipped, in Processing, On Hold, Allocated, Picking or Packing, and in Pending Payment once a payment, a receipt or an invoice number is recorded on it. It needs the permission to refund. It is not offered this way while return cases are switched on: use a return case (a **Shipping** amount gives the shipping charge back). An order already partly refunded keeps the **Refund** button, shipping charge included. An order imported from a shop is refunded in the shop. For a webshop order, return the money at the payment provider.

1. Press **Refund**, enter every unit and tick **Refund the shipping charge** where the order charged shipping, all in the same refund (except where the order total is a penny less than its parts: see [Refunding the shipping charge](#refunding-the-shipping-charge)). An order can read **Fully refunded** with a very small shipping charge still unrefunded, and **Refund** is then no longer offered. Part refunds can together credit a few pence more or less than the invoice.
2. Leave **Return to Warehouse** as **No stock return**: nothing has left.
3. Once the order shows **Fully refunded**, set it to **Cancelled**.

Until the invoice is in the accounting system (queued, failed or being sent), **Refund** is not offered this way. For a paid order, either wait until the invoice has been posted (a failed one is not posted by waiting), or cancel now (IMS then does not send the invoice) and return the money at once, the way it was paid: nothing in IMS reminds anyone, and a cancelled order cannot be refunded in IMS. See the paragraph on **Draft** above for a failed invoice.

The refund raises the credit note and releases the reservation; IMS does not pay the customer. An order with a parcel already being picked or packed keeps its reservation and parcel until you cancel it, so tell the warehouse to stop. For an order already sent to a warehouse system, the refund raises a task to cancel it there.

### Returned goods in transit (switched off by default)

Normally the returned units are restocked the moment the refund is recorded. When the admin system switch
`refund_returns_in_transit_enabled` is `true` (set with `npm run settings:set`; it is refused while Xero sync is on and the Stock in Transit or
Inventory account is unmapped), a refund that returns stock instead creates a **return expectation**:
the units are not stock yet, so they cannot be allocated, sold or pushed to the storefront, and the refund's COGS
reversal debits **Stock in Transit** instead of Inventory (DR Stock in Transit / CR COGS). The decision is stored on the
refund when it is created, so a retry later does the same thing. If the returned units were dispatched but the daily
batch has not journaled them yet, the same reversal is booked at refund time, so cost of goods sold reads low until the
next batch posts the shipment's cost. When the parcel arrives, restocking its Mintsoft returns
inbox item clears the expectation: the units come back into stock at the refund's own cost, oldest refund first, and Stock
in Transit is released to Inventory (DR Inventory / CR Stock in Transit). Anything the expectations do not cover is
restocked as a plain return, as before. Writing off units that never come back is not built yet, so the setting is
switched on only as a cut-over step. See `docs/refund-in-transit.md`.

**Refunding returned goods in WooCommerce: enter the quantity and untick "Restock refunded items" on every refund (it is ticked by default).** WooCommerce's own stock is then not raised (no
back-in-stock emails, no units shown that are not on a shelf yet); IMS books the return from the refunded quantity (into the default return
warehouse, or as a return expectation in transit when the switch above is on) and pushes its own stock level to the store. A money-only refund (quantity 0) moves no stock. 

"No early stock, no back-in-stock emails" holds only with `refund_returns_in_transit_enabled` on, or when the default return warehouse does not sync to the store: with the switch off IMS restocks into the default return warehouse at refund time and forces a stock push, so if that warehouse syncs to the store the store shows the units (and may send back-in-stock emails) before the parcel arrives.

**Cost changes while a unit is in transit.** If a landed cost or a manufacturing revaluation changes the cost of a refunded unit that is still in transit and not yet proven back, the difference stays in cost of goods sold. When the parcel arrives, the unit is restocked at the cost recorded on the return document, and the difference is not moved back to stock. This is accepted behaviour.

### What proves a refunded unit is physically back

A refund quantity, or a "restock" tick on a refund, is **never** proof that the goods came back: it is money going back to the customer
(chargebacks and goodwill refunds leave the goods with the customer). IMS counts a refunded unit as **physically returned** only when:

1. it is **booked into a quarantine warehouse**, or
2. it is **booked into the Restock warehouse**: a warehouse whose **Type** is **Restock** (Settings > Warehouses > edit the warehouse > Type). The Qoblex "Restock" warehouse (code `RESTOCK`) is declared with that type at the first load; mark any other warehouse you use for returned stock the same way, or
3. a **Fulfillable (Mintsoft) return is logged** for it (a returns inbox arrival for the same order and product that has not been dismissed).

Anything else, such as a booking into any other warehouse, is **not proven**. The Restock rule goes by the warehouse **type** only, never by its name or code: a warehouse that is merely *named* "Restock" but has type Standard proves nothing. In short: mark the restock warehouse as type Restock, and refunded units booked there count as physically returned. There is no setting for this.

What changes:

- **Returns in transit ON:** a refund books no stock, so unproven units stay in transit and cannot be allocated; they come
  back when the parcel is restocked from the returns inbox (a logged Fulfillable return). Everything that reads "did the refunded goods come back?"
  (what is still owed to the customer on the order, the units counted as shipped, and the cost layer's returned quantity) now counts **only the
  units proven back**, up to the refunded quantity. The refund's quantity or its return warehouse alone no longer counts. Units not yet proven are
  treated as before: they are not returned goods.
- **How many units a logged return proves, and whose parcel it is.** A logged Fulfillable return proves as many units as it names, and **one parcel
  never proves two refunds**. For each order and product IMS shares the logged parcels out to the refunds that could claim them, in one fixed order
  (oldest first), and the backorder release, the Returns in transit panel and write-off, and the restock of a returned parcel from the returns inbox all
  read that same sharing, so they cannot disagree about who owns a parcel. A refund is proven only by the parcels shared to it, or by its **own booking
  into a quarantine or Restock-type warehouse**. Such a booking still **uses up a parcel** if one is logged for it, so that parcel cannot also prove
  another refund (and the other refund is held until its own parcel is logged). The claimants are: every refund that restocked **at once** (whatever
  warehouse it booked into), and every return document's open and received units (its units less any written off, whatever warehouse the refund
  was aimed at: an in-transit refund books nothing itself, and its arrival can be restocked into any warehouse). The count is in component units: a
  kit refund uses up its components, and a refund of units that never shipped uses up nothing. A received return document keeps claiming only the
  restocked returns inbox rows that still exist: if they are **erased** (a personal-data erasure removes every row of the order), the document stops
  holding later refunds. A restocked row cannot be dismissed. A returns inbox row that a refund **adopted** is that refund's parcel and is never
  available to another refund. When a parcel is restocked from the returns inbox it clears only the return document units that parcel was shared to,
  and the document keeps that parcel as the one that cleared it (a later restock can never take it back from a refund it already proved);
  a parcel shared to an earlier refund that restocked at once clears no document, and a parcel that has already been restocked is never shared to a
  return document that is still waiting. Restocking a parcel whose units an earlier refund already booked back is refused with "Mark the item
  Refunded only"; a parcel that no refund owns (an extra unit) is simply booked in. The same check applies when a refund's accounting is retried. When
  in doubt IMS holds: an unclaimed parcel proves nothing, and a claim with no parcel stays unproven.
  **Which closed rows prove a refunded unit (owner rule).** Among the rows the warehouse logged, only one you close as **Refunded only** counts as proof that
  a refunded unit came back. A row closed as **Replaced** (a replacement was sent: a different unit) or **Inspect** (still open, nothing decided) never proves
  a refunded unit: it is not shared to a refund that restocked at once (whether or not a return document fences it), it is not shared to a return
  document's open units either, and it never uses up a refund's unit. The refund's or document's own parcel is the proof when it is logged and is never
  booked into stock a second time. **Dismissed** never counts either. A booking into a quarantine or Restock-type warehouse still proves its own refund, as
  above. One exception: when you **restock** an Inspect row, or a Replaced row that was closed after the return document existed, that parcel is physically here and clears its
  own return document. A Replaced row closed **before** the document existed was an earlier return's: restocking it books the unit as an extra and the document stays in transit until you write it off by hand. An Inspect row is never treated as closed, whenever you marked it.
  A parcel refused for the reason above stops being refused once you close it as **Refunded only**, which means "this was the refunded unit, dealt
  with, never stocked", and it stands for the refund's unit exactly once (a one-unit parcel stands for one unit, never two). Marking the **current**
  parcel Refunded only is the safe default: at worst a unit stays unstocked, which you can recover. Only when you know that an **earlier** parcel you closed as
  Replaced or Inspect was in fact the refunded unit, the refusal lists such rows by their return id (only rows that were not resolved before the refund
  existed): re-close that one as Refunded only instead. Never re-close a genuine exchange this way: the refund's unit would be counted as covered and the
  current parcel stocked as well, one unit twice. The row remembers when it was **first closed** as Replaced or Refunded only (marking it Inspect, Quarantined or Dismissed first does not count, and neither does moving it back to New): a later re-close, or a trip back through New, cannot move it past a refund made in
  between. **A wrong first close cannot be undone by re-closing.** If you marked a parcel Replaced or Refunded only by mistake and a restock-at-once refund was made before you corrected it, the correction does not move the row back before that refund: the refund stays unproven and its unit stays held from backorders. This is deliberate (IMS errs towards holding a unit rather than stocking it twice), and clearing the first-close time cannot be done in the app. An administrator can make that data fix directly in the database, but **only if the mistake is caught before any refund is made for that order** (the steps are in the returns inbox first-close runbook). Once such a refund exists, the hold is permanent by design and cannot be undone, so do not raise a request for it. Do not re-close repeatedly either. Rows closed more than once before this fence existed were corrected to their real first close from the activity log. Until you close the right parcel as Refunded only, the next parcel for the same order and product is refused as well: IMS errs towards not
  stocking a unit twice.
- **A parcel logged for a later return.** When an order has a refund that restocked at once and a later refund that went in transit, a parcel the
  warehouse logged **after** the later return document existed is that document's; the earlier refund's restock does not take it, and a retry of that earlier refund's accounting cannot use it either. A returns inbox row
  an operator resolved as **Refunded only** before a return document existed does not prove that document (a row resolved as **Replaced** or **Inspect** never does, before or after).
- **Returns in transit OFF:** the refund still books the units into the return warehouse exactly as before, but the **immediate backorder
  allocation** that used to follow every refund booking now happens only for proven products. For an unproven product the order's activity
  shows *refund_return_allocation_held* and no backorder is offered those units at that moment. This does not hide the stock itself: units
  booked into an ordinary warehouse are on hand, and the periodic allocation sweep treats them like any other stock. To keep refunded units
  out of reach until they really arrive, switch returns in transit on.

### Refunds on a partly shipped order

A refund of units that have not shipped gives their reserved stock back even when other units of the order have already
shipped. Refunded units come out of the **unshipped** part first: the reservation falls by the refunded quantity, never
below what has shipped or what a picked or packed shipment still covers, and shipments, shipped quantity and their cost
records are left alone. Running it again changes nothing. Previously such a release was refused and left the reserved
stock held until someone reconciled it by hand.

The accounting follows the same order for a refund you make in IMS **without** a return warehouse: nothing came back, so
the refunded units count as not yet shipped first. Their deferred revenue (Unearned Revenue) and allocated stock value
are reversed, and the revenue and cost of what did ship stay as they are. With a return warehouse, or for a
chargeback, shipped units are counted first. A refund from the shop follows its own rule, below. Refunds made before this behaviour keep the way
they were booked. A refund whose accounting released Allocated Inventory cannot be deleted afterwards, and that now includes a refund
without a return on a partly shipped line.

A refund of units that never shipped only releases the demand: the stock was never taken out of the warehouse, so there is nothing to put back and no stock is returned for those units. For a WooCommerce refund see *Which units a WooCommerce refund cancels*. The refund button is available, to a user with the permission to refund, once an order has shipped, on a partly shipped order that is still Processing, On Hold, Allocated, Picking or Packing, or to top up an order that is already partly refunded.

#### Which units a WooCommerce refund cancels

A refund made in WooCommerce names a quantity. It does not say whether those units had shipped. IMS decides when the refund is recorded, for
each line:

1. Units covered by a **logged return** are returned goods. A logged return is a Returns inbox row (or scan) for the order and product that no
   refund has used yet: New, Under review, Quarantined, Refunded only, or Restocked. Replaced, Inspect and Dismissed rows do not count. A row is
   used once. A kit counts in whole kits. Without a return warehouse only Restocked rows count.
2. The rest is **cancelled**, up to the units not yet dispatched. A picked or packed unit is not dispatched.
3. Anything left over has shipped, so it is returned goods.

Cancelled units are not shipped, not restocked, and their deferred revenue and allocated stock value are reversed. The number is stored on the
refund when it is recorded and never worked out again. A later parcel does not change it. It can still be booked into stock through the Returns
inbox or the scanner. The order activity says how many units were cancelled and what happened to the returned ones.

- If the warehouse sends a cancelled unit anyway, check the activity log. For a full refund IMS adds a warning asking whether the units left.
- A picked or packed parcel that now holds cancelled units cannot be dispatched. Use **Reopen for repack**, unpack the cancelled units, then use
  **Create Shipments**. This also works when another shipment of the order has already been dispatched.
- If a refund withdrew a draft or a parcel and the warehouse then reports the order sent, IMS adds a warning asking whether the cancelled units
  left.
- With no return warehouse, the task says which returned units are already in stock from the Returns inbox. Add only the others.
- A restocked parcel is adopted by the refund, so it is not booked twice. Adoption takes all the returned units or none. If restocked parcels
  cover only some of them, IMS books them all and warns which units may be counted twice. Count the stock and record a stock adjustment if it is
  too high.

Refunds made in IMS and chargebacks are not affected.

#### Did the goods come back?

When an order is **partly shipped** (something has been dispatched and something is still to send), the refund dialog
does not choose a return warehouse for you. Answer **Did the goods come back?** before you can refund:

- **Yes**: choose the warehouse they came back to. The stock goes back there.
- **No**: nothing goes back into stock. The refunded units are treated as ones you will not send.

Orders where nothing or everything has shipped work as before.

### Chargeback on a partly shipped order

A chargeback (a payment taken back) credits the whole order. On a partly shipped order:

- **The rest is not sent.** Their reserved stock is given back, and a warehouse order is handled as for any full refund.
  A parcel already picked or packed is not removed for you: do not dispatch it.
- **Units not sent:** their deferred revenue and allocated stock value are reversed.
- **Units already sent:** the customer keeps them. Their cost stays in cost of goods sold (the loss), and nothing goes
  back into stock.

IMS waits until the daily batch has booked anything already dispatched, then raises the chargeback.

If the warehouse reports the order despatched afterwards, and its figures do not show that only the earlier units went, the
activity log gets a warning. Ask the warehouse whether the cancelled units left. If they did, remove them with a stock
adjustment: IMS booked no stock movement or cost for them. The same warning is written after a full refund without a return.

### Refund-time cost

When a refund returns stock, the COGS reversal and the returned stock are valued at the cost **originally posted when the units shipped** (the shipment's own COGS records), not at the cost layer's current value. The refund reverses exactly the cost originally posted at dispatch, and the returned stock re-enters at that cost. A landed-cost revaluation posted to COGS after the shipment is not reversed: by design, that difference stays in COGS for the refunded units. Do not journal it out. Only an old shipment with no posted cost on record (a dispatch from before FIFO snapshots and COGS records existed) falls back to the cost recorded on the shipment.

### Refunds that return no stock, and returns whose cost is unknown

A refund with **No stock return** (no return warehouse) refunds the customer's money only. The goods are not back, so IMS posts **no COGS reversal** for it: the cost of the shipped units stays in COGS, exactly as for a chargeback, and Inventory is not debited for stock that no cost layer backs. The shipped cost is also left unconsumed, so a later refund that does return those units still has it.

Every unit that is restocked carries a cost layer at the **issued cost** of the shipment it came from, in dispatch order, whether or not that shipment was ever journaled to the accounting system, and whether or not the order is paid or accounting is on. If the issued cost of the shipped units is not on record, a refund you record by hand with a return warehouse is **refused** with *"the cost of the shipped units is not on record"*; refund it as cash-only (no return warehouse) or fix the shipment's cost first. A WooCommerce refund is already issued in the shop, so it cannot be refused: it is recorded without a return warehouse, nothing is restocked, and a warning on the order (*refund_return_parked_unknown_cost*) names the units to restock by hand once the cost is known.

### Refunds without a shipment source

A refund you record by hand with a return warehouse on an order that has **no shipment at all** is refused with *"Cannot return refunded stock before the order has shipped"*: there is no stock movement to reverse, and IMS never restocks from an allocation. Process it as cash-only by leaving the return warehouse unset (on a partly shipped order, the units that never shipped only release their reservation; see *Refunds on a partly shipped order*). A WooCommerce refund cannot be refused: it cancels units that have not shipped first (see *Which units a WooCommerce refund cancels*), and if it returns nothing, no return warehouse is recorded at all.

### A refund whose returned stock could not be booked

The returned stock is booked together with what depends on it. If booking it fails while the refund also has accounting reversals to stage, the refund is kept, none of the reversals is queued, and the refund shows an accounting warning; **Retry Accounting** books the stock and queues the reversals in one step. If there are no reversals to stage, the refund is not recorded at all and you can simply record it again.

Until this is finished the refunded units stay reserved and the order's reservations are not rebuilt: an action that would rebuild or release them (**Allocate** / **Re-Allocate**, finalising a draft, **Finish repack recovery**, closing an order without a refund, releasing what a completed order still holds, **Deallocate**) is refused and says so. **Edit order** cannot change the lines of a refunded order in any case. Changing or adding a reservation by hand on the order page stays possible, but wait until the refund is finished if you can: lowering a reservation while the nightly journal of the order is still on its way can leave a small amount behind in Allocated Inventory. IMS retries by itself every 15 minutes and then releases the units; **Retry Accounting** (it needs the permission to refund) does the same at once. The automatic retry does nothing while accounting sync is switched off, and it does not queue a credit note that was held back after the reversals were recorded: use **Retry Accounting** for that.

### A refund that waits for a journal

A refund also waits, both when you record it and on a retry, when a journal of the same order is still on its way to the accounts: an **Allocation Reversal** (raised when a change of reservations releases stock the accounts hold as allocated), a nightly accounting batch, or the reversal of an earlier refund. It waits only where finishing now would leave something out that the posted journal would let IMS reverse (a full refund waits for any of these journals), and only while every journal in the way can still post (waiting to be sent, being sent, or failed and able to be retried). The refund is saved and its credit note is queued, but no reversal and no returned stock is booked, the units stay reserved, and IMS shows a warning, not an error. The same applies to a refund from the shop and to a chargeback.

IMS finishes it by itself after the journal has posted. If it does not, check that accounting sync is switched on, and retry any failed entry on the accounting sync page. If a journal can never post (it was cancelled, or settled by hand), IMS stops waiting: it finishes the refund and records on it what it could not reverse, for you to post by hand. If the credit note could not be queued, the refund shows that failure instead, and a retry queues it. A retry does not queue a second one where a credit note was already recorded: if that one failed, retry it on the accounting sync page first, then press **Retry Accounting**. Where the refund already has its credit note, its row under Sync > Exceptions says so and asks for no posting by hand: if the refund is still marked for retry, press **Retry Accounting** first; then release the row if somebody took it, and close it. If you had already added a second credit note by hand, void that one in your accounting system. Data retention keeps (with their content cleared) the posted accounting entries of a refund that is still waiting to be finished, so that a retry never posts them twice.

Retry Accounting also books the stock for an older refund that is still waiting with its reversals recorded but no stock booked.

Before stock is booked after the refund was saved (when its reversals are first staged, or on a retry), IMS looks for returned units of the same order that the warehouse has restocked (returns inbox or return scan) **since the refund was recorded**. If the warehouse has restocked some or all of them and the reversals are not yet recorded, the refund takes those over (no second stock-in, no reversal of its own; see *A refund adopts a return the warehouse already restocked*) and books in only the rest. If one shipment of the order has been through the nightly accounting batch and another has not, nothing may be booked at first; IMS then finishes the refund by itself after the next batch. If the rest is delivered later, the returns inbox does not book it in again. If it never arrives, correct the stock with a stock adjustment.

One older kind of waiting refund cannot take arrivals over: a refund whose reversals are already recorded (or that has none to stage) and whose stock is still not booked. If returned units of the order have arrived since it was recorded, nothing is booked and the refund keeps its warning. Where the warning says that IMS finishes the refund by itself after the next accounting batch, nothing needs doing. Otherwise it cannot be finished in the app: check the order's return movements and contact support.

Units restocked **before** the refund was recorded do not count here: the refund decided about them when it was recorded. **Known limit:** with returns in transit switched off, a refund made in IMS with a return warehouse restocks its returned units even if the warehouse had already restocked them through the returns inbox, so they are counted twice. A WooCommerce refund adopts such an arrival instead; only where it covers some of the returned units is there a double count, and IMS warns about it. When the goods were booked in first, check the stock afterwards and correct the extra units with a stock adjustment.

A refund whose accounting is no longer pending but whose returned stock was never booked appears in the accounting invariant report as `refund_return_stock_not_booked`, and a rise in that count notifies administrators. It is listed only where IMS can still prove it: the units had shipped, they are stock products, and the refund is newer than the oldest stock movement the retention setting has kept. IMS does not correct it by itself: check the return movements and the warehouse count, and book any missing units with a stock adjustment.

### A refund that waits for its payment (not yet reachable)

IMS can record a refund whose money is paid back later. **Nothing in the app records one yet**: every refund you make today, and every refund from the shop or a chargeback, works as described above.

While a refund waits:

- Only the stock entry goes out, at once: the cancelled units leave Allocated Inventory (Inventory / Allocated Inventory).
- The credit note and the entry that takes the money out of Unearned Revenue are held. The refund has no credit note number, no credit note PDF (in IMS or from the shop), and no copy of one is fetched. No payment can be typed against it, a confirmation of a journal does not release a parked revenue entry for it, and it cannot be taken as the refund of a credit note found in Xero. **Retry Accounting** sends none of the held entries.
- It counts as refunded: the order's refund state, what can still be refunded and the cancelled units are as for any refund. A second refund of the same order is recorded as usual.
- It cannot be deleted.
- It is not reported as a fault by the accounting control reports. It is not netted off the customer's balance in the exchange rate revaluation. Sales reports still count it as a refund.

When the payment is recorded, the refund gets its credit note number, and the credit note and the revenue entry are queued together, dated on the day of payment. If they cannot be queued, the refund shows an accounting warning and **Retry Accounting** queues them. Recording the payment twice changes nothing. A store-credit refund is paid at once.

If a different amount was paid (in the order's currency, without VAT), the refund is changed to that amount before anything is posted, its lines in proportion; the cancelled units stay as they are, and a full refund paid short becomes a partial one. This is refused for a refund under the EU one-stop-shop scheme.

### Warehouse-scoped idempotency

The refund return-stock movement is bound by `(refundId, refundLineId, warehouseId, productId)`, so each component of a returned kit gets its own movement. It also means split returns to different warehouses don't collide — you can return part of an order to Warehouse A and part to Warehouse B in the same refund without idempotency conflicts.

### WooCommerce refunds that carry money on a goods line with no quantity

A WooCommerce refund can return money on a goods line without returning units (a partial-price refund of a line). When such a line comes with a
refund line that has a quantity, a refunded shipping line or a refunded fee, IMS records it automatically as its **own refund line on the same order
line**: no stock moves and no cost is reversed for it, its net and the VAT WooCommerce states are credited on the credit note, and it counts against
what that order line has left to refund across all the order's refunds. Previously such a refund did not reconcile and was retried for ever (or, with a fee, parked
for a person). If the order line cannot be found (the order was edited in IMS after confirmation) or the line carries VAT but no net, the refund is
**not recorded**: it is parked on Sync > Exceptions with a message, the money has already been returned in the store, and you record it by hand. A refund whose
only content is such amounts (nothing else on it) is recorded as before, as one money refund at the order's VAT basis.

**A price you type in WooCommerce is treated as including VAT.** WooCommerce fills a line's VAT only when its quantity changes, so a price typed on a line (for example 5.00 on a 20% line) arrives with no VAT. IMS reads that figure as the amount returned **including VAT at the order's VAT rate** (5.00 becomes 4.17 net and 0.83 VAT), so the credit note's VAT is 0.83 and its total matches the store refund to within a penny per line. This relies on the order being taxed at one rate. If the order's rate cannot be established, the refund is parked on Sync > Exceptions (the message says no VAT was stated, and the money has already been returned in the store), and you record it by hand with the gross amount. On an EU-scheme order (IOSS, VOEC or DDP) a typed price is still parked for you to record by hand. A line that states its own VAT and a zero-rated line are unchanged.

### WooCommerce refund deduplication

Refunds synced from WooCommerce are deduplicated by `externalRefundId`. If a duplicate webhook fires (network retry, race condition), the second delivery is silently absorbed without creating a duplicate refund. A WooCommerce refund that a person made to pay an IMS refund (see below) has a new id, so it is matched by order, currency and amount instead of being imported as a second refund.

### A refund of a cancelled order

IMS records **no** refund of a cancelled order by itself, because it cannot know whether the invoice was already credited by hand (the task on a cancelled order with a posted invoice asks for exactly that). Refunding it in IMS is refused and nothing is saved.

- **A refund made in WooCommerce** is held once on **Sync > Exceptions**, with its amount. Nothing is created or sent, and nothing is retried. You have two ways out:
  - **Record manually**, when the invoice was posted to the accounting system and **nobody has credited it yet**. Tick the confirmation, then split the amount as for any held refund. IMS raises the credit note; no stock moves, because the goods never left. A full refund closes the "credit this invoice" task; a part refund rewords it with what is left. Without a posted invoice it is refused. It is also refused while the order holds an unfinished refund record (see below), and while credit note posting is off.
  - **Settled outside IMS**, when the invoice was credited by hand (name the credit note), or when no invoice was ever posted (tick "No credit note is needed"). Nothing is created or sent, and the refund is not synced again. The named credit note must be posted in Xero (approved or paid, not a draft), in the order's currency and for at least the refunded amount; one that already covers another refund of the order is accepted only if its total covers both. A refund held by the refund parity checks (for example a fee repayment, which names the first refund's credit note) is checked for status and currency only, on a cancelled order. A credit note that was not posted in the order's currency when it was named (possible only before the cancel), and the own amount of a parity hold, are not counted: the task then says "at most". A by-hand record is stricter about such a credit note, because it may have been posted since: it counts it, unless it was voided or deleted. If that stops a refund the note does not cover, credit the refund in the accounting system by hand and settle the row with that new credit note. The task counts each named credit note once, at its total, and **Record manually** is refused when it would credit more than those credit notes leave of the invoice. When they already cover the whole invoice at the time of the cancel, no task is raised. Apart from a VAT-only hold, "No credit note is needed" is not offered when IMS posted the invoice, an operator recorded it as posted, or the order carries an accounting invoice id. Voiding or deleting the invoice in the accounting system does not change that: such a row can only be closed by naming a credit note, and where there is nothing to credit it stays held. The task counts the settled amount and closes when nothing is left. Settling reverses no journal: reverse the order's deferral and allocation journals by hand if they still stand.
- **A part refund recorded by hand after the order's inventory allocation was journaled does not reverse that journal.** The allocation stays until further refunds complete the order; otherwise reverse it by hand.
- **A payment taken back** (chargeback) on a cancelled order records nothing. Finance is told once; credit the invoice by hand. A removed part payment is left as a manual credit note.
- A refund that was recorded **before** the order was cancelled is unaffected, and the task raised at the cancellation says what is already credited.
- An earlier fault could save a refund of a cancelled order without any accounting. Such a record is not reported as recorded: the WooCommerce refund is held on Sync > Exceptions and can only be settled outside IMS. **Retry Accounting** and the automatic retry refuse it, so nothing is posted for it.

### A refund you record in IMS on a WooCommerce order: Refund in WooCommerce

When you record a refund in IMS on an order that came from WooCommerce, IMS books its own credit note and **writes nothing to WooCommerce**: no refund record, no order status change, no order note and no money movement. The customer is paid back by a person, in WooCommerce.

- IMS raises **one operator task per refund**, **Refund in WooCommerce**, on **Sync > Exceptions**. It gives the tax-inclusive amount to refund (or the net, and says so, if IMS could not work out the tax), the currency and the IMS credit note number. It holds no personal data, and the free-text reason you typed stays on the IMS refund and is not copied into the task. The task is also counted in the Exceptions banner.
- The sales order shows a **Refund to make in WooCommerce** badge while the task is open.
- Make the refund in WooCommerce for **that amount**. IMS writes no marker to WooCommerce, so when it imports that refund it **cannot tell it from a separate refund** that began in WooCommerce with the same amount. It therefore never links it on its own: the WooCommerce refund is **parked** under parked refunds on Sync > Exceptions, with the figures, and no credit note is raised yet. On that row you choose: **Confirm this WooCommerce refund settles IMS refund (credit note)**, which links the two, marks the task and the row done and raises **no second credit note**; or **Record manually** if it is a separate refund, which raises a credit note for it as for any WooCommerce refund and leaves the IMS refund owed. Confirming needs the same permission and fresh sign-in as recording a refund by hand, and is recorded in the activity log.
- **Press Done only if no refund is to be made in WooCommerce.** Done needs the sync permission and a fresh sign-in, and records who and when. Once a task is done, IMS can no longer link a later WooCommerce refund to that credit note.
- **If the amount differs from every open IMS refund,** no Confirm button is offered: look at the refund in WooCommerce and, if it is a separate refund, use Record manually on that row. If it was meant to pay an IMS refund for a different amount, check the credit note and the refund first; recording it would credit the same money twice. If several IMS refunds have the same amount, each has its own Confirm button, so you name the one it settles.
- A refund that **began in WooCommerce** is imported as it always was. A full or partial refund in IMS never changes the WooCommerce order status.

### Exchanges inside a return (switched off by default)

A customer swapping an item no longer needs a refund plus a brand new order. With **Exchanges inside a return** switched on (**Settings > Sales**; the `return_exchange_enabled` setting, off by default), the refund dialog has a **Replace the returned items (exchange)** section. You choose the replacement products, the quantity and the price (it starts at the product's list price in the order's currency and price basis; overwrite it). The dialog prices the replacement as the order would (VAT per line) and shows the **credit note** total, the **replacement** total and the difference.

**What it records.** The return side is exactly the refund of today: refund lines, stock back, cost reversal and the credit note. The replacement items are added as **new lines on the same order**, each marked on the order page as *Replaces <credit note number>*, and from there they are ordinary lines: stock is reserved for them (the returned units' reservation is given back in the same step), they are picked and shipped by the normal flow, and the order's posted accounting invoice is updated through the usual queued update (while the outbound write hold is on, the update is recorded as held and nothing is sent). The order's total goes up by the replacement, and the credit note comes off, so the customer's balance nets off. The Refunds section shows a recap of what was returned and what replaced it.

**Money: nothing moves by itself.** An even exchange moves no customer money in IMS. If the replacement is worth more or less than the credit note, the dialog (and the result) says **Customer owes X** or **Refund X**. IMS does not charge or refund that difference: record the payment with **Add payment** when it arrives, or pay the difference out with the existing refund actions. A replacement worth nothing against a return of the whole order is refused: the order would end up fully refunded and hold no demand, so the replacement could not ship. An order whose payment is only recorded as a paid flag (no payment rows) is still held as paid for the larger total, so the difference is yours to settle by hand.

**Where it is allowed.** Only where IMS can still add lines: the same rules as editing a confirmed order. The exchange section is not offered (and the dialog says why) when the order is a draft, cancelled, closed or erased, **has been dispatched** (the warehouse can no longer amend a dispatched order: record the return as a refund and raise a new order for the replacement), is fully refunded already, has a shipment that is picked or packed, has an invoice that is queued but not posted yet, a fee line from the shop, or an order the warehouse is already picking; or when the daily accounting batch has already booked the order's revenue or allocated inventory ahead of dispatch. For an order already sent to the warehouse, IMS first asks the warehouse whether its order is still open for changes; if it is not, or cannot be read, nothing is recorded (*AMENDMENT_NOT_APPLIED*). Recording an exchange needs the permissions to refund, to edit orders and to process (allocate) them. Earlier refunds on the order do not block it.

**EU scheme orders.** On an imported IOSS, VOEC or DDP order whose invoice has been posted, an exchange that would change the VAT collected at checkout is refused and nothing is recorded (see *Editing an order*). On a webshop order of one of these schemes whose invoice has been posted, no exchange is taken at all: the refund dialog says why. Record the return as a refund and raise a new order for the replacement. A webshop EU business order that would come to carry VAT is refused like the imported ones. The message says what to do: refund what is returned and put the new items on a new order.

**An order that came from WooCommerce.** IMS does not add lines in WooCommerce: the replacement exists only in IMS. The dialog shows the same warning as editing the order (WooCommerce keeps the original, so the two no longer match) and you must tick it; without the confirmation nothing is recorded. The order is marked *edited in IMS*, and the WooCommerce lines as they were are kept so a later WooCommerce change is still reported. As for any refund you record in IMS on a shop order, a **Refund in WooCommerce** task is raised for the credit note.

**Deleting.** A refund that came with an exchange cannot be deleted here (its replacement lines are reserved, shipped or invoiced on the strength of it); correct it with a new entry instead. The returns analytics show exchanges apart (see *Analytics & Reports*).

### Deleting a refund recorded in error

A refund an operator recorded in IMS by mistake can be deleted, and the delete undoes exactly what that refund did. **It is off by default**: the `refund_delete_enabled` setting must read exactly `true` (anything else, or no value, is off). It has no settings screen: an administrator switches it on from the command line on the server (`npm run settings:set`, which asks for the administrator confirmation); ask your administrator, and keep it off until they have confirmed the accounting void path works for you. While it is off the order page shows no delete control.

**Where.** On the order page, open **Refunds**. Each refund shows **Delete refund** when it can be deleted, or a line beginning *Cannot be deleted* with the reason when it cannot. The action needs the same permission as recording a refund (`sales.refund`). A confirmation asks for an optional reason, which is kept in the audit record.

**What it undoes, from the record of what the refund did (it never recalculates a cost):**

- **Returned stock** goes back out: the refund's return movement and the cost layers that return created are removed and the stock level goes down by exactly the recorded quantity.
- **The cost-of-sales (COGS) reversal** is reversed at the amount it carried. A reversal not yet sent to the accounting system is cancelled; one already posted is countered with a journal that swaps its debit and credit lines. The COGS sub-ledger gets the exact opposite movement, so it nets back to what it was before the refund. Because the delete reverses the amounts the refund actually posted, the result does not depend on how refund COGS reversal is valued (the open finance decision on refund cost basis).
- **The credit note**: one never sent is cancelled and everything is undone at once. One already in the accounting system makes the delete **two steps**: confirming it only queues the *Credit note void* (see Xero sync) and changes nothing else, so the refund and its stock stay exactly as they were. Only when the accounting system confirms the void does IMS unwind the refund. Just before the void is sent IMS checks the delete again, holding the returned stock so no other order can take it until the unwind is done; if the delete is no longer allowed (for example another order has used the returned stock while the void waited), the void is not sent, the refund and its credit note both stay, and the entry fails on the sync page with the reason. If the accounting system refuses (for example the credit note was allocated or paid there), the refund stays as it is and the entry fails on the sync page with the reason. Nothing is sent when the delete is confirmed, and nothing leaves at all while outbound writes are held.
- **The owed-posting record of an adopting refund** (see *A refund adopts a return the warehouse already restocked*) is closed, so nobody posts a reclass for a refund that no longer exists. The adoption is released, so those units become available to adopt again.
- **A "Refund in WooCommerce" task** raised for the refund (on an order that came from WooCommerce) is marked done, so nobody is told to pay the customer back for a refund that no longer exists.
- **Stock reservation**: the order is re-reserved for its remaining demand after the delete, in both cases: straight away for a one-step delete, and when the credit note void completes for a two-step one (best effort; if a shipment exists or stock is short, a warning says to allocate it from the order page, and the order's activity log records it).
- **The order's refund status** is recalculated from the refunds that remain. Refund analytics and the Returns report no longer include the refund.

A warehouse query the refund raised for an order already pushed to the warehouse is **not** withdrawn (IMS writes nothing to the warehouse): raise a follow-up query there if the warehouse acted on it.

The delete is a **soft delete**: the refund is marked deleted and hidden everywhere (the order's refund list, refund totals and status, analytics, accounting checks), but its record is kept for audit. Its lines are removed from the refund and copied into the record of the deletion (with their descriptions), so they no longer count against the order's refundable quantities. A record of the deletion (who, when, why, the credit note number and what was reversed) is kept as well, and the order's activity log shows *refund_deleted*. A deleted refund cannot be deleted, retried or paid again, and the credit-note cascade to the accounting system is unchanged.

**When it is refused** (always with the reason in plain words, and nothing is changed):

- The refund **came from WooCommerce** (it would be imported again) or was raised automatically, for example from a payment reversal. Delete or correct those in WooCommerce.
- The credit note has **payments or allocations** recorded against it.
- The order is **marked as shipped** (or completed or delivered) and units on this refund were **never sent**: deleting it would leave a shipped order still owing them, with their revenue released or due to be released. This covers an order whose goods were all refunded before anything was sent, and a part-sent order whose remainder was refunded. A refund of services or delivery, or of goods that did go out, is not held back by this. Keep the refund; if those units are to be sent after all, raise a new sales order for them.
- The credit note's date is **on or before the accounting lock date** IMS last read from Xero.
- The stock the refund returned has **since been used, reserved or moved**, or the return predates IMS recording which cost layers it created.
- The order carries **store credit**, or has been **erased**.
- The refund's accounting is **being sent right now**, **still needs a retry**, or IMS **cannot prove** whether a queued entry reached the accounting system.
- The refund routed goods **in transit**, or also moved unearned revenue, allocated inventory or a daily-batch adjustment, which a delete cannot unwind exactly. Correct those with a new entry.
- The delete setting is off.

The delete is idempotent: pressing it twice, or retrying after an interruption, reports success and does nothing a second time. If the accounting system cannot void the credit note (for example it was allocated there since), the queued entry fails with the reason and can be retried from the sync page after the allocation is removed in Xero.

**When the second step stops (two-step deletes).**

- **Refused when the void entry runs, nothing sent.** If the delete is no longer allowed when the void entry runs (the returned stock was used, refund delete was switched off, the books are now locked on the credit note's date, and so on), IMS first reads the credit note in Xero (read only). If Xero shows it still standing and no attempt of that entry can have reached Xero, IMS closes the entry (cancelled, never sent) and writes a warning on the order's activity log (*refund_delete_void_cancelled*) with the reason. The refund and its credit note both stand. Clear the cause and press **Delete refund** again: that queues a fresh void. If Xero shows the credit note voided, the entry is not closed: the order gets the task **Credit note voided in Xero for a refund being deleted, but the IMS refund still stands** instead (this can happen after IMS was rolled back to an older version that voided it). If Xero cannot be read at that moment, nothing is closed: the entry waits 15 minutes, without using up a retry, and reads Xero again.
- **Waiting, nothing sent.** If the entry could not even try (another task held the order's stock for more than a few seconds, too little time was left, Xero's rate limit, outbound writes held, the Xero connection could not be refreshed), nothing was sent and the entry simply waits 15 minutes and tries again, without using up a retry, and without reading Xero for it. After a day of such waits it fails like any other entry; the day is counted again from each failure and from each retry you make on the sync page.
- **Gave up.** When the entry has used up its retries, the order gets the task **Credit note void in Xero gave up after repeated failures for a refund being deleted** (Sync > Exceptions, *Refund deletes that need you*). Check the credit note in Xero and follow the task's text. If you retry the entry and it gives up again, a new task is raised once the earlier one is marked **Done** (while a task for the refund is still open, no second one is added).
- **Interrupted after the unwind.** If IMS stops after the refund was deleted but before it re-reserved the order and queued the stock change for the storefront, the entry's retry does both (the deletion record notes when they ran).
- The refund delete's tasks close by themselves when the refund is finally deleted. Marking one **Done** only records that you dealt with it; it changes nothing in Xero, the warehouse or the refund.

## Payments

You can record payments against a sales order:

- **Add a payment** with the amount, date, method, and reference
- **Delete a payment** if it was recorded in error

Payment records help you track outstanding balances on each order.

- **Several payments on one invoice.** You can record a deposit and then a balance, or any number of part payments. Each receipt is registered in the accounting system on its own, so a payment you record by hand on an order that is already paid by a WooCommerce receipt is registered normally. Only a repeat of the same receipt is refused.
- **A payment above what is outstanding is refused**, as the accounting system would refuse it too.
- **Paid WooCommerce orders** arrive with their payment already recorded.
- **Receipts on a cancelled order.** You can record a payment against a cancelled order. If it is dated **after** the cancellation it is **held**: it stays recorded here, nothing is sent to the accounting system, and a warning says so, because the accounting system would treat that money as an overpayment, which IMS does not create. Record it there by hand. A payment dated at or before the cancellation registers as normal.

### Deleting a payment the accounting system already holds

A payment recorded here is registered against the invoice in your accounting system. Once that
registration has been sent, **deleting the receipt here is refused** — deleting it would leave the
ledger showing the invoice settled while One Two Inventory shows it unpaid, which is the
"PAID IN LEDGER ONLY" state that then has to be chased by hand.

The refusal names the document id and gives you the way out:

1. Reverse (delete) the payment in the accounting system, where you can choose the date and deal
   with any bank reconciliation it touches.
2. Come back to the order and use **"I have reversed it — check and delete"** on that receipt.

One Two Inventory then **asks the accounting system whether that payment is really gone** before it
removes anything. If the accounting system still reports the payment, the deletion is refused again
and tells you the status it saw — your word alone is never enough to remove a local receipt while a
real ledger still holds the money. The retired sync row keeps the document id, so the order's
history still shows which payment existed and was undone.

A receipt whose registration is still queued (nothing has been sent yet) deletes normally, and the
queued registration is cancelled with it. A receipt against a **credit note** settles the credit
note rather than the invoice, so this check does not apply to it.

#### When the registration was tried and failed

A registration that was **attempted and recorded as failed, with no payment reference**, also
refuses the deletion — and it refuses differently, because there is no document id for One Two
Inventory to look up on its own.

A failure does not mean nothing was posted. The accounting system is called *before* the result is
written down, so a timeout, a dropped response or a worker that died mid-call is recorded as a
failure even when the payment went through. One Two Inventory cannot tell the two apart on its own:
the entry names no payment to look up, and an invoice showing no payment looks identical whether the
payment was removed or never arrived.

You resolve it, in this order:

1. Open the invoice in the accounting system and look at its payments.
2. **If a payment is there**, the attempt landed. Reverse (delete) it there, then copy its **payment
   reference** into the box on the refusal and use **"Check that payment and delete"**. You are only
   telling One Two Inventory *which payment to ask about* — it then asks the accounting system and
   requires all five of these before anything is removed here: the payment is on **this order's
   invoice**; that invoice is in **the same currency as this receipt** — otherwise the figures on
   either side are not the same money and cannot be compared at all; it is for **exactly this
   receipt's amount** (to the penny — a near-miss is refused, not rounded); it really is **gone**; and
   **no other payment for that same amount is still standing on that invoice**. A mistyped reference,
   a payment belonging to another invoice, an invoice raised in another currency, or a payment that is
   still standing is refused by name, and you can correct it and try again.

   The currency one only ever fires when something is already wrong: a receipt recorded in one
   currency against an invoice raised in another. One Two Inventory will not convert between them
   here — a converted figure is an estimate, and this check exists to avoid deleting a receipt on an
   approximation. Correct whichever of the two records is wrong, then reverse it.

   The last of the five is the one that surprises people, so it is worth saying plainly: if the
   invoice still shows a payment for this receipt's amount, the check is refused even when the
   payment you named really is deleted. An amount cannot tell two payments apart, and the case being
   guarded against is the expensive one — the receipt's *own* payment still sitting on the invoice
   while a different, identically valued deleted payment is named in its place. Either the payment
   still on the invoice is this receipt's, in which case reverse **that** one and name it here, or it
   belongs to another receipt on the order, in which case resolve this receipt's failed entry under
   **Sync → Xero** instead. When it passes, the failed entry is retired with that reference
   written onto it, so the order's history stops saying "outcome unknown" and starts saying which
   payment existed and was undone — noted as identified by you and confirmed with the ledger.
3. **If there is no payment**, retry the entry under **Sync → Xero**. When it posts, One Two
   Inventory records the payment reference itself, and from then on the receipt falls under the
   ordinary refusal above, which *can* check the reversal for you.

If the order has no accounting invoice recorded, or more than one attempt failed without a
reference, the check is refused instead: there is nothing to attribute the payment to in the first
case, and no way to tell which attempt a single reference belongs to in the second.

### "LEDGER OUTCOME UNKNOWN"

An order (or a supplier bill) that is **not** marked paid here but carries one of these failed,
reference-less attempts shows a red **LEDGER OUTCOME UNKNOWN** badge rather than reading as an
ordinary unpaid document. It is not the same as "the ledger rejected it" and not the same as
"nothing was sent": a payment may be sitting on the invoice in your accounting system with nothing
here to match it. Check the invoice there before recording or registering another payment against
it.

## Invoices the accounting system will not take

Two cases are refused instead of posting wrongly. Both show as a failed entry under **Sync > Xero**, with a message that names the cause, and nothing is sent to the accounting system:

- **A line with no tax type.** A sales invoice or credit note line that has no tax type is refused rather than posted as "No VAT". Fix the product's or line's tax rate and retry. (The one allowed exception is a WooCommerce fee the shop charged no tax on.)
- **A WooCommerce order that used a tax rate IMS does not map, or maps to an inactive rate.** The invoice is refused and no payment is registered. Map the WooCommerce tax rate (see [WooCommerce](woocommerce.md)), then re-import the order.

## Invoice Generation

**The accounting (Xero) invoice and the IMS invoice number are separate.** The sales invoice is queued to the accounting system (while sales-invoice sync is on) when the order is created, or when a draft is finalised, whatever the setting below (posted as AUTHORISED, or DRAFT while the *Sales invoices* posting mode is `draft`; see [Xero sync](xero-sync.md)).

The setting in **Settings > Sales Settings** (`invoice_trigger`) only decides when IMS gives the order its **invoice number** (and invoice date):

- **Manual only** (the default): you generate the number yourself from the order detail page.
- **On shipment**: the number is generated when the order is shipped (not for an order held short).
- **On payment**: the number is generated when the order becomes paid (marked as paid, or a payment brings it to fully paid; not for a cancelled order).

An invoice number already carried by the accounting invoice entry (queued, posted, or failed and still retryable) is adopted rather than a second one minted (see [Xero sync](xero-sync.md)). A WooCommerce order (its invoice number comes from the storefront's PDF Invoices plugin) is never given one by IMS; the number appears once WooCommerce has created the invoice.

### Deleting an invoice that has synced to Xero

When the setting **Allow deleting synced invoices and bills** is on (**Integrations → Xero**; it is off by default), an invoice that IMS itself created in Xero shows a **Delete invoice** button on the order page for people who can process sales. It renames the Xero invoice with a random `-DEL-` suffix so the original number is free, then deletes (draft or submitted) or voids (authorised, unpaid) it, and clears the invoice number and link from the order when Xero confirms. If the invoice has payments, refunds or credit notes, is dated in a locked period, was created by another system or is already being deleted, the page shows the reason instead. See [Xero sync](xero-sync.md) for the full rules.

### Editing an order

**A Draft order can be edited.** Open the order and press **Edit order**: the same form you used to create it opens pre-filled, and you can change the customer, addresses, lines, quantities, prices, discounts, shipping, VAT basis, warehouse, delivery date and notes. **Save changes** re-prices the whole order exactly as creating it would (the same rounding, VAT and exchange-rate rules; a foreign-currency order is re-priced at today's table rate and refused if that rate is missing), replaces the lines, and keeps the order number, the status (still Draft) and the activity history, which records the edit with the old and new totals. An order that was saved with separate fee rows shows their sum as part of **Shipping** when you edit it. The order's external order number is not editable.

**The discount fields.** An order discount and a line discount are a number (`5`, `12.50`) or a percentage (`10%`). Anything else is marked on the form and the order cannot be saved until you correct it: IMS does not take the leading digits of a text. That includes a comma (`10,50` or `1,000`): type decimals with a point and leave thousands unseparated. When you edit a saved order, a field shows the stored text only when that text works out to the discount the order actually has; otherwise it shows the amount. This matters for orders from WooCommerce, which keep their **coupon codes** as the discount text: the field shows the order-level amount (often nothing, because the coupon's money is on the lines), never the code. Saving with the field unchanged keeps the codes on the order; if you change the field, what you type replaces them.

**Prices of an order from WooCommerce** open ex-VAT, with **Incl. VAT** unticked, because that is how IMS stores them, even when the shop shows prices with VAT.

**A confirmed order can be edited too, after a warning.** From **Pending Payment** up to (but not including) dispatch, **Edit order** opens the same form. **Save changes** does, in one step: it gives the order's reserved stock back, replaces the lines, re-prices the order exactly as creating it would (the same rounding, VAT and exchange-rate rules; the order keeps its currency and the exchange rate it was booked at, it is not re-priced at today's rate), reserves the stock again for the new lines (an order that had stock reserved is ALLOCATED again; a short line is backordered and the form tells you), queues an update of the order's accounting invoice if one has been posted, and records the edit in the activity log (the entry named "Edited confirmed sales order" is the audit record: who, the old and new total and line count). If the order was already sent to the warehouse, IMS first asks the warehouse whether its order is still open for changes (still new there): if it is, the next warehouse sync amends the warehouse order with the new lines; if the warehouse has already started on it, or IMS cannot read the warehouse just now, the edit is refused ("AMENDMENT_NOT_APPLIED ... nothing was changed") rather than saved and left unmatched with what the warehouse will pick. The same check applies to **Edit addresses & notes** on an order that has not been dispatched. IMS never writes a comment on the warehouse order. If the posted accounting invoice cannot be updated (it belongs to another accounting connector than the active one, or the connector cannot update invoices) the edit is refused as well. A line you keep keeps its WooCommerce line link, so a later refund of it in WooCommerce is still matched; a later WooCommerce refund of a line you removed is not recorded automatically but held for you on Sync > Exceptions (the money has already gone back in the shop, so record it by hand). Nothing is sent to the accounting system or the warehouse while the outbound write hold is on: the update is recorded as held, exactly like every other posting.

**An order that came from WooCommerce asks you to confirm first.** Press **Save changes** on such an order and IMS shows a warning: the edit will not change the order in WooCommerce, WooCommerce keeps the original, and the two will no longer match. Choose **Edit anyway** to continue or **Go back** to cancel. IMS refuses the edit on the server if the confirmation was not given. A manual order has no WooCommerce copy and is saved without the question.

**What WooCommerce does to an order you edited here.** Normally an order update from WooCommerce writes its addresses, notes and shipping label back onto the IMS order. Once you have edited an order here (after the warning above), IMS marks it **edited in IMS** and WooCommerce's copy of those fields no longer overwrites your edit, so a corrected delivery address is not put back to the original by the next WooCommerce update. The order number, the VAT number and the paid state still follow WooCommerce, and IMS no longer reports the difference your edit made as "edited in WooCommerce after import" (see *WooCommerce*). The mark is permanent for that order; if you want the order to follow WooCommerce again, change it in WooCommerce and create a fresh order here.

**An IOSS, VOEC or DDP order that came from WooCommerce** keeps the VAT collected at checkout. If its invoice has been posted, an edit is saved only when the VAT stays the same and the delivery country does not change; the invoice update then carries the same scheme treatment. Otherwise the edit is refused with the reason and nothing is changed: refund what is returned and put the new items on a new order. The same applies to an exchange inside a return, so most exchanges on such orders are refused. See *EU IOSS / VOEC / DDP invoice treatment* under Xero sync. A webshop order is held to the same: an edit or an exchange that would change its collected VAT, or update its invoice for another delivery country, is refused with the reason and the way out (see *EU VAT treatment of webshop orders* under Xero sync).

**A gift card on an order that came from WooCommerce** stays without VAT when the order is edited, or a replacement is added with a return: where the posted invoice carried the line as a gift card (No VAT), IMS chooses no VAT rate for it and the invoice update keeps it on No VAT, so its credit note is accepted later. The edit form shows such a line on the No VAT rate where the product is a gift card; otherwise it may show its automatic VAT rate and include it in the total it previews, but **Save changes** adds none. If you pick a VAT rate on the line yourself, that rate is used. With a discount over the whole order that is taxed per line rate, the card's share of the discount stays on No VAT too. A line IMS cannot match for certain to the card on the posted invoice is left without VAT as well. The edit (or a replacement added with a return) is refused where the order has no default VAT rate, because that line would have no tax code. An edit is also refused where the order's default VAT rate is above 0% (the invoice would not total what the order totals). Where the default rate is 0% the edit goes through and the line is sent on that rate's tax code.

**After dispatch only addresses and notes can be edited.** Once any shipment has left (the order is Shipped, Completed, or partly shipped), **Edit order** becomes **Edit addresses & notes**: change the billing and shipping addresses and the customer and private notes. Lines, prices and totals cannot change; to change what was sent use **Refund** (or add a line to a new order). To swap an item before dispatch, an exchange can be recorded with the return (see *Exchanges inside a return*). The same WooCommerce warning applies to an order that came from the shop. A **Delivered** (closed), **Cancelled** or personal-data-erased order cannot be edited at all.

**Edit order is disabled, with the reason shown when you hover it, when** the order is cancelled, delivered or erased, or when something an edit would orphan exists: refunds or return expectations against its lines, a shipment that is already picked or packed (use **Reopen for repack**, or cancel the order), an invoice that is queued for the accounting system but not yet posted (try again shortly: the edit would have to change a document that has not been sent), an order the warehouse is already picking, or a fee line from the shop (duty, handling) that the order form cannot represent. A confirmed order that has a payment or store credit recorded (or is marked paid) can still be edited, but only if the new total and currency are exactly the old ones (swap an item for one of the same price, correct an address); a change that moves the total is refused and nothing is written. A **Draft** is still disabled once it has stock allocated, a shipment, a posted accounting invoice, a warehouse push, a payment, store credit, an invoice number or document, an accounting entry, a refund or return expectation. A **return case** on the order (not yet in use) also protects the lines it names: an edit that would remove such a line, give it another product or leave it with fewer units than the case holds is refused with the case number, and nothing is changed; saving a draft replaces every line, so while a case on a draft is still open its line cannot be saved over (once every case on it is rejected or withdrawn, the draft can be saved and that line is kept). A WooCommerce edit of an unpaid order that would do the same is not applied and is raised as a refused action. The server applies the same rule and refuses the edit if anything changed since the page was drawn; if someone else saved the order after you opened the form, your save is refused with a "changed by someone else, reload" message instead of overwriting their change. If the stock for the new lines cannot be reserved, or the new total would no longer match the posted invoice, the whole edit is refused and the order is exactly as it was.

**An order with a duty or handling fee line** (a webshop order sold duty paid or under IOSS, or a shop order with such a fee) cannot have its lines edited, because the order form cannot hold that line. **Edit addresses & notes** still changes the addresses and notes. To change what was sold, record a **Refund** for what is not wanted and put the new items on a new order.

### Orders that already have an accounting invoice

A sales order that already has an external accounting invoice (Xero) and is changed by a path that re-queues its invoice (for example an edit of the confirmed order, a status change or a WooCommerce update) queues a
`SALES_INVOICE_UPDATE` to push the changes through, instead of silently dropping them. The update
payload is constructed by the same builder used for the original push, so what Xero sees matches a
fresh post would have sent. A payload-derived idempotency key prevents duplicates if you re-save
without any content change. (This is not an operator Edit: see **Editing an order** above.)

The update also keeps the invoice's **tax codes**: a line whose VAT rate the posted invoice carried is sent again on the code it was posted with (a VAT rate you re-mapped to another accounting tax code since only affects new invoices), and the discount's per-rate parts, the single discount line and shipping likewise; a line at a VAT rate the invoice never carried takes the rate's current code. Shipping and the single discount line keep their posted code only while the order's default VAT rate is still the one they were posted on (an edit that changes the order's VAT rate, or a WooCommerce zero-rated postage with its own rate, takes the current code). An update still waiting to be sent does not lose the codes: the next edit reads that pending update's codes. If IMS holds no usable record of how the invoice was posted (a hand-linked invoice, a posted code the accounting system has archived, an invoice record that names no VAT rate for its lines, or an earlier update in flight with no confirmed record behind it), the update is built on the current codes and, once it is queued, IMS writes a warning on the order (`sales_invoice_update_used_current_tax_codes`, naming the reason): check the invoice's VAT in the accounting system afterwards. An invoice that was posted with two different codes for one VAT rate refuses the edit. After a tax **re-key** the retired-code guard still wins for a code the re-key RETIRED: a credit note on that code is refused, and an edit does not re-send it: the update falls back to the rate's current codes and IMS writes the warning (reason: a posted tax code was retired by a tax re-key), so the edit is not blocked. A pending update is read because it reaches the accounting system first, not because its codes were proven; if it is later refused or cancelled, the next edit rebuilds from the then-newest invoice record. A rate a re-key CLEARED (left with no code) does not block an edit: the update re-sends the posted code without binding it to that rate. The update keeps the invoice's **original date**: it is read from the invoice IMS posted, then from the order's storefront creation day, then from the invoice stamp on the order, and an edit never moves the invoice to the day of the edit. If none of these can be read (an invoice whose date IMS never recorded), the edit is **refused** with a message saying the original date is unknown and nothing is saved; IMS does not send today's date instead. Repair the invoice date (the accounting back-reference repair) or amend the invoice in the accounting system by hand.

If the accounting connector rejects the update (e.g. the external invoice is locked, paid, or
voided), an amber **rejected sync** alert appears at the top of the sales order detail page with
the connector, timestamp, retry count, and a safely truncated error message. Operators correct the
underlying issue and retry the failed sync from the Sync Dashboard; once the row transitions out of
`FAILED`, the alert disappears.


## Multi-Currency and FX

Sales orders can be in any configured currency. The system handles the conversion to your base currency for reporting and accounting.

### How the FX rate is locked

When you create an order:

- The current stored exchange rate is fetched from the FX rate table (Settings > Accounting > FX Rates). **There is no rate to type**: the form shows it read-only, and a rate sent any other way is ignored. The rate is read when you choose the currency and shown with its source and date, and the lines already on the order are re-priced to the new currency at that rate (through the base currency). A currency with no stored rate cannot be used: the form shows "No exchange rate for <currency> yet: rates come from the store (Aelia)", the base-currency figures show a dash, the lines are left as they were, and **Save as Draft** and **Create Order** stay disabled until the rate exists. The server also refuses it, and an order is never booked 1:1. An admin who needs a different rate pins a manual override on the FX Rates page.
- The rate is stamped on the order as `fxRateToBase`.
- **CSV import:** `fxRateToBase` is optional. Leave it blank. A value that is not exactly the table rate is refused for that order (`FX_RATE_NOT_TABLE_RATE`), a zero, negative or unreadable value is `FX_RATE_INVALID` (never read as 1), and a currency with no rate is `FX_RATE_MISSING`.
- All base-currency totals on the order use this stamped rate.

Even if the daily rate changes tomorrow, the order's base-currency totals don't move. This stamping is forwarded to Xero as `CurrencyRate` so Xero uses the same rate the IMS recorded. Xero holds that rate to six decimal places and IMS to eight, so the two base-currency figures of one foreign order can differ by a tiny rounding amount (at most about one part in a million), not by the rate changing.

### Realised FX gain/loss on settlement

When a multi-currency invoice is paid weeks or months later, the actual settlement exchange rate may differ from the rate booked at invoice creation. **Xero books that realised FX gain or loss itself**: every foreign payment IMS sends carries the settlement rate IMS resolved for it as the payment's `CurrencyRate`, so Xero posts the gain or loss to its own system currency-gains account at IMS's rate. IMS also computes the realised FX gain/loss at payment time, for its own **FX Gain/Loss report** (Analytics → FX Gain/Loss) only.

Example: a €100 invoice booked at €1 = £0.85 (so £85 in base) but paid two months later at €1 = £0.88 (so £88 received) realises an £3 FX gain.

IMS posts **no** FX journal: it does not queue a `REALISED_FX_JOURNAL` (it would book the same gain or loss a second time, against an AR control account Xero refuses on a manual journal), and a row queued before that change is retired, not sent. Unpaid foreign invoices are not revalued by IMS either: Xero revalues open foreign invoices, bills and bank balances in its own reports. See [Xero Accounting Sync → Realised and Unrealised FX](xero-sync.md#realised-and-unrealised-fx).

### Tax inclusive vs exclusive

The system supports both pricing modes per tax rate:

- **Exclusive** — the price entered is the net amount; tax is added on top. Common for B2B orders.
- **Inclusive** — the price entered includes tax. The system back-calculates the net amount. Common for B2C orders.

When creating a sales order via API or CSV import, you can optionally include a `taxForeign` value as an assertion. If the asserted value doesn't match what the system would compute from the unit price, quantity, and rate (within a small rounding tolerance), the order is rejected. This prevents the silent class of bug where the upstream sends the wrong tax amount.

### VAT reporting

The VAT report (Analytics > VAT) correctly handles both modes:

- **Tax-exclusive orders** — `taxableBase = totalBase`.
- **Tax-inclusive orders** — `taxableBase = totalBase - taxBase`.

This means the taxable base column in the report shows the net amount in both cases, comparable across tenants regardless of pricing mode.

## Customers

**Sales > Customers** lists every customer. Search by name, company or email, add a customer with **New Customer**, or use the CSV buttons to export, download a template and import. Exporting customers or sales orders is limited to Administrator and Manager ([Exporting customer data](user-management.md#exporting-customer-data)).

- **Columns.** The list opens with Name, Company, Email, Tax Number, Billing Address, Orders, Lifetime Value and the current year's sales. The column picker (the settings icon beside the search box) also offers Phone, Shipping Address, Last Order, Status, Created and Notes. Your choice is remembered in your browser. If you saved a choice earlier, any column it does not mention keeps its default, so an older or partial saved choice never hides the rest.
- **Row actions.** Edit a customer, make one inactive or active again, or use **GDPR Anonymise** (see [Erasure](erasure.md)). Inactive customers are shown faded.
- **Customer page.** Open a customer to see their contact details, their turnover in your base currency and a list of their orders. An order that has been refunded shows a **Part. Refunded** or **Refunded** badge beside its stage.

## Documents

Three PDF documents are available for each sales order (a quote has its own, the **Quote PDF**, see [Quotations](#quotations)):

- **Sales Order PDF** — a summary of the order for internal use or to send to the customer
- **Invoice PDF** — the formal tax invoice, generated manually or automatically
- **Packing Slip** — a picking/packing checklist showing SKU, product name, location, quantity, and a tick box for each item. Available from the order's ⋮ menu for every order that is not a Draft or Cancelled, and from a **Packing slip** button on each shipment card (from Pending onwards, so it can be printed to pick from). The shipment button prints only that parcel. When an order has multiple shipments from different warehouses, items are grouped by shipment with a section heading per warehouse. If shipments have not yet been created, the packing slip falls back to the sales order lines.

PDFs use your company branding (logo, colours, and footer) as configured in Settings.

## Attachments

Every sales order page has an **Attachments** card under the order, for documents that belong to it: a customer's purchase order, an email thread, a proof of delivery or a photo of damage.

- **Upload** -- Anyone who can create or process sales orders (administrators, managers and warehouse users) sees an **Upload** button. Accepted: PDF, images (PNG, JPEG, GIF, WebP), CSV, Excel (.xlsx), Word (.docx) and email (.eml, .msg), up to **20 MB** each. IMS checks the content of the file, not just its name, and refuses a file that is not what its name says.
- **Download** -- Anyone who can view sales orders sees the list and a **Download** button. A file always downloads; it is never opened in the browser.
- **Delete** -- The **Delete** button asks you to confirm. A deleted attachment disappears from the list and cannot be downloaded; the file is kept on the server and the row is only marked deleted.
- **They can hold personal data.** A customer's purchase order or an email can carry a name, address or phone number. When a customer is erased (**GDPR Anonymise**, or WooCommerce anonymising an order that IMS mirrors) every attachment of their orders is **deleted for good**, deleted ones included, together with its file. An anonymised order takes no new attachment. Attachments do not go to WooCommerce, Mintsoft or Xero. See [Personal-data erasure](erasure.md).
- Deleting a draft order deletes its attachments too.
- **Backups:** the files are in the server's upload folder (`UPLOAD_STORAGE_DIR`, under `order-attachments`), not in the database; a database backup does not contain them. After a restore, an attachment whose file was not restored shows in the list but fails to download. See [Backup & Restore](backup-restore.md).

## Other Actions

- **Clone an order** to quickly create a new order based on an existing one
- **Update notes** to add internal comments or special instructions to any order
- **Email documents** directly via SMTP with PDF attachments (sales order or invoice)

### Deleting an order (and when you can't)

Delete is a **hard** delete: the order row and its lines are removed outright, so nothing would be left in IMS pointing at anything an external system may already hold. It is therefore only available for orders that have never reached one, and IMS refuses it when any of the following are true:

- the order is not `DRAFT`, `PENDING_PAYMENT` or `ALLOCATED`;
- it has refunds or payments;
- it has been **claimed for or sent to the WMS** (a push link exists in any state);
- it was **made by a webshop checkout**, which holds the record of the shopper's payment, also while that payment is still being taken. Cancel it instead;
- it carries an **accounting invoice id**, which means an invoice was posted for it — this survives even after the sync logs age out of retention;
- an **accounting document for it is queued, in flight, failed, already posted — or may have been** — a `PENDING`/`PROCESSING`/`SYNCED`/`FAILED` sync log for the order or one of its shipments, or a cancelled one that is not proven to have been retired before anything was sent (a cancellation, or an operator's "did not post", does not prove that);
- it is included in a **daily accounting batch** that is queued or posted — the A1 revenue deferral or the A2 inventory allocation. Those journals are keyed by batch date, not by order, so they cannot be un-posted from the order screen; finance has to reverse the batch entry.

**The right remedy depends on the blocker — cancelling is NOT always correct.** The refusal message says which case you are in:

| Blocker | What to do |
| --- | --- |
| Queued document (`PENDING`, no external id) | **Cancel** the order. Cancelling retires the still-queued invoice before it posts and propagates a cancellation to the WMS. |
| In-flight document (`PROCESSING`) | **Wait** for it to settle, then delete or reverse depending on the outcome. A freshly claimed row is deliberately not retired by cancelling, because the remote call may already be on its way. |
| Posted document (`SYNCED`, or any row carrying an external id) | **Finance-led reversal or credit note** in the accounting system. Cancelling the order does *not* reverse a posted invoice — it would leave a live receivable and recognised revenue against a cancelled order. |
| Failed document (`FAILED`) | **Check the connector first.** A failed sync does not prove nothing was posted: the remote call happens before the result is written back, so the document may exist. Resolve the sync log once you know which it was. |
| Retired document that is **not proven never-sent** (cancelled with no recorded proof, or settled by an operator as "did not post") | **Check the accounting system, and cancel the order instead of deleting it** — unless it is a cancelled **sales invoice** row and you are an Admin or Manager: then use **Verify absent in the accounting system** (below). A cancellation, and an operator's "did not post", are not proof that nothing was posted — the message says the document is *unproven*. Only a row retired before any request was made (recorded when it was retired), a payment IMS verified gone, or an invoice the accounting system itself said does not exist lets the order be deleted. |
| Sales-invoice posting **refused** (no stored FX rate, an unmapped tax code, and so on) and the refusal still outstanding | **Cancel** the order instead of deleting it. An order whose sales-invoice posting was refused cannot be hard-deleted while that refusal is outstanding, and cancelling the order does not clear the refusal, so the order stays undeletable even once it is cancelled; the refusal is also not cleared by marking it handled or suppressing it. This is deliberate: a hand post may have been keyed in, so IMS fails closed. Cancelling is the remedy. |
| Daily batch | It is keyed by batch date, not by order, so it cannot be un-posted from the order screen. **If the ledger confirmed the batch journal, finance reverses the batch entry.** If the batch row is queued, or its standing is unproven or only an operator's claim, **check the accounting system for that journal and reverse it only if it exists there** (if it does not exist there is nothing to reverse). |
| WMS push link | **Cancel** the order, which withdraws the WMS order. |
| Made by a webshop checkout | **Cancel** the order. |

**Verify absent in the accounting system (Admin or Manager).** For a cancelled sales-invoice sync row that is unproven, the order page shows an amber box *Verify absent in the accounting system* with one button per row. It asks the accounting system, **read-only**, whether a document with the invoice number the row's own request carried exists. Only a definite *no such document* from the organisation the row was raised against records the row as **verified absent** (proven not posted): the row then no longer blocks Delete, with your name, the time, the number asked and the answer in the order's activity log (*accounting_sync_verified_absent*, a warning). Everything else records nothing and says why: a document is **found** (any status — a *voided* or *deleted* invoice still counts as found, because the ledger keeps a record of it, so cancel the order instead); the accounting system errors, times out, is not connected or returns something that is not clearly about that number; the number cannot be looked up precisely (it contains a comma); or the answering organisation is not the one the row was raised against. A found document is also logged (*accounting_sync_verify_absent_refused*). The answer is as of the moment of the check. It needs the accounting connection to be live and refuses, naming why, while accounting sync is switched off or the connector is not the active one (before go-live). It does not apply to daily batch journals (nothing in the accounting system can be searched for them), invoice updates, or failed or in-flight rows (retry or settle those first); it asks twice, by the invoice number AND by the order number as the invoice's Reference (any invoice carrying that Reference under any number counts as found, and the message names the number found), so a sales invoice posted by hand must use IMS's invoice number and the order number as its Reference; it refuses while the order has a sales-invoice posting marked handled after hand-posting, suppressed, claimed for hand posting or still outstanding (the invoice may then stand in the accounting system under a number IMS never asked about; the delete stays blocked too), and a request attempted in the last 20 minutes is refused with a time to retry; and it only changes the standing of that row — any other blocker on the order (a WMS link, a payment, a posted batch) still applies.

Deleting in any of these cases would strand the external document with nothing in IMS referencing it. Drafts, which never queue an accounting invoice, stay freely deletable.

**On the order screen, Delete is greyed out once the refusal is predictable.** The order page knows about the accounting leg, so it disables the button and puts the reason (and the remedy) in its tooltip rather than letting you press it and read a refusal: "an accounting invoice is queued — cancel the order instead" while the invoice is only queued, and "finance has to raise a credit note or reversal" once one has actually been posted. The button stays visible, greyed, so the action is still discoverable. The other blockers in the list — the WMS push link, a daily batch, refunds and payments — are only known to the server, so those still come back as a refusal message when you press Delete.

The check, the allocation release and the delete all run under a single lock on the order row, and the posting workers claim their work under that same lock before making a remote call — so no worker can start posting an order in the window between the check and the delete.

### A refund adopts a return the warehouse already restocked

With **returns in transit** switched on, a refund normally books its returned goods as *Stock in Transit* until they arrive. If the warehouse has **already restocked** that return (a Returns inbox arrival marked Restocked for the same order and product), the refund **adopts** it instead: it links to the arrival and creates no return expectation, no second stock-in and no transit entry for those units, so the goods are counted once. The order's activity log shows *refund_adopted_returns_inbox*. Adoption happens only when every returned product on the refund is fully covered by restocked arrivals that nothing else has claimed: units a return expectation already received, units an earlier refund restocked itself and units an earlier refund adopted (counted per arrival and quantity, so a partly used arrival offers only what is left) are not available. The quantity a refund needs is the quantity it would actually return: units that never shipped, and shipped units whose issued cost is unknown, are not counted. A partly covered refund behaves as before. Two refunds recorded at the same moment cannot both adopt one arrival.

With returns in transit switched **off**, a refund made in IMS adopts nothing when it is recorded (see the known limit under *A refund whose returned stock could not be booked*). A WooCommerce refund adopts an arrival in either setting. In either setting, a refund whose stock is booked after it was saved can still adopt units restocked since it was recorded, including when only some of its returned units have arrived.

**Accounting.** IMS posts **no journal** for an adopting refund. **No record is raised** where every adopted arrival was taken whole and its restock journal credited your **COGS account** (the stock-gain reason used at restock points at it): the correction would be COGS to COGS. Any difference between the average cost booked at restock and the original shipped cost stays in COGS. In every other case, including where IMS cannot tell which account was credited, it works as follows. The warehouse's restock may already have booked *Dr Inventory / Cr the stock-gain reason account*, and the refund books no COGS reversal of its own, so the margin needs a manual reclass. The refund raises **one owed-posting record** (exception inbox, *refund_adoption_reclass_journal*) naming the refund, the inbox rows and the quantities adopted, and the original shipped cost IMS can compute. Where the restock journalled a row that the refund adopted whole, post *Dr the restock's reason account / Cr COGS* at the original shipped cost. A row adopted only in part, or a mix of journalled and unjournalled rows, is marked **ADVISORY**: IMS cannot tell which units were journalled, so check the ledger first. Where IMS found no restock journal, the restock's own owed record carries the Inventory debit. **Never post Dr Inventory for this record.** Deleting the refund closes the record.

### Asserting a retired payment registration never existed (administrators)

A receipt whose payment registration was retired without a record that it was never sent cannot be deleted: IMS cannot tell whether a payment reached the accounting system. If you have checked the invoice there and no payment was ever registered, an **administrator** can use **Record that it never existed** under the refusal on the receipt, giving a reason (at least 10 characters). IMS records an audit entry with who, when and why, and the receipt can then be deleted. IMS does not check the accounting system: this is an administrator's word, and applies only to that retired entry (never to one carrying a payment reference).
