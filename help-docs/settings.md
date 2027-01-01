# Settings

Settings are organised in the sidebar by function: **Company**, **Inventory**, **Sales**, **Purchasing**, **Accounting**, **Users**, **Backup & Restore**, **Erasure records** and **System**. Settings are for administrators. **Accounting** only appears when the accounting integration is enabled. Connector credentials and sync screens are not under Settings: they are on the **Integrations** item in the sidebar (which itself only appears once at least one integration is switched on in **Settings > System > Plugins**).

Some changes are sensitive (users, backups and restores, connector credentials, the mail server, the Public App URL, the TrackShip API key, activity-log retention, database reset). When you make one, IMS may ask you to confirm it is you: a **Confirm it's you** box asks for your password (and your authenticator code if you use two-factor authentication). Destructive actions also open a confirmation box, which can ask you to type a name or tick a box saying you have checked the other system. See [User Management & Security](user-management.md).

## Company Settings

Found at **Settings > Company**, this is where you configure your organisation's core details and branding. The page has five tabs: **Company Details**, **Branding**, **Numbering**, **Email** and **Documents**.

### Company Details

- **Company name** and **legal name**
- **VAT number** and **company number**
- **Address** (used on documents and invoices)
- **Contact information**
- **Timezone** — the organisation's timezone (for example `Europe/London`; the list is every timezone your browser supports). Dates and times across the app and on documents are shown in this timezone, so everyone sees the same times whatever their own computer is set to. If it is left blank, `Europe/London` is used. Set it once during setup (it is also a field of the Company step of the setup wizard).
- **Base currency** — set this once during initial setup. After live data exists, changing it requires a database reset.

Base-currency amounts throughout the app use the configured currency's display style, including whether the symbol appears before or after the amount.

### Logos

Upload two logos for use across the system:

- **Icon logo** — a square image used in the sidebar and on the login page
- **Document logo** — a rectangular image used in PDF headers (invoices, sales orders, etc.)

### Branding

Customise the look of the application and your documents:

- **Primary colour** — the title bar colour on PDF documents
- **Accent colour** — table headers and highlights on PDF documents

A live preview updates as you adjust colours, so you can see the result before saving.

### Document Numbering

Found on the **Numbering** tab. Two parts work together.

**Prefixes.** The table at the top sets the prefix each document type starts with (for example `SO-`, `PO-`, `INV-`, `CN-`) and the prefixes of the shopping connectors. Until you set a pattern (below), IMS numbers documents with the defaults:

| Document type | Default number |
|---|---|
| Sales order entered by hand | `SO-20261117-A7X2` (prefix, date, four random characters) |
| Purchase order | `PO-20261117-K3B9` (prefix, date, four random characters) |
| Credit note | `CN-2026-00001` (prefix, year, a counter that starts again each year) |
| Shipment | no number |

**Number patterns.** The card below the table lets you set a pattern and a counter for each document IMS numbers itself: **sales orders entered by hand, purchase orders (and freight orders), credit notes and shipments**. A pattern is plain text (letters, digits and `- _ . / #`) with these tokens:

| Token | Gives |
|---|---|
| `{YYYY}` / `{YY}` | the year, four or two digits |
| `{MM}` / `{DD}` | the month / the day, two digits |
| `{SEQ}` | the counter exactly as it is: `7`, `42`, `1043`. **Never padded.** |
| `{SEQ:n}` | the counter padded with zeros to n digits (1 to 12): `{SEQ:5}` gives `00042`. A longer number is not cut. |
| `{RAND:n}` | n random letters and digits (1 to 8), for documents that are not numbered in sequence |

A pattern must contain `{SEQ}` or `{RAND:n}`. Examples: `ORD-{YYYY}-{SEQ}` gives `ORD-2026-1`, `ORD-2026-2`, and so on; `PO{YY}{MM}-{SEQ:4}` gives `PO2611-0001`.

