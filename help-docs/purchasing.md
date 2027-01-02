# Purchasing

The Purchasing section manages your purchase orders, supplier relationships, and stock receipts.


## Purchase Order List

The main purchasing page shows purchase orders in a searchable table, 50 per page. The line above the table says "Showing 1-50 of N purchase orders", and the search, filters and page number are in the address.

- **Search** -- Find POs by reference, supplier name, the supplier's own reference, tracking number or the SKU of a line. It looks across **every** purchase order, not just the newest, and always includes archived orders (marked with an **Archived** badge).
- **Sort** -- Click the **Reference**, **Supplier**, **Status**, **Total** or **Created** heading to sort the whole list (not just the page you are on); click again to reverse. The list opens newest first. The sort is in the address, so a sorted, searched view can be bookmarked or shared.
- **Include archived** -- Shows archived purchase orders in the everyday list. When some are hidden, the line above the table says how many.
- **Filter by Status** -- Narrow the list to a specific status. The **Invoiced** and **Returned** filters are applied to the whole list, not only the page you are on.
- **Export** -- Download the list as a CSV file (the CSV bar on the page also imports purchase orders from CSV). With a search, status pick, "invoiced" or "returned" set, the menu reads **Export filtered CSV** and the file holds the orders the list selects (all its pages); a filtered export of more than 5,000 orders is refused. With none set it holds every order. On **Suppliers**, a search narrows both the supplier CSV (active suppliers only) and the **Product costs CSV** to the suppliers it matches.


## Suppliers

**Purchase Orders > Suppliers** lists your suppliers; the search box narrows the list by name, contact or email. Click a name (on the list or on a purchase order) to open the supplier's page: contact details, terms and the 20 newest purchase orders, with **Edit** for users who may create purchase orders. Order totals are shown only to users who may see purchase prices. The list has an edit button and a deactivate button for each supplier; deactivating asks you to confirm.

## Creating a Purchase Order

