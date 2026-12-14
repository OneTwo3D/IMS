# Personal-data erasure

This page says what an erasure removes, what it keeps, and where it **cannot** reach. Erasure in IMS is not total, and the gaps below are part of the feature, not omissions.

## When an erasure happens

- **WooCommerce first, IMS mirrors it.** When WooCommerce anonymises an order (a customer's request, or WooCommerce's own scheduled anonymisation), IMS detects it and erases the same order. IMS has **no separate schedule** of its own: it erases when WooCommerce does. The record shows the trigger as *mirrored from storefront*.
- **On request in IMS.** **GDPR Anonymise** on a contact (Sales > Customers) erases the customer and every order linked to them. A customer shown as the same person as other records (see [Customers](customers.md)) is erased **together with all of them**: every record of that person, and every order of each. The records are erased one after another, each completely; the list is saved before the first is erased, so if one fails the message says how many were erased and running the erasure again (from any of them) finishes the rest. The record shows the trigger as *on request*. With the storefront setting **off** (the default) this does **not** touch the storefront: erase it in WooCommerce too.
- **Anonymise through the storefront (optional setting).** In Sync > WooCommerce, *Storefront erasure request (Anonymise)* switches on a single erasure path. With it on, clicking **Anonymise** on a contact that has a storefront account or storefront orders first asks WooCommerce to run its own personal-data erasure request for that person (one request per record of a merged person). **Your click is the confirmation of identity**: the request is confirmed on your say-so and the customer is **not** emailed. WooCommerce's erasers and the o3d-privacy plugin's cross-system erasure (warehouse, helpdesk, carrier portal) then act exactly as for a customer's own request, and IMS's usual storefront-anonymisation detection mirrors it; IMS makes no separate call to those systems. IMS erases the contact locally **only after every storefront request has completed**. The dialog afterwards names the storefront request number(s); the audit row (Activity log, retained like the erasure record) holds the request id and outcome, never the email. A contact with **no** storefront account or orders is erased in IMS only, and that is recorded too.
- **If the storefront step fails.** The dialog says so and **nothing is erased in IMS**: *not sent* (the outbound-write hold is on, for example on stage), *not finished yet* (the storefront ran out of time), or *failed* (the storefront refused the user, has no erasure endpoint, or one of its erasers failed). Click **Anonymise** again to retry; the storefront request is idempotent (an open request is reused, a completed one is not run again), so a retry never erases twice. Needs the o3d-privacy plugin's `erasure-api` module enabled on the store and a WordPress user that passes both *erase_others_personal_data* and *delete_users* (an Administrator-equivalent role: core maps the first to manage_options) with its own application password entered in the same settings card.
- **Every erasure shows what it will cover.** The dialog lists the person's records (a single record is listed too) and sends that exact list with the request. If a merge, a separation or a new alias of the same mailbox appeared since the page was opened, the erasure is **refused** and nothing is erased: reload and check the list again. A record that joins the person *while* the erasure runs (for example a new order from a `+tag` address of the same mailbox) is erased with them before the request is marked finished, and an operator notice is recorded.
- **An unfinished erasure can be cancelled or narrowed (managers and administrators).** While a person erasure is unfinished, the customer page shows it. **Cancel the erasure request** (needs a recent sign-in and a reason, audited) releases merge and separate for the remaining records; records already erased **stay erased**. **Exclude from erasure** (also with a reason, audited) removes one wrongly included record that is still live, for example a reseller's address that was joined by mistake; it is never erased by that request and is not added back, **even when the erasure is running at that moment**: the request is checked before each record, so a cancel stops the run before the next record (the run reports that it was cancelled) and an excluded record is skipped. The record the erasure was requested for cannot be excluded: cancel instead.
- An order that arrives *after* its customer was erased is created already erased.
- The erasure of one customer record (and its orders) is all or nothing. If any part cannot be completed it is rolled back and reported, so there is never a half-erased order. When several records are joined as one person, they are erased one after another, so a failure can leave some of them erased and the rest untouched; the message says which, and running it again finishes.

## What is erased

Names, email addresses, phone numbers, company, VAT numbers, billing and shipping addresses, order notes and internal notes, **custom field values on the order** (free text an operator entered; the field definitions stay), tracking numbers, the storefront customer id (on the customer and on each order) and order key, and the same details wherever IMS copied them: queued and sent email addresses, the stored copies of WooCommerce and warehouse payloads, accounting payload copies, activity-log rows about the customer or order, and notifications about the order. Waiting emails to the person are cancelled.

