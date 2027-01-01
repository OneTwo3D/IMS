# Customer invoice documents

IMS keeps the customer-facing invoice (and credit note) PDF that the accounting ledger issued, so it can show it to the
customer, attach it to e-mails and keep it as the statutory record. This page covers the read side: finding the document in
the ledger, fetching it, storing it. **Nothing here writes to the ledger or to the storefront**, and nothing here writes
`SalesOrder.accountingInvoiceId`.

## Why IMS has to go and look

The ledger document is created by another writer (the sales invoicing incumbent keeps that job in every phase), so IMS never
posts it and holds no ledger id for it. IMS finds it by its **number**, the same number the order carries from the storefront
(`SalesOrder.invoiceNumber`, the storefront's own invoice number, used verbatim). For a credit note the number is the
refund's `creditNoteNumber`.

## What it does

1. **Per-document lease first.** The document's fetch state is leased (3 minutes, taken by an atomic compare-and-set) BEFORE the ledger is read, and held through lookup, download, version promotion and the `invoicePdfPath` pointer. A second fetch of the same document answers `busy` and does nothing, so two overlapping fetches run one after the other and the later one reads the ledger as it then is: an older PDF can never be promoted over a newer one. An expired lease is a crashed holder and is taken over.
2. **The number must be unique in IMS.** The storefront's invoice number is not unique in IMS, so if any other order (or, for a credit note, refund) carries the same number the document **needs a person** and nothing is fetched.
3. **Lookup by number**, read-only and fail-closed (`lookupXeroInvoiceNumberClaim`; the credit note equivalent asks for sales credit notes only). A page that cannot prove it holds the whole answer, an answer that cannot be attributed to an organisation and a number the ledger's filter cannot express are failures, never "nobody holds it".
4. **Selection** (`claim-selection.ts`): exactly one live (authorised or paid) document is taken. A draft or submitted document, or none yet, is **waited for**. Two live documents, or a status IMS does not know, need **a person** and are not retried. A **voided** document is taken only for an order IMS holds as **cancelled** (exactly one voided and no live one); on an active order a voided invoice is waited for (the replacement is usually coming) and escalated after 14 days.
5. **The document must be THIS order's** (`order-evidence.ts`). A number does not prove it. The ledger's own record must agree with the order on independent keys: for an invoice the **total** (within 0.02, required, and the ledger must report it). The expected gross is the order's `totalForeign` PLUS `storeCreditForeign` (store credit, wallet and gift card): the import records what the customer PAID, while the invoice states the full goods value and the credit is settled against it as a payment (the importer proves lines + tax + shipping - discount - credit = total before it accepts the credit). It is derived only for an order whose credit was assessed; credit that was never assessed, or an order held for store-credit review, needs a person and **currency**, plus at least one of **reference** (contains the order's storefront or IMS order number, on token boundaries), **customer name** (normalised) and **date** (within 14 days of the order). A credit note has no gross total to compare (a refund stores net amounts), so it needs two of the three. Any mismatch needs a person and stores nothing, and the PDF is not even downloaded. **Unverified:** what the invoicing writer puts in the ledger's Reference field; the reference key is used when it matches and never required, so a store whose Reference is empty is tied by total plus customer or date.
6. **Download** the PDF (`Accept: application/pdf`) BOUND to the organisation and connection generation that answered the lookup (the download is refused before it is sent if either changed), then **re-read the document** and require that the same connection answers and that its id, status, total, currency, customer, reference, date and last-modified stamp are unchanged and it still passes selection and the order evidence. A change between the check and the download discards the bytes and the next pass starts again. A document therefore costs three GETs (lookup, PDF, re-read). The PDF is validated before it is kept: starts with `%PDF-`, ends with an end-of-file marker, at least 200 bytes, at most `INVOICE_DOCUMENT_MAX_BYTES` (default 10 MB). A login page or a truncated download is refused and retried.
7. **Store and publish** (nothing goes through a mutable file). The bytes are written to an immutable, hash-named file `INVOICE_PDF_STORAGE_DIR/documents/<order id>/<sha256>.pdf` and a `SalesOrderInvoiceDocument` row records the version (ledger id, number, status, SHA-256, size, path, fetched at). **Promotion is one database transaction whose first statement checks the lease token**: it sets the new row current, supersedes the previous one and points `SalesOrder.invoicePdfPath` (kept only as a compatibility "an invoice exists" marker) at the new file. An expired holder fails that check and publishes nothing, and because files never change only the row decides what is served. A re-issued or amended document is a new row; the previous file stays.