1. Click **New Purchase Order**.
2. Select a **supplier** from your supplier list.
3. Confirm the **currency** (defaults to the supplier's currency).
4. The **FX rate to base currency** is shown read-only: it is the rate in Settings > Accounting > FX Rates for the order's currency, read when the order is saved. It cannot be typed here (see [FX rate](#fx-rate) below).
5. Select the **destination warehouse** where the goods will be received. On a new order it starts as the warehouse flagged **Default** in Settings > Warehouses (or the first active one when none is flagged); change it if the goods go elsewhere. An existing order keeps its saved destination. **Receive Goods** starts each line at the order's destination, or at the default warehouse when the order has none.
   Warehouses marked **Restricted** (Settings > Inventory > Warehouses, "Available in Purchase Orders" off) are not offered, and the server refuses them. An order saved earlier with a warehouse that was restricted afterwards keeps showing it, and you can leave it as it is.
6. Add lines by searching for products (the search covers the whole catalogue by SKU, name, barcode or MPN and shows up to 20 matches; stocked products only, not variable parents, kits or non-inventory items). The system pre-fills the last purchase price for that supplier if one exists.
7. Enter quantities and adjust prices as needed.
8. (Optional) Tick **"Skip preferred-supplier update"** on the PO header if you don't want this PO to overwrite the products' preferred suppliers — useful for emergency or one-off orders. See [Preferred supplier auto-update](#preferred-supplier-auto-update) below.
9. Save the PO.

### Line margin (internal)

When you hold the **inventory.prices** permission (Admin, Manager, Finance), the PO create/edit form shows a **Margin (internal)** column and an **Order margin** summary under the lines. It shows you what the entered price would earn so you can reconsider the price or the sales price. On its own it does not block anything; a minimum margin (below) can warn or block, and the sales price can be edited from the column.

- **Sales price used:** the product's default list price (not the sale price), ex-VAT, in the base currency. A price stored VAT-inclusive has VAT removed using the product's sales VAT rate for the company's home country. If none is configured the line shows "—" instead of guessing.
- **Cost used:** the unit price you entered, ex-VAT, after the line discount, per stock unit (purchase units are converted), converted to the base currency at the order's exchange rate. It is the **plain unit price, not landed cost**: freight, duty and other additional costs are not included.
- **Shown per line:** gross margin % = (price - cost) / price, the margin amount per unit, and the sales price. A margin below 0% is shown in red with a warning icon. For comparison the line also shows the product's **cost now** (average landed cost of the stock on hand) and this supplier's **last** purchase price when they exist.
- **Lines without a number:** a line with no sales price, no quantity or price yet, or no exchange rate (it shows "Rate unavailable", never a rate of 1) shows "—" with the reason and is left out of the order total.
- **Order margin:** the total margin % and amount over the lines that have a sales price, and how many lines were left out.
- **Internal only:** the margin is never shown in the supplier portal, a quote request (RFQ) view, the PO PDF or a supplier email, and users without the permission do not see the column.

### Minimum margin (warn or block)

An administrator can set a minimum gross margin in **Settings > Purchasing > Minimum Margin** (see Settings). Until one is set, nothing changes. When one is set:

- **Which minimum applies:** the most specific one: the product's own, then its parent product's (for a variation), then its category's (the nearest category up the tree that has one), then the global minimum.
- **Warn mode:** a line below its minimum shows an amber "Below the N% minimum (warning)" under its margin. Saving and sending are not affected.
- **Block mode:** the line shows a red "blocked without an override note" and the form asks for an **override note**. The server refuses to **save** the order, or to **confirm and send** it, while any line is below its minimum, unless a note of at least 5 characters is entered. The refusal names the SKUs. On a draft that is already saved, press **Confirm and send**; if it is refused a note box appears and **Confirm and send with override** places the order.
- **The override is recorded:** an accepted override is written to the order's activity (action "margin_override") with the note, the lines and their margins, who entered it and when, in the same step as the save or send, so it cannot be saved without the record. Only someone holding **inventory.prices** can override.
- **Unknown is never blocked:** a line whose margin is unavailable (no sales price, no price entered, no exchange rate) shows "Margin unknown: not checked" and is never warned or blocked.
- **What is checked:** the server recomputes each line from the cost it is about to store (the same plain unit price, ex-VAT, after discount, in base currency) against the product's list price ex-VAT. It does not trust the figures on screen. A line left as it was on an order that has been received against is not re-checked; lines you add or reprice are. Imported historical orders are not assessed.
- **Equal passes:** a margin exactly at the minimum is fine; only a lower margin is below it.

### Adjusting the sales price from the margin column

With **inventory.prices**, each line's margin cell has **Edit sales price**. Enter the new **ex-VAT** list price (the "sells" figure) and save:

- It changes that product's default list price through the normal product update, and the activity log records the old and new price and who changed it. The shop (WooCommerce) and the warehouse (Mintsoft) only receive it through the normal product sync, never directly from this screen; if that sync is not ready the price is still saved and the sync retries.
- A product that stores its price VAT-inclusive keeps doing so: the ex-VAT price you enter is converted with the product's sales VAT rate. If no rate is configured the edit is refused.
- A variation is priced on its own; the parent and the other variations are not touched. A variable parent product has no price of its own, so it cannot be edited here: set the price on its variations.
- The margin is recomputed from the new price straight away.

### FX rate

**One rate means the table rate.** A foreign-currency PO is always raised at the exchange rate held in Settings > Accounting > FX Rates (the `fx_rates` table) for its currency: the latest rate on or before the moment the PO is saved. There is no rate field to type, no override band and no warning: the number the PO form shows is the rate the PO is stored at. The form reads the rate when you choose the currency and shows it with its source and date. A currency with no stored rate cannot be used: the form shows "No exchange rate for <currency> yet: rates come from the store (Aelia)", the base-currency total shows a dash, and **Create Purchase Order** stays disabled until an admin has synced the rates or pinned one on the FX Rates page and you pick the currency again. The rate is never shown or used as 1.

- **A different rate for a deliberate reason** (a forward contract, a supplier-specific rate): an admin pins a **manual override** on Settings > Accounting > FX Rates (the pencil icon). The override is a new row in the table and is the latest rate, so every PO saved after it uses it, and the daily fetch skips that currency until the override is cleared. It applies to all POs in that currency, not to one.
- **Existing POs keep the rate they were stored with.** A stored rate is never rewritten when the table changes.
- **CSV import:** the `fxRateToBase` column is optional. Leave it blank; a rate that is not exactly the table rate is refused for that order (`FX_RATE_NOT_TABLE_RATE`; zero, negative or unreadable is `FX_RATE_INVALID`, no rate for the currency is `FX_RATE_MISSING`), so a typo cannot misprice the cost layers.
- **CSV import creates an order whole or not at all:** rows that share an `orderKey` are one order, and if any of its rows is refused the whole order is skipped (see *Delivery dates per line* for the full list); a row with no `orderKey` is an order of its own. A tax rate cell (`taxRateValue`, `orderTaxRateValue`) takes a number such as `20`, or `20%`. With a `%` the number is always a percent (`1%` is 1%); without one, a value of 1 or less is read as a fraction (`0.2` is 20%, `1` is 100%) and a larger value as a percent. Text is refused and so is a negative rate.
- **Freight POs** take the table rate too: the rate shown on the freight form is read-only.

### Editing currency or FX rate on a DRAFT PO

A DRAFT PO keeps its stored rate when it is edited. The rate is read again from the table, at the moment of the edit, only when the **currency changes** (or a refresh is requested). Changing **only** the currency (without touching lines or additional costs) triggers
a **stored base-amount rebase**: the persisted base values on the PO header, every line, and every
freight cost line are recomputed against the new FX rate and written in a single database
transaction. If anything in that transaction fails (e.g. a tax-resolution error), the entire
rebase rolls back so the PO stays internally consistent — line bases never drift away from the
parent header bases. Foreign-currency values are preserved exactly.

When the same edit also includes line or additional-cost changes, the standard recalculation path
runs instead (the rebase helper is skipped). This is the only path where the FX rate change
recalculates everything end-to-end including VAT.

## Purchase Order Statuses

Purchase orders use the canonical purchase workflow documented in `docs/workflows.md`. User-facing statuses include:

| Status | Meaning |
|---|---|
| **Draft** | The PO has been created but not yet sent. Everything can still be edited. |
| **RFQ Sent** | A request for quotation has been sent to the supplier. |
| **Quote Received** | A supplier quote has been received and can be converted to a purchase order. |
| **PO Sent** | The purchase order has been confirmed (an order at or above the approval threshold must first be [approved](#purchase-order-approval)). When emailing POs is switched on (off by default), **Confirm & Send PO** also queues an email with the PO PDF to the supplier's email address (see [PO PDF](#po-pdf)). |
| **Shipped** | The supplier has shipped the goods. |
| **Partially Received** | Some lines have been received but the PO is not yet complete. A received order goes back to this status while the supplier still has to [send a replacement](#asking-the-supplier-for-a-replacement). |
| **Received** | Every line has landed in stock. A line counts as **landed** when its goods have arrived by any route: a manual receipt, a warehouse (WMS) book-in, or a warehouse stock-sync alignment that raised stock without a receipt on the line. An order the warehouse accounted for entirely therefore becomes Received without a manual receipt. |
| **Invoiced** | A supplier invoice has been recorded for the PO. |
| **Partially Returned** | Some received goods have been returned to the supplier. |
| **Returned** | Received goods have been fully returned to the supplier. |
| **Closed** | The PO is finished. If it is marked **Closed short**, part of it was never delivered: the unreceived balance was dropped and the goods that did arrive stay in stock. |
| **Cancelled** | The PO was cancelled before anything was received. |


### Quotes entered by the supplier in the supplier portal

On a request in **RFQ Sent** the supplier enters a price for each item. The price boxes start empty. Every item on the request must be quoted, once, with a unit price above 0. A supplier who is giving an item at no cost ticks **Free of charge** on that line; a zero or empty price without the tick is refused and names the item, so a forgotten price cannot replace your cost with 0.00. A request with no items cannot be quoted. A quote that is refused changes nothing on the order.

A quote never changes your **Notes (visible to supplier)**. What the supplier adds (shipping method, notes, and a note per item) is shown on the order as **Supplier's quote**, and under each item. Where the supplier offered a different quantity the item is marked, for example **Requested 10 → Quoted 8**. On an item ordered in purchase units the number of packs follows the quoted quantity (a part pack is possible, as on the order form). If the quoted quantity cannot be written as a number of packs with four decimal places (100 units in packs of 3), the item is held in stock units without the purchase unit; the price per unit and the totals are the quoted ones either way. If the supplier gave a delivery date it becomes the order's Expected Delivery and your requested date is shown beside the quote; if they gave none, your date stays. Quotes entered before this change wrote the shipping method into Notes; those orders are left as they are.

### What a supplier sees in the portal

- **RFQs:** requests you have sent, including the ones already quoted. Each shows your Notes, requested delivery date and the destination warehouse's address.
- **Purchase Orders:** orders past the quotation stage, each with a detail page giving the items, quantities, agreed prices, totals, delivery address, required date and Notes, as the purchase order PDF does. Internal Notes, line notes, base-currency amounts and landed costs are never shown.
- **After a change of supplier:** if you move an order to another supplier after a quote, the new supplier is not shown the supplier reference or delivery date that came with that quote, and sees the quantities you asked for, or a dash where that figure was not recorded. A quote from the new supplier never takes over the earlier one's reference or delivery date: a blank reference is cleared, and a blank date goes back to the date you had asked for before the earlier quote. The same applies to a quoted order whose sender is not recorded (quotes entered before this change, or marked Quote Received by hand).
- **Closed and cancelled requests:** a request that was closed or cancelled without becoming an order is not listed under Purchase Orders.
- **Branding:** your company name and logo from **Settings > Company**, the supplier's own name, and a contact link to the purchasing e-mail address (the company e-mail address if none is set).
- **Help:** the [Supplier Portal](supplier-portal.md) page only. The rest of this manual is closed to supplier logins.

## Purchase Order Approval

An optional gate on large orders. It is **off by default**: until an administrator sets a threshold, nothing about sending a purchase order changes.

- **Turning it on.** Set **Settings > Company > Documents > Purchase order approval threshold** to an amount in your base currency. Blank or 0 means no approval is ever needed.
- **Which orders.** A **goods** purchase order whose total, **excluding VAT** and in base currency, is **at or above** the threshold. An order exactly at the threshold needs approval. Freight orders are not gated.
- **What it blocks.** Until the order is approved it cannot be moved to **PO Sent** (including **Confirm & Send PO**), and the PO email cannot be sent or re-sent (**Email PO**). The page says "This purchase order needs approval before it can be sent to the supplier." Drafts, RFQs and quotes are not blocked.
- **Awaiting approval.** An order that needs approval and does not have it shows an **Awaiting approval** badge on the list and on the order.
- **Approving.** A user with the **purchase approval** permission (`purchasing.approve`: **Administrators** and **Managers** by default) sees an **Approve** button on the order. Approving is a separate action from sending. **You cannot approve an order you created**; another approver has to. (An order whose creator is not recorded, such as one imported before this feature, is refused with "The creator of this purchase order is not recorded": open it, **Edit** and **Save** once, which records you as its maker, and then another approver can approve it.) The order shows who approved it and when, and the activity log records the approval.
- **Finance, Warehouse and Read-only users** do not hold the permission: they can still create and edit orders, but cannot approve them.
- **What Warehouse and Read-only can infer.** Their order page hides every amount, but the **Awaiting approval** badge and the Approve state still show, so such a user can tell that an order is at or above the approval threshold. This is accepted: it reveals only that the total reached a threshold, not the total.
- **When an approval stops counting.** Editing an approved order so that its total (ex VAT, base currency) **rises**, or changing its **supplier** or **currency**, clears the approval and the order is **Awaiting approval** again. A new quote entered by the supplier in the supplier portal does the same. Lowering the total keeps the approval. Approval is checked again at the moment of sending, so an order that no longer matches what was approved is refused even if something else changed it.
- **Already-sent orders.** Lowering the threshold or raising an order's total after it was sent does not recall the order, but **Email PO** on it is refused until it is approved.

## Delivery dates per line

An order has one **Expected Delivery** date, but a supplier sometimes ships one order in two or three batches. Each line can carry its **own** expected delivery date, so you do not have to split the order.

- On the PO form the **Expected** column holds the line's date. Leave it **blank** and the line follows the order's Expected Delivery (the order's date is shown greyed in the empty box).
- The **effective date** of a line is its own date, otherwise the order's date. The PO page shows the effective date for every line and marks the ones that have their own date.
- Receiving goods, in full or in part, never changes a line's date.
- The **Reorder** report's inbound arrival date uses the effective date, so a product arriving in a later batch is no longer shown as arriving with the earliest line of the order. The **Open purchase orders** report shows the earliest effective date of the lines still to come.
- The **PO PDF** (and so the emailed PO) adds a **Delivery** column when at least one line's date differs from the order's. Lines that follow the order's date show a dash there.
- **Storefront back-in-stock date.** When the WooCommerce setting *Include estimated back-in-stock date* is on, an out-of-stock product's customer-facing date is the earliest of these dates over its sent, shipped or part-received orders, with an open warehouse ASN's expected arrival taking the place of the order date where it has one. A date that is already in the past is never shown to customers, so a supplier who has slipped makes the product show no date until the expected delivery (or the ASN eta) is updated to a future day: keep the Expected dates current. An order with no date shows none. See the WooCommerce help.
- **A line discount from a CSV import** that has an amount but no discount text, or a text that is not a number or percentage, shows as the amount when you edit the order. Saving with the field unchanged keeps both the amount and the stored text.
- **CSV import creates an order whole or not at all.** Rows that share an `orderKey` are one order. If any of its rows has a problem (unknown supplier, SKU or warehouse, a warehouse that is not available for purchase orders, a bad quantity, cost or date, an unknown tax rate, a tax rate or discount cell that holds text instead of a number, a negative tax rate, or order-level fields that differ between its rows), the whole order is skipped; so is an order whose rows run past the 10,000-row import limit. The preview and result list the problem rows. Fix the file and import it again; other orders in the file are not affected. A row with no `orderKey` is an order of its own.
- The purchase order CSV export and import have a **lineExpectedDelivery** column (YYYY-MM-DD, blank = follows the order's date), so a round trip keeps the line dates.
- The export and import also have **purchaseUnit** and **purchaseUnitFactor** for a line ordered in packs: **qty** and **unitCostForeign** stay per stock unit, and the named purchase unit must exist in IMS with that pack size, or the order is refused.
- The export and import also have **orderCostForeign**, **orderCostDescription** and **orderCostKind** (`SHIPPING` or blank): the order's own shipping and discount as one net amount above 0, the same on every row of the order. The import creates it as one additional cost (not VATable, distributed by value). The export fills them only for an order whose additional costs are all non-VATable and distributed by value (several are written as one amount), and only if you may see costs.
- A line's date can be changed on any order that can still be edited, including one that has been part-received.

## Notes on lines

Each purchase order line can carry a short **internal note** (colourway, substitute accepted, chase this one). On the PO form click the notepad icon under the product to open a text field; the note is saved with the order. On the PO page the note shows under the product, and with the Purchasing permission the notepad opens the same field and **Save note** stores it, on any status, including a part-received order.

- **Notes are internal: they are never printed on the PO PDF and never sent in the supplier email**, and they do not appear in the supplier portal. The order's own **Notes** field is the one that goes to the supplier. To tell the supplier something about one line, put it in the order Notes or in the line's **Description**, which does print on the PO.
- A note is up to 2,000 characters. Clearing the text removes it.
- Editing an order from an older screen that does not send notes keeps the stored notes.

### Barcode and Supplier SKU on the order lines

The **Order Lines** table on the PO page has **Barcode** and **Supplier SKU** columns after the product, so you can check goods against the order without opening the catalogue. Barcode is the product's barcode (empty when it has none). Supplier SKU is the supplier's own reference for the product from the supplier's product list (the same one the PO form uses); it is empty when none is recorded for this supplier. Use **Columns** above the table to hide either one; the choice is remembered in your browser only. The PO PDF sent to the supplier is unchanged.

## Editing a Purchase Order

An order can be edited from **Draft** through **Partially Received**: click **Edit** on the PO page. What you can change depends on whether anything has touched the order yet.

**Nothing has touched it yet** (no goods received, no supplier bill, no return and no warehouse ASN, at any status from Draft to Shipped). The whole order is open: supplier, currency, lines, prices, quantities, VAT, freight and other cost lines, the destination warehouse and the notes. This is how you enter the quoted prices at **Quote Received**, or correct a quantity, price or warehouse after the PO has been sent.

**Goods, a bill or a warehouse ASN have touched it.** The order is amended in place:

| What | Rule |
|---|---|
| Notes, supplier reference, expected delivery | Always editable. |
| Destination warehouse | Editable unless a warehouse ASN is open (book it in or retire it first). |
| Supplier, currency, exchange rate, VAT rate, **Prices incl. VAT** | Fixed. Receipts, bills and ASNs were costed and posted in them. To change them, return or close the order and raise a new one. |
| A line that has been received, billed or returned | Keeps its price, discount and VAT, and cannot be removed. Its quantity cannot go below what was received, billed or returned. |
| Quantity on any other line | Editable (an increase is always allowed). To drop the quantity still due on a part-received line, set it to the quantity received. |
| A line with an open warehouse ASN | Its quantity cannot be reduced and it cannot be removed until the ASN is booked in or retired. |
| Adding or removing an untouched line | Allowed. |
| Freight and other cost lines | Fixed once goods are in stock or a bill exists. |
| Quantities, prices or lines on a part-received order that has freight or cost lines | Refused. Freight is spread over all lines, so changing them would change the cost of goods already in stock. Close the unreceived balance and raise a new order for any extra goods. |
| An edit that leaves nothing outstanding | Refused: use **Close** to drop the whole unreceived balance. |

A price correction on goods already received is a supplier bill or credit note matter, not a PO edit. An order that is **Received**, **Closed**, **Cancelled** or **Returned** cannot be edited.


## PDF Documents

### RFQ PDF

Generate a request for quotation PDF to send to the supplier. The RFQ includes product details and barcodes/EANs but **does not include prices**, so the supplier can quote against it.

### PO PDF

*Lines in packs.* A line ordered in a purchase unit keeps its quantity and unit cost per stock unit; the PO page also shows the price of one pack, in the order's currency, under the unit cost.

*Who sees prices.* Only roles with the inventory prices permission (Administrator, Manager, Finance) see unit costs, line totals and the totals block on the PO page and in the PO PDF. Warehouse and Read Only get the PO page and an unpriced PDF (SKU, product, quantity, delivery) so they can still receive goods; see [Roles and what each can do](user-management.md#roles-and-what-each-can-do).

The **PO PDF** button on any purchase order opens the priced purchase order: supplier and our reference, delivery address (the destination warehouse), expected delivery, currency, payment terms, every line with quantity, unit cost, discount and total, then the totals (subtotal after discounts, VAT, additional costs and the order total). It needs the Purchasing permission. Settings > Documents > Purchase Order previews the same layout with sample data.

**Confirm & Send PO** confirms the order and then, **only if emailing POs is switched on**, queues an email to the supplier's address with this PDF attached. The switch is **Settings > Company > Documents > Email purchase orders to suppliers** (administrators only) and it is **off by default**: the feature is built but ships switched off, so a stage copy holding real SMTP credentials cannot mail a real supplier.

- **Switched off (default):** the order is confirmed, nothing is queued and the page says "PO confirmed. Emailing POs to suppliers is switched off (Settings > Documents); download the PO PDF and send it to the supplier directly." The **Email PO** button is hidden. A PO email that was queued before the switch was turned off is not sent either: it ends **Failed** in the email queue with the reason "Not sent: emailing purchase orders to suppliers is switched off".
- **Switched on:** the order is confirmed first. If the email cannot be queued, or the supplier has **no email address** (or an invalid one), the order stays confirmed and the page says nothing was sent. Add the address on the supplier and click **Email PO**, or download the PDF and send it to the supplier directly.
- **Email PO** (on a confirmed order, switch on) queues the email again, for example after correcting the supplier's address. A second click while the first email is still waiting does not add a duplicate.
- "Queued" means the email is on the outbox, not that the supplier has it. It goes out through the same email queue as order confirmations (see [Documents & Email](documents-email.md)), with your SMTP settings. The outcome is logged on the order's activity.
- **A PO email is never sent twice automatically.** If the mail server had already been handed the message when the connection dropped or the 60-second send limit ran out, nobody can tell whether the supplier received it. The email ends **Failed** in the email queue with "Outcome unknown", and the order's activity shows a warning. Nothing is retried: check with the supplier, then click **Email PO** to send it again if needed. A failure before the message was handed over (the mail server could not be reached, or login failed) is retried automatically as before.


## Attachments

Every purchase order page has an **Attachments** card under the order, for the supporting documents that belong to it: supplier quotes, proformas, packing lists, delivery notes, certificates and emails. They live against the order instead of in someone's inbox.

- **Document type.** Every upload on a purchase order is given a type, which you must choose before the **Upload** button works (nothing is preselected): **Supplier quote**, **Pro-forma invoice**, **Packing list**, **Delivery note**, **Certificate of conformity** or **Other**. Packing lists, delivery notes and certificates are *receiving paperwork* and carry no prices. Supplier quotes, pro-forma invoices and **Other** are treated as *priced* (**Other** is hidden on purpose: if IMS does not know what a document is, it assumes it shows prices). Attachments uploaded before document types existed were all filed as **Other**; IMS does not guess, so they are visible only to roles with the purchase-price permission until someone re-uploads them under the right type.
- **Who sees what.** Receiving paperwork is shown to everyone who can open purchase orders, including Warehouse and Read-only users. Priced documents (supplier quote, pro-forma, Other) are shown only to roles that hold the purchase-price permission (`inventory.prices`: Administrator, Manager, Finance). Warehouse and Read-only users see only the receiving paperwork in the card, and the server refuses their download and delete requests for a priced document (it answers as if the file did not exist), and refuses an upload of a priced type. Sales order attachments are unchanged and have no type.
- **Upload** -- Anyone who can create or receive purchase orders sees an **Upload** button: administrators, managers and finance users for any type, Warehouse users (who receive goods) for packing lists, delivery notes and certificates only. Read-only users cannot upload. Accepted: PDF, images (PNG, JPEG, GIF, WebP), CSV, Excel (.xlsx), Word (.docx) and email (.eml, .msg), up to **20 MB** each. IMS checks what is *inside* the file, not just its name: a file whose content does not match its type, an executable, a web page or an SVG is refused with the reason.
- **Download** -- Anyone who can see the card sees the list with each file's size, date and uploader, and a **Download** button. A file always downloads; it is never opened in the browser.
- **Delete** -- The **Delete** button asks you to confirm. A deleted attachment disappears from the list and can no longer be downloaded. The file is kept on the server and the row is only marked deleted, so an administrator can still recover it; it is not shown again in IMS.
- Attachments belong to one order. They are **not** copied to a supplier's bill in Xero: the accounting connector never sends them (see [Xero Accounting Sync](xero-sync.md)). Supplier logins do not see them.
- Uploading, deleting and refused uploads are recorded in the order's activity log (who and when, the document type, file type and size; never the file name and never a price). The activity log is visible to roles that cannot see priced documents, so a Warehouse or Read-only user can see *that* a quote or pro-forma was attached to an order, and its type and size, but not its name or content.
- **Backups:** the files are stored in the server's upload folder (`UPLOAD_STORAGE_DIR`, under `order-attachments`), **not** in the database. A database backup does not contain them. Make sure that folder is in your file backup, restored together with the database. See [Backup & Restore](settings.md#backup--restore).

## The purchase order page

- **Next step.** The order's actions are at the top. One of them is filled and at the right-hand end: the usual next step for the order's status and your permissions. That is **Approve** while an order awaits your approval; **Confirm & Send PO** for a Draft or a received quote; **Quote Received** after an RFQ was sent; **Receive Goods** while goods are due; **Create Bill** once there is something to bill and nothing to receive; and **Close PO** when nothing is left to receive or bill. Every other action is still there, drawn as an outlined button. Some orders have no next step for you (for example one awaiting somebody else's approval), and then none is filled.
- **Timeline.** Beside the order details (below them on a narrower screen): when the order was created and by whom, when an RFQ was sent, approval, when the PO was sent, each receipt, return, supplier bill, bill marked paid and posted credit note. It lists only dates IMS has stored, so shipping, closing and cancelling do not appear; see the Activity log for those.
- **Outstanding.** The **Outstanding** column of the order lines shows how many units of each line are still due, with a bar for how much has arrived. It is highlighted while the order can be received.
- **On a phone** the order lines are shown as one card per line with every figure labelled, and the next-step button stays at the bottom of the screen.

## Receiving a Purchase Order

When goods arrive, open the PO and click **Receive Goods**. The **Receive Now** boxes start empty: type what you counted for each line, and leave a line empty if none of it came. If everything outstanding arrived, press **Receive all remaining** to fill every box, check it, then **Confirm Receipt**. You cannot receive more than the line's ordered quantity less what has already landed (including anything the warehouse has booked in or aligned). The **Received** and **Remaining** columns of the dialog use the same figures, so units the warehouse stock sync booked in show as received and are not offered again.

The warehouse list in **Receive Goods** leaves out warehouses marked **Restricted** ("Available in Purchase Orders" off), and the server refuses them. The one exception is the order's own destination: an order that was placed before its warehouse was restricted can still be received into it, with a warning. Receipts booked in by the warehouse system (ASN book-in) are not affected by this setting.

**Lines with an open warehouse ASN are booked in through the ASN, not by hand.** If a line's Mintsoft (warehouse) ASN is still open, partly booked in, or being created, **Receive Goods** refuses that line and names the SKU and the ASN. Use **Recheck booked-in** on the order once the warehouse has booked the goods, so the stock is added once. Other lines of the same order, and lines whose ASN is fully booked in or closed, can still be received here.

**An unconfirmed ASN blocks Receive Goods and the warehouse connection is gone.** If an ASN create was sent (or may have been sent) but never confirmed, and the destination warehouse no longer has an active Mintsoft binding (or Mintsoft is switched off), **Create ASN** cannot sort it out. In the order's warehouse ASN table, press **Retire reservation** and give a reason. This needs the **Receive purchasing goods** permission, plus Sync to see the table.

- IMS first looks in Mintsoft, if it still can. If Mintsoft holds an ASN for the order, or may hold one, the reservation is kept and the message says why. Restore the binding and use **Create ASN** to record that ASN, or have it removed in Mintsoft and retire again. If Mintsoft holds none, the reservation is retired.
- If IMS cannot look (no connection, Mintsoft switched off, or the lookup fails), an administrator gets a second button to confirm that they have checked and the warehouse holds no ASN. Only confirm after checking: if the warehouse does book those goods in, receiving them by hand counts the stock twice.

**After a change of warehouse system.** If Mintsoft has been replaced by another warehouse system, an ASN still open with Mintsoft stays in the order's ASN table, marked **Mintsoft**, because it still blocks **Receive Goods**. An unconfirmed one can be retired as above; with Mintsoft switched off IMS does not ask it, so an administrator confirms. Recheck booked-in and Close short are not offered on these rows, so settle confirmed (not just unconfirmed) Mintsoft ASNs before switching.

Every retirement is recorded in the activity log with your name, your reason and whether Mintsoft was checked. After it, receive the goods with **Receive Goods**. A create sent in the last five minutes is treated as still running, so wait and reload.

**The supplier will not send the rest of a part-delivered ASN.** In the order's warehouse ASN table, press **Close short** on the partly booked-in ASN and give a reason. Nothing is booked or written off; the units the warehouse already booked in stay received, and the undelivered quantity becomes outstanding again, so you can receive it by hand or create a new ASN. It is refused while the ASN has a booked-in update that has not been applied yet, and when the warehouse shows more booked in than IMS has recorded or cannot be read just now (use **Recheck booked-in** first, then close again). If the warehouse says the ASN (or one of its items) no longer exists, the refusal says so and an administrator gets a **Close short anyway (admin)** button; it asks for a reason and is recorded in the activity log as an override. If the warehouse still books in goods after the close, the booking is not applied by itself: it appears in **Sync > Exceptions** as a review item, and approving it receives the units. Otherwise, put later goods on a new ASN.

**Over-delivery.** If the warehouse books in more than the ASN expected, the update waits for an administrator to approve it. The review shows the quantity that will be booked. On approval all of it is received into stock at the order's unit cost and counted against the order line.

When stock is received:

- A **FIFO cost layer** is created for each line, recording the quantity and unit cost.
- **Stock levels** at the destination warehouse are updated immediately.
- The PO status moves to **Partially Received** or **Received** accordingly.

The unit cost is validated as finite and non-negative before stock movements are written. A landed-cost recalculation that produces a NaN or infinite cost is rejected at the receipt boundary, before any stock or cost layer is created.

**Foreign-currency orders while per-event FX rates are switched on** (`purchase_event_fx_rates_enabled`, off by default; see Xero Accounting Sync). **It cannot be switched on yet**: the switch reads off, and turning it on is refused, until a later release completes its last step (the owner's ruling on bills IMS did not post, and a probe against the Xero demo company). With the switch off, a foreign order's goods are received at the order's own rate, as always. Once it is on:

- **Receipts.** The goods are received at the rate of the order's supplier prepayment in Xero (Spend Money > Prepayment, Reference = the PO number), and, when Xero holds none, at the exchange-rate table rate at the moment of the receipt. All three receipt routes work this way: Receive Goods, the warehouse book-in and the Mintsoft alignment.
- **The panel.** The order page shows a **Xero prepayment exchange rate** panel: the locked rate, the Xero prepayment and its date, and **Read from Xero** to read it now (the bill permission: Admin, Manager or Finance).
- **When Xero is asked.** It is read when a receipt needs it: an unused stored rate is read again once before its first receipt (unless it was read in the last five minutes), a receipt by hand and a bill always ask, the warehouse relies on a "no prepayment" answer only while it is at most 15 minutes old, and **Read from Xero** always asks.
- **No prepayment.** If Xero sync is on and Xero holds no prepayment with the PO number as its Reference, the receipt goes through at the table rate, and you are warned (it is also logged).
- **A prepayment that does not match the order.** If the prepayment's total differs by more than one minor unit of the currency from what the order says is owed to the supplier (its total with additional costs, less any reverse-charge VAT), a WARNING is written to the activity log. The rate is locked from it all the same; ignore the warning for a deposit or part payment.
- **A prepayment recorded after earlier receipts applies to later receipts only.** The earlier receipts keep the table rate, and the panel lists every receipt with the rate it was valued at and how many used the table rate.
- **Refusals.** A receipt is refused, and nothing is booked:
  - when the prepayment is ambiguous (several with the same reference, another currency, another contact, or the supplier not linked to its Xero contact);
  - when Xero cannot be read;
  - when there is no prepayment and no table rate.
- **The rate stays fixed.** Once a receipt has used the rate, it stays fixed for the order. Later landed-cost changes add the new freight share to each stock layer without changing the rate its goods were received at.
- **Bills.** Bills of a foreign order are valued at the prepayment rate (or at the table rate on the bill date) and keep each line's stock part at the order's cost. Any price difference goes on a separate Purchase Price Variance line. IMS then posts the exchange difference against the receipts as a journal between Realised FX and Stock in Transit (see Xero Accounting Sync).
  - It does this only for bills IMS itself posted to Xero (a journal the hold records instead of sending is never posted later).
  - A bill posted outside IMS (for example by Qoblex) gets no such journal unless an administrator confirms it, against its Xero bill, with `npm run purchase-fx:non-ims-bills`.
  - While another system is still the bill writer (the producer-side hold shadows supplier bills), new bills stay at the order's rate.
- **Returns and credit notes.**
  - **Returns** take back the cost the returned stock was received at.
  - **Supplier credit notes** reverse their bill at the bill's own rate, and a return credit against a bill with a price-variance line is split the same way.
  - A credit with no bill is valued at the table rate on the day it is posted, but only on an order the switch has already valued something on. On other orders the old rule applies.


### Receiving with a scanner

A paired scanner (**Settings > Scanners**) can list the goods orders that are waiting and receive them. It always books into the order's own destination warehouse, under the same rules and refusals as receiving here, and never shows costs. While the scanner asks for a PIN (**Ask for a PIN**, on by default), sign in with your scanner PIN before you book: the receipt is then recorded in your name. Looking at the waiting orders needs no PIN. Orders going to a warehouse run by the 3PL are left off its waiting list, and the scanner refuses to receive them. If the scanner loses the connection after sending a receipt, it sends the same receipt again and is told it was booked; nothing is booked twice.

### Short orders on a scanner

A scanner also lists what is still outstanding on part-received orders into a warehouse you run yourself, oldest receipt first, with or without a bill. An order from which nothing has arrived is only in the waiting list, and orders into a 3PL-run warehouse are not listed. For a short line the operator can note that **the rest is coming later**, with a short remark. It needs a role that may receive purchase orders and no PIN. A manager can also close the missing units there, as **supplier refund** or **written off** (below).

The note closes nothing, moves no stock and posts nothing. The order page shows it under the product on that line, with the quantity that was short when it was written, the date and who wrote it. A newer note replaces the one shown. It disappears once that quantity has arrived (also if you then raise the line), or once nothing is outstanding.

**Closing missing units from the scanner** does the same as [Close missing units of one line](#close-missing-units-of-one-line) on the order page, with these differences:

- It needs a PIN sign-in by someone who may both receive and create purchase orders (Admin or Manager). Warehouse staff can only say "coming later". On a scanner with **Ask for a PIN** switched off nobody can close. **Written off** is offered only while a write-off reason is set under **Settings > Inventory**.
- The scanner does not ask about credit notes. If the order has a supplier credit note that was entered by hand, is linked to no closed units, and is on a bill that carries the closed line (or on no bill), a supplier refund is saved without a draft (the line then says **Waiting for a credit note**: use **Link or draft credit note**), and writing off billed units is refused: close those on the order page.
- It shows no preview and no amounts, and its warnings (for example that no journal was written) are not shown on the scanner: they are in the activity log as a warning on the order.
- There is no undo on the scanner. Undo on the order page.

### Sales orders pegged to this purchase order

When a sales order line has been **pegged** to a line of this purchase order (from the sales order page, see **Pegging an order to a purchase order** in the Sales Orders guide), a **Pegged sales orders** panel on the purchase order lists each pegged order, its customer, the pegged quantity, and how much of it has been received and allocated so far. When stock is received on the line, by hand, by a warehouse ASN alignment or by a warehouse book-in, it is allocated to the pegged orders first (oldest peg first); any remainder is allocated to the oldest waiting order as usual. Receiving needs no extra step. Cancelling or closing the purchase order, or receiving the line without covering a peg, ends the peg and records why in the activity log; removing a line from an amended order records the same. Saving a purchase order that has not been received or billed keeps the pegs on the lines you keep (same product, quantity still covering the peg); a peg on a line you remove or cut below the pegged quantity ends and is recorded. Pegs are IMS-internal and send nothing anywhere.

### Units booked in by the stock sync

The **Received** column, and the Received figure in the return and bill dialogs, include units the warehouse stock sync booked into stock. Those units cannot yet be returned from the order or, for a supplier paid on receipt, billed: **Returnable** and **Remaining** count only units received on the order (a receipt or a warehouse book-in), and both dialogs say so when it applies.

### When a linked freight order shows Received

A freight order becomes **Received** on its own once none of the orders it is linked to is still waiting for goods: they are received, closed or cancelled, and at least one brought goods in. It does not matter how the last units were accounted for (a receipt, a warehouse book-in, a stock sync, choosing **Supplier will credit instead**, or closing an order). If you raise the freight order after the goods have arrived, it shows Received when you send it. This changes only the status and date, not any cost.

**Undoing a wrong freight order that shows Received.** While it has no supplier bill and no posted credit note, **Cancel PO** is still there: it takes the freight back out of the cost of the goods, as cancelling a sent freight order does. It is refused (and nothing changes) once a goods order it is linked to is **Closed**, because that order's costs can no longer be changed; the same is true of editing the freight costs. With a bill, credit the bill first.

## Closing and Cancelling a Purchase Order

**Close PO** and **Cancel PO** are available at every stage from RFQ Sent to Partially Received (a Draft can only be cancelled; a fully **Received** or **Invoiced** order can only be closed; an order in **Partially Returned** can be closed or cancelled). On a part-received order the buttons read **Close short** and **Cancel balance**. A confirmation dialog states exactly what will happen, with the quantities. Units the warehouse stock sync has booked in count as received in these quantities and in the **Closed short** badge (if the order has not recorded them yet, closing short asks you to reconcile the warehouse receipt first). Which one you use depends on what you want the order to say, not on what happens to stock:

| Situation | Close | Cancel PO |
|---|---|---|
| **Nothing received** (RFQ Sent, Quote Received, PO Sent, Shipped) | Order ends **Closed**. Use it when the supplier will not deliver and you want it off the "incoming" figures. | Order ends **Cancelled**. Use it when the order was a mistake or was withdrawn. Refused if a supplier bill exists: credit the bill first. |
| **Part-received** | **Close short**: the unreceived balance is dropped. | **Cancel balance**: exactly the same as Close short. |

On an order where **every ordered unit has been received** nothing is dropped, so it is not closed short: the order just ends **Closed** and the message says it was closed with all the units received. If such an order is **Partially Returned** and you press **Cancel PO**, it is closed in the same way.

### Close short (a part-received order)

Closing or cancelling a part-received order **drops the quantity still due and keeps what you received**:

- The goods already received stay in stock, with their quantities and FIFO cost layers unchanged.
- No stock is reversed. An unreceived balance has no ledger entry to undo; the only entries are the freight re-spread described below.
- The order ends **Closed** (both buttons), shown as **Closed short: received 60 of 100**. The ordered quantities are kept as the record of what was ordered.
- The dropped quantity stops counting as incoming and in open-PO and replenishment figures.
- Received goods that have not been billed yet can still be billed afterwards.
- **Freight and other cost lines are re-spread over what arrived.** Freight on the order (its own cost lines and linked freight orders) was spread over the whole ordered quantity when the goods were received. When the balance is dropped, the full freight is spread over the units that did arrive: a BY_VALUE cost line follows the value of what landed, BY_QUANTITY the units that landed, and a line that landed nothing carries none. The remaining cost layers are revalued (5.50 a unit becomes 5.83 in a 100-unit order with 50.00 of freight and 60 received), the share for units already sold is posted to cost of sales, and units still in transit between warehouses carry their share. The journals are DR Inventory / CR Transit for stock on hand and DR Cost of sales / CR Transit for stock already sold, so Goods in Transit for the order clears once the goods and the freight are billed. If the freight is not billed yet, the credit stays in Transit until its bill arrives. A freight credit larger than the goods cost is held at 0.00 per unit and you are warned. Other orders linked to the same freight order keep their own share and are not touched. An order with no freight posts nothing.

**To take received goods back out of stock, use Return Items first** (a supplier return), then close the order. Returning goods does not close or cancel the order and does not stop you receiving the rest: while quantity is still due, the order stays open after a return. A closed order cannot have goods returned against it.

If the supplier was billed for more than was received (a prepaid supplier), closing still works, but a warning names the lines and the amount billed ahead of receipt. Goods-in-transit keeps a debit for those goods until the supplier issues a credit note. To settle them, [close the missing units per line](#close-missing-units-of-one-line) before closing the order; the close dialog says so when such units exist. Once the order is closed that is no longer possible.

## Close missing units of one line

When some units of a line will never arrive but the order should stay open for the rest, close just those units. If they may still come, leave the order open. The line's **...** menu offers **Close missing units** while the order is **Partially Received** and ordered units of that line have not arrived. It needs the **Create purchase orders** permission. A manager can also do it [from a scanner](#short-orders-on-a-scanner).

1. Choose how many units to close. All missing units are filled in.
2. Choose what happens to them:
   - **Supplier refund**: the supplier will credit these units. For units already billed, a draft supplier credit note is created for each bill, for you to check and post under **Supplier credit notes**. On a bill with more than one VAT rate the draft takes the VAT of the units' own bill line (goods at 20% and freight without VAT: 2 units at 10.00 are 24.00); if the bill does not record its lines' VAT, the bill's average is used. Where only some lines record it and the bill has more than one VAT treatment, such a draft is not posted to the accounting system: enter the credit there by line, after checking it is not already there.
   - **Written off**: no refund is coming. For units already billed, their goods value (without VAT) goes to the account of the write-off reason set under **Settings > Inventory**. Until that reason is chosen this choice is unavailable.
3. Add a note if you like. The dialog shows what will happen before you confirm, including when no journal will be written because accounting posting is off or writes to the accounting system are on hold, and when closing makes the order **Received**. If something changes before you confirm (a bill, a credit note, the write-off reason, the posting settings), nothing is saved and you are asked to look again.

Units that were not billed yet need no credit note and no write-off: they just stop being expected, and the supplier should bill that much less. The line shows them as **not billed**. Units not yet billed are closed before billed ones, and billed units are taken from the latest bill first. Freight and other costs stay on the units that arrived, so on an order with such costs closing may post an adjustment to accounting. Closing the last units still expected makes the order **Received**, not Closed.

Under the product the line shows the closed units, for example **2 closed: supplier refund, waiting for credit note** or **2 closed: written off**. If the bill's credit notes already cover the units, or all but part of them, no credit note is drafted and the line says which. While a unit has no credit note the line says **Waiting for a credit note** and offers **Link or draft credit note**. Messages about anything you need to check stay at the top of the page until you press **Dismiss**.

**Undo** reverses the latest closing of a line: the order waits for the units again, draft credit notes IMS made for them are deleted and a write-off is reversed. A credit note a person entered is never deleted: it is unlinked from every unit it covers and kept, and you decide what it was for. It is not offered once a credit note for those units is posted (order goods that turn up on a new purchase order), or on a **Closed** or **Cancelled** order, and messages do not advise it where it would be refused. A draft credit note IMS made for closed units cannot be discarded on its own; undo the closing instead. A note you entered yourself can be discarded, and the units it covered wait for a credit note again. While billed units of a line are closed, the bills that carry them cannot be edited or deleted and the ordered quantity cannot be raised.

#### When the supplier's credit note arrives

- **Enter it and tick the units.** **Record credit note** lists the closed units of the chosen bill that wait for a refund, ticked. With units ticked, the amount must equal their value including VAT, to within 0.05 in the order's currency. IMS's own draft for them is replaced by your note. If the supplier credited a different amount, undo the closing, close part of the units as supplier refund and part as written off, or record the note for something else.
- **Link one that is already entered.** **Link or draft credit note** (on the closed line) offers the credit notes against that bill that are not linked and did not come from a return, under the same 0.05 rule. Without one, it drafts the note. Where IMS has already made a draft for the units, the line offers **Link credit note** once such a note exists: the note you choose takes the draft's place and the draft is deleted. The close dialog offers the same choice (**Is one of these credit notes for the missing units?**) when such a note is already there. Linking a note that is already posted changes nothing in Stock in Transit: the whole note was taken out of it when it was posted. Only IMS's goods-received-not-invoiced record is updated, dated the day you link it. A note posted before it was linked was worked out without the units, so what it took out of Stock in Transit may not be their value: on a bill that mixes reverse-charge and VAT-charging lines it was spread over every line of the bill, and with per-event exchange rates on a bill price that differs from the order price was not split off to price variance. IMS compares the note's posting with what linking it first would have posted and warns you when either the VAT or the price difference is out, even where the two cancel on Stock in Transit: the net and VAT the note's lines should have, in the note's currency (correct the note in the accounting system; remove its allocation to the bill first if the accounting system asks for it), and any price difference to move to price variance by journal, in your base currency. Where IMS has no record of sending the note (credit note posting was off), it says what the note there should show, unless the order of linking cannot matter (one VAT treatment on the whole bill and no price difference), when it says nothing. Where the bill does not record the VAT of the units' line, it says it cannot work the figures out. Linking before posting avoids all of this.
- **For something else.** If units wait and you tick none, or the order has closed units that wait on another bill or were written off, IMS says which and you must tick **This credit note is for something else**. On a **Closed** or **Cancelled** order a closing cannot be undone, so for written-off units IMS tells you instead which amount to move by hand after posting the note.

One credit note can cover several units, also from several lines of the same bill, and a unit has at most one credit note. Units billed at different VAT rates or tax codes need one credit note per rate (reverse-charge units may share a note: it is posted line by line). A supplier note that covers these units **and something else** cannot be linked: record it for something else. A difference of up to 0.05 between a linked note and the units' value stays in Stock in Transit. Undoing a closing whose entered note also covers other closed units unlinks it from those as well.

Closing and undoing need the **Create purchase orders** permission. Recording, linking or drafting a supplier credit note, also from the close dialog, needs the invoicing permission. A role that does not see purchase prices is not shown the amounts. If units you wrote off are refunded after all, undo the closing and close them as a supplier refund.

### While a replacement is awaited

While units returned for [replacement](#asking-the-supplier-for-a-replacement) have not arrived, the order cannot be closed or cancelled. The message names the SKUs and quantities. Receive the replacements first, or choose [Supplier will credit instead](#supplier-will-credit-instead) on the return.

### Warehouse ASNs

An order whose lines have an **open warehouse ASN** (being created, open, partly booked in, or booked in but not yet reconciled) cannot be closed or cancelled. The message names the SKUs and ASN numbers. Book the goods in through the ASN (**Recheck booked-in**) or retire the ASN first, then close the order. This keeps the warehouse from receiving goods against an order that no longer expects them. Warehouse (Mintsoft) ASN handling is described in [Warehouse (Mintsoft)](warehouse.md). The ASN state and its controls on the purchase order page are for users with the **Sync** permission only: a Warehouse user (who can receive goods but does not hold Sync) books goods in through the normal receive flow and sees no ASN controls on the order.

**A create that did not finish.** While an ASN is being created, **Create ASN** is unavailable and says it is already in progress. If the attempt never finishes (for example IMS restarted part-way), reload the page after five minutes and press **Create ASN** again. IMS first looks in Mintsoft: if the ASN is there it is recorded (**Recovered Mintsoft ASN**) and no second one is made; if it is not there, one is created; if Mintsoft cannot be read, or holds an ASN that does not match the order as it now stands, nothing is created and the message says why.

**An ASN the warehouse made by hand blocks creating one.** If warehouse staff create an ASN in the warehouse system and quote this order's number, **Create ASN** refuses and names that ASN, because IMS cannot prove it is not the one it sent. If you have checked it in the warehouse system and it was made by the warehouse, press **Mark ASN (its number) as warehouse-made (not ours)** under the refusal, give a reason and confirm. The button is offered only for an ASN with no IMS line references at all (a pure warehouse-made ASN) that IMS does not track. An ASN that mixes IMS lines with others stays refused and is never offered the button.

**Warning: marking makes IMS create its own ASN for the same goods.** Get the warehouse to cancel or close the warehouse-made ASN, and book goods in against IMS's ASN only. Goods booked in against the warehouse-made ASN never reach IMS, and booking in against both receives the stock twice.

The mark covers that one ASN on this order only, is recorded in the activity log with your name and reason, and the order's ASN panel lists it with an **Undo** button that removes the mark (also logged). IMS refuses to mark an ASN it created or tracks, and refuses while an ASN create it sent for the order has an unknown result (it may have landed as that ASN): check the warehouse, cancel or close the ASN there so a retry can prove it is gone, then mark. It needs the **Receive purchasing goods** permission (the same one that creates the ASN). Stock transfers have the same button and Undo, needing the stock-transfer permission; on a transfer they appear in the transfer's ASN dialog (there is no separate marks list on the transfer row).

If the close or cancel is refused because stock the warehouse sync brought in is "not yet booked into this order" and the ASN has already been retired, **Recheck booked-in** has nothing to re-drive. Press **Reconcile warehouse receipt** in the close dialog: it folds that stock into the order's received quantity so it can be returned and the order closed. It adds no stock, cost or accounting entry (the warehouse sync already did), and is refused while the order still has an open ASN.

### Idempotent cancellation

Cancelling a PO that is already CANCELLED is a no-op: the system returns success without writing duplicate activity log entries. It is safe to retry a cancellation after a transient error.

### Concurrent receipts

Receiving, closing, cancelling, editing and returning all take the same lock on the order. If a receipt and a close happen at the same moment, one waits for the other: a receipt that lands first is kept (the order then closes short); a close that lands first makes the receipt fail with "cannot be received in its current status", and nothing is written.


## Refused Cancellations

The system refuses to cancel a PO that has had nothing received but already has a supplier bill recorded against it. Credit or reverse the bill first. A part-received order is not subject to this rule, because closing it short reverses nothing.


## Purchase Returns

If goods need to be sent back to the supplier, create a purchase return against the original PO. The return reduces stock at the relevant warehouse and records the adjustment.

A supplier return takes stock out at the cost of the **purchase order being returned**, not the warehouse's oldest stock: only the stock attributable to the returned order line can go back (including stock moved to another warehouse by a transfer), so the amount reversed out of inventory matches the supplier credit note. If you try to return more than is still attributable to that line (for example some of it has been sold), the return is refused and tells you how much can be returned.

A return does not strand the rest of the order. While quantity is still due on any line, the order stays **Partially Received** after a return: you can still receive the balance, edit, close or cancel it, and the balance stays in the incoming figures. The order moves to **Partially Returned** or **Returned** only when nothing is left to receive.


A return dialog that is submitted twice books once. If the same submission arrives again with different lines, quantities, reason, notes or choice of credit or replacement, it is refused: reload the page and look at the order's returns before booking more. **Return Items** is offered only in the statuses a return can be booked in, so not on a **Shipped** order, where nothing has been received.

### Asking the supplier for a replacement

**Return Items** asks **What do you want from the supplier?** The answer is **Credit** (the default) or **Replacement**. Credit works as described above and under [Supplier credit notes](#supplier-credit-notes).

With **Replacement**:

- The stock leaves at once, as for a credit. No supplier credit note is drafted and no over-billing warning is raised, because the supplier owes goods, not money. Do not raise a new bill for the replacement, and no credit note is needed: the original bill, if there is one, stands.
- The order line reopens. The order shows as **Partially Received** (an order still PO Sent or Shipped keeps that status) and the line shows how many are **awaiting replacement**. They count as incoming again. A replacement quantity can have at most 4 decimal places.
- Receive the replacement on the **same purchase order** with **Receive Goods**, or with a scanner. It can arrive in parts. When a delivery holds both ordered goods not yet received and replacements, the ordered goods are counted first, then the replacements, oldest return first.
- The units come back into stock at **exactly the value they left at**, including their share of freight and the exchange rate of that time, even if freight or the rate has changed since. Later freight or other landed costs added to the order do not change the value of replaced units; the order's other units are revalued as usual.
- A replacement that the supplier sends straight to the 3PL is received on the purchase order page. It is not announced to the warehouse system: **Create ASN** asks only for ordered goods not yet received.
- Close and Cancel are refused while replacements are awaited. If the supplier will not send them, use [Supplier will credit instead](#supplier-will-credit-instead).
- Replacements do not count in the supplier performance and lead time figures, or in the observed lead time used for reorder points: only ordered units do. A replacement arriving later does not move the order's received date.
- A return cannot be undone. A replacement return can be changed to a credit (below); a credit return cannot be changed to a replacement.

### Supplier will credit instead

When the supplier will not send a replacement, open the order's **Returns** list and press **Supplier will credit instead** on the return. It needs the same permission as booking a return. It covers every unit of that return that has not arrived yet: units already received stay as they are. From then on the order behaves as if those units had been returned for credit:

- The order line stops expecting them. The order moves to **Partially Returned** or **Returned** when nothing else is due, and can then be closed or cancelled as after any credit return (a Returned order needs neither).
- If the units were already billed, a **DRAFT** [supplier credit note](#supplier-credit-notes) is created with the return's reference. Check it and post it when the supplier's credit arrives. It cannot be discarded, but it can be [recalculated](#supplier-credit-notes).
- If they were not billed, no credit note is created and nothing is owed: the supplier can now bill only the units you keep.
- If the units are billed over more than one bill, or other credit notes already use the bill, no draft (or a smaller one) is created. A notice under that return in the order's **Returns** list says so as soon as you have pressed the button, and asks you to have Finance raise the credit by hand. It is gone once you leave the page, so pass it on then. **Return Items** with a credit shows the same kind of notice at the top of the order.
- The dialog names a number of units. If that number changed while it was open (some arrived, say), nothing is changed and it says how many are awaited now.
- On **Supplier Returns** and on the returns note, a return that was partly replaced before you pressed the button asks for credit for the rest only, and says how many were already replaced.
- Nothing is posted to accounting until the credit note is posted. The choice cannot be undone.

**Warnings that are written late.** A return's warnings for Finance are normally written to the order's activity as soon as it is booked. If the server stops in between, they are written when the request is repeated, or otherwise by the accounting sync run some minutes later (every 5 minutes, also with no accounting system connected). A late warning tells you if the draft credit note it is about has been posted or deleted since, and gives no "could not be auto-created" figure if the order's return credit has been worked out again in the meantime: check the supplier credit notes then.

**If the supplier sends neither a replacement nor a credit**, use this button all the same and leave the draft credit note open: it is the reminder of the money owed. If the supplier finally refuses, the owner or a manager writes the amount off as a separate step. IMS has no button for that. If no draft could be created, ask Finance to record the credit by hand. (For units that were never billed there is no money owed and no draft.)

### Sending the parcel: Supplier Returns

Booking a return takes the stock out of IMS at once; the parcel usually leaves later. **Purchases > Supplier Returns** lists what still has to be posted, grouped by supplier: every return booked (on the order page or with a scanner) starts as **waiting to be shipped**. Each shows its reference, a link to the order, date, whether a credit or a replacement was asked for (not on older returns), reason, note and the lines with name, SKU, quantity and warehouse. No costs are shown. It needs the same permission as booking a return (receiving purchase orders).

- **Returns note.** Select returns of one supplier and press **Returns note** for a PDF to put in the parcel: your company and address, the supplier and address, the purchase order references, your SKU and the supplier's SKU where one is held, description, quantity, whether a credit or a replacement is asked for, reason, note and, if recorded, tracking. It has no prices or costs. The note field of the return is printed, so do not write anything in it that the supplier should not read. Up to 50 returns go on one note.
- **Mark as shipped.** Select returns of one supplier, press **Mark as shipped** and, if you have them, give the carrier and tracking number. This only records that the parcel was sent: it moves no stock and posts nothing. If any selected return has meanwhile been marked by someone else, nothing is changed; reload and try again.
- **Edit tracking** corrects the carrier or tracking number of a shipped return. **Not shipped yet** puts it back in the waiting list and clears its shipped date, carrier and tracking. Each change is recorded in the Activity log.

Returns shipped in the last 90 days are listed under **Recently shipped** (at most 200); older ones are shown on their purchase order, which also shows the state and tracking of each return. Returns booked before this list existed have no state and are never listed as waiting.

### Returning to the supplier with a scanner

A paired scanner can send goods back from the **goods-in** or **quarantine** warehouse: the operator picks the order the product came from, a reason (Settings > Inventory > Supplier Return Reasons) and whether a credit or a [replacement](#asking-the-supplier-for-a-replacement) is asked for. It books the same return as this page; for a credit that includes the draft supplier credit note where IMS can work one out, otherwise Finance enters the credit. It needs a role that may receive purchase orders, and the operator's PIN while the scanner asks for one.

The scanner is stricter than this page: it returns no more than is received on the order line, free in that warehouse (not reserved for a customer order and not on a quarantine hold) and still attributable to the line. The stock leaves IMS when the return is booked, not when the parcel is posted. **A scanner return cannot be undone.** It then waits under [Supplier Returns](#sending-the-parcel-supplier-returns), where the returns note for the parcel is printed and the return is marked as shipped on the IMS, not on the scanner.

## Purchase Invoicing

Record supplier invoices (bills) against purchase orders to track what has been billed. This helps reconcile POs with accounts payable.

### Three-way match (bill ≤ net received)

By default a PO line can only be billed up to its **net received quantity** (received − returned to
supplier). This is the classic three-way match control: the bill must reconcile with the PO *and*
the goods receipt, so a supplier can never be paid for goods that haven't arrived — or for
defective goods already sent back.

Units returned for [replacement](#asking-the-supplier-for-a-replacement) still count towards the billable quantity while the replacement is awaited, because the supplier owes the goods, not the money: it can bill them. Receiving the replacement does not add to what can be billed. Units returned for credit do not count.

#### Billing a later delivery after a supplier credit

Example: 10 ordered, 4 received and billed, 1 of them returned for credit, then the other 6 arrive. Once the return's supplier credit note is **posted**, the unit it took back no longer counts as billed, so the 6 can be billed (4 billed, 1 credited, 9 kept).

- Only a **posted** credit note drafted by a return counts. While it is a draft, post it first (unless a posted hand-entered credit note already covers the same units: then the return's draft stays unposted and frees nothing).
- A credit note recorded by hand is money only: it frees no units, whatever its amount.
- A supplier paid in advance (**Prepaid / deposit supplier**) is billed up to the ordered quantity whatever was credited: a credit frees no further units there.
- A return credit note also frees none when IMS could not tell which units it pays for: other credit notes had already used part of the bill, so the draft was for less than was owed. The refusal then says so: bill what is offered, then ask Finance to check whether the accounting system already has the rest of the supplier's bill, and to add it there only if it does not.

For **prepaid / deposit suppliers**, tick **Prepaid / deposit supplier** on the supplier record
(Purchases > Suppliers > Edit). Bills for that supplier's POs may then be raised up to the
full **ordered** quantity before anything is received — the deposit / pro-forma flow. The ordered
quantity remains a hard cap either way.

If an order is billed for more than has been received (paid 100, received 90), the PO page shows a
**Prepaid reconciliation** banner with the units and value billed but not delivered, per line: chase the
delivery or claim a supplier credit for the shortfall. It is a warning, not a block. The banner appears
once the order is **Received**, **Invoiced**, **Partially Returned**, **Returned** or **Closed**: it is not
shown while the order is still partly received. It also appears, headed **Billed but not received**, when
the supplier is no longer marked prepaid. On a prepaid order with more received than billed, the banner
says a balancing (final) bill may still be due.

**Supplier credits.** One rule, `purchaseBillQtyCap` (`lib/domain/purchasing/bill-dialog-cap.ts`), used by both bill dialogs and by the server check on create and edit: units covered by a **posted** return credit note no longer count as billed (never more of them than are billed, or than are returned for credit; never above the ordered quantity). The units are recorded on the note when the return drafts it (`supplier_credit_notes.returned_units`, `lib/domain/purchasing/credited-units.ts`) and the GR/IR sub-ledger clears exactly those units when the note is posted. The draft's money is those units, per line, at the average billed price of the line (the last units of a bill take what is left of it, so parts add up to the bill), and earlier credits are not subtracted in money. With a credit note on the order that no return drafted, the units are those of the current return only, and earlier unrecorded units are reported instead of added; if an earlier return credit records no units, the draft is also capped so the bill's return credits together never exceed the old whole-order figure. While an earlier return credit has no recorded units, the older calculation is used instead (the value of all returned, over-billed units less earlier return credits) and no units are recorded. On a line billed ahead of receipt (a prepaid bill), a draft is only ever for units that went back: units billed and never received are not part of it. No units are recorded on a hand-entered note or on a draft cut short by other credits either (then none of the order's later drafts record units); such a note frees nothing and the refusal says so. Money is never converted into units.

### Which orders can be billed

A bill can be created against an order that has been placed with the supplier: **PO Sent**, **Shipped**,
**Partially Received**, **Received**, **Invoiced**, **Partially Returned**, **Returned** and **Closed**.
A **Draft**, **RFQ Sent** or **Quote Received** order has not been placed, and a **Cancelled** order has been
retired, so none of them can be billed (the server refuses it, not only the button). **Closed** stays billable
on purpose: closing a part-received order keeps the goods that arrived, and the supplier's invoice for them often
arrives after the close. The received-quantity cap still applies, so only received, un-returned, not-yet-billed
goods and unbilled cost lines can be billed.

Repeating the same line twice in one bill counts both entries against the cap, the same as two separate bills.

### Duplicate supplier invoice numbers

A bill is refused when the same supplier already has a bill with the same **Invoice number** (compared
ignoring case and surrounding spaces, across all of that supplier's orders). The message names the order the
existing bill is on. If it really is a second bill under that number, confirm the prompt to create it anyway.
A bill with no invoice number is never checked. Editing an existing bill's number is not checked.

### GR/IR: goods received, not yet billed

Every receipt, bill, bill edit, supplier return and return-generated supplier credit note also writes a row in IMS's **GR/IR sub-ledger**, in the same step as the event itself, so a receipt is never recorded without its accrual and a failed receipt leaves none:

- **Receiving a replacement** raises GR/IR by exactly what its return took off, not by the order's cost of the day.
- **Receiving goods** raises GR/IR by the received quantity at the purchase order's unit cost (with per-event FX rates on, at the rate the goods were received at) (the goods part of the value the stock layer carries; freight is not included).
- **Billing** lowers it by the billed quantity at the **same purchase-order unit cost** (with per-event FX rates on, at the value the matched receipts accrued, and any quantity billed before it was received at the bill's own value; the difference from the bill's own rate is the **FX difference** below). If the supplier charges a different price, the difference is recorded as its own **price difference** and never touches the GR/IR balance; with per-event FX rates off it stays on Stock in Transit as it always has, and with them on it goes on the bill's Purchase Price Variance line. It is shown per order in **Analytics > GR/IR**.
- **Editing a bill** moves it by the change in the billed quantity.
- **A supplier return** lowers it by the returned quantity at the order's unit cost. If those goods were already billed, the order shows as billed-not-received until the return-generated supplier credit note is posted. The credit note clears it at the same order unit cost as the return (per line, for the quantity billed and returned), so a returned-and-credited line nets to zero whatever price the bill carried; the difference between the credit and that value is a price-difference reversal, not GR/IR.

Receiving and billing the same quantity nets to zero whichever comes first. The report's **FX difference** column belongs to per-event FX rates for purchasing, which is off by default (see Xero Accounting Sync); while it is off it stays at zero, and it is never part of the balance. Nothing here is posted to Xero unless **GR/IR accrual posting** is switched on (Settings > Accounting > Xero; see Xero Accounting Sync). Stage can load an opening balance for goods received before the sub-ledger existed (it fills the gap between what the order lines say and what the sub-ledger already holds, so a line billed after deployment is completed too) with `npm run grir:opening-balance -- --dry-run` (then without `--dry-run`); production gets none.

### Editing an unpaid bill

Unpaid bills can be edited from the PO detail page. Headers (number, dates, notes, supplier
invoice URL) and per-line quantities or amounts can be updated. The edit recomputes totals at the
bill's own stored rate: the order's rate the bill was created at, or, for a bill valued under per-event FX
rates, its exact rate and its price-variance split (see [Receiving a Purchase Order](#receiving-a-purchase-order)).
Such a bill is not edited while supplier bills on its date are shadowed by the producer-side hold. The edit
is wrapped in a single transaction that:

- Locks the bill, its lines, the parent PO, PO lines, and freight cost lines via row-level locks.
- Re-validates editability **inside** the transaction (a concurrent "mark paid" between page load
  and save will abort the edit).
- Checks overbilling against the **other** bills on the same PO so the combined billed quantity
  never exceeds the PO quantity, and the combined freight amount never exceeds the cost line.
- Refuses the save if the bill changed (another edit committed) after the form was loaded, asking for a reload, so two edits never overwrite each other.
- Persists the new header and line values.
- Queues a `PURCHASE_INVOICE_UPDATE` accounting sync (if the bill has already been synced) using a
  payload-derived idempotency key. Saving without any content change short-circuits with a
  "No bill changes to save" notice — no queue row is created.
- If the bill's **first posting has not been sent yet** (it is queued, or failed before any request was
  made), the edit is written into that queued posting in the same transaction, so the one posting that
  goes out carries the corrected bill. No update is queued and nothing is posted twice. If the first
  posting is being sent, was sent and has not been linked back to the bill yet, or failed after a request
  left, the edit is **refused** ("Nothing was saved"): wait until the posting has finished on the sync
  page, then edit the bill. A bill from before postings were keyed to the bill (its posting is keyed to the
  purchase order) is refreshed only when it is provably that bill's and unsent, otherwise it is refused the same way.

If the bill was previously synced and the accounting connector rejects the update (e.g. the
external bill is paid, locked, or voided), an amber **rejected sync** alert appears at the top of
the PO detail page with the connector, timestamp, retry count, and a safely truncated error
message. See the Xero sync docs for retry semantics.

Paid bills cannot be edited. Reverse the payment first if a correction is required.

An edit that would take the bill below the supplier credit already posted against it is refused and nothing changes.

### Deleting a bill that has synced to Xero

When the setting **Allow deleting synced invoices and bills** is on (**Integrations → Xero**; it is off by default), a bill that IMS itself created in Xero shows a **Delete bill** button on the purchase order page for people who can edit bills. It renames the Xero bill with a random `-DEL-` suffix so the original supplier number is free, then deletes (draft or submitted) or voids (authorised, unpaid) it. When Xero confirms, the bill and its lines are removed from IMS, the purchase order is no longer marked as invoiced if no other bill remains, and the Stock in Transit movement the bill recorded is reversed. A paid bill, a bill with supplier credit notes, one dated in a locked period, or one created by another system (for example Qoblex) is refused with the reason shown. While the delete is pending, a payment, an edit, a supplier credit note (recording one, or posting one already drafted) or a supplier return that would credit that bill is refused until the delete finishes. See [Xero sync](xero-sync.md) for the full rules.

### Supplier credit notes

The **Supplier credit notes** card at the bottom of a PO that has a bill lists every credit note recorded against the order, each marked **DRAFT** or **POSTED**.

- **Automatic draft on a return.** Returning goods that were already billed (**Return Items**, asking for a credit, not a replacement) raises a **DRAFT** supplier credit note for the over-billed value. Each draft is for the returned units no earlier return credit has paid for, each line at the price it was billed at; one return draft never pays for what another already has. Units billed but not received (a prepaid bill) are never part of a return's draft. On a bill with more than one VAT rate the draft takes the VAT of the returned units' own bill line (goods at 20% and freight without VAT: 2 returned units at 10.00 are 24.00); if the bill does not record its lines' VAT, the bill's average is used. Freight and other cost lines are not part of a return's draft. A draft saved earlier keeps its amount. **Once the order has a credit note entered by hand** (draft or posted), a draft covers only the return it answers, up to that return's quantities: units returned earlier are never added, because IMS cannot tell which units a hand-entered note paid for. The notice on the return (and a warning in the order's activity log) then asks Finance to check two things: that the hand-entered note does not already cover the units of the new draft, and, where earlier returned units have no draft of their own, whether they still need a credit. If the hand-entered note does cover the new draft's units: while that note is still a draft, discard it and post the return's draft; only if the hand-entered note is already posted, leave the return's draft unposted. If an earlier return credit does not record its units, its amount is also taken into account, with or without a hand-entered note, so the new draft can be smaller than the return or not be created at all; the notice says so, and asks for the credit notes to be checked before anything is raised by hand. [Supplier will credit instead](#supplier-will-credit-instead) raises the same draft for billed units that were to be replaced. A banner at the top of the PO says how many units are billed but were returned (its amount excludes VAT; units billed and still to be received are not counted: the prepaid reconciliation banner covers those once the order is received). If the program stops just after booking a return, sending the same return again books nothing more, and records the warnings and shows the notice that were missed. It asks you to review the draft when one is waiting, and otherwise says that any credit not already recorded has to be raised by hand.
- **Record one by hand.** Click **Record credit note** (shown once the order has a bill), choose the bill it is against (asked when the order has more than one), enter the amount in the order's currency (with closed units ticked, see [When the supplier's credit note arrives](#when-the-suppliers-credit-note-arrives)), optionally the supplier's credit note number and a reason, and click **Record (draft)**. The amount cannot exceed what is left to credit on the bill, counting every credit note already recorded against it, drafts included. This is checked again as the note is saved, so two people recording at the same time cannot go over the bill between them.
- **Post it.** Click **Post** on a draft. When the accounting connector is Xero and syncing is on, the credit note is queued to Xero as a supplier credit note and allocated against the bill it offsets; it is converted to your base currency at the bill's exchange rate (see the credit-note conversion note under [Landed Cost Distribution](#landed-cost-distribution)). If the accounting connector has changed since the credit note was prepared, it stays a draft with an explanation and you post it again once the connector selection has settled. Posting needs the invoicing permission. Posting checks the bill again against the credit already **posted** against it (other drafts do not count): a draft that would take the posted total over the bill is refused, stays a draft and nothing is sent to the accounting system. If the bill changes while the credit note is being posted (for example somebody saves an edit to it, or it reaches the accounting system at that moment), the post is refused with a message saying so and the note stays a draft. Check the bill, then post it again: the VAT split is worked out from the bill as it is now.
- **Bills with reverse-charge lines.** A reverse-charge line is shown on the bill with the VAT the bill accounts for itself, so the bill total (for example 120 for a line of 100 at 20%) is more than you owe the supplier (100). A credit against such a bill is limited to what is owed to the supplier, counting credit notes already recorded against it; a larger amount is refused when you record it, or when you post an older draft, with the figure that is still creditable. Posting sends Xero one net line per bill line, each on the same VAT code the bill used (so Xero accounts for the VAT in the same way), allocates that same amount to the bill, and takes the same net out of the stock-in-transit clearing account. This also works for a bill that mixes reverse-charge and standard lines: the amount is shared across the lines in proportion to what each owes the supplier, and crediting the full amount reproduces every line of the bill. A bill that mixes other VAT treatments (for example taxable and exempt lines) is refused for a single credit, except where IMS knows which units the credit is for: a draft for closed missing units, or a supplier return's draft whose returned units all have the same VAT treatment and whose amount is those units at their own lines' VAT. Such a draft is posted on the units' own VAT code. **Net payable.** IMS keeps the bill's stored VAT and total (the VAT return needs them), and works out beside them a *net payable*: the stored total less the VAT of the reverse-charge lines (100 on the example above). Everything that asks how much is owed on the bill uses the net payable, not the stored total: the amount Mark as paid offers by default (the Mark Bill as Paid dialog and the bill row show the net payable as the amount, with the bill total as secondary text), the AP aging report and the FX gain/loss report, the bill's paid or part-paid status against the ledger payment, the check on cancelling a freight order whose bills must be offset by credit notes, and the draft credit note raised for goods returned to a supplier (grossed up to, and limited to, the net payable). A bill with no reverse-charge line has a net payable equal to its total.
- **Discard a draft.** Click **Discard** on a draft and confirm. The draft is removed from the order and the activity log records who discarded it, the amount and the bill. Its amount is then free again: for another credit note, for the automatic draft on a later return, and for deleting the bill. Discarding does not raise a credit for a return that was already booked. Use this when a draft no longer fits, for example after the bill was edited to a lower figure, or when two drafts add up to more than the bill. Discarding needs the invoicing permission. A posted credit note, or one that has been queued to accounting, cannot be discarded.
- **A return draft IMS cannot send.** On a bill with more than one VAT treatment, posting a return's draft is refused when the returned units have different treatments between them, when the draft's amount is not those units at their own lines' VAT (for example a draft saved at the bill's average rate, or one raised after an earlier credit), when it records no units, or when the bill does not record its lines' VAT. The message says which. When the amount or the units are the reason, **Recalculate** on the draft works it out again. Otherwise enter the credit in the accounting system by line, check first that it is not already there, and leave the draft unposted.
- **Drafts from a supplier return cannot be discarded.** They are marked **From a supplier return**. IMS does not draft that credit again for the same return, and a credit note recorded by hand does not clear the return on the goods received, not yet billed account. Use **Recalculate** instead (below). If the supplier credits another amount than the returned goods come to, or the credit was already entered in the accounting system by hand, leave the draft unposted and tell your accountant.
- **Recalculate a return's draft.** Click **Recalculate** on a return's draft, for example after the bill was corrected or when the draft was made at the bill's average VAT rate. IMS works out what the draft should be for the same returned units, from the bills as they are now and with the other credit notes left as they are, and shows you the result before anything changes: the same amount, another amount, or that the draft would be removed because nothing is left to credit. Confirm to apply it; the activity log records the old and new amounts. If the figures change while you are looking, nothing is done and the new figure is shown. **Removal can be wrong when goods were received again but not yet billed:** if you returned units, received the same number afterwards and the supplier still has to bill them, the order looks no longer billed for the returned units, so keep the draft. Nothing is changed when the units are now billed on more than one bill, or when other credit notes leave no room on the bill; the message says so. Where they leave room for part of it, the draft is offered at that part and the rest is named. Recalculate needs the invoicing permission.
- **Posting a return's draft can ask first.** If the draft credits more than the order is still billed for beyond what you keep (typically because the bill was lowered for the returned goods), **Post** shows both amounts and asks. Use **Recalculate** in that case, or the supplier is credited twice. Choose **Post anyway** only when the supplier still owes that amount, for example because goods received since the return are not billed yet (this includes the rest of a part-delivered order arriving before you post the draft). It does not ask when the units are billed on more than one bill, because IMS cannot compare them.
- A posted credit note that fully offsets the bill is what lets you cancel an invoiced freight PO.

A supplier return on a part-received order does not change the order's status while quantity is still due (see [Purchase Returns](#purchase-returns)).

## Freight Purchase Orders

Create a **Freight PO** to capture shipping, customs, and other landed costs associated with bringing goods into your warehouse. Freight POs are linked to one or more product POs so that costs can be distributed across the received stock.


## Landed Cost Distribution

When a Freight PO is applied, its costs are distributed across the related PO lines. You can choose from four distribution methods:

| Method | How Costs Are Split |
|---|---|
| **By Value** | Proportionally based on each line's total value. Higher-value lines absorb more cost. |
| **By Weight** | Proportionally based on each line's total weight. Heavier lines absorb more cost. |
| **By Quantity** | Proportionally based on the number of units on each line. |
| **Equal Split** | The freight cost is divided equally across all lines regardless of value, weight, or quantity. |

Landed costs are added to the FIFO cost layers, so your COGS reflects the true all-in cost of each unit.

### Recalculation after receipt

If a freight PO is added or updated after goods have already been received, the system recalculates the landed cost retroactively:

- Existing FIFO cost layers from the affected receipts are revalued with the new unit costs.
- If any of those layers have already been consumed by sales shipments, a COGS revaluation journal is queued for Xero — it reverses the old COGS amount and posts the new one.
  The extra cost on units already sold is charged to COGS and cleared from **Stock in Transit** (debit COGS, credit Stock in Transit), not taken out of Inventory, so the freight bill's transit debit drains in full and Inventory ends at the cost of the units still on hand.
- **An order-level discount reduces the unit cost.** Once a discounted order has received stock, its line prices and quantities can no longer be changed (receive or cancel the remaining lines, or raise a new PO). A header discount on a purchase order (for example 10% off the whole order) is spread over its lines, so the cost laid at receipt, shown on the order and used for returns is the discounted cost and the stock value equals the bill.
- All cost-layer snapshot changes are recorded in the activity log so finance can trace what changed and why.
- **A credit or zero cost line is applied the same way at receipt and at recalculation.** A cost line with a
  negative amount (a discount or credit from the supplier) reduces the cost spread over the goods it is allocated to,
  and a zero line adds nothing. The unit cost laid at receipt, the one shown on the purchase order and the one a later
  recalculation writes are computed by the same code from the same cost lines, so receiving goods and then saving the
  same freight costs again changes nothing and queues no journal.
- **A unit is never valued below zero.** If a credit is larger than the goods cost it is spread over, IMS values those
  units at **0.00** and does **not** push the cost negative. The part of the credit that could not be absorbed into
  stock is reported, not redistributed onto other lines and not posted by IMS: the purchase order detail shows a
  warning beside the line, the receipt result lists it, the recalculation's audit run records it (the
  `landed_cost_credit_floored` warning, with the unfloored unit cost and the amount per layer), and a **WARNING** entry
  (`landed_cost_credit_floored`) is written to the activity log whenever the unit cost or the unabsorbed amount changes. With the switch below off (the default) IMS queues no journal for that amount, so it is for
  you to establish what it corresponds to in the ledger: it is a credit left on **Stock in Transit** (the bills put the credit
  line in transit, and the receipt takes out only the floored value).
- **Posting the unabsorbed credit to cost of sales (switched off by default).** Under FRS 102 s13.6 a supplier credit or rebate
  reduces the cost of purchase, and the part the stock cannot carry belongs in cost of sales. With the administrator switch
  `landed_cost_floor_cogs_enabled` on (set with `npm run settings:set ... --yes --confirm-admin`; turning it on is refused while
  Xero sync is on and the COGS account, the Stock in Transit account or the COGS journal sync type is not set), IMS posts that part
  as a journal **DR Stock in Transit / CR COGS** whenever the floor applies: at a receipt (manual, the warehouse book-in, or the
  Mintsoft alignment) and at a landed-cost recalculation. It is
  worked out from the order as it stands: what the floor leaves unabsorbed on the order's receipt layers now, less what was already
  posted, so receiving again or saving the same costs posts nothing, a larger or smaller credit posts only the difference, and
  **cancelling the freight order reverses it** (DR COGS / CR Stock in Transit). When an order is **closed short** and the close
  re-spreads its freight, the journal is worked out on the quantities that landed, the same basis the close-short uses, so it
  matches the layers. The zero floor and the warning above are unchanged (with the switch on the warning says the amount is posted).
  - **Which receipts count.** Only receipts whose own stock receipt journal actually went to Xero: IMS recorded that receipt
    journal in the transit sub-ledger, and the outbound write hold would have sent it live on that day (not held as a shadow).
    So nothing is posted for a receipt made while accounting sync was off (turning sync on later does not change that) or while
    the hold was recording Xero writes instead of sending them.
  - **Cautious by design.** A receipt of floored units only is worth 0.00, so it writes no receipt journal and IMS has no record that
    it reached Xero; its share is not posted and stays on Stock in Transit. Receipts are matched to their journals by order and
    day, so if an order has two receipts on one day and only one was journalled, both count.
  - **The queue and the hold.** The journal goes through the normal accounting queue and producer hold, and is recorded in the
    transit and COGS sub-ledgers so the transit reconciliation ties. A journal the queue declines is reported on the order and in
    the posting refusals, and the next receipt or recalculation of the order works out the difference again and queues it once it can
    (until then the credit stays in transit). A journal the hold records instead of sending is different: it is **settled**, not owed.
    IMS recorded it as a shadow (it sent nothing), counts it as posted from then on, and **never posts it later**, so lifting the hold
    does not catch it up; the order gets a WARNING saying so. A later change that takes such an amount back (the credit shrinks, the
    freight order is cancelled) is settled as a shadow too, and only the rest is journalled live. In practice this is rare: a receipt
    counts only where its own journal would have been sent live, and the credit journal is dated on the event that posts it.
  - **A crash between the commit and the queueing of the landed-cost journals.** The floored-credit journal itself is queued in the
    same transaction as the receipt or recalculation. What can be lost is the after-commit report of a declined or shadowed one, if
    the process stops between the commit and that report and the journal outbox replays the run (the replay does not carry the report).
    Nothing is double-posted: the next receipt or recalculation of the order works out the same amount again, and a decline is queued
    then.
  - **Refusals.** If a journal is owed and the COGS or Stock in Transit account is not mapped, a manual receipt or a recalculation is
    refused with a message naming the account (nothing is changed). A warehouse book-in or alignment is never refused for it: it is
    recorded and a WARNING on the order says the journal was not posted. Switching the setting off does not stop this for an order
    that already has such a journal; it keeps being reconciled, so a later cancellation still reverses it.
  - **Not covered.** A supplier return of floored units does not reverse it. An order that is already **Closed** when the switch
    is turned on is not covered either: nothing works out a closed order again (a closed order takes no receipt and its landed
    cost cannot be recalculated), so any credit it left on Stock in Transit stays there.
  - **A foreign order's credit line.** On a purchase order in a foreign currency the bill for a credit line is posted at the rate of
    its own date, while the receipt takes the credit out of Stock in Transit at the order's rate. The exchange-rate difference
    journals skip a cost line that is zero or negative, so the difference between the two rates on a credit line is not cleared
    and stays on Stock in Transit. The credit-to-cost-of-sales journal is worked out in the base currency at the order's rate and
    does not include it.
  - **Returns and credit notes.** Returning floored units to the supplier does not reverse the cost-of-sales credit, because the
    credit was earned on the purchase and the units were still bought. A supplier goods credit note raised against such an order
    leaves a credit on Stock in Transit as it did before this setting existed; the setting does not change that.
  - **Refund restock layers.** The layers counted are the order's own receipt layers. An older cost layer that a customer refund
    restocked against a purchase order line, with no return recorded on it, is counted too and is revalued by a recalculation. This
    affects test data from before the return link existed (not the live shop); before turning the setting on in an environment
    that holds such data, check that the amounts the journal would post look right.
- **Freight orders accept an individual credit line, but not a net credit.** A freight order whose cost lines total
  less than zero, or whose total including VAT is less than zero (VAT is charged on a negative vatable line too), is
  refused with a message that a net credit from the supplier belongs on a supplier credit note. A zero line, a zero
  total, and a negative line inside a non-negative total are accepted. The cost-line forms themselves still accept
  positive amounts only. Saving a freight order's costs matches each line to the stored one by its id and edits it in
  place, so a saved line keeps its id; a line left out is removed and a new line is added. A line that has already been
  **billed** (a purchase invoice line points at it) can be neither changed nor removed, and the save is refused with a
  message naming the line. The edit dialog lists credit and zero lines read-only and submits them back unchanged, so
  saving does not delete them. Receiving goods and then saving the same freight costs again changes nothing, because
  receipt and recalculation compute the same cost.
- **A freight order records the VAT rate it was created with, and the edit dialog shows and sends it.** Saving the costs
  keeps that rate (it is never reset to 0%), and choosing a different rate in the dialog is an edit in its own right,
  even when no line changed. An order created before the rate was recorded that was charged VAT is not guessed at: the
  dialog asks you to choose the rate, and a save without one is refused with that explanation.
- **A supplier credit note converts to your base currency by dividing by the exchange rate.** The rate is stored as
  foreign units per one base unit, so a credit note of EUR 100.00 at 1.17 is recorded as 85.47 in base currency, the
  same conversion a purchase order uses. The bill's rate is used when the credit note is against a bill, otherwise the
  order's rate. With per-event FX rates on, the exceptions are:
  - a bill valued under them gives its exact rate;
  - a credit with no bill, on an order the switch has valued something on, takes the table rate on the day it is posted (see
    [Receiving a Purchase Order](#receiving-a-purchase-order)).
  Credit notes drafted automatically from a goods return convert the same way. Credit notes recorded before this
  was corrected keep their stored base amount (nothing is rewritten), but the freight-order cancellation check no
  longer trusts it: it recomputes each credit note's base amount from its foreign amount and rate.
- **A bill against a freight order charges VAT at the order's recorded rate on the vatable cost lines billed.** An
  order with 100 vatable and 100 exempt lines at 20% therefore bills 20 VAT for the vatable 100 (it used to bill 10,
  the blend over the whole order). Goods orders, and freight orders created before the rate was recorded, are
  unchanged.
- **A bill is not saved if its order was edited while the bill was being prepared.** The order and its cost lines are
  re-read under the bill's locks; if the rate, VAT, or any cost line's amount, description or VAT flag differs from what
  the bill was calculated from, you are told to reload and create the bill again, and nothing is saved.
  Editing an existing bill does the same check.
- **Once any cost line of a freight order has been billed, its VAT rate and the VAT flag of its lines cannot be changed.**
  The bill would keep the old VAT while the order showed the new, so the save is refused and tells you to correct or
  credit the bill first. Orders with no billed line can still change their rate.
- **A draft purchase order that already has a bill cannot have its lines, costs, VAT or exchange rate edited**, for the
  same reason; header-only edits (notes, references, delivery date) are still allowed.
- **A safeguard remains underneath.** Revaluing an already-journaled shipment below zero is still refused (nothing is
  changed and an **ERROR** entry, `landed_cost_revaluation_refused_journaled_shipment`, is written to the activity
  log) because IMS cannot post a negative COGS. Landed cost can no longer cause it on a purchase order's own layers; it remains the safeguard for manufactured outputs and any other source.

- **If stock moves while the recalculation is starting, it asks you to retry.** Creating a freight PO, saving a freight
  PO's costs and cancelling a freight PO each lock every transfer, purchase order and cost layer the revaluation will
  touch before they change anything. If a transfer is dispatched from one of those layers (or a new layer appears) in
  the instant between working out that set and locking it, the action stops with the message *"The landed-cost
  revaluation was NOT applied because stock moved while it was starting ... Retry the action."* Nothing was changed
  (a freight PO being created is not created, a cancellation leaves the PO active, a cost edit is not kept): just
  repeat the action.

Each landed-cost adjustment carries the `freightPoId` of the triggering freight PO. This means adjustments from different freight POs against the same primary PO are kept as separate journals — finance can attribute deltas to the right invoice source.


## Supplier Management

Navigate to **Purchases > Suppliers** in the sidebar to manage your supplier list. Each supplier record includes:

- **Contact details** -- Name, email, phone, and address.
- **Currency** -- The supplier's default trading currency.
- **Default VAT Rate** -- The default tax rate applied to POs for this supplier. When a PO file or import names the rate by name instead of choosing it, only active rates usable for purchases (Purchases or Both) can match; names are compared ignoring case and extra spaces. If two rates still match, the one spelled exactly is used, otherwise the order is refused with "choose the rate by id". A name that matches nothing leaves the order with no rate. Choosing the rate from the list always wins.
- **VAT Number**, **Account Number** and **Delivery Time (days)** -- delivery time shows the average from your PO history beside the figure you enter.
- **Payment Terms** -- The agreed payment terms (e.g. Net 30, Net 60).

### Deactivating and reactivating a supplier

Each row has an **Edit** button and a **Deactivate** button (hover for the label; the supplier's name is in the label). Deactivate asks you to confirm and names the supplier. A deactivated supplier is no longer offered when you create or edit a purchase order, but its existing purchase orders, receipts and history are kept unchanged and nothing is deleted. Click **Reactivate** on the row to bring it back; reactivating needs no confirmation. The permission needed is the same as for editing a supplier.

### Importing suppliers from CSV

The supplier CSV (export it from the Suppliers page for the exact columns) carries the supplier's currency and, in the `purchaseTaxType` column, its **default tax rate** as a Xero tax type (for example `INPUT2` for 20% VAT on expenses, `ZERORATEDINPUT` for zero-rated purchases, `NONE` for no VAT). The import sets the supplier's tax rate to the one **active tax rate that can be used for purchases** (used for Purchases or Both) and carries that Xero tax type. If no such rate exists, or more than one does, the row is refused and reported (create the missing Purchases rates from Xero's stored list with **Settings > Accounting > Tax > Import purchase tax rates from Xero**; the first load does this itself); the tax rate is never chosen by name. A blank `purchaseTaxType` leaves an existing supplier's tax rate unchanged. The first-load import (a new installation) is stricter: it refuses a supplier with a blank currency or a blank tax class instead of defaulting them, so a base-currency supplier must say `GBP` explicitly (see `docs/first-load-input-spec.md`).

### Importing supplier product costs from CSV

The **Product costs CSV** menu on the Suppliers page imports the last known unit cost of a product from a supplier (the price reorder planning and new purchase orders start from). Use **Template** for the exact columns: `supplierName`, `sku`, `lastUnitCost` and `currency` are required, `supplierSku` and `leadTimeDays` are optional. The supplier and the SKU must already exist: an unknown or ambiguous name or SKU refuses that row and nothing is created. The cost is a plain decimal in the supplier's currency, net of VAT (at most 6 decimals), and the currency must be an active currency in Settings. Importing the same file again changes nothing; a blank `supplierSku` or `leadTimeDays` keeps the stored value. Use the dry run first: it lists every refused row by number. Costs are cost figures: the menu, the import and its dry run need both the purchasing create permission and **inventory.prices**, and the export leaves the `lastUnitCost` column blank for roles without inventory.prices (Warehouse, Read-only).


## Auto-Save Last PO Prices

Every time a purchase order is sent or received, the system saves the **last PO price** for each supplier-product combination, along with the FX rate at the time. When you next create a PO for the same supplier and product, the price is pre-filled automatically. This saves time and reduces data entry errors.


## Preferred Supplier Auto-Update

When a PO transitions to **PO_SENT** (the supplier has been notified), the system automatically updates the `preferredSupplier` field on every product included in the PO. The rule is "latest PO wins" — the most recent PO_SENT determines which supplier is the preferred for that product.

### Why this matters

Supplier-scoped reorder draft generation uses the preferred supplier to decide which supplier's draft PO a product belongs in. Auto-updating from your actual buying history keeps the reorder workflow aligned with reality.

### Opting out

You can prevent the auto-update in two ways:

1. **Per-product** — set **Preferred Supplier Locked** on the product page. The system skips the update for that product regardless of which supplier the PO uses. Useful for products consistently sourced from one supplier where you occasionally place backup-supplier POs.
2. **Per-PO** — tick **"Skip preferred-supplier update"** on the PO header before saving. This particular PO won't change any product's preferred supplier.

### When the update runs

- **Only on PO_SENT** — DRAFT and RFQ POs don't update the field.
- **Only on goods POs** (type=GOODS) — freight POs don't change product supplier mappings.
- **In the same transaction** as the status transition — atomic, so a failed PO_SENT doesn't leave a half-updated state.

### No rollback on later cancellation/return

If a PO is later cancelled or fully returned, the preferred-supplier update is NOT rolled back. The product still points at the supplier from that PO. To restore the previous supplier, place a new PO with the correct supplier, or set the field manually.


## Supplier-Scoped Reorder Drafts

From **Analytics > Reorder Planning** (the standalone Reorder Forecast page has been retired and folded into it, see [Analytics](analytics.md#inventory-health-and-demand-planning)), you can generate **draft purchase orders** from the suggestions.

1. Open Reorder Planning and filter as needed (supplier uses the preferred supplier field).
2. Tick the rows you want, or leave all unticked to act on every visible row (a confirmation names the row count).
3. Click **Generate from selection** (or **Generate POs + draft MOs for all visible rows**). One draft PO is created per supplier with one line per product; manufactured (BOM) rows get a draft production order instead.
4. Each line carries **reorder evidence** — forecast metadata (stock at forecast time, demand rate, lead time, days of cover) stored on the line for later audit.
5. A supplier that already received a reorder draft **for the same destination warehouse** within the last few minutes is skipped (the result names how many), so a double click does not create duplicates. Reorder runs for two different warehouses create two drafts for the same supplier.
6. **Destination.** The draft's destination warehouse is the Warehouse filter on Reorder Planning. With no warehouse filter the draft has no destination and you choose one when editing it; Reorder Planning shows "Select a warehouse to set the PO destination".
7. **Estimated delivery.** Each draft line's estimated delivery is the row's Required receipt date, but no earlier than today plus the product's lead time. A line with no Required receipt gets today plus the lead time, the earliest it could arrive. The draft's own date is the earliest line date. Edit them on the draft like any other (see per-line estimated delivery above).
8. **Supplier override.** A row's supplier can be changed in Reorder Planning before generating; the line then goes to the chosen supplier's draft. Only suppliers that carry the product in their catalog are accepted. The line's reorder evidence records the override and the default supplier.
6. Review and adjust quantities, then send the PO normally.

Lifecycle exclusions apply: only Draft and Active products are planned. EOL and Archived products are skipped.


### Tagging your shipping estimate

On a purchase order's **Additional costs**, each cost line has a **Shipping** tick. Tick it on the line that is your own estimate of the shipping. It changes nothing on its own: the line is distributed as landed cost like any other, and lines that existed before the tick was added stay untagged.

A setting for supplier-quoted shipping (**supplier_quote_shipping_landed_enabled**) is **off by default**, so by default a supplier's quote does not touch your cost lines. Once an administrator turns it on, shipping the supplier quotes on a requote becomes a **Supplier quoted shipping** cost line (it is landed and can be billed), and it **replaces** the line you ticked as Shipping, so shipping is counted once. Lines you did not tick are never replaced, whatever they are called. A later requote replaces the previous supplier-quoted line. If you ticked no line, the supplier's shipping is added.

If your Shipping line has **already been billed**, or goods have **already been received** against the order, it is not replaced. Both lines stay on the order and a warning, "supplier_quote_shipping_replace_refused", is written to the order's activity log explaining why, so you can correct one by hand.

## Supplier Portal

Suppliers with user accounts (SUPPLIER role) can access a dedicated portal to:

- **View RFQs** addressed to their company and **submit quotes** with prices, quantities, PO number, delivery date, and shipping details. An RFQ appears only once you have marked it **RFQ Sent**; a purchase order still in Draft is never visible to the supplier (not in the list, by direct link, or as an RFQ PDF). After a quote is submitted the supplier sees a read-only **Quote Submitted** confirmation (the RFQ stays open on screen but cannot be edited), and the order moves to **Quote Received** for your review.
- **View Purchase Orders** for their company (sent orders only; drafts, and cancelled orders that were never sent, are hidden)
- **View their products** linked to the supplier (without financial data such as sell prices, margins, or COGS)

Supplier users land on the RFQ list (**RFQs**, `/supplier/rfqs`) after login (they have no dashboard) and see a separate navigation with only the sections relevant to them. All supplier actions are verified server-side to ensure suppliers can only access their own data.
