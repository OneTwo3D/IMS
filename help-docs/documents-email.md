# Documents & Email

## PDF Document Generation

The system generates branded PDF documents for all key business transactions. PDFs are created server-side and open in a new browser tab for viewing or downloading.

### Branding

- **Document logo** — a rectangular logo displayed at the top of every document. SVG logos are supported and automatically converted to PNG for PDF embedding. Logo loading includes path traversal protection to prevent unauthorised file access.
- **Accent colours** — your brand colours are applied to document headers and table styling.
- **Auto-contrast text** — text colour on coloured backgrounds (title bar, table headers) automatically adapts for readability on both light and dark backgrounds.
- **Company address** — formatted on separate lines as configured in company settings.

### Template Fields

All PDF routes now correctly load and render the full set of template fields:

- **Header note** — text displayed above the line items
- **Footer note** — text displayed below the line items
- **Terms & conditions** — printed at the end of the document
- **Payment terms** — payment terms text included on the document
- **Custom page footer** — text at the bottom of every page

### Footer & Contact Details

- **Department email** — each document type shows the relevant contact email in the footer. Sales-related documents (invoices, sales orders) display the sales email. Purchase-related documents (purchase orders, RFQs) display the purchases email.
- **Custom page footer** — configurable per document type, printed at the bottom of every page. Use this for your registered address, company number, VAT number, or other legal text.

### Dates and time zone

Dates printed on PDF documents and in the emails sent with them (order date, invoice date and so on) are shown in your organisation's time zone, set under **Settings > Company** (Timezone). It defaults to Europe/London if none is set. Changing it changes how later documents and emails show their dates.

### Layout

- Totals are right-aligned with the last column of the line items table for a clean, professional appearance.


## What every document prints

- **Your VAT registration number and company number** are printed under your address (the FROM block) on every document: sales orders, invoices, credit notes, packing slips and purchase documents. Set them under **Settings > Company** (VAT number, Company number). A blank one is left out.
- **The reference is the order number** you see on the order page, never an internal code. An invoice shows its **invoice number**, with the order number beside it.
- **An invoice with no invoice number yet** is titled **Pro-forma Invoice**: it is not a VAT invoice. Once the accounting system has numbered the invoice, the stored invoice is what is served.
- **Amounts add up.** Lines, shipping and discount are all shown on the same basis (the column headings say "incl. VAT" or "excl. VAT"), the VAT is shown, and the Total is the sum of the printed parts. The emailed PDFs use the same figures as the downloaded ones.
- **VAT rate on every invoice line.** The IMS-rendered invoice (downloaded or emailed) has a **VAT rate** column per line. A line whose tax rate is flagged reverse charge prints "Reverse charge" there, and the invoice carries the reverse-charge wording under the totals.
- **Names and notes in any Latin, Greek or Cyrillic script** (for example Mueller with an umlaut, a Polish name, an em dash in a note) print correctly. Chinese, Japanese, Korean and emoji are not supported and may print as empty boxes.
- **Credit notes**: each recorded refund on the order page has a **PDF** link. Once the credit note has been sent to (or queued for) your accounting system, the PDF shows exactly the lines that were posted, and does not change if tax settings are edited later. A refund that has not been queued yet is recalculated and titled **Draft Credit Note**. Figures use the currency's own decimals (three or four for currencies such as KWD or CLF). Any rounding difference between the lines and the total is shown as its own **Rounding** row. Each line's VAT is the rate of the tax code the line was queued under, rounded per line as your accounting system does, at the four-decimal unit prices it keeps; the untaxed **Rounding adjustment** line posted with the credit note, when there is one, is its own row. A credit note queued before IMS recorded that rate (or whose tax code maps to no single rate), so its PDF is not printed: IMS says so rather than guess a VAT rate, and the credit note in your accounting system is the document of record. It works without an accounting connection; the number shows "Not yet numbered" until one is assigned.

## Secure PDF Links

Invoice and credit-note PDFs are served behind **single-use, time-limited tokens** rather than direct file paths. When you click "View PDF" or "Email PDF":