Every ledger call is a GET through the connector's own request path, so its minute and daily budget, egress authorisation and tenant pinning apply. A document costs at most three GETs.

## How the PDF is read

Every reader (the customer download route, the staff routes, the invoice e-mail) resolves the order's CURRENT document row and streams its hash-named file (`loadCurrentInvoicePdf`). The bytes are hashed on the way out and must equal the row's SHA-256: a missing or altered file is **not served**, and the document is made due for a re-fetch. An order with no document row (an invoice IMS posted itself) falls back to the legacy flat file; once a row exists the flat file is never read. The sweep also verifies stored files on a rolling scan (100 per run, cursor in `invoice_documents_integrity_cursor`) and makes a bad one due. A crash between the file write and the promotion leaves a file with no row: nothing is current, the orphan is never served, and the next sweep fetches the document again.

## The order changes under a stored document

The importer can correct an order's invoice number while no ledger invoice is linked, and the ledger can void a stored invoice. Both are handled on the READ and the PROMOTION:

* A document is served only while its number equals the order's CURRENT invoice number; a document fetched under the old number is not served and is made due, and the sweep fetches the one under the corrected number.
* Promotion takes a share lock on the order row, re-reads the fields the document was judged against (invoice number, status, total, store credit, customer, currency) and aborts, discarding the bytes, if any moved while the three GETs were in flight.
* A recheck that finds a **positive ownership conflict** on the stored document (the ledger states a total, currency, customer or order reference that contradicts the order, or another IMS order carries the same number) withdraws it the same way and asks for a person; missing information (the ledger did not state a total, currency or customer) and an unanswered recheck do NOT withdraw: the stored PDF stays. A person's review (`releaseInvoiceDocumentForReview`) puts the document back for the next pass, and it is served again only if that pass validates it or a replacement is promoted.
* A recheck that finds the current document **voided on an order that is not cancelled** marks it **withdrawn**: bytes and history stay, no customer-facing reader serves it, staff can still open it (labelled `-WITHDRAWN`, header `X-Invoice-Document-Status`), until a valid replacement is promoted.

## The order changes after a document is stored

Each stored document carries a fingerprint (a hash) of what it was judged against: customer, currency, gross total including store credit, cancelled or not, order numbers and invoice number. A customer read compares it with the order as it is now; on a difference the document is not served to the customer, it is made due for a re-fetch (which re-judges it and refreshes the fingerprint), and staff can still open it, labelled.

## Number collisions and the database reset

