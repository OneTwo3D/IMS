# Dashboard

The dashboard gives you a real-time snapshot of business performance. It combines financial KPIs, trend charts, and operational summaries on a single page. It opens on **This Month** compared with the **Previous Period**. The chosen period and comparison are kept in the page address, so a reload, a bookmark or a shared link shows the same view. Dates and times on it are shown in the organisation's time zone (Settings > Company), so everyone sees the same day boundaries.

Administrators who have not finished or dismissed the guided setup also see a **Welcome** banner at the top; see the [Onboarding Walkthrough](onboarding-walkthrough.md). Supplier users never see the dashboard: they land on the supplier portal.


## Start here (new installations)

Until the first purchase order or sales order exists, the dashboard shows a **Start here** checklist in place of the period selector, the sales figures and the charts, which would all be empty: **Add a supplier**, **Add your products**, **Record your opening stock** and **Raise a purchase order**. Each is marked **Done** or **To do**, and is a link if your role may do it. The **Needs attention** card and the operational tiles stay. The first purchase order or sales order ends the checklist and the dashboard described below appears.


## Needs attention

The **Needs attention** card at the top of the dashboard answers "what needs doing today". It has two parts, and every count in it is a link to where you act on it:

- **Problems**: something has failed and nothing will retry it on its own. One count per category, with a total (the number in the header's **Needs action** pill). Each is marked **Urgent** or **Check** and urgent ones come first. Each count links to a section of the sync exception inbox (**Sync > Exceptions**), or to the Integrations page for items that live there.
- **Work waiting**: ordinary queues, marked **To do**, each linking to a list already filtered to exactly the records counted:

| Queue | Counts and opens | Shown to |
|---|---|---|
| Orders to allocate | Sales orders in **Processing** | roles with sales access |
| Orders to ship | Sales orders **Allocated**, **Picking** or **Packing** | roles with sales access |
| Stock counts in progress | Stock counts **Counting in progress** | roles that may adjust stock |

Archived orders are not counted. When there is nothing in either part the card says **Nothing needs attention**; if a count could not be read it says so instead. The card does not cover overdue purchase orders, products below their reorder point or negative stock, because none of their lists can yet be opened filtered to exactly those records: see **Purchasing analytics > Open Purchase Orders**, **Reorder Planning** and **Negative Stock**.

The problem categories:

| Category | Opens |
|---|---|
| Warehouse order pushes blocked | Exception inbox, "Orders the warehouse has not received" |
| Dispatch reconciliation dead-lettered | Exception inbox, "Despatched orders IMS could not record" |
| WooCommerce refunds parked | Exception inbox, "Parked refunds not yet recorded in IMS" |
| Warehouse queries to raise | Exception inbox, "Raise a warehouse query" |
| Other sync exceptions | The exception inbox (everything else it counts) |
| Failed accounting sync rows | The accounting connector's Sync Log, showing failed entries only |
| Paused warehouse receipts | The warehouse connector's page, at Receipt Reviews (administrators) |
| Open stock discrepancies | The warehouse connector's page, at Open Discrepancies |

You only see the categories your role may act on, and the total covers only those. Problem counts are cached for about a minute, so a cleared item can take up to a minute to disappear; work-waiting counts are read each time the page loads.

The notification bell also announces newly failed items in these categories: blocked warehouse order pushes, parked refunds, failed accounting rows, paused receipts and new stock discrepancies. Each item is announced once, as a single notification per category listing how many are new. An item that stays open does not notify again; if it clears and later fails again, it does. Dispatch dead-letters were already announced by the dispatch sweep, so they are not announced a second time.


## KPI Cards

Four headline figures appear at the top of the dashboard:

| KPI | What It Measures |
|---|---|
| **Invoiced revenue (gross sales)** | Goods sold on invoiced orders, **excluding VAT and shipping**, before discounts and returns are taken off. Invoiced revenue counts every order that has an invoice, paid or not, excluding cancelled and draft orders: an order has an invoice when IMS has posted a Xero invoice for it or, during the parallel phase while Xeroom raises the Xero invoices, when it is a WooCommerce order carrying the invoice number Xeroom generated (an invoice number IMS generated itself does not count until the invoice has been posted to Xero); after the switchover IMS posts the invoices itself and the same rule applies. |
| **Net Sales** | Gross sales minus discounts and goods refunds, all excluding VAT. |
| **COGS** | Cost of goods sold, calculated from FIFO cost layers. |
| **Margin** | Net sales minus COGS, shown as both a value and a percentage. |

Each card shows the current period value, the comparison period value, and the percentage change between them.

**Which day and which money.** An order counts on the day the shop took it (else the day it was created in IMS), and a refund on the day the shop made it. Shipping, VAT, duty and fees are not sales. Neither is selling a gift card: it is money owed to the customer, shown on the **Gift cards sold** card; an order of gift cards only is not counted as an order, and the order later paid with a card counts in full. An order paid partly with store credit counts at its full value only where the shop import assessed the credit; otherwise it counts at what was left to pay. **Duty and fees charged to customers** (import duty, EU duty, EU customs fees) has a card of its own. Deleted shop products show as "Deleted product: <name>"; where no cost is on record for one, its whole order is left out of COGS, profit and margin. See *Which day and which money* in Analytics.

**Orders completed before the opening stock count are left out of COGS, profit and margin.** Old shop orders imported as already completed before the opening stock was counted carry no cost (no shipment, no stock movement), so counting them would overstate profit. Sales, order counts and the Best Sellers revenue and quantity include them; COGS, profit, Margin %, the margin charts, the Cash Bridge margin bar and the margin beside each Best Seller are taken over the orders whose cost is on record. The COGS card says how many orders were left out ("Profit excludes N orders completed before the opening stock count (no cost recorded)"), so the Cash Bridge carries an explicit **Excluded (no cost recorded)** step (their net sales) between Net Sales and COGS and still adds up to the Margin bar. If those orders carry credit that could not be subtracted (VAT-inclusive or with no recorded basis), the step's tooltip marks its amount `≤` (`≥` where all of that credit is negative, `?` where it is both positive and negative). An order created before the count but despatched through IMS afterwards has a cost and stays in. See *Orders completed before the opening stock count* in Analytics for the exact rule.

**Orders not shipped yet are costed with an estimate.** COGS, profit and margin use today's unit cost for units still to ship, until they ship and the real cost takes over. This covers the tiles, the comparison period, both charts, the Cash Bridge and Best Sellers. The COGS card says, for example, *Includes estimated cost for 29 orders not shipped yet.*, and a chart point holding such orders reads "(estimated)". An order with a unit whose cost is not known, including goods on a line with no linked product (duty, fee and gift card lines are not goods), is left out of COGS, profit and margin (*3 orders left out: no cost known.*); it is included in the Cash Bridge's **Excluded (no cost recorded)** step. Sales, orders and units include it. See *Orders not shipped yet* in Analytics.

COGS, profit, margin, the Cash Bridge, the COGS and Margin % charts, the margin beside each Best Seller and the Inventory Value tile are shown to Admin, Manager and Finance users only. Other roles see the rest of the dashboard without them.

### Figures marked with a symbol

Net sales is built from amounts that exclude VAT. A return recorded including VAT is converted only
where the VAT stored on the order and the return allows it. Where it does not, the return is **not**
subtracted: the amount is reported separately, under "Not subtracted", and the figures derived from
net sales are marked:

| Mark | Meaning |
|---|---|
| (no mark) | Every return in the period could be subtracted. The figure is exact. |
| `<=` | The true figure is **at most** this one. It is too high by at most the "Not subtracted" amount. |
| `>=` | The true figure is **at least** this one. All of the credit that could not be subtracted is negative (a reversal). |
| `?` | A bound exists, but **which side of this figure the true one falls is not established.** |

A figure marked `<=` is rounded **up** and one marked `>=` is rounded **down** to the last digit shown,
including the shortened card figures such as `£12.4K`, so the mark is true of the printed number. It
can therefore differ by one in that digit from the same amount shown without a mark.

Net sales, profit and average order value move one for one with the unsubtracted credit, so they are
marked `?` only where that credit is both positive and negative. **Margin %** is a ratio, and an
unsubtracted return changes both the top and the bottom of it, so it can be marked `?` where the
amounts beside it are marked `<=` or `>=`. Where the arithmetic cannot settle the direction, the
figure is still shown and only the claim about its direction is withheld.

The percentage-change badges show a dash instead of a direction whenever either period carries an
unsubtracted return, because the two periods withhold different amounts and the sign of the change
is not established.


## Time Period Selector

Choose which period the dashboard reports on. The following options are available:

- Today
- This Week
- This Month
- This Quarter
- This Year
- Financial Year
- Last 7 Days
- Last 30 Days
- Last 90 Days
- Last 365 Days
- Custom Range (choose a start and end date and click **Apply**). The range can be at most 5 years, the start date must be on or before the end date, and dates before 1900 are not accepted. If the range breaks one of these rules, a message under the selector says so, the figures stay as they were, and the comparison selector stays on the comparison they use


## Comparison Periods

Compare the selected period against a prior period to spot trends:

Pick the comparison from the second selector:

- **vs Previous Period** -- The equivalent duration immediately before the selected period.
- **vs Previous Year** -- The same dates one calendar year earlier.
- **vs Previous FY** -- The same dates one financial year earlier.


## Charts

### Net Sales, COGS, and Margin %

Three time-series charts track net sales, cost of goods sold, and margin percentage over the selected period. Hover any point to see its value; where that bucket carries an unsubtracted return the tooltip states the bound, using the same marks as the KPI cards above. The horizontal axis adapts its granularity automatically:

- **Hourly** -- When viewing a single day.
- **Daily** -- When viewing a week or month.
- **Monthly** -- When viewing a quarter, year, or longer.

### Cash Bridge

A bar chart that walks from sales to profit for the selected period: **Gross Sales**, less **Discounts**, less **Refunds**, giving **Net Sales**, less **COGS**, leaving **Margin** (the profit in money, not the percentage). It is a sales-to-margin bridge, not a bank balance: it does not show cash held. The Net Sales and Margin bars carry the same `<=` and `?` marks as the KPI cards when a return could not be subtracted.


## Best Sellers

A ranked list of your top five selling products for the selected period, showing quantity sold net of returns, the product's margin percentage and the revenue generated. **View all** opens the full sales statistics report.

Revenue here is net of returns on the same terms as the KPI cards: a credit recorded ex-VAT is subtracted, and a credit recorded VAT-inclusive or with no recorded basis is *not* -- subtracting it would remove VAT from a figure that never contained any. Where that happens the amount carries a `≤` and hovering it names the credit that was left out (a `≥` where all of that credit is negative, or a `?` where it is both positive and negative). Because the list is ranked by that same figure, the **order** carries the bound too: a product can sit above another purely on credit that could not be placed, and the tooltip says so.

Quantity is not affected by any of this -- a returned unit is a returned unit whatever unit the money was recorded in -- so "sold net" is exact and never marked.


## Incoming Purchase Orders

The next five open purchase orders that have stock on the way, soonest expected delivery first, each with its supplier, number of lines, total and expected delivery date. A date in the past is marked **(late)** in red, one within three days is shown in orange, and an order with no date shows **No ETA**. **View all** opens the purchase order list. Shipped orders stay on this card until they are received. Archived orders are not shown, as on the **Open POs** tile.


## Operational tiles

The tiles under **Needs attention** show the state now, whatever period is chosen:

| Tile | What it shows | Click opens |
|---|---|---|
| **Open Orders** | Sales orders still being worked (draft, pending payment, processing, allocated, picking or packing), archived ones excluded, and their value. | The sales order list filtered to those statuses |
| **Open POs** | Purchase orders sent and not yet fully received (sent, shipped or partially received, including freight orders, archived ones excluded), and the value still to arrive on the goods orders. Units the warehouse stock sync has already booked in are not valued as outstanding. | The purchase order list filtered to those statuses |
| **Inventory Value** | Value of stock on hand from FIFO cost layers, and the number of active products. | |
| **Low Stock** | Products with 1 to 5 units available, and beneath it how many are out of stock. A bundle (kit) holds no stock of its own: it counts by the whole bundles that can be built from its parts, so it is low at 1 to 5 and out of stock at 0. | |

A second row, under the charts, shows amounts for the chosen period that are not sales:

| Tile | What it shows |
|---|---|
| **Shipping** | Shipping charged in the selected period. |
| **Duty and fees charged to customers** | Import duty, EU duty and EU customs fees charged in the period. |
| **Gift cards sold** | Gift cards sold in the period. |
| **Orders in comparison period** | The number of orders in the comparison period, with its net sales beneath (marked when a return could not be subtracted). |

A chart with nothing to draw says **No sales in this period** instead of showing empty axes.

**Who sees cost figures.** COGS, profit, margin, Inventory Value and the Open POs and incoming-PO values are shown only to roles that hold the inventory prices permission (`inventory.prices`: Administrator, Manager, Finance), the same permission that hides costs elsewhere in IMS. For Warehouse and Read-only users those figures are withheld by the server, not just hidden on the page.

## Recent Orders

A feed of the ten latest sales orders, showing order number, customer, total, status and date. Click any order to open its detail page; **View all** opens the sales order list.


## Checking integration and system health

The dashboard has no health card. Look in these places instead:

- **Integrations** (sidebar) shows the state of each connected service (the online store, accounting, the warehouse), with banners for failed syncs and a sync exceptions queue. This is where to check whether a connection test has passed or the last sync failed.
- **Activity** (sidebar) lists the errors and warnings raised by syncs and background work.
- **Settings > Accounting > FX Rates** shows the exchange-rate refresh status.

When something looks wrong, see [Troubleshooting](troubleshooting.md) for first-stop fixes.