**Order attachments.** The supporting documents attached to the person's sales orders (a purchase order, an email, a proof of address) are **deleted**, rows and files, including ones already deleted from the order page. Their content cannot be redacted, so nothing is kept. Attachments on *purchase* orders belong to suppliers and are not touched. The files to remove are recorded in the same step as the erasure, so a crash or a file that cannot be removed (a permissions problem on the server) never leaves a file with nothing pointing at it: the file stays queued, an error is logged in the activity log with the stored file names, and the daily Activity Log Cleanup job retries until it is gone.

## What is kept, for six years

Order totals, tax, lines, currency, the ledger and Xero document ids, the **issued invoice PDF** and the refund reason text. These are the legal VAT record. The invoice PDF still shows the name it was issued under.

Ledger copies keep what the ledger holds: an accounting event or sync row for a posted document keeps its contact **name** (the email is removed); one that never posted gets the placeholder name.

## What each external system still holds (the per-system verdicts)

The erasure record (Settings > **Erasure records**, administrators only) shows one verdict per system. IMS makes **no write** to any external system for an erasure.

| System | Verdict | What it means |
|---|---|---|
| Storefront (WooCommerce) | *Erased at source* | WooCommerce anonymised first and IMS mirrored it. |
| | *Not attempted* | The erasure was requested in IMS with the storefront setting off. Erase the customer in WooCommerce too. (With the setting on, IMS asked WooCommerce first and the audit row shows the request id.) |
| Accounting (Xero) | *Kept by law (accounting records, six years)* | This is a final decision, not a pending one. Xero keeps the **contact** (name and email) and the posted documents for **six years** because the law requires accounting records to be kept (UK GDPR Article 17(3)(b)). A contact's name shows on every historical invoice, so changing it would alter records that must stay intact. IMS never writes to Xero for an erasure. The erasure record shows the **delete-by date**: the end of the financial year of the latest document posted to Xero, plus six years (if the financial year end is not known to IMS, the document date plus six years). After that date the contact can be deleted in Xero by hand. Earlier records show the erasure date plus six years, which is never too early. Documents posted after the erasure carry the placeholder name and no email. |
| Warehouse (Mintsoft) | *Not written; handle by hand* | At least one of the person's orders is still **open** (sent to the warehouse, not wholly despatched, not cancelled). An order with a pending shipment, or one that has shipped only in part, is open. It still holds the name and address, and IMS will not rewrite a live warehouse order. |
| | *Cannot be erased there* | Only despatched orders: Mintsoft has no erase function. Nothing more can be done in IMS. |
| | *Not written; handle by hand* (also) | IMS cannot prove an order is gone from the warehouse: a create whose outcome was never recorded (or an old or replayed link with no proof that nothing was sent), or a cancellation the warehouse did not confirm (it answered "not found"). It is listed as **unverified**: check it there and handle it by hand if it exists. |
| | *Nothing held* | No order of this person reached the warehouse (nothing was ever sent). |
| Carrier portal (Click & Drop) | *Not attempted* | IMS has no Click & Drop integration and holds none of its data. A removal there is outside IMS. |

### Open warehouse orders: what you must do

The moment an erasure leaves open warehouse orders, the operator who ran it is warned (the dialog stays open with the count), and a notification is raised for everyone. The record lists each open order by **warehouse order number** and by its IMS order (linked to the order page). The Erasure records page opens filtered to the records that still need handling by hand when you arrive from the notification; it pages back through every older record and can find one by its request id. Open the order in Mintsoft and change or cancel it by hand. The same applies when WooCommerce's anonymisation is mirrored.

## What erasure does not reach

- **Backups.** Erasure covers the live systems. Backups, on this server and off-site, age out on their normal schedule and still contain the erased data. **Restoring a backup brings erased data back.** After any restore, repeat the erasures made since that backup was taken: keep a note of such requests outside IMS, because the records are part of what a restore replaces.
- **Order attachments already downloaded.** A copy someone saved from an order's Attachments card is outside IMS.
- **Files already downloaded.** A CSV export or invoice PDF that someone saved is outside IMS.
- **Email already sent.** A message on the wire cannot be recalled.
- **Rows that mention the person but are keyed to something else.** A free-text note on another record cannot be found by key.
- **Supplier records and the Mintsoft supplier mapping.** The IMS-supplier-to-Mintsoft-supplier links and the cached Mintsoft supplier list hold supplier-company details only (a name, a code, a contact e-mail); they hang off suppliers, not customers or orders, so an erasure neither reads nor changes them (they are not in the erasure classification, which covers the tables that reach a customer or an order).
- **Mailing suppressions.** A bounced or complained address is stored in the suppression list. An erasure **deletes** the suppression rows for the person's addresses: owner ruling. If the address bounces again it is suppressed again.

## Retention settings are not erasure

The **Data retention** settings only delete operational history or *hide* old orders, purchase orders and customers; they never erase a name or address. See [Settings](settings.md).