* The storefront's invoice number is not unique in IMS. "No other order carries this number" is checked before a fetch, again **inside the promotion transaction** (a collision arriving mid-fetch promotes nothing), and by **every customer read** (a collision after storage means the document is not served to the customer, the fetch state is set to needs-attention, and staff can still open it, labelled). The probe is one lookup on a `lower("invoiceNumber")` index.
* **Database reset.** Stored documents are a statutory record, and their foreign keys to orders and refunds are RESTRICT, so a reset that reached the order delete with documents present would fail midway after earlier deletes had committed. The reset (Settings, any level) therefore asks first, before the confirmation code is spent and before anything is deleted: with stored documents on a database that is not declared disposable it **refuses** with a message; on a database declared destroyable (`npm run db:stamp-scratch -- <database>`, the repository's one declaration of that) it deletes the fetch states and documents ahead of the orders and refunds. The stored files on disk are not removed by a reset. **The reset holds a registered advisory lock EXCLUSIVE (session-scoped, on a pinned connection) from before the preflight until its last delete**, and the promotion of a fetched document takes the same lock SHARED (try form) as the first statement of its transaction; the sweep and the lazy fetch skip while the reset holds it. The guarantee does not rest on that pinned connection alone: the sales-deletion stage of the reset is ONE transaction that takes a second, transaction-scoped exclusive key and re-runs the document verdict inside, a promotion takes BOTH keys shared, and `assertHeld` between the reset's stages stops it as soon as the pinned connection (and its session lock) is lost. The earlier stages (email, WMS, stock sync, stock ledger, payments) commit one by one as they always have, so a reset that stops part-way leaves those deleted and the rest untouched; every stage is idempotent and running the reset again completes it. So a document either committed first (the preflight sees it and refuses, or deletes it on a disposable database) or is not stored at all: a reset can never meet a document appearing between its preflight and its deletes.

## Amended documents: rechecks

The ledger can amend or re-issue a document after IMS stored it, so a stored document is looked at again **1 day, then 7 days, then every 30 days** after the last look (the next time is on the document's fetch state). The sweep picks due rechecks up (they are not limited to the floor date, and a quarter of every run, at least one slot, is reserved for them so a backlog of new orders cannot starve them; unused slots roll over), and the customer download route looks again, on the first request after one falls due, before it serves (setting `invoice_documents_lazy_fetch_enabled`; the stored PDF is served if the ledger cannot be asked). This look-again is the one place a customer's click still reaches the ledger inline; it concerns a document IMS already holds. A changed document (different hash) is promoted by the versioning rule above; a recheck that cannot get an answer leaves the stored version in place and never escalates a "missing" document.

## The four order kinds

Paid orders, store-credit orders and cancelled orders are fetched the same way, except that a voided document is accepted only for a cancelled order (see above). Credit notes are separate documents tied to their refund (`refundId`) and are fetched only when `invoice_documents_credit_notes_enabled` is `true`. **Unverified:** that the number the ledger's credit note carries is the refund's `creditNoteNumber`, and that the ledger serves a credit note as a PDF. Until both are confirmed against the real tenant a credit note is simply not found and waits, then escalates; nothing wrong is stored.

## When it runs

* **Sweep** (`invoice-documents`, off by default, every 15 minutes when on): fetches for WooCommerce-linked orders created at or after the date in setting `invoice_documents_sweep_floor`. **With no date it fetches nothing for new orders** (customer-requested documents are still fetched while the on-demand setting is on). At most 20 documents per run; it stops at once when the ledger refuses or rate-limits, and after three failures in a row.
* **On-demand fetch** for historic orders (`invoice_documents_lazy_fetch_enabled`, off by default; see *Historic orders: the on-demand queue* below): a customer's first click on an order IMS holds no PDF for QUEUES the fetch and is answered "preparing" (reachable from the storefront only once the helper plugin shows its button for flagless orders: the shipped plugin does not); this sweep does it, a few per run and ahead of the floor work, whatever the order's date. There is no bulk backfill.

## Waiting, backoff, attention

A document the ledger does not hold yet is retried after 10 minutes, 30 minutes, 2 hours, 6 hours, then daily. Missing for 14 days, still returned by the ledger without a document Type after 14 days (the document is refused, so it never reaches the customer), ambiguous in the ledger, or an unaskable number: the fetch state becomes **needs attention**, an `invoice_document_needs_attention` WARNING is written to the activity log for the order, and the sweep does not retry it. The cron run result reports the totals (`needsAttentionTotal`, `pendingTotal`).

## Retention and backup

A statutory record, kept six years. **Nothing in IMS deletes a document row or a stored file** (pinned by `tests/invoice-documents/retention.test.ts`); a retention job is an owner decision. The storage directory **must be in the backup set**, restored with the database (see installation.md). The tables are `MUST_BE_EMPTY` for a first load.

## Historic orders: the on-demand queue

About 14,000 historic orders have no stored document and are **not** fetched in advance: that would spend the whole of the Xero client's 950-calls-per-rolling-day limit for many days. Instead the first customer click queues one fetch.

1. The helper plugin (or a signed request) asks for the order's PDF. After the usual checks (connector enabled, signature, fresh window, the one-time nonce spent, the caller proved to own the order) the route finds no stored PDF.
2. With `invoice_documents_lazy_fetch_enabled` on, IMS **queues** the fetch: it marks the document's fetch state (`customerRequestedAt`) and answers **HTTP 202** `{ "status": "preparing", "retryAfterSeconds": 900 }` (also in `Retry-After`, with `X-IMS-Invoice-Status: preparing`). The click does not reach the ledger. With the setting off the answer is the 404 it always was.
3. The `invoice-documents` cron takes queued requests first (at most 5 per run, oldest first), whatever the order's date and even with no sweep floor, runs the ordinary read-only fetch (lookup by the Xeroom number, download, re-read) and stores the document.
4. A later click finds the stored PDF and is served it.

* **De-duplicated.** One fetch state per document and a compare-and-set on `customerRequestedAt`: any number of clicks, concurrent or repeated, queue once and write one activity row (`invoice_document_requested`).
* **Rate limited and bounded.** At most `invoice_documents_lazy_daily_cap` new requests per UTC day (default 60) and `invoice_documents_lazy_outstanding_cap` waiting at once (default 60); past either the route answers **429** with `Retry-After` and queues nothing. The two counts and the claim run under one advisory lock, so a burst of first clicks on different documents cannot exceed either cap. Each document costs at most three ledger reads, so the default daily cap is at most 180 of the 950-call rolling day (under 20%); the sweep also leaves queued requests waiting while fewer than 600 of those calls are left. A request the ledger never answers follows the fetch backoff and needs a person after 14 days, after which a click is answered "not available".
* **Nothing is queued** for an order with no invoice number, for a document already stored (a recheck is the sweep's job), or for one that needs a person.
* **Flag-less historic orders.** IMS writes `_ims_invoice_pdf_available` only for an order that has a stored document and writes nothing to historic orders in bulk, so such an order has no helper-plugin button, and the plugin's own check refuses the request before it reaches IMS, until the plugin shows one for orders carrying the old invoice number (`_wcpdf_invoice_number`, the number IMS reads). IMS answers those orders through the same endpoint now. The contract is pinned in `tests/fixtures/woo-helper-invoice-contract.json`.
* **Invoice numbers.** During the parallel phase the numbers are the invoicing incumbent's, used verbatim; IMS mints nothing.

## Credit note download (customer)

`POST /api/shopping/[connector]/credit-note-pdf` is the invoice route's twin for a credit note, which is its **own document** (never the invoice). The request is the invoice request plus `externalRefundId` (the storefront's refund id), signed with the same secret and checked in the same order: connector enabled, bounded body, HMAC, fresh window, one-time nonce, and the proof that the caller owns the **order**. The refund is then looked up by its storefront id **inside the proved order**; a refund of anyone else's order is "not found" (404) and is never loaded, queued or served. The reader (`loadCurrentCreditNotePdf`) applies the invoice reader's refusals (withdrawn, order changed since the document was judged, number shared by another refund, bytes not matching the stored hash) and has no legacy fallback. A credit note not yet stored is queued exactly like an invoice (same caps) and needs `invoice_documents_credit_notes_enabled`. The number a credit note carries in the ledger is unverified (see above).

## The invoice e-mail

The `INVOICE` customer e-mail (manual **Email PDF** and the queued invoice mail; ownership row `customer-email.invoice`) attaches the invoice IMS renders itself **while `wc_invoice_document_enabled` is off**, as it always did. With it **on**, it attaches the stored ledger PDF, through the reader the customer download uses, so the customer is never mailed a different rendering of the number. If IMS holds a stored document it will not serve right now (withdrawn, order changed, number shared, file missing or altered), the mail is not sent with a rendering of its own: it fails and stays queued for the next attempt. An order with no stored document and no legacy file keeps IMS's own rendering. The `ACCOUNTING_INVOICE` kind (the invoice IMS posted itself) always attached the stored PDF and is unchanged.

## Publishing to the storefront (publish side)

Once IMS holds a document it can serve, the storefront's My Account still has to be told to show the download button. The storefront's helper plugin shows the button when the order meta `_ims_invoice_pdf_available` is `yes`; the PDF bytes never go to the storefront (the plugin asks IMS for them when the customer clicks). Publishing is the ownership-map operation `woocommerce.order.invoice-document`, driven by the outbox operation `woocommerce/order.invoice-document`.

**It is OFF.** Nothing is scanned, queued, claimed or written unless the setting **`wc_invoice_document_enabled`** is exactly `true` (unset, empty or anything else is off; writers:check reports the operation as switchable by this setting). Turning it on does not by itself write anything to the storefront either: every write also meets the existing producer-side hold (see below).

* **Scan.** The `shopping-webhook-inbox` cron (which already drains the other storefront jobs) scans, while the setting is on, for current INVOICE documents of storefront-linked orders that are not withdrawn and whose order has no flag marker yet, and queues one job per (order, document) through the producer seam. Documents stored by the sweep, by a customer's first click on a historic order, or before the setting was turned on are all found this way, and a lost enqueue heals on the next pass. Orders created before the storefront's live-from instant are never queued: they are not IMS's to publish.
* **Hold.** While the producer-side hold stands, a queued job is a shadow (a record, no row), the drain claims nothing and spends no attempt, and the transport barrier (`wcPut`) refuses anyway. A job queued before the destination went live is refused again at the last check before sending.
* **Attempt.** Fenced like the other storefront jobs (deadline, row ownership, writer-side cut-off) and, immediately before the PUT, **IMS must still hold a document it would serve to the customer** (`loadCurrentInvoicePdf`): a withdrawn, order-changed, number-shared, missing or altered document writes nothing and is retried. A held, rejected or unconfirmed write is a retry (8 attempts, then Sync > Exceptions); the only successes are written, already published, and an order that no longer has a storefront link.
* **Marker.** After the storefront accepts the PUT, `InvoiceStorePublication.flagDocumentId` / `flagWrittenAt` record it. A repeat for the same document sends nothing. The PUT is an absolute value, so a lost marker costs one harmless repeat.
* **Not undone.** IMS does not clear the flag when a document is later withdrawn: the customer route refuses to serve it, so the button answers "not available". Clearing the meta (rollback) is a manual step.

**The invoice note** (`woocommerce.order.invoice-note`) is a separate operation and writer. It still exists only for an invoice IMS posted itself and is not triggered for an invoice the incumbent posted. It is now written at most once per ledger invoice id (`InvoiceStorePublication.noteInvoiceId` / `noteWrittenAt`): before the marker, a failed or held meta write made the whole call fail and the queue retried it by posting the note again. It no longer writes the download flag; the note follow-up never writes the flag: only the guarded job does, and only for a stored document, so an invoice IMS posted itself (flat file, no document row) gets no flag from this change.

## Switchover procedure

The order of operations at the switchover (IMS live first, the old invoice plugin off right after, the duplicate-button overlap accepted), verification and rollback (flip `wc_invoice_document_enabled` to false and clear the meta) are in [ops/invoice-documents-switchover-runbook.md](ops/invoice-documents-switchover-runbook.md).

## The helper-plugin contract

What the helper plugin reads from an order and sends and expects from IMS is pinned from both sides by `tests/connectors/woo-helper-invoice-contract.test.ts` against `tests/fixtures/woo-helper-invoice-contract.json` and the plugin's source in this repository (the plugin itself is not changed by IMS work). Edit the plugin or IMS and the fixture together.


## IMS's own invoice PDF

Switch `ims_invoice_pdf_enabled` (ADMIN, off by default, `npm run settings:set`). Off, everything above is unchanged. Turning it on records the
start instant (`ims_invoice_pdf_started_at`). Credit notes have a switch of their own (below).

**Which invoices.** Those posted at or after the start instant: for an invoice IMS posted, the time the post was confirmed; for one another
system posted, its invoice date in Xero (a day, so the start day counts as after). Invoices posted before keep Xero's PDF. Once an order is
marked as IMS's (`invoice_document_fetch_states.source`), it stays so also after the switch is turned off: its PDF is never replaced by Xero's.

**How it is made.** IMS reads the posted entry back from Xero (one read) and renders its number, lines, VAT, total and exchange rate with the
order's language and addresses. Rates come from the stored Xero tax-rate list, reverse charge from the tax type the entry was posted on. The
facts are stored with the version (`facts`), so editing a tax rate later never changes an issued invoice. The posting follow-up that used to
download Xero's PDF makes the document instead, and the invoice e-mail is queued only once it is stored. The e-mail, the staff download and the
storefront download serve that document or nothing.

**Nothing is stored** and a warning is written to the activity log (`invoice_document_needs_attention`) when the entry's number, currency,
total or VAT differ from the order's, when its lines do not add up, when the rate of a line cannot be told, for an order with store credit, for
an IOSS or VOEC order whose VAT line names no single rate (mixed rates are not supported), for a DDP entry that states VAT on its lines, and
for a UK sale with VAT in a currency other than pounds ("UK sale in another currency: a person must check ..."). Put the cause right and retry the failed `INVOICE_PDF` row, or release the document.

**Versions.** A changed entry, language or address makes a new version; the previous one is kept. The download name carries `-v2`, `-v3` and so
on. A payment alone makes none. A voided or deleted entry withdraws the document, also on a cancelled order.

**Wording.** `doc.thanks` (invoices only), the due date on an unpaid invoice, and the VAT sentence of the case: none for a UK supply; its own text for IOSS,
VOEC, DDP and reverse charge; the zero-rated export text for an EU business and for any other export. Free notes and terms, which exist in one
language only, are left out. The owner approved the VAT sentences on 1 January 2027 after a check against official sources. Invoices and credit
notes say the same, except for the scheme sentences, which on a credit note say nothing about a delivery still to come: IOSS and VOEC keep
only that VAT was charged at the sale, and DDP says only that the goods were sold delivered duty paid.

**What the schemes print.**

* **IOSS and VOEC:** the one scheme VAT line of the entry is shown as the VAT of the goods and delivery, per rate. The registration numbers are
  never printed. No VAT figure in pounds is printed on any document.
* **IOSS invoice not in euro:** one further line beside the totals, the goods value without VAT in euro. It is the figure the shop recorded at
  the sale (`_o3d_ioss_threshold_value`, kept in the order's regime stamp as `euVatRegimeBasis.scheme.pluginFx`, pair "GBP>EUR" = euro per
  pound). Nothing is converted by IMS: where the shop recorded nothing, its figure covers only some of the goods (lines with no gift-card flag
  left out), or the entry's goods are no longer the goods it was recorded for (the
  lines with a product code and the discounts), the line is left out. Never on a credit note.
* **DDP:** the scheme line is not VAT of the sale. Goods and delivery are printed at 0% with VAT 0, and the amount is a line of its own,
  "Import VAT and duty, paid for you", with no rate and VAT 0. It is still compared with the order's tax exactly as before. The totals then
  read: goods and delivery without VAT, VAT 0% on it, the import VAT and duty, the total. Where the order also carries landed-cost fees
  (import duty, customs fee: order lines with `wclcFeeKind`), each keeps its own line (named by its kind, below), the scheme line then reads "Import VAT, paid
  for you", and the total "Import VAT and duty, paid for you" is all of them together.

**Landed-cost fee names** (every VAT case, invoices and credit notes). A line whose order line records `wclcFeeKind` is named by the
document, not by the shop's fee text: `duty_flat` "EU import duty", `uhf` "EU customs fee", `duty_fee` "Import duty". A fee with no kind, or
one this build does not know, keeps the text it has; so does a text that order lines of different kinds share. A credit note line finds the
kind through the refund line's order line; without that link nothing is guessed from the wording. Only the printed name differs: the figures
and what is sent to Xero do not.

**The DDP totals** call what stands beside the import charges "Goods" (or "Goods and delivery") only when it is goods, delivery and discounts.
With anything else among it (a gift card, by the order line's mark or else the product's; another fee; a rounding or adjustment line; an item
no order line shows) the label is "Total before import charges".

Labels for the DDP line and totals, the fee names and the euro figure are in the order's language with English beneath. A version already
stored is kept as issued: its stored facts hold neither, so a new name alone re-issues nothing.

**Before switching on.** The `invoice_documents` cron and its sweep floor must be set, or invoices another system posted are made only when
someone asks. **Before rolling back** to a release without the switch, turn that cron off, blank `invoice_documents_sweep_floor` and switch
`invoice_documents_lazy_fetch_enabled` off: the older release does not know the mark and its recheck would put Xero's PDF in place of IMS's.

**Erased customers.** An issued IMS invoice is a statutory record, kept like the stored Xero PDFs: the erasure does not touch the stored PDF or the
facts it was rendered from (retention: six years). After an erasure IMS keeps that version as issued, whatever the order or the entry then says;
a missing or damaged file is rendered again from the stored facts only. A voided or deleted entry still withdraws it. If the customer was erased
before IMS had made the invoice, none is made: the activity log says so once and nothing is retried.

## IMS's own credit note PDF

Switch `ims_credit_note_pdf_enabled` (ADMIN, off by default, `npm run settings:set`), independent of the invoice one. Off, nothing changes.
Turning it on records the start instant (`ims_credit_note_pdf_started_at`). Credit notes posted at or after it are IMS's (for one another
system posted, by its Xero date, a day), and so is a refund made after it that is not posted yet. Earlier ones keep today's behaviour. The
mark is never taken back, and such a credit note never falls back to the ledger's PDF.