1. The system generates a token bound to your current session **and your IP address**.
2. The token is short-lived. Its lifetime comes from `INVOICE_PDF_TOKEN_TTL_SECONDS`; with that
   unset the code default is `DEFAULT_INVOICE_PDF_TOKEN_TTL_SECONDS` in `lib/invoice-pdf.ts`,
   which is ten minutes (the sample `.env` ships `259200`, 72 hours). Whatever is configured is
   capped at `INVOICE_PDF_TOKEN_MAX_TTL_SECONDS`, thirty days. Documented as "15 minutes" until
   r34's duration audit, which matched no constant in the file.
3. The PDF route checks the token, the bound session, and the requesting IP before streaming the file.

A token issued on one network cannot be replayed from another, and tokens cannot be shared between users. If a customer needs the PDF, use the **Email PDF** action — the recipient receives the file as an attachment, not a link.

### WooCommerce customer-facing PDF download

Once invoice publication is switched on (see below), WooCommerce customers can download their invoice PDF from their Order page in the WC storefront. The flow is:

1. The customer clicks "Download Invoice" on the WC order page.
2. The WordPress helper plugin (**onetwoInventory Helper**) calls IMS with a customer-scoped token.
3. IMS verifies the WC order maps to a real IMS invoice and that the requesting customer owns it.
4. The PDF is streamed back to the customer through the WC storefront.

The **invoice e-mail** follows the same switch as My Account (`wc_invoice_document_enabled`): while it is off the e-mail attaches the invoice IMS renders itself, as it always did; once it is on, the e-mail attaches the Xero PDF IMS stored, the one the customer downloads, and an order whose stored invoice IMS cannot serve right now holds the e-mail back instead of sending a different rendering. Credit notes have their own download for the customer (never the invoice).

