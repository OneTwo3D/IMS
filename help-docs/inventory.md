# Inventory Management

The Inventory section is where you manage your product catalogue, view stock levels, and maintain product details.


## Product List

The main inventory page displays all products in a searchable, filterable table.

### Search and Filter

- **Search** -- Type a SKU, product name, or barcode to find products instantly.
- **Filter by Type** -- Narrow the list to a specific product type (Simple, Variable, Kit / Bundle, Bill of Materials, Non-Inventory). The **Type** column also tells you where a product sits: **Variant parent** (a Variable product), **Variant child** (an ordinary variant), **Variant child (Kit)** or **Variant child (BOM)** (a Kit or BOM generated under a Variable parent), and plain **Kit** or **BOM** for a standalone bundle or manufactured product.
- **Filter by Category** -- Show only products in one reporting category.
- **Filter by Lifecycle Status** -- Show products in a specific lifecycle state: **Draft**, **Active**, **EOL** (end of life), **Archived** or **Component**. See [Lifecycle Status](#lifecycle-status) below for what each state means.
- **Filter by Gift card** -- **Gift card: not answered** shows products where nobody has said whether they are a gift card (see [Gift Card Products](#gift-card-products)).
- **Filter by Preferred Supplier** -- Show only products linked to a specific supplier. Useful for supplier-scoped reorder planning.

### Bulk Actions

Select multiple products using the checkboxes, then choose a bulk action from the bar that appears:

- **Deactivate** -- Marks the selected products as **EOL** (end of life) so they stop being re-ordered and are sold down. See [Lifecycle Status](#lifecycle-status). A selected variable product takes its variations with it: those set to Active or EOL show as EOL until the parent is Active again, while Draft, Component and Archived variations stay as they are (see [Variations follow their parent](#variations-follow-their-parent)). A selected variation gets EOL as its own status. To set any other status, change it on the product page.
- **Delete** -- Permanently remove the selected products. Products with order, stock or other activity, with variants, or linked to WooCommerce are skipped, and so is a product that other records still use, such as a kit component, a bill of materials, a production order, a warehouse delivery note or an inventory snapshot (**in use**). A product that is skipped is left exactly as it was; one that fails for another reason is listed as **could not be deleted**. The rest are deleted, each with its own activity log entry, and the bar says how many were skipped and lists their SKUs by reason. A product is linked to WooCommerce if it holds a WooCommerce product id or link, has been synced with the store successfully, has had stock pushed to it, or carries a description, picture or inherited customs detail imported from the store. The same applies to **Delete Variant**: a linked or in-use variant cannot be deleted, so set its status to **End of life** instead.
- **Clear** -- Clear the selection.

### Column Visibility

The list is ordered by name (then SKU) until you click a column heading.

Click the **Columns** button to show or hide table columns. Your selection is saved in the browser so it persists between sessions. Available columns include:

- **Name**, **SKU**, **Type**, **Status** (the lifecycle status) — visible by default
- **Parent SKU**, **Barcode**, **MPN**, **Category**, **Dimensions**, **Weight** — hidden by default
- **Preferred Supplier** — the supplier auto-recorded from the most recent purchase order (hidden by default; see [Preferred Supplier](#preferred-supplier))
- **Regular Price** (visible by default), **Sale Price**, **Tax Incl.** — pricing columns. Prices and tax category are only shown and editable for roles holding the price permission (Admin, Manager, Finance); Warehouse users see them blank, cannot change them on the product form, and a CSV import containing price values is refused for them.
- **Stock** — total on-hand quantity (visible by default)
- **Allocated** — quantity reserved by active sales or manufacturing orders (amber when > 0; hidden by default)
- **Available** — on hand minus allocated (red when negative; hidden by default)
- **Incoming** — quantity expected from open purchase orders, in-transit transfers, manufacturing outputs, or WMS ASN evidence (blue; hidden by default).
  A purchase order line counts by what is still **outstanding** on it — quantity that has already landed (received, or booked in by the warehouse) is not counted again.
  An in-transit transfer line is counted once, at what has **not** arrived yet — and "arrived"
  includes units the WMS stock-sync alignment brought in, which raise stock and lay cost layers
  without recording a receipt against the transfer line. A transfer the WMS has fully accounted
  for therefore shows nothing incoming, and its own ASN is not added a second time on top.
- **COGS Value** — total inventory value from FIFO cost layers (visible by default). Only roles holding the `inventory.prices` permission (Admin, Manager, Finance) see it; for Warehouse and Read-only users the column is not shown and the value is not sent to the browser. The same roles see the COGS value, average unit cost and **FIFO Cost Layers** card on a product page, and the `inventoryValue` column of the product CSV export (blank for other roles).
- **Variants**, **Created**, **Updated** — additional metadata columns

### CSV Export

The buttons above the list are **Template** (a blank import file with the guidance row), **Export CSV** (the products matching the current search and filters, together with their variants, the same set as **Edit by CSV** takes for all products matching the filter; with nothing filtered, every product; the price columns are present but blank unless your role has the inventory prices permission), **Import CSV** and **New Product**. To change many existing products through a spreadsheet, select them and use **Edit by CSV**; see [Products: Edit by CSV](products.md).

If you have set up [custom fields](#custom-fields) for products, **Export CSV** adds one extra column for each field that is switched on, named `cf:` followed by the field's key (for example `cf:hazard_class`). They come after all the other columns, so existing columns keep their place. On **Import CSV**, a `cf:` column writes that field. As with every other column, **a blank cell means "leave this value as it is"**: it never clears a value (clear one on the product page). A value that does not suit the field's type, or is not one of a dropdown's choices, is reported against its row; the rest of that product's row still imports and the product keeps its other custom field values. A `cf:` column that does not match a field switched on for products is reported once and ignored. The **Template** file does not include `cf:` columns: add them yourself, or start from an export.


## CSV Templates & Import Rules

Every screen with a **Templates** menu (Inventory, Customers, Suppliers, Sales Orders, Purchase Orders, Stock Adjustments, Transfers, Stock Levels) follows the same conventions:

- **Download a template** before importing. The template ships with the exact columns the importer expects.
- The template includes a guidance row beginning with **`# REQUIRED`** in the first cell. Cells under each column show `REQUIRED` or `OPTIONAL` so you can see which fields must be filled. **Keep this row in the file** — the importer detects and skips it automatically. Only a row whose first cell starts with `#` followed by a space (such as `# REQUIRED`) is skipped as guidance; a SKU or name that starts with `#` (for example `#X`) is imported as data. Every row must have exactly as many cells as the header: a file with a short or long row, or a quote in the middle of an unquoted cell, is refused whole, with the line numbers, and nothing is imported.
- **Empty cells do not overwrite existing values.** If you re-import a row to update one field, leave every other column blank and only fill the field you want changed. This makes partial updates safe.
- To clear a value, use a sentinel like `NULL` or `-` per column where the importer documents it; a blank cell is read as "leave alone".

These rules apply consistently across every CSV import in the app — if a screen has a Templates menu next to its Import button, the template, the guidance row, and the empty-cell behaviour all work the same way.

**Component failures.** In a product import, a KIT or BOM row is saved before its components are applied. If its components or recipe are refused (invalid component, circular reference, orders in flight), the row stays counted as created or updated, the result says how many rows were saved without their components, the import is not reported as fully successful, and the messages say why. Fix those rows and re-import.

**Row and file limits.** Every CSV importer accepts at most **10,000 rows** and **10 MB** per file.
A file over 10 MB is refused outright and nothing is imported. A file with more than 10,000 rows is
**not** refused — the first 10,000 rows are imported and the rest are dropped, with a single error
line reading `File has more than 10000 rows — N row(s) skipped`. That line is the only notice you
get, so check the import result rather than assuming a large file loaded whole. Split a larger
catalogue into several files, and put a product's components in the same file as the product
wherever you can (see below for what happens when you cannot).


### Importing manufacturing recipes (BOM)

A manufactured product's recipe rides in the products CSV's **`components`** column, in the form
`COMPONENT-SKU:qty;OTHER-SKU:qty`. It is the same column Kits use, and on a `BOM`-type row it is
what makes the product manufacturable.

IMS keeps that recipe in two places, for two different sets of readers, and **the products CSV
writes both in one step**: the fulfilment/consumption copy that build orders consume, and the
planning copy that replenishment reports, reorder-MO generation and manufacturing analytics read.
This matters because until both exist, a manufactured product is *sellable but invisible to
planning* — nothing fails, the reorder report simply never suggests building it.

Rules for the `components` column:

- **Every component must exist as a product.** It can be created earlier in the same file, later in
  the same file, or already be in IMS — order within one file does not matter, because components are
  resolved after every row has been read. What does matter is that a component in *another* file
  must be imported **first**.
- **An unknown component SKU refuses the whole recipe for that row, not just that line.** You get
  `Row N: component SKU "X" not found`, and the product is still created or updated — with **no
  recipe at all**. This is the failure worth watching for: it does not stop the import, and a BOM
  with no recipe looks perfectly normal on the product page. Re-import the row once the component
  exists. A partial recipe is never written, which is deliberate: a recipe missing one component
  would produce under-picked builds and mis-picked orders that nothing reports.
- **Every part is `SKU:qty`, and the quantity is read strictly.** A plain positive number with a point
  for the decimal mark and at most 4 decimal places (`1`, `2.5`, `0.0001`). A part with no `:`, a
  quantity such as `1,5`, `2 units`, `3abc`, `1e3` or `-1`, or a zero quantity is refused, and as with
  an unknown SKU the whole recipe for that row is refused (`Row N: invalid component "X": ...`).
  The quantity is what follows the last `:`, so a component SKU that itself contains `:` (`PART:A:2`) is read as SKU `PART:A`.
  The importer used to read a numeric prefix and to give a part with no `:` quantity 1, so a decimal
  comma loaded as 1 with nothing reported.
- **A circular recipe is refused.** A product cannot be a component of itself, directly or through a
  chain. Both the fulfilment copy and the planning copy are checked, and a refusal writes neither.
- **A BOM recipe can be re-imported at any time**, regardless of open sales orders — see the BOM
  section below for why. A **Kit** recipe cannot, while orders are in flight against it.
- Leaving `components` blank leaves an existing recipe alone. It does not clear it.

**Checking that both copies agree.** Nothing in the database forces them to stay in step, so there
is an explicit check:

- `GET /api/export/bom-recipes` — the manufacturing recipes as IMS holds them, with a `bomClaimed`
  column. A row with `bomClaimed=FALSE` came from somewhere other than an import and is **not**
  maintained by it.
- `GET /api/export/bom-recipes?drift=1` — every disagreement between the two copies, one row per
  problem, with a plain-English `detail`.
- `GET /api/export/bom-recipes?template=1` — a minimal worked example of the three columns a recipe
  needs; import it through the **products** importer, not a separate one.
- `npm run check:bom-recipes` — the same check from the command line. It exits non-zero when
  anything disagrees, so it can gate a data load.

**Two active recipes stops an import.** If a product somehow has more than one *active* manufacturing
recipe — usually a legacy recipe left by an older data load — importing it is refused, and the message
names the duplicate recipes. This is deliberate: planning adds up the components of every active recipe,
so it would over-order for that product. Deactivate the duplicates (keep them, so past build orders
still report correctly), leave one as the live recipe, and re-run the import.

To do that, ask whoever administers the system to run the repair command — there is no button for it,
because a stray duplicate recipe is a data-migration leftover rather than something you create in
normal use:

```
npm run repair:duplicate-bom -- --list                # shows the duplicates and their ids
npm run repair:duplicate-bom -- --bom <id> --dry-run  # says what would happen, changes nothing
npm run repair:duplicate-bom -- --bom <id> --expect-db <name> --accept-name-only   # deactivates it
```

Confirming only the database *name* is not proof of which server you are on — a copy of the database has
the same name, and it is also reached at the same address and port — so the command makes you say so
explicitly with `--accept-name-only`, and records that in the activity log. Adding the host or the port
does not remove the need for it, because a copy matches on those too. If you know the cluster's id (your installer should have recorded it), pin that instead
and you do not need the acknowledgement:

```
npm run repair:duplicate-bom -- --bom <id> --expect-db <name> --expect-system-id <recorded id>
```

The last one asks you to confirm which database you are changing — either with `--expect-db`, or by
typing the database name when it asks. It will not make the change without that, because a copy of the
database contains the same recipe ids, so the id alone cannot tell a test copy from the real thing.

Be aware that a copy also keeps the same *name*, so confirming the name is not proof of which server you
are on. Before it writes, the command prints the server's address and cluster id as well; check those if
there is any chance a copy of the database is in play.

It will refuse if the recipe it is asked to deactivate is a product's live recipe, or the only active
recipe another product has — in those cases nothing is changed and it tells you which product is in
the way.

**A retired recipe is not a disagreement.** The check only reports a circular recipe that *planning
can actually reach* — an active recipe whose product is still a BOM. Retiring a recipe keeps its lines
on purpose (see **Changing a product's type** below), so a retired line pointing back at a product
that now consumes it is an ordinary state after a conversion, not a fault, and the check stays quiet
about it.

**Editing a recipe after import.** The product page's component editor writes both copies too, in
one step, so editing an imported BOM keeps them in step — you do not have to re-import to keep
planning correct.

**Changing a product's type.** Converting a BOM to any non-manufactured type *retires* its
manufacturing recipe: the recipe is marked inactive and stops being that product's recipe, but its
lines are kept so past build orders still report correctly. Converting back to BOM re-adopts the same
recipe and reactivates it — you do not end up with two. Converting a Kit to a BOM gives it a
manufacturing recipe from the components it already had.

Repair in every case is the same: re-import the affected products through the products CSV.


## Creating a Product

Click **Add Product** on the product list. On an empty list, the **Add one** link (shown to users who may edit products) opens the same form, as does the address `/inventory?create=1`.

Click **New Product** to open the product form. (On an existing product, in edit mode, the **Save Product** button sits in the page header, next to the product name, so it stays in view however far down the form you are.) The following fields are available:

| Field | Description |
|---|---|
| **SKU** | A unique code that identifies the product. |
| **Name** | The display name shown throughout the system. |
| **Category** | Reporting category as a path with `>` as the nesting separator (e.g. `Apparel > T-Shirts`). Pick from the dropdown — it lists every known category as a full path — or type a new path and the system creates each missing segment on save. Two leaves with the same name under different parents (`Apparel > T-Shirts` vs `Promo > T-Shirts`) are distinct. Manage the full tree in **Settings > Inventory**. |
| **Type** | The product type (see below). |
| **Barcode** | An optional barcode or EAN for scanning. This is the **GTIN** slot: a GTIN is a digits-only global trade number (8, 12, 13 or 14 digits with a correct GS1 check digit) that scanners and Google Merchant Center read. |
| **MPN** | The manufacturer part number, for example `LN00000287`. It can contain letters, which a GTIN cannot, so it lives in its own field. See [Barcode versus MPN](#barcode-versus-mpn). |
| **HS Code** | The Harmonised System / EU Combined Nomenclature code for customs declarations. For a code that reaches the warehouse it must be a declarable 8-digit EU CN code on [this year's list](#cn8-check-before-the-warehouse-push) (see [HS Code Review](#hs-code-review)). |
| **Country of Origin** | Pick the country where the product is manufactured from the list. Left blank, it is **not** stored as blank downstream: customs and the warehouse are sent **China (CN)** as the default, and the field says so. Choose a country to declare the true origin. |
| **Customs Description** | A short goods description for customs paperwork. WooCommerce's native customs-description field accepts at most 35 characters (the warehouse's own limit is 50), so longer text is shortened at a word boundary. Angle brackets, emoji and symbols such as the trademark sign are removed. Use a plain product phrase, not a brand name or a word such as "parts". |
| **Weight** | Product weight in kg, used for shipping and landed cost calculations. |
| **Dimensions** | Width, height, and depth in cm. |
| **Cost Price** | The default purchase cost (overridden by FIFO layers once stock is received). |
| **Sell Price** | The default selling price. |
| **Stock Unit** | The unit of measure (e.g. each, kg, metre). |
| **Oversell** | Whether an order in IMS may be backordered when available stock is zero. The webshop does not read it. |
| **Webshop pre-order** | Whether the webshop still sells the product, as a pre-order, when it is sold out. |
| **Image URL** | A link to the product image, displayed on the product detail page and in PDFs. |


## Product Types in Detail

### Simple

A standard product with its own stock. Most physical goods are Simple products.

### Variable

A parent product that defines shared attributes (e.g. a T-Shirt). It is not stocked or sold directly. Instead, it holds **options** (such as Size and Colour) that are used to generate child SKUs.

### Variant

A child of a Variable product representing one specific combination of options (e.g. T-Shirt / Large / Blue). Each variant has its own SKU, stock levels, and pricing. Variants are what you actually buy, sell, and count.

Variable parents can now have three kinds of child SKU:

- **Variant** — a normal stocked child
- **Kit / Bundle** — a virtual child made from components
- **BOM** — a manufactured child with its own finished stock

### Kit

A bundle of component products sold as a single unit. Kit stock is not held independently -- it is **calculated** from the available stock of its components across each warehouse. When a Kit is sold, each component's stock is allocated individually.

**The figure you see for a bundle.** The product list, the variant table, the product page, the order form and the stock shown on a sales order all show the number of **whole bundles that can be built from the parts**:

- it is worked out warehouse by warehouse from each part's stock less what is reserved, and then added up. Parts in two different warehouses never combine into one bundle;
- only warehouses that are active and **available for sale** count (a quarantine warehouse never does while the return condition check is on). The **Calculated Stock (Kit)** card lists the other active warehouses too and marks them as not in the total;
- an archived part, a bundle with no recipe or a recipe that loops back on itself gives 0.

The same figure is used for the dashboard's low-stock and out-of-stock counts, the **Stock** column and **Hide out of stock** on Product Profitability, **Qty Available** on Sales Statistics (On Hand and Allocated stay the bundle's own, normally 0) and, per warehouse, the free figure on the scanner's product card. Inventory Statistics and its CSV exports list stock actually held, so a bundle with no stock of its own has no row there.

The list and the variant table mark such a figure **from parts**. A bundle holds no stock of its own, so its figure is never added to stock totals or stock value, which would count the parts twice; a parent whose variants are all bundles shows a dash for its total. The product CSV export has the figure in its own **bundleAvailable** column, with the stock column left at 0. The shop stock push applies its own rules on top (the warehouses that sync to the shop, location buffers, orders not yet reserved in IMS), so the quantity in the shop can be lower.

Bundle handling is component-driven:

- kit availability is calculated per warehouse from the limiting component
- nested kits are expanded to their leaf components for fulfillment coverage
- allocations, shipment lines, dispatch, refunds, and stock returns all operate on the underlying components rather than on virtual kit stock

To set up a Kit, use the **Kit Components** editor on the product page: search for a product, add it, and enter the quantity of each component required per Kit. The search looks at the whole catalogue (SKU, name, barcode or MPN, in any capitals; a moment after you stop typing) and shows the best 15 matches, so type more of the SKU to narrow a long list. It offers Draft, Active and End of Life products of every type except Variable parents and Non-Inventory items, and leaves out the product itself and components already on the list. (The Bill of Materials editor searches the same way.) The quantity box steps in whole numbers (minimum 0); a line with a blank or zero quantity is ignored when you click **Save Kit Components**. A product can only appear once in the list. If another Kit or BOM already has exactly the same components and quantities, an amber **Duplicate component configuration** notice names it, which helps catch an accidentally copied recipe; it is a warning and does not stop you saving.

**Components that are not stock-tracked.** A **Non-Inventory** component (a leaflet, gift wrap, a service or fee) puts no limit on the kit's stock: kit availability, the WooCommerce stock push, allocation and dispatch ignore it, and the packing slip lists it under "Also pack (not stock-tracked)". While the warehouse connector (Mintsoft) is switched on, such a kit is shown as 0 in the shop, because the warehouse bundle cannot include a part with no warehouse product. A Kit cannot be saved (in the editor, the CSV import or a BOM-to-Kit conversion) with a **Variable** parent as a component (choose a specific variation) or with only Non-Inventory components (make it a Non-Inventory product instead). A kit that already has either fails closed at 0 and cannot be allocated.

A Kit's recipe is simply its component list. There is no separate stored "Kit" record, so nothing else needs maintaining; the older Kit tables have been removed. One visible consequence: the **Inventory Aging** report filtered to Type **Kit** is now empty and shows a notice saying virtual Kit SKUs hold no cost layers of their own. Age the component SKUs instead.

**Kit components cannot be changed while sales orders are still in flight against them.** Allocation,
shipment drafts, dispatch checks and stock reporting all read the kit's *current* component list, so
changing it would retroactively change what an in-flight order is deemed to require — and an
incomplete kit could then be dispatched without any warning. The editor refuses the save and names
the orders involved; the same applies to a CSV import that carries a components column.

An order blocks the edit only while its work is genuinely unfinished:

- it holds allocations **and** is still open (draft, pending payment, on hold, processing, allocated,
  picking or packing); or
- it has a shipment sitting at **picking** or **packed**.

Orders that are **shipped, completed or delivered do not block**, and neither does a pending shipment
draft. To clear a refusal: deallocate, dispatch or cancel the named orders. A shipment already at
picking or packed has no route back to draft and there is no per-shipment cancel, so dispatching it
(or cancelling its order, which deletes it) is the way to clear that one. Alternatively, clone the
product and change the copy.

A **cancelled** order does not block on its allocations, but it does block if a picking or packed
shipment is somehow still attached to it. Do **not** dispatch that shipment — it would ship goods for
a cancelled sale, and IMS refuses the transition. Open the order and use **Discard shipments**, which
deletes its remaining non-dispatched shipments (already-dispatched ones are kept; reverse those with
a refund). The action is safe to repeat: with nothing left to discard it does nothing.

**Changing a product between Kit and BOM is refused on the same terms**, in both the editor and the
CSV import, because it changes whether fulfilment expands that product's components — including when
the product is nested inside another kit and has no sales lines of its own.

Two limits worth knowing:

- The refusal is an early warning, not a lock. IMS's allocation and picking steps do not take the
  component-graph lock, so an edit committed at the same instant as an allocation can still slip
  past. What actually stops an incomplete kit leaving the building is a **recipe version** stamped on
  every allocation: editing a kit's components — or its Kit/BOM type — moves the version on that
  product and on every kit that contains it, and picking, shipment creation and dispatch all refuse
  rows stamped with an older version. The message says so and tells you to **Re-Allocate** the order,
  which rebuilds the rows against the current recipe. A second check at the same seams still refuses
  a shipment whose components are not a complete, proportional set. The version is what catches an
  edit that merely *scales* a recipe (say 2 of A + 1 of B becoming 4 of A + 2 of B): the old rows are
  still perfectly proportional to the new recipe, so proportionality alone would let half a kit ship.
- Reports over **completed** orders read today's recipe, not the one those orders shipped under.

### BOM (Bill of Materials)

A product that is manufactured from components. Unlike a Kit, a BOM product holds its own stock. Components are consumed during a build order, and the finished product's stock increases.

Use the **Bill of Materials** editor on the product page to define the recipe (same whole-number quantity box and **Save Bill of Materials** button as for Kits), specifying the quantity of each component consumed per unit produced. To load recipes in bulk, use the products CSV's `components` column — see
**Importing manufacturing recipes (BOM)** above.

**A BOM's component list can be edited at any time**, regardless of open sales orders. Fulfilment
treats a BOM as a stocked item and never expands its components, so changing the recipe cannot alter
what any sales order requires. In-progress build orders keep the component snapshot they froze at
start and are unaffected; the editor lists them so you know the change will not apply to them.

### Non-Inventory

A product that appears in sales and purchase orders but is not tracked in stock. Use this for services, digital goods, or miscellaneous charges. To change it to or from Simple, see [Product Type Changes](#product-type-changes).


## Gift Card Products

The **Gift card** field on the product form says whether the product is a gift card. It has three answers: **Not answered** (nobody has said yet), **Yes** and **No**. The product page shows the same three. Selling a gift card is not a sale: the money is owed to whoever holds the card. So every new order line for a product answered **Yes** is marked as a gift card, however the line is made (a new order, an order edit, a clone, a CSV order import, an exchange replacement or a WooCommerce import), and its sale posts to the gift card liability account with **No VAT** instead of Sales (see *Gift cards sold* in the Xero sync help). Choose a No VAT rate for such a line: a gift card line that carries VAT is not posted at all.

- **Who can change it.** Users with the price permission (Admin, Manager, Finance), like the tax category. For other users a change to the field is not saved.
- **The webshop.** The webshop knows a gift card by this field alone. A virtual product in the Zero tax category that is **Not answered** is not sold until someone answers **Yes** or **No**, and neither is a card in another tax category: the activity log names the product. What a basket line is gets decided when its checkout starts; an answer changed after that does not change the order, and the activity log says so on the order. The webshop declares no gift card as goods for customs, also one sent by post. To answer that a product is not a gift card, choose **No** and save.
- **Not answered and No.** For order lines both mean that the product gives no gift card mark. They differ in what can happen next: a WooCommerce order can turn **Not answered** into **Yes**, but never changes **No**. Choose **No** and save to record that a product is not a gift card. Once a product is answered you can change between **Yes** and **No**, but not back to **Not answered**.
- **Finding unanswered products.** In the inventory list choose **Gift card: not answered**. It lists the products where the product itself, or one of its variations, has no answer.
- **How it is set without you.** A WooCommerce order line that the shop flags as a gift card sets its product to **Yes**, unless someone here has answered. Products that had already sold such a line were set to **Yes** when this was introduced.
- **Variations.** Each variation has its own answer; nothing is read from the parent. Changing the answer on a variable product changes all its variations. A variation added afterwards takes the parent's **Yes** when the WooCommerce product sync creates it, or when a user with the price permission creates it (with variant generation, by CSV import, or on the product form with the field left at **Not answered**). For a user without the permission it is created unmarked, and the CSV import's row notes and the activity log say so: have someone set it to **Yes**. Moving a product under another parent never changes its answer.
- **CSV.** The product CSV import and **Edit by CSV** have no gift card column.
- **History is not rewritten.** Changing the answer changes no line that already says whether it is a gift card, and nothing already posted. A line on a confirmed order that says nothing stays as it is; editing a draft order marks its unmarked gift card lines.
- **A line the shop says is not a gift card** stays an ordinary line, whatever the product says.

## Product Detail Page

The summary shows **Manufacturer** and **Manufacturer city**, used on the printed product label. They are copied from the WooCommerce store and cannot be edited in IMS; a variant without its own shows its parent's. See the WooCommerce help page, "Label fields". **(not printed on labels)** after the country of origin means that nobody gave that origin (the China stand-in), or that it is not a valid country. A variant with no origin of its own that may print shows **(labels print ..., from the parent)** when its parent has one: that is what the scanner label prints. To declare a true origin of China, set it in the store, or empty the field here, save, then choose China and save.

Click any product to open its detail page. From here you can:

- **Read the summary** -- The page opens as a read-only summary: key fields, stock levels and, for kits and BOMs, the component list. Nothing can be changed by accident.
- **Edit details** -- Click **Edit** in the page header (or open the page with `?edit=1`), update the fields, then click **Save Product**. **Cancel** returns to the summary. **Save Product** does not save the Bill of Materials / Kit Components: they have their own **Save** button, and the page warns ("You have unsaved Bill of Materials changes") if you try to leave with unsaved component edits.
- **HS Code Classification** -- Approve, edit or reject the proposed customs code in place (Simple, Variant, Kit and BOM products). See [HS Code Review](#hs-code-review).
- **View stock levels** -- See on hand, allocated, available, and incoming quantities per warehouse.
- **Adjust stock** -- Click **Adjust stock** under **Stock Levels** to open the stock adjustment form and correct a quantity; see [Stock Control](stock-control.md).
- **Transfer stock** -- Click **Transfer stock** under **Stock Levels** (the button beside Adjust stock; the two sit side by side in one row, and opening one replaces the row with its form until you click Close) to move this product between two warehouses: pick the warehouses and the quantity, and see the stock in each warehouse. It saves a draft transfer; archived products have no such button. See [Warehouse Transfers](stock-control.md#warehouse-transfers).
- **Stock Flow** -- The Stock Flow button beside the product name lists every stock movement for the product (date, type, warehouse, reference, note) with links back to the order, transfer or build order, and can be filtered.
- **View in Store** -- Opens the product on the connected online store, when one is connected.
- **Replenishment** -- Shows the lead time used for reorder planning, and whether it is set by hand, derived automatically from purchase order history, or the 14-day default. Set it with **Lead time (days)** in the product form; leave blank to use the automatic value.

### Custom fields

If your company has set up product fields in **Settings > Custom fields**, a **Custom fields** card appears on the product page (and on each variant's page), grouped by the field's group name. Each field has a type: text (free, or a dropdown of fixed choices), whole number, decimal number, yes / no, date, date and time (UTC), JSON or link. The value is checked on the server when you click **Save custom fields**: a number must be a number, a date a real date, a dropdown value one of the choices, and so on, and nothing is saved if any value is refused. A field marked **\*** is required: you cannot clear it once set.

- **Variants keep their own values.** A variant does not inherit from its variable parent, and changing the parent never changes its variants.
- **Who can change them.** Inventory edit permission. Everyone with inventory access can read them. Every change is written to the **Activity Log** with the old and new value.
- **Internal only.** Custom fields are never sent to the online store, the warehouse system or the accounting system.
- **New products.** The card appears once the product exists; the new-product form does not ask for custom fields. You can also fill them in with the CSV import (see [CSV Export](#csv-export)).
- **Hidden fields.** When an administrator hides a field it disappears from the page and the CSV, but its values are kept and return if the field is shown again.

### Product Type Changes

Simple, Variant, Kit, and BOM products can be transformed through the standard editor, but only when they are structurally safe to change.

The system blocks a type change if the product still has any of the following attached:

- stock on hand
- reserved stock
- open sales order lines
- open purchase order lines
- open manufacturing orders
- open stock transfer lines

This is especially important when changing a Bundle or BOM back to a Simple product. Clear the attached stock and operational documents first, then change the type.

Variable parents cannot be converted through the standard product editor.

#### Switching stock tracking on or off (Simple and Non-Inventory)

On the product page you can change a product between **Simple** and **Non-Inventory**, if it has no variable parent. No other type can be changed to or from Non-Inventory, and the CSV import and the WooCommerce sync cannot make this change. IMS asks you to confirm before it saves.

**Non-Inventory to Simple** starts stock tracking at 0. It is blocked if the product:

- has any stock history (a stock movement, a cost record, or stock on hand or reserved)
- is on an open sales order, open manufacturing order or open stock transfer
- has had goods received on any purchase order, even a closed one (an open purchase order with nothing received does not block)
- is part of a kit that is on an open sales order
- is on a closed order that is not fully booked in the accounts yet (see below)

**Simple to Non-Inventory** stops stock tracking. It is blocked if the product:

- has stock on hand, reserved stock, or stock left in its cost records
- is on an open sales order, purchase order, manufacturing order or stock transfer
- is part of a kit that is on an open sales order
- is the only stock-tracked component of a kit
- is on a closed order that is not fully booked in the accounts yet (see below)

After a change to Non-Inventory you can change back only if the product never had a stock movement.

An open return or refund does not block the change. Wait until goods still on their way back have been booked in and dealt with: units booked in after the change count as stock, but the page of a Non-Inventory product does not show them.

Stock is checked warehouse by warehouse, so quantities in two warehouses never cancel each other out. Past stock movements, used-up cost records and closed orders that are booked do not block it.

**Closed orders not fully booked in the accounts yet.** The change is blocked, and the order is named, while the daily accounting batch still has work on it that the change would upset:

- an order with nothing else to ship (its other lines are services, fees or refunded in full), no shipment, and revenue still to be released (either direction). A goods line refunded only in part still has units to send, so it does not count
- making a product stock-tracked: a partly refunded order with a shipment not journaled yet, revenue still to be released, and a line for this product that is not refunded in full
- making a product Non-Inventory: a partly refunded order with a shipment not journaled yet, revenue still to be released, and no other stock-tracked goods on it
- a kit order whose shipment is not journaled yet and that has no record of what the kit contained

Once the daily batch has booked the order, the change is allowed. An order that IMS never posted an invoice for does not block. An order invoiced by IMS but not yet paid stays blocked until it is paid and booked.

The refusal is shown under **Type** and names up to three of the documents in the way.

The shop link is kept. **In your shop:** after a change to Simple, the next stock update sends the IMS figure, so the product can show as out of stock until you add stock. After a change to Non-Inventory, IMS no longer sends stock figures, so turn off stock management for the product in the shop, or it keeps the last figure sent.

After a change to Simple, margin reports treat the product's lines on older orders as stocked lines with no recorded cost.


## Customs Data and HS Code Review

Every product can carry three customs fields: **HS Code**, **Country of Origin** and **Customs Description**. They are sent to the warehouse so shipments leave with the right paperwork.

### Where the customs fields come from

- **Variants inherit from their parent.** When you generate variants (or Kit/BOM children) from a Variable product, each new child starts with the parent's HS code, country of origin and customs description. Change them on an individual variant afterwards if it differs. Children created earlier are not changed retroactively.
- **WooCommerce import.** When the store supplies an HS code, country of origin or customs description for a product, the store's value wins and replaces the one in IMS if it differs. The store's native customs fields (commodity code, country of origin, description) are read first; where one is missing, the older HS code, country of origin and customs description product attributes are used, and for the description the previous longer text kept in the store's legacy customs-description field. When the store leaves one blank, IMS keeps what it has. A customs description longer than 35 characters is shortened. A store value IMS cannot use is ignored in favour of the next source and, if none is usable, treated as blank: an origin that is not a recognised country, an HS code of fewer than 8 digits, or a description with nothing left after cleaning. A new product left with no usable origin is created with China (CN) and a warning appears in its activity log. Variations imported from the store get the same fields, using the variation's own value and otherwise its parent's.
- **Country of origin.** The field is a country picker. Blank means China is declared by default. If an old record holds an origin that is not a real country, the product form shows it as "invalid — choose a country" and will not save until you pick a real one. A bad origin that reaches the warehouse push is declared as China and raised as an open discrepancy until corrected.

### CN8 check before the warehouse push

Before a product is pushed to the warehouse (Mintsoft), its HS code is checked: it must be exactly **8 digits** and be on the current year's EU CN list. Punctuation such as `3926.9090` is stripped before the check. If the code fails:

- the product is still pushed, but **without** the commodity code; a code Mintsoft already holds is not erased, so it keeps declaring that one until you correct the code (the discrepancy shows it);
- an open **INVALID_HS_CODE** discrepancy is raised for the product, with a message saying the code is not a declarable CN8 (it names the list's year);
- the discrepancy clears itself the next time the product syncs with a valid code.

**Which year's list.** The EU issues a new CN list every year. IMS changes to it by itself at 00:00 UK time on 1 January; a year with no list of its own yet keeps using the newest one. Some codes end with the old year (for example neodymium magnets `85051110` became `85051120` in 2027), so a product that passed in December can be refused from 1 January until its code is changed. Proposals already in the review queue keep their old badges until re-classified, but **Approve** always checks against the current list.

Fix it by correcting the code on the product (or by approving a valid proposal, below). See [Warehouse (Mintsoft)](warehouse.md).

### Barcode versus MPN

A GTIN and a part number are different kinds of identifier, and one field cannot hold both: WooCommerce's GTIN field keeps only digits, so `LN00000287` would be stored as `00000287`, which does not scan. A value also is not a GTIN just because it is all digits. A zero-padded internal counter such as `00000287` is not one: a real GTIN has fewer than four leading zeros and a valid check digit.

**This is off by default.** Until an administrator turns on **Split product identifiers (GTIN / MPN)** on the **Sync** page (Products tab; setting `product_identifier_split_enabled`), IMS sends the warehouse and the storefront exactly what it always has, and nothing described below happens. The split is not live.

When it is switched on:

- **WooCommerce.** Only a real GTIN is sent as the product's GTIN. The MPN is written to the product's Yoast **MPN** identifier (the same place the WooCommerce/Mintsoft sync plugin writes it), on the variation itself for a variation. The other Yoast identifiers are preserved. If Yoast already holds an identifier in a shape IMS does not recognise, IMS leaves it alone and records that on the product's sync log entry.
- **Mintsoft.** The GTIN is written to Mintsoft's **EAN** field and the part number to **UPC**. IMS reads Mintsoft's two fields by shape, not by which field held what, so a GTIN that was typed into UPC is still recognised.
- **A code that fits neither slot is never dropped and never chosen between.** If a product has two different part numbers, two different GTINs, or IMS and Mintsoft disagree, IMS raises a **barcode conflict** under Open Discrepancies (Integrations > Mintsoft) that names every code. While it is open IMS writes **neither** Mintsoft field. Correct the product, or the warehouse record, and the conflict clears itself on the next sync.

A read-only report, `scripts/report-identifier-reclassification.ts`, lists which existing barcodes the split would move to MPN and which would land in conflict. It changes no data.

### HS Code Review

The HS Code Review queue lists the HS codes proposed by the AI classifier, waiting for a person to approve them. Open it with the **HS codes to review (N)** button in the header of the Products page (Inventory > Products), where N is the number of pending proposals; the button is shown even when N is 0. It is not in the sidebar menu. The button appears only for roles that can edit products (Admin, Manager and Warehouse); Finance and Read-only users do not see it. The queue page has a **← Products** link at the top.

How proposals arise:

- A product with no HS code and no earlier proposal is classified in the background (Simple, Variant, Kit and BOM products that are not archived). The background sweep takes a small batch at a time, and each product is proposed at most once, so a proposal you rejected does not come back by itself. The sweep runs only when your administrator has scheduled it; it is not part of the built-in job list.
- If the AI service is not reachable, or no key is configured, a simpler keyword-based suggestion is used instead, so the product still gets a proposal. The **Source** column shows which was used.
- If a product's name, description or category changes while its proposal is still pending, the stale proposal is dropped and the product is re-classified later.
- You can ask for a fresh classification at any time with **Re-classify** (queue) or **Classify** / **Re-classify** (product page).

The queue lists pending proposals, least confident first:

| Column | Meaning |
|---|---|
| **Product** | Name and SKU. |
| **Proposed code** | The suggested 8-digit CN code. A red **not declarable** badge means it is not on the current year's CN list. |
| **Confidence** | A band (**high** 85 and over, **medium** 60 to 84, **low** below 60) and a 0 to 100 score. The score is IMS's own check of the code against the CN list, the product's category and its description, not just the AI's self-reported confidence. |
| **Flags** | Why the score is what it is, for example an invalid format, a code not in the CN list, a superseded code, a category that does not match the code's heading, or a brand-only description. |
| **Source** | Which classifier produced it (AI, escalated AI, or keyword fallback). |
| **Customs description** | The proposed goods description. When the product has none, the AI writes one as "article + key attribute" in English (for example "brass nozzle, 3D printer extruder"), at most 50 characters, without filler words such as "parts" or "accessories". A brand-only or empty answer is rejected and the keyword rule's description is used instead (or none if no rule matches). If the product already has a customs description, that value is shown unchanged. |

Click **Review** to open a proposal. Read the reasoning, edit the code if needed, add an optional review note, then choose **Approve** or **Reject**.

- **Approve** writes the code to the product's HS Code. It is refused (with a message) unless the code you are approving, after your edit, is a declarable 8-digit CN8 on the current year's list with no blocking flag (invalid format, not in CN list, or superseded). Approving only sets the HS code; it does not change the customs description. The proposed customs description is a suggestion only: it is never written to the product by the classifier, and a description set by an operator or imported from WooCommerce is never replaced.
- **Reject** leaves the product untouched and closes the proposal.
- If someone else reviewed the same proposal first, you are told it was already reviewed.

The same proposal also appears in the **HS Code Classification** card on the product page, with **Approve**, **Reject** and **Re-classify** buttons. A product with no proposal shows a **Classify** button. Read-only roles can see the card but cannot act on it.


## Stock Levels

Each product displays four stock figures per warehouse:

- **On Hand** -- Total physical stock in the warehouse.
- **Allocated** -- Quantity reserved by sales orders (and by open manufacturing orders). An order holds its reservation until its shipment actually ships: a shipment that is picking or packed still holds it, and only the units not yet shipped count. Click the figure to see which orders hold the allocation.
- **Available** -- On Hand minus Allocated. A warehouse of type **Quarantine** (unsellable returns, only while the condition check on returns is switched on) counts in On Hand but never in Available. See [Stock Control](stock-control.md#quarantine-unsellable-returns-switched-off-by-default).
- **Incoming** -- Quantity on open purchase orders or inbound transfers, net of everything that has
  already arrived by any route (a manual receipt, a WMS book-in, or a WMS stock-sync alignment).
  Click the figure to see the source POs or transfers.

### Channel buffer (hold stock back from the store)

On a simple, variant or BOM product, the **Channel buffer by warehouse** card lets you hold a number of units back at a warehouse so they are never offered on connected sales channels (WooCommerce). The store is told **Available minus Buffer** for that warehouse, never below 0, before the warehouses are added together.

- **It only changes what the store sees.** On Hand, Allocated and Available in IMS do not change, and the buffer does not stop IMS allocating the units to an IMS order (a buffer says what the store may sell, not what the warehouse may ship). The warehouse-system stock sync (Mintsoft) also keeps working on the real On Hand.
- A buffer only has an effect at a warehouse marked **Sync to Store**; elsewhere the card shows "not synced".
- Leave the box empty (or 0) for no buffer. Whole or decimal numbers of zero or more.
- **A reason is required** whenever you change a buffer. Saving needs the **inventory edit** permission. Each change is recorded in the Activity Log (product entry) with who, when, the old value, the new value and the reason. Keep the reason about the stock, not about a customer.
- Saving queues the normal stock push for that product, so the store figure updates within moments. If the push cannot be queued, the buffer is still saved, a warning is logged, and the next stock catch-up sends it.
- Kit stock is worked out from its components, so set the buffer on the components.


### Reorder thresholds by warehouse

A product's **reorder point**, **safety stock** and **reorder quantity** are set once on the product and, until you say otherwise, every warehouse inherits them. On the product page, below **Stock Levels**, the **Reorder thresholds by warehouse** table lets you give one warehouse its own value, so a small satellite site is not held to the main site's alert level.

- **Blank means inherit.** Leave a cell empty and that warehouse uses the product's value, which is shown in grey as the placeholder (a dash means the product has none set, so Reorder Planning works the reorder point out from demand and lead time). Typing a value overrides that one field for that one warehouse; the other two fields are unaffected. **0** is a real override (for example a reorder quantity of 0 opts that warehouse out), not the same as blank.
- **Numbers only.** Zero or more, up to four decimal places. Clear a cell and save to go back to inheriting.
- **Who can change it.** Needs inventory edit permission; other users see the values but cannot edit. Every change is written to the **Activity Log** (who, when, the old value and the new value, per field and warehouse).
- **A warehouse with no stock yet** can still be given thresholds. Saving never creates or changes a stock record, so it cannot affect stock sync or availability.
- **Two people editing.** Each cell remembers the value it had when the page loaded. If someone else changed a cell you edited in the meantime, that cell is not saved and a message names it (reload to see the current value); your other edits are saved, and cells you did not touch are never overwritten.
- **Warehouses connected to a warehouse system (WMS, such as Mintsoft)** can be given overrides too. These thresholds are planning figures used only by IMS Reorder Planning. They are never sent to the warehouse system or to the store, and an override does not change what is synced.
- **Where it is used.** Reorder Planning, when filtered to a warehouse (see Analytics > Replenishment). Kit and variable parents and non-inventory products have no per-warehouse table.

## FIFO Cost Layers

Every time stock comes in, a new FIFO cost layer is created recording the warehouse, the quantity and the unit cost. Layers are laid by purchase receipts (manual, warehouse book-in, or a Mintsoft Align To WMS increase), build orders (including the components a disassembly releases), opening stock, stock additions, transfer receipts and refund restocks. When stock is sold or consumed, the oldest layers in that warehouse are used first (a supplier return takes only the layers of the purchase-order line it returns). This ensures your cost of goods sold accurately reflects purchase prices over time.

- **Landed cost** is added to the layers of the goods it belongs to, so cost of goods sold carries the all-in cost. A supplier credit cannot take a layer below 0.00 per line; the part the floor cannot absorb is reported on the purchase order.
- **The product page** shows the **FIFO Cost Layers** card, the COGS value and the average unit cost to roles holding `inventory.prices` (Admin, Manager, Finance); other roles do not receive the figures.
- A **Kit** holds no layers of its own (its components do), and a Non-Inventory product holds none at all.
- The rules for choosing a cost when you add stock by hand are in [Stock Control](stock-control.md#single-adjustment).


## Lifecycle Status

Every product has a lifecycle status that controls whether it can be sold, purchased, and what's expected of it in reorder planning. Draft, Active, EOL and Archived form a typical lifecycle; Component is for parts you never sell on their own:

| Status | Sellable? | Purchasable? | Appears in reorder forecasts? | Typical use |
|---|---|---|---|---|
| **Draft** | No | Yes | Yes | Catalogue addition that isn't ready for sale yet — you can place POs to stock it, but it won't appear on the storefront. |
| **Active** | Yes | Yes | Yes | The normal operating state. The product is live and re-orderable. |
| **EOL** (End of Life) | Yes (from existing stock) | **No** | **No** | The product is being sold off. Existing stock can be sold; no more can be purchased; reorder forecasts skip it. |
| **Archived** | No | No | No | The product is fully withdrawn. Set when EOL stock is exhausted (auto), or set manually to remove from active workflows. |
| **Component** | No | Yes | Yes | A part that is never sold on its own. You can buy, count, move and use it in kits and assemblies. |

### Automatic transitions

- **EOL → Archived (auto)** — when an EOL product has zero stock across every warehouse AND no incoming supply (no open PO lines with quantity still outstanding, no in-transit transfers, no in-progress manufacturing for it, no WMS ASN evidence), a daily cron job auto-archives it. A purchase order line counts by what has not yet landed, so a fully received line no longer holds the product back. The activity log records the transition with the incoming-stock breakdown at archive time.
- **Variations under a parent that is not Active** are never archived on their own, even where they show as EOL. A parent set to EOL is archived when neither it nor any variation has stock or incoming supply, and its variations then show as Archived through it, keeping their own status.
- **A family with a variation set to Component is not archived automatically**, because archiving the parent would archive that variation too. A Draft variation does not stop it. Set the variation to another status, or archive the parent yourself.
- A variation that is EOL itself, under an Active parent, is archived like any other product.

### Variations follow their parent

While a variable product is **Active**, each of its variations (including Kit and BOM variations) shows its own status. While the parent is not Active, the parent's status applies, except where the variation's own status is the stricter one. A variation behaves as the status it shows: in lists, filters, stock sync, sales, purchasing and forecasts.

| Variation's own status | Parent Active | Parent Draft | Parent EOL | Parent Archived | Parent Component |
|---|---|---|---|---|---|
| Active | Active | Draft | EOL | Archived | Component |
| Draft | Draft | Draft | **Draft** | Archived | Component |
| EOL | EOL | Draft | EOL | Archived | Component |
| Archived | Archived | **Archived** | **Archived** | Archived | **Archived** |
| Component | Component | Draft | **Component** | Archived | Component |

- A variation set to **Archived** is Archived whatever the parent is.
- A variation set to **Draft** or **Component** is not put back on sale by an **EOL** parent: it stays Draft or Component.

- A variation's own status is kept while the parent's applies instead. It applies again when the parent is set back to **Active**.
- The edit form of a variation shows and changes its **own** status, also while the parent overrides it. Where the status shown differs, a note under the field says which it is and why.
- Moving a variation to another parent, or detaching it, applies the new parent's status (or its own, without a parent) at once.
- The parent's activity log records how many variations changed. Changing a variation's own status is recorded on the variation.
- A status a variation shows only because of its parent is never written to the variation in the shop. WooCommerce hides the variations of a draft product by itself. A variation whose own Archived or Component status applies is switched off there (see [below](#archiving-and-component-switch-the-product-off-in-the-shop)).
- Changing the parent queues a shop stock sync for its variations (forced on the way into and out of Archived). The warehouse (Mintsoft) products are queued too when a warehouse connector is on and, for a change made by a person, that person holds the sync permission.
- Orders that already exist are not affected. Saving changes to a sales order in IMS that has a line for a variation now shown as Draft or Archived is refused, as for any product in that status.

### When to use each state

- **Setting up a new SKU?** Start as Draft. Switch to Active when the listing is ready.
- **Phasing out a product?** Set to EOL. The system will keep selling existing stock and won't surface it in reorder suggestions. It auto-archives when stock and incoming supply hit zero.
- **Product is fully discontinued?** Set to Archived directly. (If stock is non-zero, you may want to write it off first.)
- **A part you only use inside kits or assemblies, and never sell by itself?** Set to Component.

### Component products

A Component behaves like a Draft: it cannot be put on a sales order or chosen as an exchange item, and it can be purchased, reordered, counted, moved and used in kits and assemblies. Its stock is sent to the shop as for a Draft. It differs from a Draft in these ways:

- **The shop never changes it.** A WooCommerce import leaves it a Component, whether the shop shows it as published or draft.
- **The IMS's own webshop (not open yet) does not show it.** It cannot be published there, a page it already has is not shown while it is a Component, the cart does not sell it on its own (a kit that holds it can be sold), and it is not drafted for translation. For a variation the webshop looks at its own status as well as the one it shows: one set to Component, Archived or Draft under an **EOL** parent is not sold there.
- **It is switched off in the shop**, as described in [Archiving and Component switch the product off in the shop](#archiving-and-component-switch-the-product-off-in-the-shop). If the shop later shows it as published, IMS switches it off again and notes this in the product's activity log.
- **The dashboard's low-stock and out-of-stock counts include it.** It is not counted as an active product.
- It is never archived automatically.

To see which products might be Components, your administrator can run `scripts/list-component-suggestions.ts`. It lists products that are used in a kit or assembly, are Draft or under a parent that is not Active, and have never been sold on their own. It only prints the list; nothing is changed.

### Lifecycle status on bulk import

The CSV import template includes a `lifecycleStatus` column. For first-time bulk imports, set to **Draft** if you want to review the catalogue before going live, or **Active** if everything is publish-ready. Do not use EOL/Archived for fresh imports. Use **Component** for parts you never sell on their own.

For a variation, the `lifecycleStatus` column in an import or export is its **own** status, not the one it currently shows because of its parent. An exported file can therefore be imported again without overwriting own statuses.

### Lifecycle status and WooCommerce

When a product is imported from WooCommerce, **Published** makes it Active and anything else makes it Draft. A product set to **EOL**, **Archived** or **Component** in IMS keeps that status until it is changed in IMS; publishing it in the shop does not revive it. For a variation this applies to its own status.

### Archiving and Component switch the product off in the shop

Setting a product to **Archived** (on the product page, by CSV import or bulk edit, or by the automatic archive) or to **Component** (on the product page, or by CSV import or bulk edit) switches it off in WooCommerce. A product the shop has never had is not created or changed there. Only the status is written there, never the name, price, barcode or content, and this does not depend on the product sync **direction**. It does need product sync to be switched on.

This is the only way IMS changes a status in the shop. The **IMS to WooCommerce** product push sends no status, so changing a product between **Draft** and **Active** in IMS changes nothing in the shop: publish or unpublish it there. Where WooCommerce products are also imported (direction *WC to IMS* or *Both*), the next import sets Draft or Active from the shop again.

| In IMS | In the shop |
|---|---|
| A product without a parent, or a variable product, set to **Archived** or **Component** | the product becomes a **draft**; its variations are left as they are |
| A variation set to **Archived**, under any parent | the variation becomes **private** |
| A variation set to **Component** under an **Active**, **EOL** or **Component** parent | the variation becomes **private** |
| A variation that shows Archived or Component only because its parent does | nothing |
| **End of life** or **Draft** | nothing |
| Back to **Active** | **published** again, but only if IMS itself had switched it off |

- A product you set to draft (or a variation you set to private) in the shop by hand stays that way. If you change the status in the shop after IMS switched a product off, IMS leaves your choice alone from then on (except that a published Archived product or Component is switched off again).
- An **Archived** product or a **Component** that the shop shows as published again (somebody published it by hand, or another plugin did) is switched off again when IMS reads it from the shop: by the product webhook or the product pull, so only while the product sync imports from WooCommerce. The activity log says so. A variation is switched off again only when Archived or Component is its own status.
- IMS does not argue for ever. After it has written (or given up writing) the product's status 3 times in 24 hours, a further publication is left as it is, with one warning a day in the activity log: find what publishes the product and set it to draft in the shop. IMS tries again when the shop next shows it as published after that time.
- A product IMS cannot import at all (a permanent conflict, listed on **Sync > Exceptions**) is not switched off again: resolve the conflict first.
- A variation set to Component while its parent is Draft or Archived becomes private when the parent is set to Active or EOL.
- A variation is **published** again only while its parent is Active.
- A product that is already not published in the shop is left as it is.
- If the shop no longer has the product under its stored ID, IMS finds it by SKU. If it is not there either, nothing is changed and the activity log says so.
- The language copies of the product are followed by the shop's own translation plugins; IMS writes the original only. A translation that was edited while it was off is not published again automatically: check the languages after bringing a product back.
- The write is queued and sent just after the change is saved. While the WooCommerce integration or product sync is switched off, or shop writes are held on the installation, it waits and goes out later. While one is waiting, a further change of the same product (or another shop delivery asking for the same switch-off) replaces it, so one waits per product, not one per delivery; a write that has already failed and is being retried is kept. A failure is retried; after 8 attempts it is listed on **Sync > Exceptions**, where **Replay** sends it again after re-reading both systems. The product's activity log records each write.
- One write per product runs at a time. If the answer to a write is lost, the shop may still apply it, so for up to 15 minutes IMS waits and reads the shop again before it concludes that nothing needs doing: a product brought straight back can take that long to be published again.
- On an installation where the switch-over step that hands this write to IMS is not live yet, the change is recorded as held back and is **not** sent later: change the shop by hand.


### Archiving also marks the product discontinued in Mintsoft

Where the Mintsoft integration is on, setting a product to **Archived** (by any of the routes above, the automatic archive included) also marks it **discontinued** in Mintsoft. **End of life**, **Draft** and **Component** send nothing.

- **The status a product shows is what counts.** Each variation is its own product in Mintsoft, so archiving a parent marks every variation. The variable product itself has none.
- **Only a product Mintsoft holds no stock of is marked.** IMS reads Mintsoft's stock in every warehouse first. While there is stock, or Mintsoft has no stock record for the product at all, nothing is changed: the product's activity log carries a warning with the figure, and IMS looks again every 6 hours. If the stock cannot be read, or Mintsoft leaves a warehouse connected to IMS out of its warehouse list, nothing is changed and it is tried again. A product Mintsoft never lists a stock record for stays unmarked; mark it in Mintsoft by hand.
- **Back from Archived** (to Active, End of life, Draft or Component) removes the mark, but only one IMS itself set. A product marked discontinued in Mintsoft by hand, or by the first load, stays as it is.
- Bundles (kits) are left alone: mark them in Mintsoft by hand. A product that has no Mintsoft link is left alone too, and linking it later does not mark it.
- **Archiving without the sync permission does not mark Mintsoft.** The status is saved and nothing is queued for Mintsoft, and nothing picks the product up later on its own. It is queued the next time that product's status (or its parent's) is changed by someone with the permission, or by the system. To mark it sooner, do it in Mintsoft by hand, or have someone with the permission set the product back and archive it again. The same applies to bringing a product back: its mark stays until then.
- The change is queued with the save and sent within a few minutes. It waits while the Mintsoft integration is off or warehouse writes are held. A failure is retried; after 8 attempts it is listed on **Sync > Exceptions**, where **Replay** reads both systems again before sending anything.
- On an installation where the switch-over step that hands Mintsoft writes to IMS is not live yet, the change is recorded as held back and is **not** sent later.

## Preferred Supplier

Each product can be linked to one **preferred supplier** — the supplier the system uses for reorder forecasting. The preferred supplier is updated automatically when you send a purchase order to a supplier for that product.

### How it's set

1. **Automatically on PO_SENT** — the first time you send a PO to Supplier A for Product X, Supplier A becomes Product X's preferred supplier.
2. **Latest wins** — if you later send a PO to Supplier B for Product X, the preferred supplier flips to Supplier B.
3. **Explicit override** — set the preferred supplier directly on the product page if you want to pin it without placing a PO.

### Locking the preferred supplier

If your product is consistently sourced from Supplier A but you occasionally place emergency POs with backup suppliers, set **Preferred Supplier Locked** on the product page. The system will skip the auto-update for that product, preserving Supplier A as the preferred regardless of recent POs.

### Skipping the update per PO

When creating a one-off PO with a non-primary supplier, tick **"Skip preferred-supplier update"** on the PO header. This particular PO won't change the product's preferred supplier, even if it's the most recent.

### Why this matters for reorder planning

Supplier-scoped reorder draft generation (in Analytics > Reorder Forecast) scopes products to their preferred supplier. Without a preferred supplier, the product doesn't appear in the draft PO for any specific supplier. The auto-update ensures the system tracks your actual buying history without manual maintenance.


## Supplier Catalogue (Multi-Supplier Products)

In addition to the preferred supplier, each product can be linked to multiple suppliers via the supplier catalogue. Each catalogue entry records:

- The supplier's own SKU for the product (their reference)
- The last purchase order price
- The currency at the time of the last PO
- Lead time days (used in reorder calculations)

The supplier catalogue is for products genuinely sourced from multiple vendors (different lead times, different costs). The preferred supplier is the one the system suggests for reorder forecasting; the catalogue holds the per-supplier metadata for all suppliers.

When pricing a new PO, the system pre-fills the unit cost from the catalogue entry for the chosen supplier.


## Variable Products -- Options and Variants

When editing a Variable product, you define **options** (e.g. Size with values S, M, L and Colour with values Red, Blue). The system can then **generate variants** for every combination automatically. Each generated child SKU inherits the parent's weight, dimensions and customs fields (HS code, country of origin, customs description) and can be customised individually.

One run can make at most 500 combinations (the number of values of each option multiplied together, so 10 sizes by 60 colours is 600 and too many). Above the limit the page says so and nothing is generated; remove some values or options. Every option also needs at least one value: an option holding only commas is refused.

Save the options first, then use the **Generate as** selector next to **Generate Variants** to choose what the children are:

- **Variant** (the default) -- ordinary stocked children.
- **Kit / Bundle (virtual)** -- every child is created as a Kit.
- **BOM (manufactured)** -- every child is created as a manufactured BOM product.

Kit and BOM children are created **without components**. Open each child's own page and add its components in the Kit Components or Bill of Materials editor; until you do, it has no recipe. Combinations that already exist are skipped, so running the generator again only adds the missing ones.

A child's combination is read from its name: the values after the parent's name (for example `T-Shirt - L Blue` or `T-Shirt — L / Blue`), ignoring letter case, extra spaces and, where the values cannot be confused, their order. This covers generated, WooCommerce-imported and hand-added children, in every status including **End of life** and **Archived**. If the values part of a child's name holds all the values of a combination among other words (for example after you remove an attribute or a value, or `Light Blue` where the value is `Blue`), that combination is not created; the message names it and the child's SKU, so you can add it by hand if it is a different item. The same happens when two combinations would get the same name (`PLA` with `Matte Black`, and `PLA Matte` with `Black`): one is created and the message names the other. Add that one by hand with a slash between the values (`Filament - PLA Matte / Black`). A product can have at most 6 attributes for generating variants. If you add an attribute, the new combinations are created and the older children stay as they are. If a run stops part way, the message says how many were created; run it again to add the rest. After generating, the message lists the SKUs of children whose names do not read as one of the current combinations (a hand-typed name, a removed value or a changed set of attributes): check those for duplicates. In the products list, these children are labelled **Variant child (Kit)** or **Variant child (BOM)**, to tell them apart from a standalone Kit or BOM.

The child table on a Variable product's detail page shows each variant with its thumbnail, name, SKU, stock, allocated, available, incoming, price, and status. Click any child SKU to open its detail page.

For advanced catalogues, a Variable parent can mix normal variants with bundle variants and BOM variants. The parent remains a grouping layer only; stock and fulfillment behavior always comes from the child SKU type.


## Kit Products -- Component Stock

On a Kit product's detail page, the stock section shows the **calculated available quantity** per warehouse. This is the maximum number of Kits that can be assembled from the components currently in stock at that warehouse.

When a kit contains another kit as a component, the system expands that structure automatically and still calculates the final shippable quantity from the underlying stockable items.


## BOM Products -- Manufactured Stock

A BOM product's detail page shows both its own on-hand stock and the component list. Stock is added to a BOM product through build orders in the Manufacturing section, which consume the listed components.


## Reorder Forecasting

When the product appears in a reorder forecast (Analytics > Reorder), the forecast considers:

- Available stock today
- Open PO incoming stock (the forecast subtracts inbound PO quantity from the suggested reorder)
- Average daily demand from sales history (the "velocity")
- Lead-time days from the preferred supplier's catalogue entry (or a system default if not set)
- Safety stock and configured reorder thresholds (the warehouse's own override when the report is filtered to a warehouse; see [Reorder thresholds by warehouse](#reorder-thresholds-by-warehouse))

### Reorder Evidence

When a draft PO is generated from a reorder forecast, each line carries **reorder evidence** — a snapshot of why the system suggested that quantity at that time. The evidence is stored on the PO line and visible from the PO detail page. It includes:

- Stock at forecast time
- Daily demand rate
- Lead time used
- Suggested days of cover
- Forecast generation timestamp

This lets you replay "why did we order 100 of these?" months later when reconciling inventory.

### Exclusions

The reorder forecast excludes:

- **EOL products** — they're being sold off, not re-ordered
- **Archived products** — withdrawn
- **Non-Inventory products** — services, not stocked
- **Kit/bundle parents** — reorder works on components, not on virtual kits