**How it is made.** As the invoice is (above), from the posted credit note read back from Xero: straight after IMS posts it, and otherwise by
the `invoice_documents` sweep, which also retries and rechecks it, whatever `invoice_documents_credit_notes_enabled` says. The sweep picks
credit notes by when they were posted, so a refund made before the start and posted after it is included. A failure straight after posting is
written on the order as a warning. The stored note is withheld if the order is later given store credit or held for store-credit review, and a
corrected invoice number is printed when it is rendered again. A refund linked to a credit note IMS has
no record of posting is not decided by the refund's date: IMS reads the ledger's credit note date first and renders nothing until it has it
(the sweep retries). One dated before the start is left to Xero, whose PDF is fetched only if `invoice_documents_credit_notes_enabled` is on. The document names
the invoice it corrects. A product line is named by the order's line in the customer's wording, delivery and discount by the document, and
anything else as "Adjustment": **no text a person typed for the refund, and not its reason, is printed**.

**Nothing is stored** and the activity log warns, as for an invoice, when the entry's number, currency or total differ from what IMS sent to be
posted (for one IMS did not post, from what the refund's lines come to), or what it states without VAT (a rounding line apart) differs from
the refund; also for an order with store credit or without an invoice number. A credit note Xero refused is not posted, so there is never a
customer document for it.

**Staff.** The **PDF** link on the refund serves the stored document. Until there is one it shows a **Draft Credit Note** drawn from the queued
payload or the refund, without the reason. That draft is not for the customer.

**Refund e-mail.** The stored credit note is attached (whether or not documents are published to the shop); if there is none yet the e-mail goes
without it. The e-mail never waits.

**Versions, voiding, erasure** are as for the invoice.

**Before switching on.** Set the `invoice_documents` cron and its sweep floor: without them a credit note that could not be made at posting is
not tried again. The Xero fields read from `CreditNotes/{id}` are assumed and still to be checked in a
demo company. **Before rolling back** to a release without the switch, follow the invoice steps above.