Showing the stored invoice in the customer's **My Account** page is **not yet switched on**. The customer's Invoice button appears only on orders IMS has published, so while publication is off customers do not see it; email the invoice instead. See [WooCommerce](woocommerce.md#invoice-note-rules).

No IMS login is required for the customer — authorisation comes from the WC session plus the order-ownership check on the IMS side. The handoff token is single-use and short-lived.


### Invoice PDFs made by IMS from the posted entry

An administrator can switch on IMS's own invoice PDF (off by default). Invoices posted to the accounts from then on are made by IMS from the posted figures, in the order's language. Older invoices keep the accounting system's PDF. Import duty and customs fees that the shop marked as such are named in that language (English underneath), and on a delivered-duty-paid document the total beside the import charges reads "Total before import charges" when it holds more than goods and delivery, such as a gift card.

- The invoice e-mail and the downloads wait until the PDF is made. Before that, **View PDF** says it is not ready yet.
- If the posted figures differ from the order's, no PDF is made and the order's activity log shows a warning that says why. Correct the order or the entry, then retry.
- A change of the entry, the language or the address makes a new version; the file name ends in `-v2`, `-v3` and so on.
- A voided invoice's PDF is withdrawn. Free notes and terms written in one language only are not printed.
- After a customer's data has been erased, an invoice already issued is kept as it was; if none had been made yet, none is made.

### Credit note PDFs made by IMS from the posted entry

An administrator can switch on IMS's own credit note PDF (off by default, separate from the invoice switch). Credit notes posted to the accounts from then on are made by IMS from the posted figures, in the order's language. Older ones stay as before.

- The refund's **PDF** link shows the stored credit note. Until it is made, the link shows a **Draft Credit Note** for staff only. Do not send the draft to a customer.
- The reason typed for the refund is not printed on the customer's credit note.
- The refund e-mail carries the credit note if it is ready, and is sent without it otherwise.
- If the posted figures differ from the refund, no PDF is made and the order's activity log shows a warning that says why.
- A voided credit note's PDF is withdrawn.

## Document Types

| Document | Notes |
|---|---|
| Sales Order | Order confirmation for customers |
| Invoice | Customer invoice with auto-generated number |
| Packing Slip | Picking/packing checklist with SKU, product name, location, quantity, and a tick box per line. Available from the sales order detail page. Groups items by shipment when an order has multiple shipments from different warehouses. If shipments have not yet been created, it falls back to the sales order lines. |
| Credit Note | Generated from refunds |
| Purchase Order | Priced order for the supplier: lines with barcode/EAN and supplier SKU, delivery address, currency, discounts, VAT and total. Available from the purchase order page (**PO PDF**) and emailed by **Confirm & Send PO** / **Email PO** only when the "Email purchase orders to suppliers" switch (Settings > Company > Documents) is on; it is off by default |
| RFQ (Request for Quotation) | Purchase order without prices; includes barcode/EAN. Available from the purchase order page (**RFQ PDF**) and emailed with the PDF attached by **Email RFQ**, through the same "Email purchase orders to suppliers" switch as the PO email (off by default; when it is off, **Email RFQ** opens your own mail client and you attach the downloaded RFQ PDF yourself). The queued email is recorded in the order's activity |
| Manufacturing Order | Production order sent to third-party manufacturers; includes component barcode/EAN |


## Document Templates

Configure templates for each document type in **Settings > Company > Documents** tab.

### Template Fields

| Field | Description |
|---|---|
| Header note | Text displayed above the line items table |
| Footer note | Text displayed below the line items table |
| Terms & conditions | Printed at the end of the document |
| Custom page footer | Text at the bottom of every page |
| Payment terms | Payment terms text included on the document |

### Toggles

- **Show logo** — include or exclude the document logo
- **Show VAT** — show or hide VAT details and breakdown
- **Show payment terms** — include or exclude payment terms text

### Preview

Each document type has two preview buttons:

- **PDF Preview** — generates a sample PDF with placeholder data and opens it in a new tab
- **Email Preview** — generates a sample email and opens it in a new tab

Previews always use the latest saved settings and are never cached, so you see your changes immediately.


## Email Templates

When you email a document (e.g. sending a purchase order to a supplier or an invoice to a customer), the system sends a branded HTML email via SMTP with the PDF attached.

### SMTP Sending

Emails are sent server-side using nodemailer via your configured SMTP settings (see **Settings > Company > Email/SMTP**) rather than by opening a mailto link in your browser. The email buttons on sales orders and invoices do **not** reach SMTP themselves — they add the email to the outbox described under [The Email Queue](#the-email-queue) below, and the background job is what connects to your SMTP server. The following email functions are available:

The saved SMTP password is shown masked and is only ever used with the server it was saved for. If you change the SMTP host, port, user or security, re-enter the password before sending a test email or saving.

- **sendSalesOrderEmail** — queues the sales order PDF for delivery to the customer
- **sendInvoiceEmail** — queues the invoice PDF for delivery to the customer

Both functions attach the generated PDF document to the queued email automatically.

### The Email Queue

Emails are not sent from the button click. They are written to an outbox and delivered by a
background job (`/api/cron/email-outbox`), so a slow or unreachable SMTP server never blocks the
screen you are on. That job runs on whatever schedule your cron daemon calls it with — the
expected cadence is in the cron table under **Settings > System** — so a queued email goes out on
the job's next run, not immediately.

- **Never a duplicate customer email.** Customer emails (order confirmation, invoice, dispatch, quotation) are sent once. If the mail server may have accepted the message but its final reply was lost, the email is marked failed and **not retried**, and the order's activity log shows a warning that the email *may not have been delivered*. Check with the customer and re-send manually if needed. A failure before any message data was sent (for example, the server could not be reached) is still retried.
- **One undelivered copy per document.** If you press the email button again while the first
  copy is still waiting to go out, the system does **not** queue a second one — the activity log
  records "already queued and undelivered — not duplicated". Once the email has actually been
  sent (or has permanently failed), pressing the button again queues a fresh copy, so a
  deliberate re-send after correcting an address still works. An email **parked at the send cap**
  (below) also holds its place: nothing new is queued for that document until an operator resolves
  it.
- **Retries.** A temporary SMTP failure is retried with a growing delay, up to five attempts,
  after which the email is marked failed with the last error. Any 4xx reply from the mail server is
  temporary (greylisting, a busy mailbox, a server closing the connection).
- **Suppression.** A recipient the SMTP provider rejects as invalid is added to the suppression
  list, and later emails to that address fail immediately instead of being retried. A temporary
  (4xx) refusal never adds an address to the list.
- **A row the database would not let the run settle.** If even the write that settles a row is refused, the run logs a warning for that row, carries on with the rest of the batch and still writes its activity line, whose details carry a `settlementWriteFailed` count. The row stays *processing* and is picked up by the stale-row reclaim, so for such a run the counts on the line will not add up to the number processed.
- **What the four contention counts in the activity log mean.** Each run logs a line like
  `Email outbox: 3 sent, 0 failed, 0 reclaimed after a send, 0 reclaimed before one, 0 unresolved
  after a send, 0 unresolved before one, out of 3 processed, 0 parked at the send cap`. All four count a row this run had
  claimed and was then refused the final write on. They split along two questions, and the split
  matters because only one corner means a customer may have got two emails.

  *Was another run's takeover actually established?* **Reclaimed** means yes: the row was read back
  afterwards and it was either holding another run's claim, or holding no claim at all when every
  write this run issued had come back — so something else released it. **Unresolved** means no: the
  row could not be read, or it was gone, or it still carried this run's own claim, or this run's own
  final write never answered and may itself be what settled the row. An unresolved count is a count
  of *missing evidence*, not of contention — a rising "unresolved" with "reclaimed" at zero points at
  a database connection problem, not at two runs fighting.

  *Had this run already entered the sender?* **After a send** means yes — the send call had been
  made, so a copy may be on the wire. It is not proof the message reached SMTP: if SMTP is not
  configured, or the from-address is rejected, the send call returns an error without contacting a
  mail server at all, and it is counted here just the same. **Before one** means the send was never
  called, so this run put nothing on the wire whatever the cause.

  So **reclaimed after a send** is the one that means the customer may have received two copies —
  *may*, because it rests on the send having actually reached a mail server, which is not something
  the run records: with SMTP unconfigured, or a rejected from-address, both runs can be counted here
  having delivered nothing at all. It is a duplicate that is *possible*, not one that is "likely".
  Over the life of one email the extra copies that may go out this way are capped at one: a reclaim
  restarts the stale window, but an email is reclaimed at most once, and a run that finds it stale
  again is refused and parks it instead (next item).
  **Unresolved after a send** means a copy may be on the wire but nothing establishes that a second
  one follows — it is not a duplicate report. The server log line for each row names the specific
  diagnosis behind it. None of the four leaves the email stuck: whichever run settled the row is the
  one that finished it.

- **Parked at the send cap.** If a run is still sending an email fifteen minutes after it took it,
  the next run takes the email back and tries again — which is how a copy may go out twice. That is
  allowed **once** per email. If the second attempt also stays unfinished for fifteen minutes, the
  next run does not try a third time: it sets the email to `PARKED_SEND_CAP` and leaves it alone.
  A parked email is never retried automatically. Each one writes an **ERROR** entry to the activity log
  (`email_outbox_parked_send_cap`) naming the row, the document and the recipient, and the run's
  summary line counts it.

  A parked email has been claimed twice, so up to two copies may already have been sent and the customer **may** already have one copy or two. If a delivered copy turns up after the park, the email's error text and the activity log (`email_outbox_delivered_after_park`) say so: do not release it then.
  Nothing in IMS can tell which, so check with the recipient or in your mail provider's sent log before
  you act. Then an administrator with shell access runs one of these on the server (they are dry runs
  until `--apply` is added):

  - `npx tsx scripts/email-outbox-parked.ts` lists every parked email.
  - `npx tsx scripts/email-outbox-parked.ts --row <id> --release --apply` puts it back in the queue for
    one more send. Use this only if you have established that it did not arrive.
  - `npx tsx scripts/email-outbox-parked.ts --row <id> --cancel --apply` marks it failed, so this row sends nothing more. (A separate copy can still be queued by something that
    queues the same document again, such as an invoice email replayed by accounting sync.) It also frees the document's place, so the email button can queue a fresh copy.

  Each action is written to the activity log. A released email keeps its count: if that send also
  stays unfinished for fifteen minutes, the next run parks it again without taking it back. A release
  never grants another take-back. (Ordinary retries after an SMTP error still apply, up to five
  attempts in total.)

- **Send history.** Every email also has an append-only history of what the background job did with it, kept in `email_outbox_attempts`: claimed, entered the sender, **accepted** by the mail server (with the server's message id when it gave one), rejected, outcome unknown, or suppressed/refused before anything was sent. The row's own status and error show only its latest state; the history is what answers "was a copy ever handed to a mail server?". An accepted send is recorded in its own step straight after the mail server answers, so it stays on record even if the update that marks the email Sent fails. If a recipient is suppressed after an earlier attempt was accepted, the email is marked `Sent earlier; later suppressed` rather than a plain `Suppressed recipient`. The plain label ends `(history records no send attempt)` only when the history positively shows no send; where the history is missing, unreadable or incomplete it says so, and a missing record is not proof that nothing was sent. Read a row's history on the server with `npx tsx scripts/email-outbox-parked.ts --history --row <id>`; the parked-email list shows each parked email's history too. Emails sent before this release have no history.


### Invoice email after posting

When a sales invoice has been posted to the accounting system, IMS queues the invoice email to the customer through the same outbox. It follows the rules above (one undelivered copy per order, retries, suppression). It is **not** queued for a **cancelled order**, and one that was queued before the cancellation is dropped as Cancelled when it comes to run, with the reason in the activity log; the invoice PDF copy is still saved. Each accounting entry queues its invoice email at most once, for good: if the accounting sync picks the same entry up again later (for example after a stalled run), even after the first copy was delivered, no second copy is queued. Pressing the email button yourself is not affected and can still send the invoice again. It is also refused for an order carrying store credit, until that is supported. The same applies to the invoice note written on the WooCommerce order.

### Customer e-mails in the order's language

**Settings > Sales > Customer e-mail language** (`customer_language_enabled`, or `npm run settings:set`) is **off by default**. Turn it on only once the wording has been approved.

- **Off** — every e-mail is in English, as before (apart from the import fee names below).
- **On** — the order confirmation, invoice, dispatch, part-shipment and delivered e-mails (sent by hand or automatically, direct and storefront orders) are written in the language of the order: English, German, French or Spanish, and English when the order has none or another one. The quotation e-mail is too. Subject, dates, amounts, country names and a plain-text version follow. The layout is new.
- **Logo** — the document logo (else the icon logo) from **Settings > Company** goes inside the e-mail as an inline image, on a white band above the heading; nothing is fetched from a server when the customer reads it. With no logo, or a file that cannot be read, the e-mail is sent without one.
- **Template notes** — the header and footer notes of the document templates are **not** included, because they exist only as typed. The quotation e-mail always states, in the customer's language, that a quotation is not an order or an invoice.
- **Import fee names** — in the dispatch, part-shipment, confirmation and refund e-mails that list items, an import duty or customs fee that the shop marked as such is named as on the IMS invoice ("EU import duty", "EU customs fee", "Import duty", or the same in the order's language), not by the shop's own text. This applies with the setting off too, in English. A fee the shop did not mark, and every other line, keeps its text.
- **Invoice e-mail** — an unpaid invoice states a due date, 30 days after the invoice date; a paid one states that it is paid.
- **Confirmation figures** — items, discount, delivery, VAT and store credit used are listed when they add up to the total; otherwise only the total is shown. Figures without VAT are labelled "excl. VAT". With store credit, VAT that is inside the prices is stated as the VAT of the order, not of the amount left to pay.
- **Links** — only tracking pages of the listed carriers and the universal tracker are linked; a link to anywhere else is left out and the e-mail is still sent.
- **Not changed** — the attached PDFs (English), and every staff and supplier e-mail.
- **Waiting e-mails** — the setting is read when an e-mail is sent, so e-mails already queued follow it. The subject listed for a queued e-mail stays the English one.
- **Older orders** have no language until `scripts/backfill-order-language.ts` has been run; run it before turning the setting on.

### Dispatch Email (direct orders)

Direct (non-storefront) sales orders can optionally email the customer a branded dispatch notification when the order ships. Storefront orders are excluded by this switch — the storefront (e.g. WooCommerce) sends its own dispatch email once IMS pushes tracking back, so customers are never emailed twice. IMS can send the e-mails for storefront orders itself once the owner moves them over (see the next section).

- **Opt-in** — off by default; enable in **Settings > Sales > Dispatch Email** (`dispatch_email_enabled`).
- **Trigger** — queued when the order transitions to SHIPPED (all shipments dispatched); queued at most once per order, deduped under the order row lock.
- **Content** — branded HTML email (no PDF attachment) with the order reference, the dispatched items, carrier and tracking number(s) per shipment, and a "Track your delivery" button linking to the carrier's tracking page (falls back to a universal tracker for unknown carriers).
- **Delivery** — sent through the email outbox (`SHIPMENT_DISPATCHED` kind) with the same retry/suppression handling as other queued emails.

### Customer e-mail for storefront orders (switchover step W)

Until the WooCommerce step of the switchover, WooCommerce (with its partial-shipment, AST and TrackShip plugins) sends every customer e-mail for a storefront order and IMS sends none. The setting **Settings > Sales > Dispatch Email > Customer e-mail for storefront orders** (`storefront_customer_email_enabled`, **off by default**) lets IMS send them instead. It is not live until the owner turns it on at step W, **after** WooCommerce's native customer e-mails are switched off. With both on, every customer would get two e-mails and a sent e-mail cannot be recalled.

- **It cannot be turned on too early** — the save (and `npm run settings:set`) is refused unless step W is live (`WC_WRITES_LIVE_FROM` is set and has passed) and WooCommerce's native "processing", "completed" and "refunded" e-mails are all read as off. A store that cannot be read is a refusal. Turning it off is never refused.
- **Only what happens after the switch-on** — turning it on records the time. Orders placed before it get no confirmation (WooCommerce sent it), and the dispatched, partial and delivered e-mails go out only for shipments despatched after it (a refund e-mail only for a refund paid after it); a dispatched e-mail is also not sent for an order despatched more than 14 days ago.

- **Refund e-mail** — see below.
- **Four order e-mails** — order confirmation (queued when IMS imports a recent order placed after the switch-on; an order back-filled long after it was placed is not announced; an order that arrived on hold or unpaid, such as a bank transfer, is confirmed once, when the store marks it paid, as long as it was placed after the switch-on (this includes an unpaid order IMS allocated stock to on import: the store's payment still counts as the release); an order that was ever processing, or that was put on hold later, is never confirmed again that way), dispatched (when the order reaches Shipped), partial shipment (one per shipment that leaves while the order still owes more, judged once the whole despatch report has been applied, so a report that ships every shipment gets the dispatched e-mail and no partial one) and delivered (when the order is marked Delivered; not for an order despatched more than 14 days ago).
- **Orders IMS does not confirm** — a bank-transfer (or other unpaid) order placed before the switch-on and paid after WooCommerce's native e-mails went off gets no confirmation from IMS (WooCommerce sent its order-received e-mail at the time and its processing e-mail is off). `npm run storefront:hand-send` lists the unpaid ones for information (send nothing for an unpaid order); adding `-- --natives-off-at <time> --paid-since <time>` (the time WooCommerce's e-mails went off) lists the paid ones to send by hand, and orders released in IMS with no payment reported to check first (send only if WooCommerce shows the payment after its e-mails went off). After sending, `npm run storefront:hand-send -- --mark-sent <order number> --by <name> --yes` records it (audited; `--by` is a plain name; refuses unpaid orders, including allocated ones not yet reported paid, and numbers that match more than one order) so the order is not listed again; without `--yes` it shows the matched order (number, status, placement) and writes nothing. Orders placed after the switch-on are never listed, even if the switch was turned off and back on: IMS confirms those itself (see the runbook's rollback note for payments made while the switch was off).
- **Sent once** — each e-mail is queued at most once per order (partial shipments: once per shipment; refunds: once per refund), whatever its outcome. An e-mail that ended Failed is not queued again by IMS; check the order's activity and re-send it by hand if it is right to.
- **Unknown outcome** — if the mail server may have accepted the message but its answer was lost, the e-mail ends Failed, is **not retried**, and a warning is written on the order's activity. Check with the customer before sending again.
- **Switch read twice** — when the e-mail is queued and again when it is sent, so switching it off also stops e-mails already waiting.
- **The check** — `npm run writers:check` in phase P2-W reads WooCommerce's native "processing", "completed" and "refunded" e-mail settings against this switch. It judges each e-mail on its own: each native e-mail must be off while the switch is on and on while it is off, so a mixed state fails too. A store that cannot be read fails the check, and so does the switch being on before step W. It cannot see the partial-shipment, AST and TrackShip plugins' own e-mails: switch those off by hand.

#### The refund e-mail

- **One per refund, only once it is paid.** A refund made in WooCommerce is e-mailed when IMS imports it. A refund recorded in IMS on a WooCommerce order is not paid yet: it is e-mailed when the payment is recorded (the WooCommerce refund is linked to it, or a person records the payment). A refund waiting for its payment, a chargeback and a removed payment are never e-mailed. Direct (non-storefront) orders get none.
- **Not old refunds.** Only a refund paid after the switch-on, and not more than 14 days ago. A payment recorded with only a day counts from the start of that day.
- **Who gets it for how much.** A refund with money back is e-mailed even when its net figure is zero (a refund of VAT alone). A refund imported from WooCommerce for which no amount was stated or typed states no amount, because one recomputed from its lines could be a penny off. A refund recorded in IMS states what its lines come to, also after its WooCommerce refund has been linked to it.
- **Wording.** The amount paid, the refunded items (an item refunded in price only, with no quantity, is named under "Refund relating to"), and nothing a person typed (no refund reason). Store credit is named as store credit (a WooCommerce store-credit refund is recognised only while `wc_refund_credit_note_parity_enabled` is on). "It can take a few working days to show in your account" is said only when the money went back through the payment service.
- **Language** — the order's language when **Customer e-mail language** is on, otherwise English.
- **Credit note** — the stored accounting credit note is attached when it is already there and invoice documents are published; the e-mail never waits for it.

#### Which customer e-mails IMS sends after step W, and which stay in WooCommerce

One switch (`storefront_customer_email_enabled`) covers the storefront order e-mails: confirmation, dispatched, partial shipment, delivered and refund. There are no per-e-mail switches. It does not gate the invoice e-mails (sent by an operator, or automatically after Xero posting) or the sales quote.

| E-mail | Sent by, before step W | Sent by, after step W |
| --- | --- | --- |
| Order confirmation (WooCommerce "processing order") | WooCommerce | IMS |
| Dispatched (WooCommerce "completed order") | WooCommerce | IMS |
| Partial shipment (partial-shipment plugin, AST) | WooCommerce and its plugins | IMS |
| Delivered (AST, TrackShip) | WooCommerce and its plugins | IMS |
| Customer invoice (WooCommerce "customer invoice") | IMS (operator, or after Xero posting) in every phase | IMS (operator, or after Xero posting) in every phase; WooCommerce's manual customer-invoice action stays available |
| Refund / credit note (WooCommerce "refunded order") | WooCommerce | IMS |
| Sales quote | IMS | IMS (no WooCommerce equivalent) |
| New account, password reset | WooCommerce | WooCommerce, permanently |
| Customer note | WooCommerce | WooCommerce, permanently |
| Order on hold, order cancelled, order failed (customer e-mails) | WooCommerce | WooCommerce, permanently |

Leave WooCommerce's account, customer-note and on-hold, cancelled and failed e-mails switched on.

### Email Structure

- **Header** — company logo (document logo or icon logo) with your brand accent colours
- **Greeting** — personalised greeting to the recipient
- **Body** — document-specific content
- **Header note** — from the document template, included in the email body
- **Footer note** — from the document template, included below the body
- **Company footer** — company name, address, and contact details

### Branding

Email templates use the same branding configuration as PDF documents — your logo, accent colours, and company details are applied consistently across both formats.


## Notifications administrators receive

Administrators get in-app notifications (the bell in the top bar; see [Getting Started](getting-started.md)) for conditions that need a decision. The ones that come from the scheduled checks are:

- **Invariant warnings need attention** — the daily integrity check tells admins about a short list of standing problems, but **only when one newly appears or its count rises** since the previous complete run, so you are not told the same thing every day. The list: stock above the remaining cost layers (unlayered stock), goods stranded in transit, an accounting posting that failed and is held, a refund whose credit note has not reached the ledger, a refund whose stock or revenue reversal has not reached the ledger, and a refund that still owes accounting and has to be decided by hand. Critical findings always notify. If the check hits its row limit, a separate **Invariant report was truncated** notice says the warnings were not evaluated that run.
- **A paid WooCommerce order that IMS cannot match** — after 60 retries the administrators are notified (see [WooCommerce](woocommerce.md)).
- **Pending exchange-rate orders** — an admin notification when more than 5 WooCommerce orders are queued waiting for an exchange rate.
- **Warehouse stock differences** found by the Mintsoft stock sync, when new or grown. These go to the warehouse binding's report recipients, who are also emailed (see [Warehouse (Mintsoft)](warehouse.md)).

Individual problems are also written to the **Activity** log, and failed postings and held deliveries are listed under **Sync > Exceptions**.