- **Next number.** The card shows the next number the pattern will give, updating when you leave the box, before anything is saved. A random part is shown as a sample.
- **The counter restarts with its period.** A pattern with `{YYYY}` or `{YY}` counts from 1 each year, with `{MM}` each month, with `{DD}` each day; without a date token there is one counter for ever. A period that already holds documents carries on after the highest number in it.
- **Changing a pattern never renumbers a document.** Only documents created afterwards use it. The counter carries on, so a change from `ORD-{SEQ}` to `SALE{SEQ:4}` after `ORD-12` gives `SALE0013`.
- **A failed save can leave a gap.** A sales order or purchase order takes its number just before it is saved; if the save then fails, that number is not used again, so the sequence can skip a number. Credit note numbers have no gaps from failed saves.
- **Taken numbers are skipped.** If the next number is already used by another document of that type, IMS takes the next free one. If 1,001 numbers in a row are taken it refuses, and the message tells you to move the counter past them.
- **Set next number.** Type the number you want the next document to get and press **Set next number**. You can move the counter forward as far as you like. You cannot go back to or below a number already in use: IMS refuses and names the highest one in use.
- **Emptying a pattern** and saving returns the type to its default (above). **Shipments** carry no reference until you set a shipment pattern; a shipment that is re-planned before it is picked is replaced and takes the next number, so shipment numbers can have gaps.
- The number is minted once, stored on the document, and read from there everywhere: the PDF, the warehouse and the accounting system (a credit note's number is the one sent to Xero) all show the same value.
- Needs the **Settings > Company** permission.

**Not configurable here.**

- **Sales invoice numbers.** Xeroom owns sales invoices, so the card lists them as owned by Xeroom and read-only, and IMS does not change how they are numbered. The invoice prefix in the table above is unchanged and applies only to invoices IMS itself numbers for orders entered by hand.
- **WooCommerce order numbers.** An order imported from WooCommerce keeps the storefront's order number (with its connector prefix) and is never renumbered. Its invoice number is the storefront's own.

### Email / SMTP

Configure outbound email for sending documents and notifications:

- **SMTP host**, **port**, and **security** (TLS/SSL)
- **Credentials** (username and password)
- **From name** and **from email address**
- **Reply-to address**

Saving these settings needs a recent sign-in: you may be asked to confirm it is you.

Use **Test SMTP** to send a test email to the **Test Email Recipient** (pre-filled with your own address) using the values currently typed on the screen, before you save them.

### Department Emails

Set dedicated email addresses for each department. These appear on the relevant documents:

- **Sales email** — shown on invoices and sales orders
- **Purchases email** — shown on purchase orders and RFQs
- **Support email** — for general enquiries

### Document Templates

Configure templates for seven document types:

- Sales Order
- Purchase Order
- Invoice
- Packing Slip
- Credit Note
- RFQ (Request for Quotation)
- Manufacturing Order

Each template supports:

- **Header note** — text displayed at the top of the document
- **Footer note** — text displayed at the bottom of the document body
- **Terms & conditions** — printed on the document
- **Custom page footer** — appears at the very bottom of each page
- **Show logo** toggle
- **Show VAT** toggle
- **Show payment terms** toggle

Use the **PDF preview** and **Email preview** buttons to see how your template looks with sample data. Previews open in a new tab.

## Inventory Settings

Found at **Settings > Inventory**, this section includes:

- **Warehouses** — create and edit warehouses, default sales/returns warehouses, and store-sync eligibility when a shopping connector is enabled. A warehouse's **Type** can be Standard, Quarantine or Restock; with the condition check on returns switched on (an administrator switch; status under Sales Settings), a Quarantine warehouse holds unsellable stock and cannot be marked available for sale, synced to the store, made the default or default return warehouse, or offered for purchase orders. Changing a warehouse to Quarantine is refused while it has open sellable work (whatever the switch), and changing a quarantine warehouse to another type is refused while it holds stock (switch on) **There is exactly one default return warehouse.** Ticking **Default return warehouse** on a warehouse clears it on every other one in the same save (the Activity Log records who changed it and which warehouses lost the flag), and the database refuses a second one. Returned goods belong in a Quarantine warehouse (inspected first, then moved on to Restock) or a Restock warehouse; a quarantine warehouse flagged as the default return warehouse conflicts with the condition check on returns (the switch refuses to turn on while it is; the readiness report warns about it, on or off): keep the switch off, or make a Restock warehouse the default before turning it on. Saving a warehouse in a way that leaves no active default return warehouse shows a warning. The go-live readiness report blocks when none is set, when the flagged one is inactive, and warns when it is neither of those types. A WooCommerce refund with returned quantities restocks into it; with none set nothing is restocked and no cost of goods sold is reversed (see *Refunds* in the WooCommerce help).
  - **Available in Purchase Orders** (on by default): turn it off for a location that must never receive bought-in stock, such as a dropship, quarantine or virtual location. A warehouse with it off is left out of the destination warehouse list on purchase orders and of the warehouse list in **Receive Goods**, and IMS refuses it as a destination or receipt location with a message naming the warehouse (this includes the draft POs made from Reorder Planning and imported purchase orders). The warehouse list shows an amber **Restricted** tag beside it. A purchase order that already points at the warehouse keeps working: you can still edit it with that destination left as it is, and you can still receive it into that warehouse, with a warning. Receipts that come from the warehouse system itself (a Mintsoft ASN book-in) are not affected by this setting, because the warehouse decides where those goods land. Existing warehouses are unchanged until you turn it off.
- **Goods-in warehouse** — the warehouse where received stock waits until it is sorted. Off until you choose one: with "Not set" the **Goods in** page under Stock Control only explains this. The warehouse must be active, not available for sale, not synced to the store, available for purchase orders and not run by a 3PL; otherwise the save is refused with a message naming what to change. While a warehouse is the goods-in warehouse, editing it to break one of these (or deactivating it, or binding it to the 3PL) is refused until you choose another goods-in warehouse. If it was changed some other way, the Goods in page and this setting say what to fix. Needs the Settings permission. See [Stock Control](stock-control.md#goods-in-sort-received-stock).
- **Adjustment reason for scanned returns and booked arrivals** (same card as the goods-in warehouse) — choose one to switch on booking returns. If goods booked in on the scanner, or with **Book arrival**, come back without a refund, IMS books their value to the account of this reason. It must be active, able to add stock and have an account; the save is refused otherwise. **Returns are off on the scanner, and Book arrival is unavailable, until it is chosen.** Needs the Settings permission (administrators). See [Returns on the handheld scanner](stock-control.md#returns-on-the-handheld-scanner) and [Book arrival](stock-control.md#book-arrival-a-return-that-reached-the-returns-warehouse).
- **Write-off reason for missing purchase order units** (same card) - choose one so that units a supplier billed but never delivered can be written off when you [close them on the purchase order](purchasing.md#close-missing-units-of-one-line). IMS books their value to the account of this reason. It must be active, able to reduce stock and have an account other than Stock in Transit; the save is refused otherwise. Until it is chosen, missing units can be closed for a supplier refund but not written off. Needs the Settings permission (administrators).
- **Product Categories** — manage the reporting category tree. Add top-level categories or sub-categories under any node; rename inline; move a subtree under a new parent (cycles are prevented); delete a node to promote its children one level up and reassign its products to the parent. The same leaf name can be reused under different parents — for example `Apparel > T-Shirts` and `Promo > T-Shirts` are distinct. WooCommerce product sync mirrors the WC category tree into this list automatically, so connected stores stay in step without manual entry. On a shop with translations (Polylang) the list holds the shop's source language only, English by default; see the WooCommerce help page, "Shops with translations".
- **Stock adjustment reasons** — define selectable reasons for manual stock adjustments. Each reason has a **Stock effect**: **Reduces stock**, **Adds stock** or **Both** (the default). Reasons set to **Adds stock** are left out of the scrap lists on the Goods in page and the handheld scanner, and a write-off using one is refused; the scanner's stock change also refuses a **Reduces stock** reason for raising stock and an **Adds stock** reason for lowering it. Adjustment screens in IMS list every active reason. After upgrading, an existing reason called "Found stock" is set to **Adds stock**; check the others.
- **Accounting mapping** — when an accounting connector is enabled, each adjustment reason can be linked to an account code
  - A setting, `stock_adjustment_reason_cost_required`, is off by default (not yet switched on); it is an ADMIN system switch with no settings screen, set with `npm run settings:set` (see Stock Control). Once the owner turns it on, every stock adjustment needs an active reason, a valued adjustment is refused while its reason has no account, and a stock count with no variance reason chosen uses the active reason named **Stock count**. See [Stock Control](stock-control.md#reason-and-unit-cost-required-not-yet-switched-on).
- **Return reasons** — the list of reasons an operator can pick when processing a refund (for example *Arrived damaged*, *Wrong item sent*, *Changed mind*). Each reason has a name, a sort order and an Active flag, like the stock adjustment reasons. Needs the Settings permission. Names must be unique ignoring case. Set a reason **Inactive** to retire it: it leaves the refund dialog but keeps its history in the Returns report. A reason that refunds already use cannot be deleted, and neither can one that a line of a return case names (return cases are not yet in use). A WooCommerce refund whose reason text matches an **active** reason name (ignoring case and surrounding spaces) is mapped to it when it is imported; any other text is left unmapped. IMS never creates a reason by itself, and the free-text refund reason is never changed by this list.
- **Supplier return reasons** — the reasons offered on the handheld scanner when goods go back to a supplier. **Damaged**, **Wrong item**, **Poor quality** and **Other** are there to start with. Each has a name, a sort order and an Active flag; names must be unique ignoring case. With no active reason the scanner does not offer returns to suppliers. A reason that a supplier return uses cannot be deleted: set it inactive. A full data reset removes the list. Needs the Settings permission. See [Returning to the supplier with a scanner](purchasing.md#returning-to-the-supplier-with-a-scanner).

## Sales Settings

Set the **invoice generation trigger** to control when invoices are created automatically:

- **Manual** — generate invoices yourself
- **On ship** — invoice created when the order is shipped
- **On paid** — invoice created when the order is fully paid

### Dispatch Email

Toggle the dispatch email for direct (non-storefront) orders (off by default). When enabled, customers of direct orders receive a branded dispatch notification with the dispatched items, carrier, tracking number(s), and a tracking link when their order ships — queued at most once per order, and only for an order with a customer email address that is at **Shipped** status when the email is queued (an older order that a later sweep reprocesses does not get a late email). Storefront orders are always excluded so the storefront's own dispatch email is not duplicated.

### Delivery Tracking

Shown when the WooCommerce integration is enabled. Toggle the delivery tracking module on or off. When enabled:

- **Source** — choose between WooCommerce (AST plugin) or TrackShip API direct
- **TrackShip API key** — setting, changing or clearing it needs a recent sign-in (you may be asked to confirm it is you). Saving the other options on this panel without touching the key does not.
- **WooCommerce delivered status** — with the WooCommerce source, an order counts as delivered when TrackShip reports it delivered or when its WooCommerce status is `delivered`, including a status set by hand in WooCommerce. Either way only an order IMS has already shipped moves to Delivered; an order IMS has not shipped is never forced to Delivered.
- **Orders shipped without a tracking number** — with the WooCommerce source, a shipped order that has no tracking number is still checked: if its WooCommerce status is `delivered` (for example set by hand by staff), IMS moves it to Delivered. For these orders only the status `delivered` counts (not `completed`). With the TrackShip API source an order needs a tracking number, because TrackShip is asked by number; shipped orders without one are left as they are. Orders shipped more than 45 days ago without tracking are no longer checked.
- **Shipping carriers** — configure which carriers are available in the carrier dropdown when shipping orders. Pre-populated with common carriers: Royal Mail, DPD, DHL, FedEx, UPS, Hermes/Evri, Yodel, Parcelforce, TNT, Amazon Logistics, GLS, USPS, and more.
- **Tracking links** — when delivery tracking is enabled, tracking numbers become clickable links that open the carrier's tracking website. A 17track fallback is used for carriers without a dedicated tracking URL.
- **Delivery status cron** — the endpoint `/api/cron/delivery-status` polls for delivery status updates on a schedule.
- The **DELIVERED** order status becomes available in the order workflow.

### Exchanges inside a return

A switch (off by default; the `return_exchange_enabled` setting) that lets the refund dialog record replacement items together with the return. They become new lines on the same order, linked to the refund. See *Exchanges inside a return* in [Sales Orders](sales.md).

### Condition check on returns

Shows whether the condition check on returns is on (the `return_condition_check_enabled` setting, off by default) and lists every quarantine warehouse that still looks sellable (marked available for sale, sync to store, default, default return warehouse or available in purchase orders, or with sellable work pointing at it: a warehouse-system binding, allocations still reserved, unshipped shipments, open production orders or open purchase orders). Turning the switch on is refused while that list is not empty. It is an administrator switch with no on/off control here: an administrator sets it on the server with `npm run settings:set ... --yes --confirm-admin`. When it is on, every restock of a return you record asks whether the items are sellable, and unsellable items go into a warehouse of type **Quarantine**, where they are never allocated, never counted as available and never pushed to the store until they are written off or transferred back to stock. See *Quarantine: unsellable returns* in [Stock Control](stock-control.md).

### Emails on the customer timeline

A switch (off by default; the `crm_timeline_emails_enabled` setting). When **On**, the timeline on a customer page also lists the emails IMS sent for the customer's orders as **Email** lines: the kind of email, its status and when it was queued. The subject, the message text and the address are never shown. See [Customers](customers.md).

### Recent tax-rate fallbacks and invoice PDF signals

Two read-only lists sit at the bottom of **Settings > Sales**:

- **Recent Tax Rate Fallbacks** — recent events where a line's tax rate could not be matched and a fallback was used or blocked. Use it to find the rate that needs mapping (see [Troubleshooting](troubleshooting.md)).
- **Recent Invoice PDF Token Security Signals** — orders whose customer invoice PDF link was used from a copied session or a changed address. An unexpected entry is worth a look; an empty list is normal.

## Scanners (Settings > Scanners)

Handheld scanners use the scanner API (`/api/mobile/v1`). It is off until an administrator switches it on from the command line (`mobile_api_enabled`, with `npm run settings:set`; it is an administrator switch, so the command needs `--confirm-admin`); while it is off, scanners cannot pair or connect and every scanner address answers "not found". The page shows a notice while the API is off.

- **Notifications** — whether paired scanners are sent push notifications, through Google (Firebase Cloud Messaging). **Off by default.** The section says whether the server has a sending key (never the key itself; whoever looks after the server sets it), and has **Send notifications** and a **Title prefix** (at most 20 characters; on a test server use STAGE, so its messages cannot be mistaken for real ones). Saving asks you to confirm it is you. Which types a scanner gets is chosen in the app: new sales orders, open actions (warnings and errors on the bell), purchase orders booked in by the 3PL, and new return requests. A new order notification shows the order number and the **order value** (the order total incl. VAT and shipping, in the order's currency), for example £123.45. That text is sent through Google; it never holds a customer's name, address or e-mail address. Turning notifications on never sends anything that was already there, and turning them off drops what was waiting. A notification that could not be sent within 6 hours is dropped (the pairing warning described below is kept until the pairing ends, at most 5 days). Sending needs the **Scanner Notifications** job (Settings > System > Scheduler), which is on by default.
- **Scanner app** — the newest Android scanner app that has been put on this server, with its version and size. To get it onto a device, press **Show QR code** and scan it with the device's camera (on a Zebra scanner use the camera app, not the scan trigger, which may not open links): the browser downloads the app with no sign-in, and Android asks you to allow installing apps from the browser. The QR code works for 15 minutes (more than once), after which you make a new one; anyone who scans or copies it in that time can download the app. It is not the pairing QR code and pairs nothing, and it needs an https public app URL (**Settings > Company**). Alternatively, open this page in the scanner's own browser, sign in and press **Download** (sign out afterwards), or download it on a computer and copy it to the scanner by USB. If it says no app has been uploaded, whoever looks after the server has not published one yet. From app version 0.6.0 the app offers updates itself: when this server has a newer version, the app says so on **Home** and **Settings** with an **Update** button, and nothing is downloaded or installed until you tap it. Android asks you once to allow installing apps from IMS Scanner, and asks you to confirm every update. Pairing, counts and unsent bookings are kept. The first version that can do this (0.6.0 or later) still has to be installed with the QR code or one of the other ways above.
- **Pair a scanner** — confirms it is you (see Confirming It's You), then shows a QR code and the same code as ten characters. The code works once and for 10 minutes. Open the scanner app and scan the QR code (or type the code). The public app URL (**Settings > Company**) must be an https address, because the scanner remembers that address.
- **The scanner list** — every paired scanner with who paired it, when it was last used and its status. An active scanner unused for more than 7 days is marked. **A pairing ends by itself** when the scanner has not been used for more than 30 days, or was paired more than 365 days ago: it then shows **Expired, pair it again** with the reason, is refused and is sent no notifications. Pair it afresh, and revoke the old row if you no longer want it listed. A scanner or phone that gets notifications (see **Notifications** above) is warned about 5 days before either limit, with one notification to that device only: **Scanner pairing expires soon** ("Open the IMS Scanner app before <date> to stay paired"; opening the app while it can reach the IMS counts as use, receiving the notification does not), once for each stretch without use; or, before the 365 days are up, **Scanner pairing ends soon**, once, which only pairing it again with a new code answers. It needs **Send notifications** on and at least one notification type switched on in the app, and cannot be switched off by itself. **Revoke** stops a scanner at once: its next request is refused and any PIN sign-in on it ends. A revoked scanner cannot be paired again; pair it afresh. Pairing, revoking and PIN sign-ins are recorded in the Activity log under the `auth` tag, never with the code, token or PIN.
- **What a scanner can do** — a paired scanner acts with the **Warehouse** role, under the name of the person who paired it. The **Activity log** marks everything done from a scanner: the User column reads for example "Jan (scanner Goods-in 1)", or "Jan (scanner Goods-in 1, nobody signed in)" when no PIN sign-in was active and Jan is only the person who paired it. Searching the log for the scanner's name finds those entries. Entries written before this marking was added do not have it. It cannot use the actions that ask you to confirm it is you. Any active internal user (every role except Supplier) with a scanner PIN can sign in on it: choose your name, then enter your PIN. The scanner then acts with your own current role, more or less than Warehouse (a Read-only user can only look things up), and what is done is recorded in your name. Your PIN sign-in ends when you sign out, when someone else signs in, after 30 minutes without use, when you set a new PIN, when your password or role is changed, when you are deactivated, when the scanner is revoked or when **Ask for a PIN** is switched off; the scanner then acts as before the sign-in.
- **Ask for a PIN** — a switch on each active scanner, on by default. While it is on, anything that needs a PIN sign-in asks for one. While it is off, the scanner never asks: **anyone holding it can book, scrap and change stock in the name of the person who paired it.** It acts with that person's current role, capped as above (at most Warehouse; a Finance or Read-only user's scanner is read-only), and a PIN sign-in does not lift it. Revoking the scanner, deactivating that person or changing their password or role still stops it as before. Only an administrator can change the switch; it asks you to confirm it is you, applies from the scanner's next request (in both directions), ends any PIN sign-in on that scanner, and is recorded in the Activity log under the `auth` tag with who changed it, which scanner, and the old and new setting.
- **What needs a PIN** — while **Ask for a PIN** is on, receiving a purchase order, writing stock off, changing a product's stock, changing a product's barcode, confirming a return of more than the order had out and closing the missing units of a purchase order line (supplier refund or written off; an Admin or Manager) need a PIN sign-in; looking up (also the list of expected orders), moving and booking an ordinary return do not. While it is off, nothing does, and the scanner refuses a PIN sign-in; nobody can close missing units from that scanner.
- **Set scanner PIN** — 6 to 12 digits, not all the same digit, not a straight run such as 123456 and not a date such as a birthday (six or eight digits that read as day-month-year, month-day-year or year-month-day; a PIN set earlier keeps working). After 20 wrong PINs for a user since their last PIN sign-in or PIN set, that PIN is **locked**: the scanner says so, even for the right PIN, until the user sets a new one here or on their Profile page, and both pages show that it is locked. Nobody else can unlock it. The lock is written to the Activity log as a warning, and no scanner is revoked by it. It asks you to confirm it is you. Every internal user (not a Supplier) can set their own PIN on their **Profile** page (user menu > **Profile & 2FA**); administrators can also set it here. Nobody can set or see another person's PIN. A password reset by an administrator or by the e-mailed link clears the user's PIN, so they set it again; changing your own password keeps it. Your PIN works on every paired scanner; only administrators can pair one. A paired scanner can list the names (nothing else) of the users who can sign in. Five wrong PINs on a scanner within five minutes, for all users together, lock PIN sign-in on that scanner until the oldest of them is five minutes old; signing in successfully does not reset the count. Ten wrong PINs for one user within five minutes, on any scanners, lock that user's PIN sign-in on all scanners in the same way. Both failed and successful sign-ins are in the Activity log with the scanner and the user.
- **Pairing limits** — repeated wrong pairing codes are refused for up to five minutes. If the server cannot tell which address a request comes from (no trusted proxy configured), at most 60 pairing codes are checked in any five minutes across all such requests, and after that even a correct code is refused until the window passes: wait up to five minutes, then try again (with a new code if the old one has expired).
- A deactivated user's scanners stop working at once.

### Lost or stolen scanner

1. **Revoke it at once**: Settings > Scanners > **Revoke** on its row. Its next request is refused, any PIN sign-in on it ends, and queued notifications for it are dropped. This cannot be undone, and it does not erase anything on the device itself. A scanner that is found again must be paired afresh.
2. **Check what it did**: note when it was **Last used** on that page, then search the **Activity log** for the scanner's name and look at the entries since it went missing. "nobody signed in" means no PIN sign-in was active. Check receipts, moves, write-offs, stock changes, counts and barcode changes, and correct anything that should not have happened. Do this soon: ordinary entries are removed by log retention (30 days by default).
3. If entries show a person signed in who was not holding it, their PIN is known: they set a new one on their **Profile** page.

A scanner you forget to revoke stops working by itself after 30 days without use (one that still gets notifications is warned first, see above), and every pairing ends after 365 days.

## Custom Fields

Found at **Settings > Custom fields** (needs the company settings permission). Add your own typed fields to **products** (and their variants) and to **sales orders**, with no software change. Both use the same definitions, grouped on screen by a **group** (namespace) you choose, such as `logistics` or `manufacturing`.

- **Add field.** Give it a label, a group, a **key** and a type. The key is lower-case letters, digits and underscores, is unique among the fields for products (and, separately, among those for orders), and **cannot be changed later**: it is the CSV column name (`cf:key`) and the address of the sales order list filter.
- **Types.** Text (free text, or a **drop-down** if you list choices, one per line), whole number, decimal number (exact, up to 10 decimal places), yes / no, date, date and time (UTC), JSON and link (a web address starting http:// or https://).
- **Required when saved** stops a value being cleared once it is set. It does not stop a product or order being created without it, and it does not touch existing records.
- **Changing a field.** The label, group, sort order, required flag and shown/hidden flag can always change. The **type is fixed as soon as any value exists** (the page says how many). To change the type, hide the field and add a new one. A drop-down's choices can change, but a choice that is already used by a value cannot be removed.
- **Hide / show.** Hiding a field removes it from the product and order pages, the product CSV and the list filter. **No value is deleted**: showing the field again brings every value back. A field with no values can also be deleted.
- **Limits.** Up to 100 fields per kind (product or order), up to 100 choices on a drop-down, 2,000 characters of text.
- **Not sent anywhere.** Values stay in IMS: they are not sent to WooCommerce, Mintsoft or Xero, and orders imported from WooCommerce start with no values. Variants keep their own values (nothing is inherited from the variable parent).
- **Audit.** Creating, changing, hiding and deleting a field is written to the Activity Log.

## Purchasing Settings

- **Purchase units** — define units of measure with conversion factors (e.g. 1 case = 12 units). The list, and the choice on the purchase order form, is ordered by stock unit, then pack size (3, 10, 20, 100), then name. Two active units cannot share a name (capitals and spaces at the ends are ignored); to reuse a name, deactivate the old unit first. The data brought over from Qoblex finds a unit by its name and pack size, so both must match Qoblex
- **Landed cost distribution method** — choose how landed costs are allocated across purchase order lines
- **Minimum margin** — the lowest gross margin a purchase order line may have, against the product's list price ex-VAT (Admin only). Set a **global minimum %** (0 to 99.99), and optionally a different minimum for individual **categories** and **products**; the most specific one wins (product, then its parent product, then category, then global). Choose **Warn** (the line is marked on the PO form) or **Block** (the server refuses to save or send the order until an override note is entered; the note is recorded on the order with who and when). Leave everything empty for no minimum, which is the default and changes nothing. A line whose margin cannot be worked out is never blocked. Internal only: see Purchasing, "Minimum margin (warn or block)".
- **Purchase order approval threshold** — **Settings > Company > Documents**. An amount in base currency (ex VAT). A goods purchase order at or above it must be approved by a user holding the `purchasing.approve` permission (Administrators and Managers; never the order's creator) before it can be sent or emailed to the supplier. Blank or 0 (the default) means no approval is needed. See [Purchasing](purchasing.md#purchase-order-approval).

## Accounting Settings

This section only appears when an accounting plugin is enabled.

- **Financial year start** — set your financial year start date (UK format)
The page has four tabs: **Financial Year**, **Tax**, **Currencies** and **FX Rates**.

- **Financial year start** (Financial Year tab) — set your financial year start date (UK format)
- **VAT rates** (Tax tab) — manage VAT rate profiles (see below)
- **Currencies** (Currencies tab) — add and manage the currencies you trade in. The base currency cannot be removed.
- **FX Rates** (FX Rates tab) — a **Fetch rates now** button (administrators with the company-settings permission) that runs the same refresh the scheduled job runs, straight away: with the source set to Aelia it reads the rates from the store's currency switcher (read-only, before markup) and stores them; otherwise it fetches the ECB rates. It also works when the table is empty, which is how a first rate appears for a new currency. The result lists what was stored and, per currency, why a rate could not be stored (for example a currency that is not configured in Aelia on the store: add it there and fetch again). IMS never makes up a rate, so a currency without one stays blocked on purchase and sales orders until it has one. The tab also shows the current exchange rate per currency (pin a **manual override** with the pencil icon, clear it to go back to the fetched rate), the log of recent pushes to the store, and an **Integration health** card (last fetch, last fetch attempt, last WooCommerce push, currencies under manual override, and a **Probe helper plugin** button that checks the onetwoInventory Helper plugin is reachable).
- **Exchange-rate source** (FX Rates tab) — `ECB (frankfurter)` is the default and what you should leave selected: IMS fetches the daily European Central Bank rates for its own use. It does not push them to the store: helper plugin 1.3.0 refuses rate pushes, and the store's currency switcher owns the storefront rates. An `Aelia` option (read the rates from the store's currency switcher instead) exists on the same card but is **not yet switched on**: it needs the onetwoInventory Helper plugin 1.3.0 or later deployed on the store first and the owner's go-ahead, so do not choose it until you are told to. The card asks you to confirm before it switches.
- **FX rate schedule** (Currencies tab) — shows when rates were last updated and has the **Update Now** button for an immediate update. Whether the automatic update runs, and when, is set on the **FX Rate Update** job in **Settings > System > Scheduler** (daily at 07:00 by default).
- **Reverse-charge accounting tax types** — connector-specific tax codes that IMS swaps in for any line whose `TaxRate.reverseCharge` is true. Configure them on **Sync > Xero > Accounts** tab, **Reverse-charge tax types** card (fields **Reverse-charge sales tax type**, typical Xero code `ECOUTPUTSERVICES`, and **Reverse-charge purchase tax type**, typical `REVERSECHARGES`; stored as `accounting_reverse_charge_sales_tax_type` and `accounting_reverse_charge_purchase_tax_type`; saved with **Save Settings**). An empty **sales** value no longer lets a reverse-charge sales line post on its taxable code: a native sales invoice is refused with a message naming the setting, and a WooCommerce order import holds the order's invoice (nothing is posted or paid) until the **Reverse-charge sales tax type** is set and the order is re-imported (an order that also carries store credit is withheld like any unsettled credit order); an order the EU VAT treatment posts on its zero-rated type is not held. The purchase value is unchanged (empty: the bill line keeps its parent `TaxRate.accountingTaxType`).

The organisation base currency is not changed here. It is defined in **Settings > Company** and is treated as a one-time setup choice for a live system.

### Tax-rate drift (rates edited directly in Xero)

An hourly check compares the active IMS tax rates with the live Xero rates. A rate with tax components is matched to the Xero rate of the same name and compared component by component. A rate without components is matched by its **accounting tax type code** and reported when Xero has no type with that code, the type is not active, or its percentage differs from the IMS **Rate**; its name may differ from Xero's. Rates without components that have no code, and reverse-charge rates, are not compared, and inactive rates never are. A rate that no longer matches shows a **Xero drift** chip in the rates table on **Settings > Accounting > Tax** ("No matching rate in Xero" or "Differs from the live Xero rate", with the differing values on hover), and the **Integrations** page shows an amber banner. The banner names each tax rate and shows what differs, with the IMS value beside the Xero value, and has a **Review VAT rates** button.

Xero works out the VAT on an invoice from its own percentage. Where the banner says an invoice on a rate would carry Xero's percentage, fix the rate (in IMS or in Xero, whichever is wrong) before the next invoice on it goes out. The banner says this only for a percentage difference on a rate that sales invoices use.

The banner also reports three things about the EU IOSS/VOEC tax set-up:

- **Rates that do not match the set-up**: a table of what each rate has now and what it should have.
- **The set-up is not switched on yet**: one line. Rates are not checked against it until it is.
- **Shop tax rates not linked correctly**: no VAT percentage differs. Match each shop tax rate to the right IMS tax rate (**Sync > WooCommerce > Tax Rates**), then an administrator confirms the matches (see step 6 of the tax-rate set-up in [WooCommerce](woocommerce.md)).

The check only alerts; it never edits either side.

### VAT rate profiles

A VAT rate row on **Settings > Accounting > Tax** is a **tax profile**, not just a single percent. Each row carries:

| Field | Purpose |
|---|---|
| **Name** | The label shown on order/bill line dropdowns. |
| **Rate** | The effective rate stamped on document lines. Auto-computed from components if any are configured; otherwise hand-entered. |
| **Accounting tax type** | The tax code IMS sends to Xero (e.g. `OUTPUT2`) on every line that uses this rate. A sales invoice or credit note line with no tax type is refused, never posted as "No VAT" (see [Xero Accounting Sync](xero-sync.md)). |
| **Country code** | ISO 3166-1 alpha-2; null = applies globally as a fallback. |
| **Used for** | `SALES`, `PURCHASE`, or `BOTH`. Filters which dropdowns the rate appears in. |
| **Compound** | When true, line totals apply this rate on top of the previous tax — see Components below. |
| **Reverse charge** | When true, IMS swaps the connector-side tax type on every line using this rate to the configured `accounting_reverse_charge_{sales,purchase}_tax_type` setting, so the VAT return classifies it on box 1 / box 8. The customer is not charged VAT (rate is 0 or the document posts at zero). |
| **Reporting category** | The rate editor offers None, Domestic, Reverse charge, EC sales and OSS. Used to group/filter the VAT analytics report and to place the rate in the right tab of the VAT rate differences report; the report category also feeds the VAT reports. Two more categories, **IOSS** and **VOEC**, exist for EU and Norway sales collected at the till under those schemes; they are set by the EU VAT set-up done by an administrator, not chosen in the editor (see "EU IOSS / VOEC" below). |
| **Components** | Ordered breakdown for compound or multi-element taxes (e.g. Canada `GST 5% + PST 7%`). See below. |

#### Which rate a sales line gets

IMS picks a sales line's VAT rate from the destination **country** (the shipping address, else the billing address, else the company's country; a blank country counts as missing) and the product's tax category. A WooCommerce line does not use the company's country: with no country on either address it has no destination. It applies to a line on a sales order you create or edit (unless you chose a rate on the line), to a WooCommerce line whose store tax rate has no mapping, and to the VAT taken out of VAT-inclusive list prices for margins.

1. A rate for that country and category.
2. Otherwise the general rate (no country code) for the category.
3. Otherwise the order's default VAT rate (or, for margins, no rate at all).

**Exports.** For a destination outside UK VAT and the EU (Jersey and Guernsey included), when steps 2 and 3 end on a 0% rate whose accounting tax type is not `ZERORATEDOUTPUT` (for example a general "No VAT" rate), the line takes your 0% `ZERORATEDOUTPUT` sales rate instead, whichever country or category that rate is set up for. A country you have set up a sales rate above 0% for, in any category (for example Norway or Monaco), is not an export in this sense: nothing is replaced for it, so add its reduced and zero rates too. This does not replace a rate above 0%, a reverse-charge rate, a rate chosen on the line or mapped from the shop, or the rate of an EXEMPT product; gift-card and no-tax fee lines from WooCommerce stay on "No VAT". With no `ZERORATEDOUTPUT` rate nothing changes.

On a sales order you create in IMS with no order VAT (no default VAT rate, or one that is "No VAT") to such a destination, shipping (fees included) and an order discount are invoiced on `ZERORATEDOUTPUT` too, but only when every goods line is on it. A gift card line with no VAT is not counted on these orders, so selling a gift card together with zero-rated export goods does not change the shipping code. Otherwise the general rule for shipping applies (see **VAT on shipping** in [Sales Orders](sales.md)): shipping takes the one VAT rate all charged product lines share, and saving is refused if they do not share one. An order discount on its own is not changed by that rule: choose an order default VAT rate. A refund raised before the invoice is sent uses the same code.

Existing manual export orders that already store the "No VAT" rate on a line keep it: pick the VAT rate again on the order (in **Edit**, set the line's VAT to **Auto**).

Changing the destination country of a manual draft is done with **Edit order**, which chooses the rates again. **Edit addresses & notes** refuses the change on a draft that has not been invoiced. Where **Edit order** is not available for the draft, the message says why: remove the payment if a payment is all that stops it, or **Clone** the order (More actions) and change the country on the copy.

On a confirmed order, **Edit addresses & notes** saves the change and does not choose the VAT rates again. When the old destination was an export and goods on `ZERORATEDOUTPUT` would get another rate at the new one, it shows a warning (also written to the activity log): the invoice stays zero-rated. Once it is in the accounting system, open it there and check its VAT: if VAT is due, correct that invoice in the accounting system; do not raise a second one.

**When a country has two rates for the same category**, the one with the **highest effective rate** is used (components included). Extra rates for one country are usually regional reductions (for example the Azores or the Canary Islands) and IMS only knows the country, so the highest is the mainland rate. For an order going to such a region, choose the regional rate on the line.

**When there are several general rates** (no country code), the one with the **lowest effective rate** is used, because these are the rates that catch destinations with no rate of their own, exports above all. Among 0% rates, one on the accounting tax type `ZERORATEDOUTPUT` comes first. An EU country that has no rate of its own therefore gets the lowest general rate too, with a warning: give every country you charge VAT in its own rate.

Between equal rates, in both cases: a rate that is not reverse charge, then one with an accounting tax type, then the first by name.

Country codes are matched whatever their letter case. A rate whose country is stored in upper case (for example the seeded UK rates) was not found before for manual sales orders, WooCommerce imports or margins, and now is. A WooCommerce order to such a country that charged no VAT and names no mapped tax rate therefore resolves the country's rate, and its sales invoice is held because it would not total the order.

IMS warns, without blocking or holding the order, when:

- several rates matched and they differ in percentage, accounting tax type or reverse charge (the message names the one used and the others);
- a UK (including the Isle of Man) or EU destination has no rate of its own, so a general rate was used;
- the destination country is text IMS does not recognise as a country (for example "Germny"), so a general rate was used.

Nothing is said when a destination outside the UK and the EU (Jersey and Guernsey included) takes a general rate, or when a ZERO or EXEMPT product takes a 0% rate.

**Orders already in IMS** keep their stored rates. Two things re-read the choice for lines IMS priced (not lines with a mapped WooCommerce rate): releasing a held sales invoice, which reports the order as changed if a line now resolves differently, and the rewrite of an unpaid order after a WooCommerce edit, which gives its lines the rate chosen now.

When you edit a saved order, a line with no stored VAT rate shows the rate that saving will apply, with a warning if that differs from the stored figure.

On the sales order form the warning is the yellow triangle beside the line's VAT rate (hover to read it). For a saved order, and for a WooCommerce import, it is a **Warning** entry on the [Activity](activity-log.md) page under the **sales** tag (`tax_rate_choice_warning`), one per order save or import. It is not shown on the order's own page.

#### Tax components (compound + multi-element)

When a jurisdiction layers multiple taxes onto the same goods value (e.g. Canada GST + PST, India IGST split), add the components in **Settings > Accounting > Tax**, **Edit** the rate, **Tax Components**. Each component carries:

- **Name** (e.g. `GST`, `PST`)
- **Rate** as a decimal (e.g. `0.05` for 5%)
- **Compound on previous** — when true, this component's rate applies to the running total (gross + previous components), not the goods value. So `GST 5%` non-compound followed by `PST 7%` compound yields `5% + 7%×(1+5%) = 12.35%` effective.
- **Accounting tax type** — connector-specific code for THIS component on the accounting side.
- **Sort order** — components apply in this order; the math is order-sensitive when any component is compound.

IMS computes the **effective rate** from the active components automatically and stamps it on every document line that uses the parent rate. The per-component breakdown is NOT pushed as separate invoice lines (that would either double-count goods or distort per-component tax bases). Instead:

- With the **Xero** connector, IMS auto-syncs the components to a matching Xero `TaxRate` via the `TaxRate.TaxComponents` API on every save (when the Xero tax-rate sync is switched on). Xero then handles the component-level VAT-return reporting. The push is idempotent: matching by `Name`, unchanged re-saves are no-ops.
- Until the sync completes, IMS emits a `sales_invoice_tax_components_not_pushed` (sales) or `purchase_invoice_tax_components_not_pushed` (purchases) WARNING on the relevant order or bill, naming the affected rate.

#### Reverse charge

Setting `TaxRate.reverseCharge` to true changes how IMS posts the line to the accounting system:

- The line's `taxType` is swapped to `settings.reverseChargeSalesTaxType` (sales) or `settings.reverseChargePurchaseTaxType` (purchases) so the accounting system tags the line for reverse-charge VAT return treatment.
- The IMS-side tax computation is unaffected (rate stays as configured — usually `0` for reverse-charge B2B services).
- The reporting category should be set to `REVERSE_CHARGE` so the VAT analytics report groups it separately from domestic sales.

If the reverse-charge tax type settings are empty, IMS falls back to the parent `TaxRate.accountingTaxType` — the line still posts but is not flagged as reverse-charge on the accounting side.

### EU IOSS / VOEC and EU VAT regime (set-up only, not yet switched on)

IMS holds the configuration for treating EU (IOSS), Norway (VOEC) and delivered-duty-paid EU sales separately: a second, zero-rated Xero tax type per scheme rate, three further Xero account roles on the Xero connector's account mapping (**EU IOSS/VOEC VAT collected**, **EU DDP charges collected**, **EU landed-cost fees**; leave them blank until told otherwise), and a credit-note hold threshold (the first few credit notes on the plugin's refund rate are to be held for a person to check; a stored setting with no screen yet). This is **configuration only and not yet switched on**: no posted invoice line, total or credit note changes because of it, and IMS does not yet decide or record an order's EU VAT regime on any document. The detail, for the person doing the set-up, is in [Xero Accounting Sync](xero-sync.md).

### Import purchase tax rates from Xero

**Where:** **Settings > Accounting > Tax**, below the rates table. Xero is the tax-rate master, so IMS can create its own **Purchases** rates from the copy of Xero's tax-rate list that the hourly `xero-tax-rate-drift` job stores (the button never calls Xero and never writes to it).

- **Preview** shows what **Import** would do and writes nothing; always preview first.
- **Import** creates, for each of `INPUT2` (20% VAT on expenses), `ZERORATEDINPUT` and `NONE` that has no active rate usable for purchases, one active **Purchases** rate with Xero's name, rate and tax type. A type that Xero does not list as active, or does not allow on expenses, is refused by name and no rate is created. Running it again changes nothing.
- Import also creates the missing **Sales** rates (`OUTPUT2`, `ZERORATEDOUTPUT` and Xero's other revenue-only rates), so IMS mirrors Xero's rates: each IMS rate is one active Xero tax type with Xero's percentage.
- **Also replace rates whose percentage differs from Xero's** (off by default): a differing rate is always listed; with the box ticked a new rate is created and the old one deactivated (never edited; the default rate is skipped). Rates with no Xero tax type (for example per-country rates) are listed as having no counterpart.
- **Also narrow "Both" rates whose Xero tax type is sales-only to Sales** (off by default): a rate such as *UK VAT* (`OUTPUT2`) then stops appearing on purchases. Only done together with a complete set of purchase rates.
- **Also deactivate rates whose tax type Xero does not list as active** (off by default): for example the `TAX001`...`TAX032` country rates left over from a demo organisation. Without the box they are only listed. The default rate is never deactivated.
- Nothing is deleted and no existing rate's percentage or tax type is changed (documents refer to them). It needs a stored list read within the last 26 hours for the organisation connected now; otherwise it says why (`XERO_LIST_STALE`, `XERO_LIST_MISSING`, ...).

### Re-key VAT rates to the Xero organisation's tax codes

**Where:** **Settings > Accounting > Tax**, below the import panel. **Why:** Xero numbers its *custom* tax codes (`TAX001`, `TAX002` ...) **per organisation**, in the order they were created there. IMS's per-country VAT rates (*CY VAT*, *BE VAT* ...) were created against a Demo organisation, so their codes are the Demo organisation's numbers. In the live organisation the same codes mean other rates (for example live `TAX005` is *BG VAT* where IMS's `TAX005` is *CY VAT*). IMS posts a line's code, so a sale on IMS *CY VAT* would post to Xero as BG VAT. This section ties each such rate to the live Xero type of the **same name**; it never matches by code.

- **Only before go-live.** The Apply is refused while Xero writes are not held (the panel says so): the producer-side hold must be enforced for Xero and Xero must not be live (no write grant, no live-from date). That is what guarantees no payload built around the re-key can reach Xero.
- **Preview** (read only) lists, for every active rate whose code is not a Xero built-in (`OUTPUT2`, `INPUT2`, `NONE` ...), one outcome: **ALREADY_CORRECT** (the code is already the same-named live type), **REKEY** (one live type has the same name, status Active, exactly the same percentage and a consistent country, under another code), **NO_MATCH**, **AMBIGUOUS** (more than one active live type has the name; nothing is guessed), **PERCENTAGE_DIFFERS** (the name matches but the percentage does not; both are shown and the rate is not re-keyed), **SIDE_NOT_ALLOWED** (Xero does not allow the live type on revenue / expenses, which the rate is used for), **MEANING_DIFFERS** (same percentage but a different component breakdown or a non-recoverable component), **COUNTRY_DIFFERS** (the name matches but the country in the Xero name, in the IMS name and on the IMS rate do not all agree, ignoring capital letters), **REPORT_TYPE_DIFFERS** (the live type files to another VAT-return box than IMS assigns the rate, for example an EU sale that Xero would report as plain Output instead of MOSS Sales; both are shown) and **REPORT_TYPE_UNKNOWN** (the box cannot be decided) and **NAME_MATCHES_INACTIVE**. Names are compared trimmed, with runs of spaces collapsed, and case-sensitive first, then case-insensitive; the row says which matched. A region in the name (`PT-30 VAT`) must agree, and one that cannot be read (`PT Madeira VAT`) is shown as **COUNTRY_DIFFERS**. The percentage is Xero's *EffectiveRate* (else *DisplayTaxRate*), compared exactly, against the rate and the percentage tax is computed at.
- **Apply the previewed plan** needs the **plan digest** the preview showed: the rates, their matches, the counts of documents, suppliers and mappings and your choices are bound to it, and if any of them changed it refuses and you preview again (it does not bind every detail copied to the new rate, such as the reverse-charge or compounding flag: those are protected by row locks while the Apply runs). In one transaction it creates, for each REKEY, a **new** rate with the live code and the old rate's name, percentage, use, country, category, flags and components; the old rate is only **deactivated** (it is never edited: documents refer to it); the supplier default tax rate and the WooCommerce rate mappings move to the new rate. A second run finds nothing to do.
- **No half-done Apply.** If any rate with a custom code has no matching live type, the Apply is refused and lists them. Tick *Also clear rates with no matching live type* (and preview again) to retire them: each is replaced by a rate with **no tax code** and documents on it will refuse to post until you map the new rate to a Xero tax type in this table. Nothing is posted with the old Demo code or with a default.
- **Documents.** Every not-cancelled order or purchase order that references a re-keyed rate can still post its code (the first invoice or bill, an edit or re-send, a credit note, a refund, a further bill for a part-billed purchase order), whether or not it has posted before, so the Apply is **refused** while any exist, with their counts split into never-posted and already-posted; tick *Also re-point the lines of orders and purchase orders that can still post* to move their lines to the new rate (same name, percentage, sides and component breakdown, so the same tax meaning and no amount changes; a posted Xero document then receives the new code on its next update, which is a correction of the other organisation's number). Refund lines on refunds whose credit note has **not posted** store their own tax code (chosen when the refund was made, and preferred when the credit note is built or retried), with no queued payload to stop it: they also refuse the Apply and, with the same tick, are migrated to the new code only when every other rate that carries the old code, active or not, means exactly the same (name, percentage, component breakdown, country, side, compounding, reverse charge, reporting category); otherwise the Apply is refused with no override. Documents and payloads that already went to Xero are not touched; cancelled orders and purchase orders are always moved to the new rate too and never block the Apply (nothing posted changes, and a storefront status change can reopen them). A payload **already queued** to Xero with the old code (a pending, processing or **failed** sync row) is a snapshot IMS does not rewrite: the Apply is always refused, with no override, until it has posted or been cancelled; a failed row keeps blocking until it is retried or cancelled. A component of the old rate that carries its own custom code which is not a live active type gets no code on the new rate (listed in the preview).
- A rate the Apply replaced shows as *Replaced by ... (read-only)* and cannot be reactivated or edited; edit the replacement. While an Apply runs, saving an edit of an active rate waits for it, and an edit saved just before it makes the Apply ask you to preview again.
- After the Apply, a form that was open beforehand and still holds the old rate is handled by the system: the old rate is replaced by the new one on save (same name and percentage). A rate that was simply switched off is refused on a new record with a clear message.
- It also refuses when two rates would be tied to one live type, or when the live type's code is already carried by another active rate that stays.
- It reads the stored copy of Xero's list (proven first, as for the import above) and never calls Xero. Your system administrator can also run the same function from the server. Afterwards run **Compare VAT rates**: a re-keyed rate no longer shows a percentage mismatch with Xero.

### VAT rate differences (Xero, IMS, WooCommerce)

**Where:** **Settings > Accounting > Tax**, below the re-key panel. The three systems must use the **same set of VAT rates** and **Xero is the master**. **Compare VAT rates** reads Xero's stored tax-rate list (Xero is not called), the IMS rates and their WooCommerce mappings, and WooCommerce's tax rates (read only, every page), and lists each difference with a reason: a rate missing in IMS, Xero or WooCommerce, a percentage that differs (both values are shown), a Xero type that is inactive, an IMS rate with no Xero type, a WooCommerce rate with no IMS mapping, an ambiguous mapping, or a country, class, compound or shipping setting that does not match. It changes nothing in any system.

- **Four reports, one per VAT scheme.** Tabs: **UK VAT**, **IOSS VAT**, **VOEC (Norway) VAT** and **Other foreign VAT** (EU OSS and any other foreign registration). Each rate is placed by its reporting category, its country and Xero's report type (hover a reason to see the rule). An EU-country rate is **Other foreign (EU OSS)** by default and goes to **IOSS** only when its reporting category is set to `IOSS`. A rate whose scheme still cannot be told (a conflicting or unknown reporting category, or a rate with no country and a MOSS report type) is never hidden: it is listed in the **Unclassified** section below the tabs with the reason, and you classify it by setting the rate's reporting category (**OSS** in the rate editor; the IOSS and VOEC markers come from the EU VAT set-up).
- **Sales and purchases are judged separately.** A Xero type counts as present in IMS on a side only if an active rate used for that side carries it (a Sales-only rate switched to Purchases is no longer the sales rate, and a WooCommerce rate mapped to it is a difference).
- **Shipping.** Shipping always carries the VAT rate of the goods, so a WooCommerce rate above zero that does not apply to shipping is a difference.
- **Regional rates are fine.** A WooCommerce rate limited to a state, postcode or city (for example the Canary Islands) is not a difference by itself. It is compared like any other rate against the IMS rate it is mapped to (percentage, class, compound, shipping, and the country, which must be equal); the region is shown in its own column for information.
- **Until go-live you correct WooCommerce by hand.** IMS does not write WooCommerce tax rates yet. Open **WooCommerce > Settings > Tax**, change the rate or setting named in the row so it matches Xero, then run **Compare VAT rates** again until every tab says *no differences*. A row about IMS or Xero (for example a type missing in IMS) is fixed in IMS (Import purchase tax rates from Xero, above) or in Xero first.
- **A refusal is not "no differences".** If the stored Xero list is missing, stale or does not belong to the connected organisation, or WooCommerce cannot be read, the panel says why and compares nothing.
- **"No differences" is about rate configuration only.** The comparison never reads a posted invoice, so for the IOSS and VOEC schemes it says nothing about how an order's invoice is posted. The built, switched-off tool that compares real invoices with what IMS would post is `npm run eu-vat:shadow` (see the EU go-live runbook in *Xero sync*).
- Your system administrator can also run the same report from the server.

### WooCommerce tax-rate writer (not yet switched on)

WooCommerce, IMS and Xero must use the **same set of VAT rates**, with Xero as the master. Until go-live **you** maintain the WooCommerce tax rates by hand (**WooCommerce > Settings > Tax**), using **Compare VAT rates** above to see what to change. A writer that would let IMS maintain the WooCommerce rates is built but **held**: it has no screen, it is not yet switched on, and nothing in IMS creates, changes or deletes a WooCommerce tax rate. It will be announced here when it is.

### Accounting tax rates are maintained in the accounting system

Xero is the master for tax rates. IMS does not create or change rates there: the old **Generate missing rates** button is gone. Create any missing rate in Xero, then map it here (the **Tax rate mapping** card's **Auto-apply**, or **Import purchase tax rates from Xero**). The **Xero drift** chips on each rate show where IMS and Xero differ.

## Backup & Restore

Full system backup and restore functionality is available for administrator-led backups and restores. See `docs/backup-restore.md` for the deployment-level details. **Settings > Backup & Restore** has three tabs: **Backup & Restore** (create, upload, restore and delete backups), **Scheduler** (the automatic backup schedule) and **Storage** (the S3 and SFTP targets). Creating, restoring and deleting backups are sensitive actions, so you may be asked to **Confirm it's you** with your password first.

### Creating a backup

- **Manual** — click **Create Backup** on the **Backup & Restore** tab. The system runs `pg_dump` in plain SQL format and saves a timestamped `.sql` file plus a `.manifest.json` sidecar that records schema version, the SQL filename, table names, and row counts.
- **Scheduled** — on the **Scheduler** tab, switch on **Enable scheduled backups**, set **Retention (days)** (default 30, older backups are deleted), **Max backups** (default 10, the oldest beyond this are deleted) and **Auto-upload** (None, S3 or SFTP), then **Save**. Saving also updates the scheduler. The time of day is the **Database Backup** job on **Settings > System > Scheduler** (daily at 01:00 by default; scheduled backups are **off until you switch them on**). Pick an off-peak window.

### Remote upload (S3 or SFTP)

Backups can be uploaded to remote storage to keep them off the application server:

1. On the **Storage** tab, fill in the **S3 Compatible Storage** card (endpoint (blank for AWS S3), region, bucket, access key, secret key, optional path prefix) or the **SFTP Server** card (host, port, username, password or private key, **Host Fingerprint** (required, it pins the server's identity so a wrong host is refused) and remote path) and save it. Changing an S3 endpoint or the SFTP host or fingerprint changes where backups are sent, so check the values first. Saving the Storage settings, creating a backup and uploading one all ask you to **Confirm it's you**; when you change the S3 endpoint/bucket or the SFTP host, port or user you must also re-enter the secret key, password or private key.
   - A saved secret key, password or private key is shown only as `****`: none of it is sent back to your browser. Leave the field as it is to keep the stored value, or type a new one to change it.
   - **Encrypt backups before upload** (Storage tab, off by default): uploads the SQL backup as an encrypted `.sql.enc`. The key lives in the server environment (`BACKUP_ENCRYPTION_KEY`, else `SETTINGS_ENCRYPTION_KEY`), not in the backup; keep a copy in your secret store, because an encrypted backup cannot be restored without it. To restore, decrypt it first with `scripts/decrypt-backup.ts` (see `docs/backup-restore.md`), then use **Restore from File**.
2. On the **Scheduler** tab, set **Auto-upload** to **S3** or **SFTP**. Every scheduled backup then uploads both the `.sql` and `.manifest.json` files.

For a backup you made by hand, use the cloud icon (**Upload to S3**) or the server icon (**Upload via SFTP**) on its row.

### Deleting a backup

Each backup row ends with a **Delete** button, kept apart from the Restore icon. Deleting is permanent and does not touch copies already uploaded to S3 or SFTP, so it asks you to confirm: the dialog names the backup file, its size and date, tells you if it is the newest backup, and enables **Delete backup** only after you type the backup file name exactly.

### Restore

Restoring is a destructive operation — it overwrites the current database with the contents of the backup file. Use the restore icon on a backup row, or **Restore from File** to upload a `.sql` backup **and its manifest file**. The system protects this with several gates:

1. **Email confirmation code** — opening the restore box sends a 6-character code to your admin email (use **Resend code** if it does not arrive). You must type it back into the form within 2 minutes. The code is bound to your current session and client IP, so a stolen code from a different network can't be used.
2. **Typed confirmation** — you must type `RESTORE` to proceed.
3. **Disk space check** — the system verifies enough free disk space before accepting the upload.
4. **Manifest validation** — the manifest sidecar is checked to ensure the file is a valid IMS backup with the four critical tables present (users, products, sales_orders, purchase_orders).
5. **File size cap** — uploads default to a 50MB max. Set the `DATABASE_RESTORE_MAX_FILE_BYTES` environment variable to raise the cap.

After restore, the system enters maintenance mode briefly while connections drain, then resumes normal operation. A restore brings back anything that was erased after the backup was taken: see [Personal-data erasure](erasure.md).

### What to do before going live

- Test the backup/restore round-trip once on a staging environment.
- Switch on scheduled backups and verify one runs successfully (the new backup appears in the list, and the **Activity** page records it under the `system` tag).
- Configure remote upload — local-only backups are vulnerable to the same incident that takes down the application server.

## User Management

Manage user accounts and roles from **Settings > Users** (**Add User**, edit and delete icons on each row). Creating, changing or deleting a user asks you to re-enter your password first (**Confirm it's you**). See the [User Management & Security](user-management.md) guide for full details on roles and permissions.

### Password policy

When creating or updating a user password, the system enforces:

- Minimum **12 characters**
- At least one **uppercase letter**, one **lowercase letter**, one **number**, and one **symbol** (anything not alphanumeric)
- The password must not match a built-in deny-list of common weak passwords (e.g. `password123`, `Welcome2024!`)

If a password fails any check, the form returns a specific error message indicating which rule was violated. This policy applies in the UI, the CLI user-creation tool, and any API endpoints that create users.

### Activity-log redaction

The activity log automatically redacts sensitive data from log entries before they are stored:

- API tokens, OAuth secrets, and webhook secrets are replaced with `[REDACTED]`
- Database passwords and SMTP credentials are replaced
- Email content (for outbound notifications) is summarised, not stored verbatim

This means an admin viewing the activity log can see who did what but not see secret values, even if those values appeared in the error message of a failed operation.

## Erasure records

**Settings > Erasure records** (administrators only) lists every personal-data erasure with proof of what was done and what each external system still holds. It never shows the erased values. Search by request id, or filter to the records that still need warehouse orders handled by hand. See [Personal-data erasure](erasure.md).

## System Settings

**Settings > System** has five tabs: **Releases** (the current version, what changed and the release history; the same read-only notes are open to every internal role (not supplier-portal users) at **Help > What's New** (`/help/releases`), which is where the What's New notification links), **Plugins**, **Scheduler**, **Data Retention** (which also holds the activity-log retention) and **Database Reset**.

- **Plugins** — enable or disable shopping/accounting connector plugins. Disabled plugins are hidden from menus and shared UI.
  - Each plugin has a switch, and **Save & Apply** at the bottom saves the selection and updates the scheduler's crontab to match. If the selection saves but the crontab could not be updated, an amber message says so and tells you what to do; the selection itself is kept.
  - Some plugins are **mutually exclusive**: one WMS connector at a time. Saving is refused with "Enable one WMS connector at a time" rather than partially applied, and the refusal writes nothing at all, including the plugins in the same save that were individually fine. (WooCommerce is the only shopping connector and Xero the only accounting connector, so they have nothing to conflict with.)
  - The rule is checked against the state the save is about to *land on*, not the state the page was loaded with. If a second administrator enables the other connector of a pair while your form is open, your save is refused rather than silently producing a both-enabled system. Reload to see the current selection before choosing again.
  - Saves are applied as one all-or-nothing change and are serialised against anything that acts on which connector is active (notably cancelling stranded accounting sync rows), so no other part of the system can observe a half-switched selection.
- **Scheduler** — the **Public URL** card and the list of scheduled jobs (see [Cron jobs](#cron-jobs) below).
  - **Public App URL** is the address used for external callbacks and for the scheduled jobs. It must be a plain `https://` address (`http://` is accepted only for `localhost`, `127.0.0.1` or `[::1]`) with no spaces, credentials (`user:password@`), query (`?...`), fragment (`#...`) or shell characters such as quotes, `$` or backticks, because it is written into the scheduler's crontab. Anything else is refused when you save it with a message saying so, and a bad value that is already stored stops the crontab being written until it is corrected. The screen suggests the address you are browsing from when none is set. Saving it needs a recent sign-in (you may be asked to confirm it is you). The same field is in the Company step of the setup wizard.
  - Every save on this tab (the Public App URL, the job list, or **Plugins**) uses **Save & Apply**, which also rewrites the scheduler's crontab. If the settings saved but the crontab could not be updated, an amber message says so and nothing is lost. A red box at the top of the tab ("Scheduler crontab needs attention") says when the crontab is missing, was edited by hand, or carries an out-of-date secret; **Save & Apply** repairs it. On a containerised install the host owns the crontab and the tab says so. On a server where the app is not allowed to change the crontab, the tab says the crontab is maintained by hand and lists the jobs switched on here: the buttons read **Save**, saving records your choices only, and you ask the server administrator to make the change in the crontab. The app cannot read that crontab, so it cannot tell which jobs are missing from it.
- **Activity log retention** (Data Retention tab) — set how many days to keep log entries, per log level (defaults: Info 30, Warning 60, Error 90; 0 keeps them for ever). Saving needs a recent sign-in (you may be asked to confirm it is you)
- **Data retention** (Data Retention tab) — configure archival/deletion windows, in months, for operational records. Defaults: sales orders, purchase orders, customers and stock movements **0 (off)**; sync logs 6; webhook events 3; WMS inbound events 3; WMS sync runs 12. The confirmed **sales invoice and invoice-update** entries of an order are never deleted: refunds read the tax codes the invoice was posted with from them. At the normal window their payload is reduced to those tax-code fields (customer names, emails, line text and the reference are removed). Any accounting sync entry whose payload retention empties keeps only what identifies the posting (its key, the Xero document ids, the EU VAT treatment record and the organisation), so IMS does not queue the same document twice. Accounting sync entries that are still **pending, in progress or failed** are exempt from the age-based deletion: they are unfinished work rather than history, their payload is what a retry posts, and deleting one while a worker is holding it would land a document in the accounting system that nothing in IMS records. They expire normally once they settle (synced or cancelled), so the way to clear them is to resolve them on the Accounting Sync page. One further exemption is in force, and the retention screen shows it: the **webhook events** window compacts processed shopping-webhook rows (it clears the stored payload and keeps the row as a duplicate-delivery tombstone), but WooCommerce **order** deliveries — all of them, at any age — are held back from it while an evidence hold is in force. Their payloads are the only evidence of whether the store stated a currency on orders imported before IMS began requiring one, and emptying one destroys that evidence permanently. Product deliveries — the bulk of the inbox — compact exactly as before, and lowering the window does not reach the held-back orders. There is no automatic expiry: a version that stopped at a recorded cutoff was tried and withdrawn, because it saved nothing until a full retention window had passed and could be made to say the wrong thing in the one direction that destroys evidence for good. The exemption therefore grows while it is on, and it ends when the hold is lifted. The notice beside the setting states how many payloads are being kept alive *solely* by the exemption (held, past your window, and otherwise due for clearing), the total number of order deliveries still carrying a payload, and what lifts it.
- Two kinds of
  record are compacted rather than deleted at the end of their window, because deleting them would
  break something that cannot be reconstructed: webhook events — both shopping and warehouse
  (the row is the idempotency record) — and accounting sync rows whose back-reference is still
  unresolved (the row is the only
  evidence of which accounting document an unlinked order or bill belongs to, and deleting a
  competing one would silently turn a refused-because-ambiguous attribution into a wrong answer). In
  both cases the *content* — payloads, error text, and the customer details and financial lines they
  contain — is cleared on schedule; only the small identifying record is kept.
  Nothing that is still **unresolved** is cleared at all. A warehouse event that failed and was
  dead-lettered, or that is waiting for you to approve it, keeps its full payload however old it
  gets — that payload is what a replay re-attempts, so clearing it would turn a problem you can
  still fix into one you cannot. The same applies to sync runs: **WMS Sync Runs** deletes finished
  runs and their per-item lines, but never a run that has not finished, and never the dry run an
  unconfirmed "Align To WMS" binding is still waiting on — that one run is kept until you confirm
  or change the binding, and the rest of that warehouse's runs expire normally.
  One run is finished for you: a warehouse ASN creation that is still recorded as running 24 hours
  after it started never saved a result (for example the server restarted part way), so the daily
  clean-up marks it failed. This is an internal record; no screen lists it, and marking it does not
  tell you whether the warehouse has the ASN. To find out, look in Mintsoft, or create the ASN again
  from the purchase order or transfer: IMS looks for an existing one in Mintsoft first.
  On **Xero**, a compacted accounting sync row is **still repaired**: the repair sweep can still
  write its external id onto the order or bill, because everything that write needs survives
  compaction. What cannot survive is the follow-up work built from the payload (invoice PDF, payment
  registration, bill attachment). A compacted **journal** also keeps the per-account net the Allocated
  Inventory reversal proof reads, so it stays provable (see *Xero Sync*); a journal whose payload cannot be
  read is left uncompacted and reported. If the sweep repairs one of these rows — or if you retry one by hand
  from the Accounting Sync page, which settles it against the id it already has rather than
  re-sending it — a WARNING is written to the activity log
  (`xero_backreference_followups_discarded`) naming the document, so you can check whether its PDF or
  payment is missing and re-drive it by hand. In both cases the row is settled only once that warning
  has been written, so a retry can never turn one of these rows green without saying what it lost. See *Back-Reference Repair* in the
  accounting sync guide. A row can fall under both rules at once (a failed sync that already has an
  accounting document id): it is kept for the retry AND has its content cleared on schedule, which is
  safe because a document that already posted is never re-sent — only its follow-ups are re-driven.
  One further set of accounting sync rows is **never deleted by age at all**: registered invoice
  payments, applied supplier-credit-note allocations, sales credit-note settlements and sent bill payments (`INVOICE_PAYMENT`,
  `PURCHASE_CREDIT_NOTE_ALLOCATION`, `CREDIT_NOTE_ALLOCATION`, `BILL_PAYMENT`). For those, the row's existence *is* the record
  that the money movement already happened — it is what stops the same payment or allocation being
  sent to the ledger a second time, and for an imported order it is the only such record anywhere.
  Xero's own duplicate protection expires six minutes after the original call, so nothing at the far
  end would catch the repeat. These rows hold only external ids, a bank account id, an amount, a date
  and a reference — no customer names, addresses or line detail — and there is one per payment or
  allocation ever made. Everything else, including invoice PDFs, emails and WooCommerce notes,
  expires on the schedule you configure.
  **Outbound shadow records (held-off writes).** While IMS's outside writes (Xero, Mintsoft, WooCommerce) are held off, each piece of work IMS would have sent is recorded instead, one row per distinct piece of work. Repeat work (the same document and the same content, produced again by a sweep) updates that one row and raises its count; a different content for the same document adds a new row. These rows have no setting and are **never deleted**: the order-delete guard, refund relief, the double-post guard and the warehouse lookup read them long after the accounting sync rows have expired, so a deleted row would make a P1-era order deletable and re-postable. Instead, **6 months after a destination's writes were first seen live** (IMS stamps the first night the destination's writes are open, including the owner's confirmation that the old writer stopped; a rollback to held, a lost grant, a missing confirmation or enforcement switched off removes the stamp, with a warning in the activity log (raised again every night until it has been written, and the nightly cleanup is reported as failed meanwhile), and the 6 months start again; a rollback is only noticed if it spans a nightly run, so one lifted again before the next run does not restart the count; a failed compaction is logged as a warning, reports how many rows it had already compacted before it stopped, and never stops the rest of the nightly cleanup), each older row is **compacted** overnight, in batches: the extra detail (document references, amounts, dates) is cleared, and the identifying fields the guards use are kept. Nothing is compacted while a destination's hold is on or its state cannot be read. To estimate the volume, an operator can count the rows per destination with `SELECT destination, COUNT(*) AS rows, COUNT(compacted_at) AS compacted, COALESCE(SUM(occurrences), 0) AS times_produced FROM outbound_shadow_writes GROUP BY destination;` (`rows` is what is stored, `times_produced` is how many times the work came round); compare `rows` after a day to see the growth in distinct rows per day and multiply by the days of the held-off phase. A compacted row is small, so the table is bounded by the number of distinct pieces of work, not by their detail.
  **What each retention setting destroys, and what it only hides.**
  - *Destroys* (rows are deleted): sync logs, stock movements (old ones), finished WMS sync runs, and activity-log entries by level.
  - *Compacts* (the row stays, its content is cleared): shopping and warehouse webhook events, outbound shadow records (see above), and accounting sync rows whose back-reference is still unresolved.
  - *Only hides* (the row is flagged archived and every value on it survives): **sales orders**, **purchase orders** and **customers**. Archiving removes them from lists. It does **not** erase a name, an address or an email.
  - **Customers are archived only when all of their orders are archived**, and orders are archived by the separate **sales orders** window (off by default). Turning on the customers window alone therefore does nothing at all: enable the sales-orders window first.
  - None of the retention settings erases personal data. That is done by the GDPR erasure, which follows WooCommerce's own anonymisation and the operator's **GDPR Anonymise** button: see [Personal-data erasure](erasure.md). IMS has no separate erasure schedule of its own.

- **Where to see health** — there is no single system-health page. FX freshness and the helper-plugin probe are on **Settings > Accounting > FX Rates** (Integration health card); failed and stuck sync work is on **Integrations** (banners at the top, the **Sync Exceptions** inbox and the **Event Timeline**); the scheduled checks below raise a notification (bell icon) to administrators when something needs attention; and the **Activity** page records every run.
- **Database reset** — reset system data with three levels of severity:
  - **Transactions only** — clears orders, invoices, and movements but keeps products and settings
  - **Products** — clears products and all related data
  - **Full reset** — returns the system to a blank state

All reset options require a typed confirmation to prevent accidental data loss.

If you need to change the organisation base currency after setup, use a database reset and reconfigure the system from scratch.

### Cart engine (built, switched off)

IMS has two switches for its own cart engine, which prices a basket in IMS, and a setting that names who takes the webshop's payments. All are **off**. While the switches are off the pages **Cart test quote** and **Cart comparison** do not exist and the jobs `cart-comparison`, `cart-expiry` and `cart-checkout-recovery` do nothing. To put the comparison to work, an administrator follows `docs/ops/cart-comparison-rollout.md`; to try or switch off the webshop checkout, `docs/ops/cart-checkout-rollout.md`.

- `cart_engine_enabled` (off by default): the cart engine itself.
- `cart_comparison_enabled` (off by default): the comparison of the engine's quotes with shop orders. It can only be turned on while `cart_engine_enabled` is on, and `cart_engine_enabled` cannot be turned off while it is on.
- `cart_payment_provider` (empty by default): empty for none, or `dummy`, the test provider, which takes no money. Never set it where the accounting sync posts to the real ledger.

All three are administrator settings with no settings screen: they are set on the server with `npm run settings:set ... --yes --confirm-admin`.

The cart engine reads `cart_currency_surcharges` (default `{}`). Shop prices are kept in the base currency (GBP); a price in another currency is the GBP price converted at the day's exchange rate, plus that currency's **surcharge**, a percentage. The value is a JSON object of currency code to percentage written as text, for example `{"EUR":"2","USD":"2","NOK":"2"}`. A currency that is not named has no surcharge. Each code is three capital letters and not the base currency (GBP); each percentage is from 0 to 20 with at most 2 decimals. If the stored value does not follow these rules, no currency except the base currency (GBP) can be priced. The surcharge changes shop prices only: it never changes the accounting exchange rate, invoices, Xero or stock values. There is no screen for this setting yet; it is set on the server with `npm run settings:set` (below).

The cart engine also reads `cart_free_shipping_methods` (default `[]`): a JSON array of the free shipping methods, each with `id` (as the shop writes it on an order, for example `free_shipping:127`), `labels` (`en`, `de`, `fr`, `es`), `courierKey` (the courier service that sends a free order, or `null`), `countries` (two-letter codes, or `["*"]` for every country no other method names), `requires` (`none`, `coupon`, `min_amount`, `either` or `both`), `minAmount` (GBP as text, compared including VAT; needed for `min_amount`, `either` and `both`, otherwise it may be `null`) and `ignoreDiscounts` (`true`: compared before discounts). No two methods may share an id or a country. A stored value that does not follow these rules is treated as not known, not as "no free shipping". Do not fill it until the translated labels and the courier service are known. While the cart engine is off (`cart_engine_enabled`), nothing uses this setting; while it is on, the test quote, the comparison with shop orders and the webshop's baskets use it.

Both values are set with `npm run settings:set -- --key <key> --value '<JSON>' --by <name> --reason "<text>" --yes --confirm-admin`; without `--yes` it is a dry run. The value is checked by the same rules that read it, an invalid one is refused and nothing is written, and it is stored written out again from what was read (so a key given twice keeps the last value). `npm run settings:get -- --key <key>` shows it and says when the stored value cannot be read.

### Product editor (built, switched off)

The switch `product_editor_enabled` (off by default) is for the product editor inside IMS, which is being built. It is an administrator switch with no settings screen: it is set on the server with `npm run settings:set ... --yes --confirm-admin`. No screen uses it yet; on its own it changes nothing, and together with `product_translation_enabled` it lets the job `product-translate` work.

### Machine translation of products (built, switched off)

With `product_editor_enabled` and `product_translation_enabled` on, and IMS the master of product translations, the hourly job `product-translate` drafts German, French and Spanish texts of products whose English text is approved. **Every draft waits for a person to approve it.** It needs `product_translation_model`, the two prices `product_translation_input_usd_per_mtok` and `product_translation_output_usd_per_mtok`, the key `product_translation_api_key`, and spends at most `product_translation_daily_budget_usd` (3 US dollars by default) a day. All are administrator settings set on the server; see `docs/product-master.md`, "Machine translation".

The setting `product_import_picture_hosts` names, separated by commas, the hosts besides the shop's own from which the product import may fetch pictures (for example a picture delivery network). It is empty unless set, is set the same way as the switch above, and has no settings screen. An entry that is no host name (an address, a port, a path) is left out by the import and named, also where it was written past the settings command.

Which system is the master of each group of product fields is kept in `product_master_groups`. Every group is mastered by WooCommerce, and neither a settings screen nor `settings:set` can change that. A second stored list, `product_master_groups_once_ims`, names the groups the IMS has ever mastered; no screen or command writes it either. The `customs` group holds the shipping and customs facts: HS code, US tariff code, country of origin, customs description, weight and the three dimensions. Until the push to WooCommerce reads this map, the WooCommerce product direction setting alone decides what is sent to WooCommerce.

### Cron jobs

The system relies on scheduled jobs to keep external systems in sync and to maintain data hygiene. They are managed on **Settings > System > Scheduler**: each job has an on/off switch and a frequency, grouped by area (System, WooCommerce, Xero, Mintsoft and WMS groups only appear when that plugin is on). Change what you need and press **Save & Apply**; the system writes the schedule into the server's crontab. Each cron endpoint requires the `CRON_SECRET` bearer header in the request.

**After an upgrade, press Save & Apply once.** A job that is new in a release, or whose frequency changed, only reaches an existing crontab when you save the Scheduler. Since 2.0.0 this applies to **Mintsoft Despatch Poll** (`mintsoft-dispatch-sync`, every 15 minutes, new), **WooCommerce Reconcile** (`wc-reconcile`, now hourly instead of daily) and **Xero Chart of Accounts Refresh** (`xero-chart-sync`, new, daily at 00:30). The frequency boxes show the defaults below until you change them, and a fresh install's first crontab may use slightly different times until you save.

Defaults are what the Scheduler shows until you change them. "On" means switched on by default.

| Cron endpoint | Purpose | Default frequency | On by default |
|---|---|---|---|
| `/api/cron/fx-rates` | Fetch exchange rates from frankfurter.dev (the ECB rates) and replay any WooCommerce orders waiting for a rate. With the Aelia FX source (not yet switched on) it would read them from the store instead | Daily at 07:00 | On |
| `/api/cron/wc-reconcile` | WooCommerce backup reconciliation of orders and products and stock catch-up | Hourly | On |
| `/api/cron/wc-withdrawal-sweep` | Re-check every order IMS refused (EU withdrawal requests, orders held back by the status selection or an unmapped status) against the live store | Every 15 min | On |
| `/api/cron/shopping-webhook-inbox` | Process stored WooCommerce webhook events, retry queued "completed" pushes, and (only when `trackship_refire_enabled` is `true`) re-register shipped orders TrackShip holds no shipment for | Every 5 min | On |
| `/api/cron/mobile-push` | Send notifications to paired handheld scanners. Does nothing while scanner notifications are off (the default) | Every 1 min | On |
| `/api/cron/accounting-sync` | Drain the pending accounting sync queue | Every 5 min | On |
| `/api/cron/accounting-payment-poll` | Detect paid invoices and bills in Xero | Every 15 min | On |
| `/api/cron/accounting-payment-reconcile` | Slow backlog check of every linked invoice and bill against its current Xero status (report only unless switched to apply) | Daily at 03:00 | On |
| `/api/cron/accounting-daily-batch` | Xero sub-ledger A1/A2/B journals | Daily at 02:00 | On |
| `/api/cron/xero-chart-sync` | Refresh the stored Xero chart of accounts (read only) before the balance snapshot | Daily at 00:30 | On |
| `/api/cron/account-balance-snapshot` | Xero account balance snapshots (needs the trial-balance permission; see [Xero Accounting Sync](xero-sync.md)) | Daily at 01:00 | On |
| `/api/cron/xero-tax-rate-drift` | Compare IMS tax rates with the live Xero rates and raise the drift alert | Hourly | On |
| `/api/cron/accounting-fx-revaluation` | **Retired.** Answers a successful skip and does nothing: Xero revalues open foreign balances itself | — | Not in the Scheduler list; do not schedule it, and remove it from the server's own cron if it is there |
| `/api/cron/delivery-status` | Tracking provider polling | Every 15 min | On |
| `/api/cron/refund-reservation-release` | Retries refund accounting that did not finish (nothing is retried while accounting sync is off), then releases stock reservations for refunded units | Every 15 min | On |
| `/api/cron/product-sync-marks` | Sends the shop and warehouse sync owed by products edited by CSV, 25 products per run | Every 5 min | On |
| `/api/cron/reallocation-sweep` | Re-run allocation for processing orders left short | Every 15 min | On |
| `/api/cron/invariant-check` | Scheduled data-integrity check (see below) | Daily at 04:00 | On |
| `/api/cron/read-sync-liveness` | Hourly check that every read feed that keeps IMS current (store order sweep, warehouse despatch poll and status refresh, account balance snapshots, tax rates, chart refresh, and the optional Mintsoft returns sync and product verification while their jobs are on; one that has never run gets a grace period of its own limit after being switched on before it can alarm) has succeeded recently; alerts administrators once per breach | Hourly (at :25) | On |
| `/api/cron/writers-check` | Hourly record of whether IMS and another system could both write the same thing; for the switchover only | Hourly (at :40) | Off |
| `/api/cron/invoice-documents` | Fetch the customer invoice PDF from the ledger for storefront orders after a set start date, and for any historic order a customer has asked for (when on-demand fetch is on) | Every 15 min | Off |
| `/api/cron/backup` | Database backup (also controlled from Backup & Restore) | Daily at 01:00 | Off until you switch it on |
| `/api/cron/product-lifecycle-archive` | Auto-archive exhausted EOL products | Daily at 00:30 | On |
| `/api/cron/recompute-product-lead-times` | Recompute each product's observed supplier lead time for Reorder Planning | Daily at 04:00 | On |
| `/api/cron/inventory-snapshot` | Daily on-hand quantity and value snapshots for inventory analytics | Daily at 00:00 | Off |
| `/api/cron/reconciliation-pack` | Run the reconciliation pack on a schedule and record every start in the activity log. Refuses to run until a phase is set; reads no vendor unless its separate WooCommerce option is on (also off). For the switchover; its options sit below the job list | Daily at 03:00 once switched on | Off |
| `/api/cron/activity-cleanup` | Trim old activity log entries | Daily at 03:00 | On |
| `/api/cron/mintsoft-webhook-sweeper` | Drain Mintsoft webhook events | Every 5 min | On |
| `/api/cron/mintsoft-dispatch-sync` | Poll Mintsoft for despatches of orders IMS has pushed and progress the IMS shipment and tracking. Reads from Mintsoft only and never logs in (use a fixed API key; with username and password it skips once the stored key has expired) | Every 15 min | On |
| `/api/cron/mintsoft-stock-sync` | Poll Mintsoft warehouse stock and queue discrepancy handling for bound warehouses | Hourly | Off |
| `/api/cron/mintsoft-returns-sync` | Poll the Mintsoft returns feed and stage items for review | Hourly (at :15) | Off |
| `/api/cron/mintsoft-product-verify` | Check Mintsoft product/barcode mappings against IMS products | Daily at 03:00 | Off |
| `/api/cron/mintsoft-bundle-verify` | Check KIT composition against the linked Mintsoft bundle | Daily at 03:30 | Off |
| `/api/cron/wms-order-push` | Push paid, ready-to-fulfil orders for WMS-bound warehouses to the WMS and propagate cancellations | Every 10 min | **Off** |
| `/api/cron/wms-order-status` | Refresh cached WMS order statuses that power the sales-list status chips | Every 15 min | Off |
| `/api/cron/wms-order-reconcile` | Daily order-level check of IMS against the WMS (orders never pushed, deleted in the WMS, cancelled but still active there) | Daily at 05:30 | Off |
| `/api/cron/wms-watchdog` | Hourly checks for purchase-order receipts overdue with no warehouse booking, and warehouse bindings whose stock sync went quiet; alerts administrators once per breach | Hourly (at :15) | On |
| `/api/cron/cart-comparison` | Price new store orders with the cart engine and record how the amounts differ. For testing the engine; does nothing unless the cart engine and its comparison are both switched on | Hourly (at :17) | Off |
| `/api/cron/cart-checkout-recovery` | Finish webshop payments, orders and captures that were interrupted, end checkouts whose time has passed, and notify the administrators of those that need a check. Does nothing unless the cart engine is switched on | Every 5 minutes | Off |
| `/api/cron/product-translate` | Draft missing and out-of-date German, French and Spanish product texts for a person to review. Does nothing unless the product editor and translation are both switched on and IMS is the master of translations | Hourly (at :41) | Off |
| `/api/cron/cart-expiry` | Expire old webshop baskets, remove their contact details and addresses, and delete them 30 days later. Does nothing unless the cart engine is switched on | Daily at 03:23 | Off |
| `/api/cron/email-outbox` | Send queued emails | Hourly | Not in the Scheduler list; schedule it from the server's own cron |
| `/api/cron/hs-classify` | Background HS-code classification sweep | Every 15-30 min | Not in the Scheduler list; schedule it from the server's own cron |

The Mintsoft and WMS jobs are explained on [Warehouse (Mintsoft)](warehouse.md); the push, status and reconcile jobs only matter once you have bound a warehouse to the WMS.

### Cron rate limits

Each cron endpoint has a rate limit to prevent accidental over-invocation. It follows the job's frequency, with headroom for jitter and retries:

- Daily and hourly jobs: three runs per period (the scheduled run plus two spare)
- Jobs that run more often than hourly: the number of scheduled runs per hour plus a quarter (at least two) spare
- The jobs that call Xero are also held to a rolling daily run budget, so a leaked secret used from many addresses cannot multiply runs

If your cron daemon retries on transient errors and the underlying issue resolves itself, a further run in the same window may be denied with HTTP 429. Adjust your cron daemon's retry policy or contact your system administrator.

For multi-instance deployments (multiple application replicas behind a load balancer), set `RATE_LIMIT_BACKEND=redis` and `REDIS_URL` so the rate limit is shared across replicas. The default in-memory backend doesn't share state.

### Invariant check and other alerts

The system runs a daily invariant check (04:00 by default) that scans inventory, accounting, and sales data for known drift conditions (negative stock, orphan cost layers, refund-status mismatches, etc.). Critical findings send a **notification to administrators** (bell icon, top bar) that says in plain words what is wrong and links to the list under **Nightly check results** at the top of the exception inbox (**Sync > Exceptions**). Where the check compares an IMS figure with a Xero figure (stock value, cost of goods sold, stock in transit), the notification gives both figures, the difference and the date. While IMS is not yet sending entries to Xero and your old system still posts there (the parallel run), these comparisons are expected to differ: they are listed as expected and you are not notified about them. Once IMS is sending entries they count again by themselves. A part of the check that could not run is notified and listed as not checked. The same is true when the stock value, cost of goods sold or stock in transit comparison with Xero cannot be made (for example no account is mapped, or there is no Xero balance yet): the notification and the list say which figure was not compared, why and what to do. You are told when it starts, not every night. This is only reported while a Xero connection is set up, sync is switched on and IMS is allowed to send entries; until then nothing is expected to be compared. It does not affect the go-live checks. A check that stops because there are more records than one run can go through is listed there too. You are told when the set of problems changes, not every night. So are a short list of actionable warnings: stock whose cost layers do not add up, goods stranded in transit between warehouses, failed accounting postings, refunds whose credit note or reversal has not been sent to the ledger, and a refund reversal IMS cannot decide. A warning notifies only when it newly appears or its count rises since the previous complete run, so you are not told the same thing every day. Everything the check finds is also written to the **Activity** page.

Two hourly checks raise their own administrator notifications, once per problem rather than once per run:

- **Read-sync liveness** — a feed that keeps IMS current (storefront order sweep, warehouse despatch poll, WMS order-status refresh, Xero account balance snapshot, tax rates, chart of accounts) has not succeeded within its limit. A feed whose job is switched off is reported as off.
- **WMS watchdog** — a purchase-order receipt is overdue with no warehouse booking, or a warehouse binding's stock sync has gone quiet.

An administrator can also run the invariant check by hand from the server.
