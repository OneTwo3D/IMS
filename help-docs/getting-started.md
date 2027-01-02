# Getting Started

Welcome to One Two Inventory -- a complete inventory management system for tracking stock, purchasing, sales, manufacturing, and business analytics.

Whether you manage a single warehouse or multiple locations, One Two Inventory gives you real-time visibility over your products, costs, and order flow.


## What You Can Do

- **Inventory** -- Track products across warehouses with FIFO costing and real-time stock levels.
- **Purchasing** -- Create purchase orders, receive stock, manage suppliers, and handle landed costs.
- **Sales** -- Process sales orders with smart stock allocation, multi-warehouse shipments, and delivery tracking.
- **Manufacturing** -- Define bills of materials and build finished goods from components.
- **Integrations** -- Optionally connect shopping and accounting platforms such as WooCommerce and Xero.
- **Analytics** -- Monitor gross sales, net sales, COGS, and margin from a live dashboard.


## First Steps

> **New here?** For a step-by-step walkthrough of the setup wizard, see the [Setup Wizard Walkthrough](onboarding-walkthrough.md). For unfamiliar terms (FIFO, COGS, EOL, etc.), see the [Glossary](glossary.md). For common errors, see [Troubleshooting](troubleshooting.md).

### 1. Log In

Use the credentials provided by your administrator. If you have forgotten your password, click **Forgot password?** on the login page (see [User Management & Security](user-management.md#forgotten-password)). If you are the first user, follow the **Setup Wizard** (`/onboarding`) to configure the system. If you open a link to a page while signed out (or your session has ended), you are taken to that page after you sign in.

### 2. Set Up Company Details

Navigate to **Settings > Company** and enter your business name, address, timezone and base currency; set the financial year start date in **Settings > Accounting** (the Setup Wizard has a step for each).

Set the base currency carefully. It becomes the system's reporting and valuation currency and is intended to be chosen once for a fresh installation. Changing it later requires a database reset.

### 3. Configure Warehouses

Go to **Settings > Inventory** and create at least one warehouse. Each warehouse tracks its own stock levels independently.

### 4. Connect Integrations (optional)

If you use WooCommerce, Xero, or Mintsoft, switch them on in **Settings > System > Plugins** (the **Integrations** item then appears in the sidebar) and connect them from **Integrations**. After entering credentials, you must **click "Test Connection"** before sync activates — this is the system's safety net against silently running with bad credentials. Only one warehouse (WMS) connector can be on at a time. See the [Setup Wizard Walkthrough](onboarding-walkthrough.md) for connector-specific instructions.

### 5. Add Products

Open **Inventory > Products** and click **New Product**. Fill in the SKU, name, product type, lifecycle status, and pricing. You can add products one at a time or import them in bulk via CSV.

For new products that aren't ready for sale yet, set **lifecycle status to Draft** — they can still be purchased but won't be sellable until you flip them to Active. See the [Glossary](glossary.md#products) for the full lifecycle.


## Notifications

The notification bell in the top bar shows system alerts and updates. Notifications are colour-coded by type:

- **Info** (blue) — routine system events
- **Success** (green) — completed operations
- **Warning** (orange) — items that may need attention
- **Error** (red) — failures requiring action

Unread notifications are indicated by a badge on the bell icon. Click a notification to view its details or navigate to the relevant page.

Administrators also receive alerts from the scheduled checks (for example failed accounting postings, goods stranded in transit, or a data feed that has stopped updating). See [Troubleshooting](troubleshooting.md).


## Navigation

**While a page loads.** When you open a page, a thin bar runs along the top of the window and the menu entry you picked shows a spinner until the page is there. The Sales Orders, Purchase Orders and Products lists and the Analytics reports show grey placeholder rows while their figures are read. You do not need to click again.

**The top bar.** From left to right it holds the sidebar button, three status pills, the search field, the notification bell, the light/dark switch and your user menu.

- **Sidebar button** (the small panel icon). It hides the sidebar completely, so the page uses the full width, and shows it again. Your choice is remembered in this browser. Until you have chosen, the sidebar starts hidden on screens narrower than 1024 pixels (a tablet held upright) and shown on wider ones. On a phone the same button opens the menu as a drawer that closes when you pick a page or press Escape.
- **Status pills.** *Needs action* is the total on the dashboard's Needs attention card (sync exceptions, failed accounting rows, paused receipts, stock discrepancies) and opens the dashboard, where the Needs attention card breaks it down by category with a link to each list. It is grey when nothing needs action. *Warnings* counts sales orders that are On Hold or Pending Payment, and *In progress* counts orders being processed, allocated, picked or packed; both open the sales order list already filtered. Each pill shows an icon, a number and a word, so you never have to tell them apart by colour alone. A pill is grey when its count is 0 and turns red (Needs action), amber (Warnings) or blue (In progress) only when there is something in it. Every pill is a link (keyboard focusable, with a visible focus ring; the screen-reader name is the visible text, for example "3 Warnings"); clicking *Needs action* opens the one list holding the items when they are all of one kind (for example the sync exceptions list), otherwise it scrolls to the Needs attention card (if you are already on the dashboard, the page is refreshed first so the card matches the number). A pill only appears if your role can act on it, and the numbers refresh every minute.
- **Search.** Click the search field, or press `Ctrl`+`K` (`⌘K` on a Mac) or `/`. Type at least three characters to search the records your role can open:
  - **Sales orders**, by everything the sales order list searches: order number, shop order number, customer name or e-mail, tracking number and the SKU of a line.
  - **Products**, by SKU, name, barcode or manufacturer part number, variations and archived products included.
  - **Purchase orders**, by reference, supplier reference, tracking number, supplier name or product SKU.
  - **Customers**, by name, company or e-mail, and **Suppliers**, by name, contact name or e-mail.

  Each group shows a few results and **See all in …**, which opens that list with your search filled in. Results show names and numbers only, never an e-mail or postal address.
- **Scanning.** A product barcode (or an exact SKU, order number or PO reference) comes first, so you can scan into the search field and the Enter the scanner sends opens that record.
- **Go to and New.** The same field offers the pages of your menu (type part of the name) and **New sales order**, **New purchase order**, **New product** and **New stock adjustment**, each only if your role may do it. The field lists the *New* actions as soon as you open it.
- **Keys.** The arrow keys move through the list and `Enter` opens the highlighted line. With no line highlighted, `Enter` opens an exact match, otherwise the first group's full list. A *New* or *Go to* entry does not wait for the record search if you have moved to it with the arrow keys or typed its whole name (for example `new purchase order`). If you typed only part of its name, `Enter` waits for the search, so that a scanned barcode or number still wins; if the search then fails or is busy, nothing opens and the message is shown. `Escape` closes the list and puts you back where you were. `Ctrl`+`K` does nothing while a dialog is open or while you are in a multi-line text box or text editor. Search only opens pages and records; it changes nothing.

**On a phone or scanner** (a narrow screen, or a phone held sideways) the top bar is smaller: the status pills show the icon and number only, and search is behind the magnifier button, which opens the field over the top bar (close it with the X). Page headers on the product and profile pages scroll away with the page. While you edit a product, a row with *Cancel* and *Save Product* stays at the top; on your profile the *Save Changes* row stays.

The sidebar organises the system into sections:

| Section | Purpose |
|---|---|
| **Dashboard** | KPIs, charts, and operational summaries |
| **Inventory** | **Products** (the catalogue, stock levels and product details). Users who can edit products also get an **HS codes to review** button on the Products page, which opens the customs-code suggestions to approve |
| **Stock Control** | **Stock Adjustments**, **Warehouse Transfers** and **Stock Counts** |
| **Purchases** | **Purchase Orders** and **Suppliers** |
| **Sales** | **Sales Orders** and **Customers** (allocation, shipments and fulfilment are on the order) |
| **Analytics** | Sales, purchasing, and inventory reports (the reports you see depend on your role) |
| **Manufacturing** | Build orders for BOM products |
| **Integrations** | External shopping, accounting and warehouse connectors, plus sync problems and the exception inbox. This item only appears when at least one integration plugin is enabled |
| **Activity** | The activity log: who did what, and when |
| **Help** | These articles |
| **Settings** | **Company**, **Inventory**, **Sales**, **Purchasing**, **Accounting** (only with an accounting integration), **Users**, **Backup & Restore**, **Erasure records** and **System** |

You only see the sections your role allows (for example Settings is for administrators); see [User Management & Security](user-management.md).


## Key Concepts

### Product Types

| Type | Description |
|---|---|
| **Simple** | A standalone product with its own SKU and stock level. |
| **Variable** | A parent product that holds shared details. It is not stocked directly -- its variants are. |
| **Variant** | A child of a Variable product representing a specific option combination (e.g. size/colour). Tracked and sold individually. |
| **Kit** | A bundle of existing products sold as one unit. Kit stock is calculated from its components -- no separate stock is held. Kits can be standalone SKUs or child variants under a Variable parent. |
| **BOM** (Bill of Materials) | A product that is manufactured from components. Components are consumed and finished goods are produced via build orders. BOMs can be standalone SKUs or child variants under a Variable parent. |
| **Non-Inventory** | A product tracked for sales and purchasing but not counted in stock (e.g. services, digital goods). |

### Warehouses

A warehouse is any location where you hold stock -- a physical warehouse, a shop floor, or a third-party logistics provider. Each product's stock is tracked per warehouse.

### Stock Levels

Every product has four stock-level figures per warehouse:

- **On Hand** -- The total physical quantity in the warehouse.
- **Allocated** -- Quantity reserved for confirmed sales orders. Click the figure to see which orders hold the allocation.
- **Available** -- On Hand minus Allocated. This is what you can sell or transfer right now.
- **Incoming** -- Quantity expected from open purchase orders, in-transit transfers, in-progress manufacturing, or WMS ASN evidence. Click the figure to see the source documents.

### Product Lifecycle

Every product has a lifecycle status that controls what you can do with it:

| Status | Sellable? | Purchasable? | In reorder forecasts? |
|---|---|---|---|
| **Draft** | No | Yes | Yes |
| **Active** | Yes | Yes | Yes |
| **EOL** (End of Life) | Yes (from existing stock) | No | No |
| **Archived** | No | No | No |

The system auto-archives EOL products once stock and incoming supply hit zero. See the [Glossary](glossary.md#products) and [Inventory documentation](inventory.md#lifecycle-status) for more detail.


## Where to find help

Settings pages, the integration screens and each section of the exception inbox have a **Help** link. It opens the matching help page in a new tab.

| Topic | See |
|---|---|
| Step-by-step setup | [Setup Wizard Walkthrough](onboarding-walkthrough.md) |
| Unfamiliar terms | [Glossary](glossary.md) |
| Errors and unexpected behaviour | [Troubleshooting](troubleshooting.md) |
| Detailed inventory features | [Inventory](inventory.md) |
| Sales workflows | [Sales Orders](sales.md) |
| Purchasing workflows | [Purchasing](purchasing.md) |
| Settings | [Settings](settings.md) |
| Activity log | [Activity Log](activity-log.md) |
| Personal-data erasure | [Personal-data erasure](erasure.md) |
| WooCommerce integration | [WooCommerce Integration](woocommerce.md) |
| Xero accounting sync | [Xero Accounting Sync](xero-sync.md) |
| User roles & security | [User Management & Security](user-management.md) |
| Manufacturing | [Manufacturing](manufacturing.md) |
| Analytics & reports | [Analytics](analytics.md) |
