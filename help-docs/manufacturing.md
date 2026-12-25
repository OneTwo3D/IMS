# Manufacturing

Manufacturing orders let you assemble finished products from their components or disassemble products back into components. Only products configured as BOM (Bill of Materials) items with defined components can be used.

BOM products can be either standalone SKUs or BOM child variants under a Variable parent. Manufacturing always runs against the BOM SKU itself, not the Variable parent.

## Where a recipe comes from
A recipe can be entered on the product page or loaded in bulk through the products CSV's
`components` column — see [Importing manufacturing recipes](inventory.md#importing-manufacturing-recipes-bom).

IMS holds each recipe in two places. One copy is what a build order consumes; the other is what
**planning** reads — the replenishment report's component-demand explosion, automatic reorder build
orders, and manufacturing analytics. Both are written together by the product form, by the product-type change, and by the CSV import, so
they normally agree.

Planning counts only the recipe a product **claims** (the one the product form, the CSV import and
build orders write). If a stray second recipe for the same product exists, it is ignored by the reorder
report and by automatic reorder build orders; it is never added to the claimed recipe's demand.

A BOM product that needs building but has no claimed recipe is named in a note under the reorder report
(its component demand cannot be planned until a recipe is imported or claimed). The component shortage
report likewise leaves out a started order that has no usable frozen recipe, and a draft order whose product has no claimed recipe, and names them in a note. Reservation attribution and WIP valuation of a started order also use its frozen recipe: an order without one is named and not attributed or valued from the live recipe.

Variance reporting works the other way round: it reads the recipe **frozen onto each build order when
it was started**, so re-importing or editing a recipe later does not change the variance of orders that
have already run. A started or completed order that has no frozen recipe (it started before recipes
were frozen) is left out of the variance report and named in a note under it, rather than being
measured against whatever the recipe is today. These notes appear on screen only; the CSV download of the report contains data rows and no notes, so check the screen before relying on the export.

They can still fall out of step for recipes created before this was true, or edited directly in the
database. The symptom is quiet: the product builds fine one order at a time, but the reorder report
never suggests building it and its components are never reordered on its behalf. To check, open
`/api/export/bom-recipes?drift=1` or run `npm run check:bom-recipes`; to repair, re-import the
product through the products CSV.

## When a build order is refused

Raising a build order re-reads the recipe at the moment it is raised, not when you opened the form. If
somebody changes the product while you are filling it in, the build order is refused and **nothing is
written** — you are told which of these happened:

- the product is no longer a BOM, so it has no recipe to build;
- its components were cleared;
- its recipe is circular (some product in the recipe eventually consumes the product being built);
- another user claimed the recipe at the same moment — retry.

A recipe edited in that same instant is used in its new form. In every case no build order is created and the recipe is left exactly as it was. A refusal never
leaves a half-applied change behind.

**Starting an order re-checks it too.** A build order can sit in draft for days, so the recipe is
checked again at the moment you start it — before any stock is reserved. Starting is refused if the
product is no longer a manufactured (BOM) product, or if its components have been removed. Nothing is
reserved and the order stays in draft, so you can fix the recipe and start it again.

## Build orders created from the reorder report

On **Analytics > Reorder**, the **Generate from selection** button (or, with nothing ticked, **Generate POs + draft MOs for all visible rows**) creates draft purchase orders for bought-in products and **draft manufacturing orders** for BOM products that need building (one draft assembly order per product, for the suggested quantity). A manufacturing order created this way:

- uses the product's **claimed** recipe (the one maintained by the product form and the products CSV), not whichever recipe was edited last;
- takes its warehouse and manufacturer from the product's most recent manufacturing order, or the first warehouse by code if there is none;
- is not created twice if you click Generate again within about ten minutes.

Products that are skipped are listed in the result message with a reason, and also recorded in the activity log as a warning:

| Reason shown | Meaning and what to do |
|---|---|
| **no active bom** | The product has no claimed, active recipe, so there is nothing to build from. Import or enter its recipe (see [Where a recipe comes from](#where-a-recipe-comes-from)), then generate again. |
| **no warehouse** | No warehouse could be chosen for the order. Create a warehouse in Settings or raise the order by hand. |
| **recent draft exists** | A reorder-created draft for this product was made in the last few minutes; review that draft instead. |

Drafts are still drafts: review the quantity and manufacturer, then use **Start Production** as normal.

## Lifecycle status and manufacturing

The BOM product's [lifecycle status](glossary.md#lifecycle-status) controls which manufacturing operations are allowed:

| Status | New assembly orders? | New disassembly orders? | Complete in-flight orders? |
|---|---|---|---|
| **Draft** | Yes | Yes | Yes |
| **Active** | Yes | Yes | Yes |
| **EOL** | No | Yes | Yes |
| **Archived** | No | No | Yes (existing orders can be completed) |

Component products follow the same rule: an Archived component blocks new assemblies that need it, but existing in-flight orders can still complete. EOL components are flagged with a warning on the create form so you know stock is finite.

## Manufacturing Order List

The list view shows all manufacturing orders with search and filtering options:

- **Search** by reference, product name, or other fields
- **Filter by status**: Draft, In Progress, Completed, or Cancelled
- **Filter by type**: Assembly or Disassembly
- **Export to CSV** for external reporting

## Creating a Manufacturing Order

1. Click **New Manufacturing Order**
2. **Search for a product** — only BOM-type products with components are shown, including BOM variants
3. **Select a warehouse** where stock will be consumed from and produced into (it starts as the default warehouse; change it if needed)
4. Choose the order type:

### Assembly

Combines components into finished products. The form shows the **maximum units you can assemble** based on current component stock availability in the selected warehouse.

### Disassembly

Breaks finished products back into their components. The form shows how many assembled units are available and the **components generated per unit** when disassembled.

### Additional Fields

- **Manufacturer** — select from your suppliers list; the system auto-preselects the last used manufacturer for convenience
- **Quantity** — enter the number of units to produce or disassemble; a warning is shown if stock is insufficient
- **Reference** — auto-generated in the format `MO-YYYYMMDD-XXXX`
- **Scheduled date** — optionally set a target date for the order

## Status Flow

Manufacturing orders follow a defined workflow:

```
Draft ──> In Progress ──> Completed
  │            │
  └──> Cancelled <──┘
```

These are the only status changes. An order never goes back: a Completed or Cancelled order stays as it is, and a request for any other change is refused.

### Draft to In Progress

Click **Start Production**. A stock check is performed. If sufficient stock is available, components are **allocated** — their reserved quantity is increased to prevent other orders from claiming the same stock.

### In Progress to Completed

Click **Mark Completed**. For an assembly a dialog asks for the **Quantity produced (good units)**, starting at the planned quantity. It must be more than 0 and cannot exceed the planned quantity. Completing always consumes the full planned recipe, so a lower figure is treated as **yield loss** (defective or scrapped output): the whole run cost is spread over fewer good units and their unit cost rises. If production was stopped early and components were not used, cancel the order or leave it In Progress instead; do not complete it with a reduced quantity.

Stock movements are created automatically:

- **PRODUCTION_OUT** for each component consumed
- **PRODUCTION_IN** for each finished product produced (assembly) or component recovered (disassembly)

All reservations are released.

### In Progress to Cancelled

No stock is moved. All reservations are **released**, making the components available again.

### Draft to Cancelled

No stock changes occur as nothing was allocated.

## Manufacturing Order Detail Page

The detail page shows:

- Full order details including product, components, quantities, and warehouse
- **Product image** — a larger product thumbnail displayed alongside the order details for quick visual identification
- **Component thumbnails** — each component row in the table includes a small product image
- Current progress status
- Options to generate a **PDF** or **email the manufacturer**

## 3rd Party Manufacturing

For orders fulfilled by an external manufacturer:

- **Generate a PDF** — a branded document listing all components with barcode/EAN, per-unit quantities, and total quantities
- **Email the manufacturer** — sends the PDF with a pre-filled subject line and body, ready to review and send

## Manufacturing Order PDF

The PDF document includes:

- Your company branding (logo, colours, footer)
- Order reference and dates
- Component table with barcode/EAN for each item
- Per-unit and total quantities for all components
- **Manufacturing-cost lines** (when configured) with per-line account override and total
- Manufacturer details

## Manufacturing Costs (Per-Run Overhead)

Each manufacturing order can carry a list of **per-run overhead lines** — labour, machine time, utilities, packaging, or any other indirect cost incurred to produce the run. Cost lines are managed from the order detail page in the **Manufacturing costs** card.

**Order currency.** When you raise an order, **Currency / FX Rate** defaults to your base currency. Pick a foreign currency to enter labour or other costs in it: the rate shown is the rate from Settings, Accounting, FX Rates (fed by the store's Aelia rates once that source is switched on, or by the daily ECB rates from frankfurter.dev, or a rate an admin pinned there), read when the order is created and stored on the order. You cannot type a rate. If the currency has no rate yet, the form blocks with a message and a link to FX Rates instead of assuming 1; sync or pin a rate, then pick the currency again. If the rate moves while the form is open, the create is refused once, the form shows the new rate, and you submit again. Cost lines on the order are then converted to your base currency as amount / rate, and the stored rate is not re-read later. If you pick a manufacturer (or the form pre-fills the last manufacturer used for the product), the currency defaults to that supplier's currency, and the form says "Currency set from <manufacturer>". The default applies only while you have not chosen a currency yourself, and only when that currency is your base currency or an active currency that the FX Rates lookup can rate right now (under the Aelia source, a currency that has only ECB rates does not count); otherwise the currency is left as it is, except that when it had been set from an earlier manufacturer it goes back to your base currency. If a currency the form defaulted from a manufacturer turns out to have no rate when its rate is read, the order goes back to your base currency and a note under the currency says so ("<manufacturer>'s currency EUR has no exchange rate, so the order is left in GBP"); that currency is not defaulted again in the same dialog. If the rate could not be read at all because of a temporary fault, the form says so, keeps the currency and blocks Create until you pick the currency again; it does not treat the currency as having no rate. Once you pick a currency, changing the manufacturer no longer changes it. A currency that has been switched off in Settings is refused. **The currency is fixed when the order is created**: to change it, cancel the order and raise a new one. Orders raised from the Reorder report copy the latest order's currency for that product (with the rate read from the FX Rates table at that moment); if that currency has no usable rate or has been switched off, the product is skipped and listed in the skipped note, with the reason and the lookup's message, rather than raised at a rate of 1. If the rate lookup itself fails (a system fault rather than a missing rate) and no order could be created, the run fails and the report shows a shortened error together with the skipped list; if some orders were created, the failed products are listed in the skipped note, with products that share the same reason and error listed together, and the activity log records one error entry for the run. Orders raised without choosing a currency are in your base currency at a rate of 1.

Each line records:

- **Description** (e.g. "Labour", "Machine time")
- **Amount** in the order's currency
- **Account override** (optional) — leave blank to credit the default Manufacturing Overhead account from Settings; an override must be the Manufacturing Overhead account configured in Settings, so in practice leave it blank (any other code is refused). When the order is completed, or a completed order's costs are edited, and accounting posting is on, a line whose override differs from the configured account stops the posting with a message naming the line. Editing cost lines needs the cost-price permission **in addition to** access to Manufacturing, so in practice only Admin and Manager can do it; warehouse staff can run the order but cannot see, add, change or remove cost lines (the Manufacturing costs card is not shown to Warehouse or Read Only, and the manufacturing order PDF they open omits the cost-lines section), and Finance (which has cost prices but no Manufacturing access) cannot reach the order

### How costs are capitalised

When the order completes:

- **Assembly** — the total of all cost lines is added to the consumed-component cost and divided across the produced quantity. The output cost layer's unit cost reflects components + overhead, so margin reporting and FIFO consumption use the fully-loaded cost.
- **Disassembly** — the overhead is distributed proportionally across the recovered component layers by their original value share.

### Accounting journal

On completion, OTI queues a journal entry to your accounting connector (Xero):

```
DR  Inventory Account              [total overhead]
  CR  Manufacturing Overhead        [per-line accounts]
```

The component movement (output ↔ components) nets to zero on the Inventory account, so the journal only captures the **overhead leg**. Each cost line lands on its own credit row, so labour, machine, and other categories can post to separate GL accounts.

If a cost line lacks both a per-line override AND the default account is unset in Settings, the journal is **skipped** and a warning is logged in the Activity Log; the cost layer still reflects the overhead, but the GL won't be posted until you configure the account.

### Editing costs after completion (retro-recalc)

Cost lines can be added, edited, or removed **after the order is completed**. When that happens:

1. The output cost layer's unit cost is recomputed from the new total.
2. The full overhead delta is split by **what happened to the units**, and a balanced 3-leg `MANUFACTURING_RECLASS` journal is queued:
   - `DR COGS` (or CR if delta is negative) for the units that were **sold** only. Units moved to another warehouse, returned by a customer or used as a component of a later production order are **not** COGS.
   - `DR Inventory` for everything else: units on hand, on a transfer, returned or re-used, plus the part of the sold units' change that the shipment's own COGS revaluation credits to Inventory when it posts.
   - `CR Manufacturing Overhead` for the **total** delta (matches the original journal direction)
   The two debit legs always add up to the overhead credit. The edit also revalues the layers that hang off the output (a transfer's destination layer, a later production run that used the units as a component), including the COGS of any of those units already sold.
   Units on a transfer that has been dispatched but not yet received are Inventory, not COGS, and they stay in the Inventory account until the receipt. The edit also rewrites the cost the later receipt will use, and records the in-transit units' share of the change so the in-transit stock value on the inventory reconciliation moves with it, the same way a landed-cost change does. No extra journal line is needed for this: the Inventory debit above already carries it.
3. Downstream snapshots on sales-order-line `cogsBase` and shipment-line `costLayerSnapshot` are refreshed.

This means you can record actuals against estimates retroactively (e.g. final labour timesheet, monthly utility bill apportionment) without re-running the order or breaking accounting integrity. The journal is **idempotent** — keyed on `MFG_RECLASS:<orderId>:<oldTotal>:<newTotal>`, so saving the same edit twice posts only once.

Negative amounts are not allowed on cost lines — the journal model assumes overhead is a non-negative debit to inventory. If you need to credit inventory (e.g. correcting an over-stated cost), reduce the cost line's amount instead, or use a separate stock adjustment.

### Settings prerequisites

To use this feature, configure under **Settings → Accounting**:

- **Manufacturing Overhead account** — the default credit account for cost lines without a per-line override
- **Inventory account** — already required for general operations; reused as the debit side
- **COGS account** — reused for retro reclass journals

The setting keys are `<connector>_manufacturing_overhead_account` (today `xero_manufacturing_overhead_account`) and the per-type toggle is `<connector>_sync_manufacturing_journal` (today `xero_sync_manufacturing_journal`).
