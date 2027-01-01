# Products: Edit by CSV

**Edit by CSV** changes many products at once through a spreadsheet. You choose the products and the columns, download a file pre-filled with the current values, edit it offline, upload it, check the preview, and apply. For adding new products, or changing a product's type, parent or components, use **Import CSV** on the Inventory screen instead (see [Inventory](inventory.md)).

## Step by step

1. Open **Inventory**. Tick the products you want, or tick none to work on every product matching the current filter, then click **Edit by CSV**.
2. Choose the **products**: the ticked rows, or all products matching the current filter. The variants of a variable product are always included, so a file for a variable product has one row per variant.
3. Choose the **columns**. The picker only offers fields that can be edited this way (listed below). `sku` is always in the file and is how each row is matched to a product.
4. Click **Download CSV**, edit it in a spreadsheet, and save it as CSV.
5. Click **Choose CSV file**. Nothing is saved yet: IMS shows a preview with, per product, each field that would change (what it is now and what it becomes), the rows that cannot be applied and why, and the count of products that already match.
6. Click **Apply**. Products are saved in batches; each batch is all-or-nothing.

## The rules

- **A blank cell leaves the field as it is.** It never empties it. A file with a blank description will not wipe an existing description.
- **To empty a field, type `__CLEAR__` in the cell.** Only fields that can be empty accept it: description, category, image URL, barcode, MPN, country of origin, weight, width, height, depth, regular price, sale price and preferred supplier. Name, stock unit, lifecycle status and the yes/no fields cannot be cleared; a row that tries is not applied.
- **Only cells you edited are applied.** The downloaded file ends with a `rev` column recording what each value was. Leave it as it is. A cell you did not change is ignored even if the product has been edited in IMS since you downloaded the file, so an old file cannot put old values back. If you edit a cell whose field has changed in IMS since the download, that product's row is refused with a message asking you to download again. A file without the `rev` column (one you built yourself) applies every non-blank cell, and the preview warns that changes made in IMS in the meantime cannot be detected.
- **A column you delete from the file is not touched.** Only the columns present are read.
- **Only existing products are updated.** A SKU that is not in IMS is rejected; nothing is created. A SKU may appear only once in a file.
- **A row with any problem changes nothing for that product.** The other rows still apply. The preview lists every problem before you apply.
- **Values are checked, not guessed.** Yes/no fields take TRUE or FALSE (also yes/no, 1/0). Numbers must be plain digits with an optional decimal point (no currency symbols, no negatives, at most 4 decimal places for weight and prices and 2 for dimensions). A country must be a recognised country name or ISO code. A category must already exist, written as its path (for example `Apparel > T-Shirts`); Edit by CSV does not create categories. A supplier must already exist, matched by name. A barcode already used by another product, or given to two rows, is refused. A 12-digit UPC-A code and the same code as a 13-digit EAN-13 with a leading zero count as one barcode.
- Columns in the file that are not editable here (type, parentSku, components, productId and so on) are ignored, and the preview says so.
- **One barcode, one product, in either spelling.** The product editor, both CSV imports, the WooCommerce import and the Mintsoft barcode backfill will not give a product the other spelling (UPC-A or leading-zero EAN-13) of a barcode another product has. The editor shows it on the barcode field; a CSV import refuses that row and carries on; the WooCommerce import syncs the product without the GTIN and logs a warning in the Activity log; the Mintsoft sync raises a barcode conflict. No existing barcode is cleared, and products that already share one can still be edited.

## Editable columns

| Group | Columns |
| --- | --- |
| Basics | `name`, `description`, `category`, `imageUrl` |
| Identifiers | `barcode`, `mpn`, `countryOfOrigin` |
| Logistics | `weight`, `widthCm`, `heightCm`, `depthCm`, `stockUnit`, `oversellAllowed`, `webshopPreorder` (webshop pre-order) |
| Prices | `salesPriceBase` (regular price), `salePriceBase` (sale price), `salesPriceTaxInclusive`, `soldFree` (sold free of charge) |
| Supplier | `preferredSupplierName`, `preferredSupplierLocked` |
| Status | `lifecycleStatus` (DRAFT, ACTIVE, EOL, ARCHIVED, COMPONENT) |

These are the columns the ordinary product import already updates, under the same headings, so a file edited here is also a valid import file. The blank import template does not list `webshopPreorder` or `soldFree`; add the column to a file to set it. For a variation, `lifecycleStatus` is its own status: while the parent is not Active the variation may show the parent's status instead, and the value in the file applies again when the parent is Active (see [Variations follow their parent](inventory.md#variations-follow-their-parent)). Commodity code (HS code) is not editable this way.

## Permissions

Edit by CSV needs the same permission as editing a product (inventory edit). The **Prices** columns also need the price permission (inventory prices): without it they are greyed out in the picker, and a file that contains them is refused as a whole.

## Webshop pre-order

When a product is sold out, the webshop still sells it, as a pre-order, only if **Webshop pre-order** is ticked on the product. Without the tick it is out of stock for the webshop.

- The box is on the product form, under **When out of stock**. The product page shows the mark. Editing products (inventory edit) is enough to change it; the price permission is not needed.
- **When out of stock** (oversell allowed) is a different setting: it is for backorders of orders in IMS, and the webshop does not read it.
- The mark is that of the product in the basket. Variants are marked one by one. A kit has its own mark: with it, the kit can be sold while a component is sold out; a component bought by itself needs its own.
- Every product starts unmarked, and nothing that comes from WooCommerce or another connected system sets it.
- The product export, **Import CSV** and **Edit by CSV** carry it in the column `webshopPreorder` (TRUE or FALSE). An empty or missing column leaves it unchanged; any other word is reported and changes nothing.
- Only the webshop uses it. Manual orders, WooCommerce orders, invoices and stock are not affected.

## Sold free of charge

The webshop refuses a product with a price of 0 unless the product is marked **Sold free of charge**. This protects against a price that was left at 0 by mistake.

- The box is on the product form, beside the prices. Where the price is 0 and the box is empty, the form says so.
- Seeing and changing it need the price permission (inventory prices), as the prices do. Without it the edit form has no box, the product page shows a dash, and saving the product leaves the mark as it is.
- A price of 0 means a regular price of 0, a sale price of 0, or an amount that rounds to 0 in the customer's currency. A product with no price at all is refused whether or not it is marked. The mark does nothing on a product with a price, and a discount rule or coupon may still bring such a product to 0.
- Variants are marked one by one; they do not take the mark from their parent. Every product starts unmarked, and nothing that comes from WooCommerce or another connected system sets it.
- The product export, **Import CSV** and **Edit by CSV** carry it in the column `soldFree` (TRUE or FALSE). An empty or missing column leaves it unchanged; any other word is reported and changes nothing.
- Only the webshop uses it. Manual orders, WooCommerce orders, invoices and stock are not affected.

## Translations (switched off)

**Inventory > Translations** is where machine drafts of German, French and Spanish product texts are reviewed. It is there only while the webshop page and machine translation are both switched on, for people with the permission to edit products.

- The list is ordered by product name and shows the SKU, the language, the number of findings and when the text last changed. Archived and Component products are not listed. The flags narrow it to one language; **Sent back** shows the drafts that were set back to draft.
- A translation is shown with the English beside it. What the checks found is listed at the top and at each field. The checks cannot tell whether the meaning is right, so the whole text needs reading.
- **Approve** accepts the draft, and where there are findings, only with the tick that they have been looked at. **Approving does not publish**: the page changes with **Publish** on the product's **Webshop** tab.
- **Edit** changes the text. It then counts as typed by a person and no machine draft replaces it.
- **Send back** sets it to draft. **Draft again** replaces the text with a new machine draft, after a confirmation, and is paid from the daily translation budget.
- Proposed picture texts and download titles are written to the pictures only by an approval on this screen. What is typed over a proposal is asked about before **Send back** or **Draft again** would lose it.
- If an action gets no answer, nothing you typed is dropped: the screen then offers **Read the page again** and asks before doing it.
- At most two drafts are made by hand at the same time.

## Brands and attributes (switched off)

Brands, tags, categories and attributes of the product editor are built but switched off. While the switch is off, **Inventory > Brands**, **Inventory > Attributes** and the webshop text of a category are not shown, and WooCommerce stays the master of this data, so saves are refused.

- With the switch on, the screens need the permission to edit products (inventory edit).
- A brand, attribute or value that products use is not deleted. The message names the number of products.
- A logo or a picture swatch cannot be uploaded yet.
- A product that is in webshop categories has one of them as its category. Changing its category replaces that one; the other webshop categories stay.
- The category of such a product is not cleared on the product form or with Edit by CSV while it is also in other webshop categories. The message says so, and one of them has to be chosen. The shop import never clears the category of a product that is in webshop categories. When a category is deleted and has no parent, the next of the product's webshop categories takes its place.

## Webshop page (switched off)

The product editor is built but switched off. While it is off, a product has no **Webshop** tab, the product list has no **Shop** column and **Inventory > Tags** is not found. With it on, each of these needs the permission to edit products.

- **Webshop** holds the product's text in English, German, French and Spanish: name, short and long description, address and search fields, and specifications. Downloads and pictures are the same files in every language; a picture has an alt text and a download a title in each language.
- A text goes from draft to review to approved, and **Back to draft** takes it out again. **Publish** lists what would go out, product by product and language by language, and **Publish now** puts exactly that on the webshop page. English has to be approved first.
- A translation is marked as out of date when the English text changes, with the fields that changed. Saving it does not remove the mark; the tick **Checked against the English text** does, when it is saved or marked with it, or when the copy is approved with it.
- What WooCommerce is still the master of is read only, and the page says why. While it is the master of a text, an approval of a text that was not typed here lasts only while the shop shows that language.
- A **Component** (a part that is never sold on its own) has no webshop page: publishing it is refused, and a page it already has is not shown until it is Active again. **From the product tab** shows the status.
- The webshop goes by the status a variation shows (see [Variations follow their parent](inventory.md#variations-follow-their-parent)), with one thing more: a variation set to **Component** under a **Draft** or **Archived** parent shows the parent's status and is still not shown or sold. The **Webshop** tab names this.
- The product list's **Shop** column says **Not shown** for an archived product or a Component, whatever is published of it. Neither can be chosen as a new successor of a discontinued product; one already saved stays.
- **Hide from the webshop** hides the page in every language until somebody shows it again. **Take off the page** removes one translation from the published page; the confirmation lists what else is published at the same time.
- Under the language flags, a machine draft in review and any translation with findings of the checks or with proposed picture texts has a link to the Translations screen (see below), with what the checks found.
- A downloaded file is kept as it was uploaded, with the data the file itself carries, such as its author and dates.
- The **Webshop** tab is laid out in two columns (one on a narrow screen, publishing and languages first): the name, the address, the descriptions and **Product data** in the middle; languages, publishing, pictures, categories, tags and brand at the side. Each box opens and closes by its heading and stays as it was left in that browser; a closed box says what in it is not saved or refused.
- **Product data** has the tabs **From the product tab** (to look at only, changed on the **Product** tab), **Search engines (SEO)** with a preview of the search result, **Specifications**, **Attributes**, **Downloads** and **When discontinued**.
- The flags choose the language; the screen opens in English. **Preview** shows the saved text, **Save draft** saves what is typed.
- The first picture is the product picture. Gallery pictures are moved by dragging, or with Alt and an arrow key; a click opens a picture with its alt text, **Make main picture** and **Delete picture**.
- The toolbar of the product description has **Insert table** and **Insert picture**. A table is typed in its cells (Tab moves on), with buttons under it for rows, columns and deleting it; a table with joined cells keeps its rows and columns, which the source view changes. A picture is one of the product's own, goes in after the paragraph the cursor is in, and carries its saved alt text of the open language. It needs a public https address for the pictures (`PRODUCT_MEDIA_PUBLIC_BASE_URL`); without one the button is off and says so. A picture without an alt text goes in without one, and an alt text given later does not reach the pictures already in a text. **Remove row** and **Remove column** ask first where a cell that would go holds something; Undo does not bring it back. Deleting a picture from the product does not change a text that shows it: the file stays at its address, so it goes on showing until it is taken out of the text. The question at **Delete picture** names the languages whose description shows it.
- Categories, tags, the brand and **Shown in shop lists** are saved at once, unlike the texts; each attribute has its own **Save**. They are read only while WooCommerce is their master, and a change made by somebody else in the meantime is not written over.
- A product kept out of the shop lists reads **Published, not in lists** in the product list.
- In the product list, **Shop** says whether a product is not published, published, published but not in lists, has changes waiting, or is not shown, and the visibility filter narrows the list: in shop listings (published, shown and not left out of listings), left out of listings, hidden by a person, or not shown by the shop.

## What happens after Apply

Apply saves the changes and records, for each product, that its shop and warehouse sync is owed. It does not contact the shop or the warehouse itself. A background job, **Product Sync After Bulk Edit** (Settings > Scheduled tasks, on by default, every 5 minutes), then hands **25 products per run** to the same follow-up the product editor performs on save: the storefront metadata push, a storefront stock sync (forced for archived products), the warehouse (Mintsoft) product and bundle sync when a warehouse connector is on and you held the sync permission when you applied, and dropping a stale HS-code suggestion. So a large edit reaches the shop and the warehouse over the next sync runs, not instantly: 25 products per run is about 300 an hour, so 1,000 products take around three and a half hours and 20,000 about two and a half days. The result dialog says so. If the job is switched off the products stay waiting until it is switched on. A product that fails five runs in a row is left in the waiting list with its last error for an administrator to look at (the `product_sync_marks` table), and saving it again in the product editor or by CSV resets it.

## Large files

A file may hold up to 50,000 rows and 25 MB. A 20,000-variant file is read and saved in bulk (one lookup per 1,000 rows, one save per 250 products), not row by row. If a download would exceed 50,000 products, narrow the filter and download in parts.

## Troubleshooting

- **"SKU not found"**: the SKU in the file does not match a product exactly. Spreadsheets sometimes strip leading zeros or turn long numbers into scientific notation; format the sku column as text.
- **"cannot be cleared (it is required)"**: you used `__CLEAR__` on a field that must always have a value. Delete the cell's contents instead to leave it unchanged.
- **A batch "was rolled back and not saved"**: something changed while the file was applying (for example a barcode was taken by another user). The message names the first and last SKU of that batch. Upload the file again; products already saved show as already matching.
- **A description beginning with `=`, `+`, `-` or `@`** is exported with a leading apostrophe so spreadsheets do not run it as a formula. An untouched cell is recognised as unchanged and skipped, so the stored text is never altered. Text you type yourself is stored exactly as typed. Stored text that already starts with an apostrophe followed by one of those characters (for example `'=x`) is exported with one more apostrophe (`''=x`), so it can be told apart from `=x`; an untouched cell is still skipped.
- **"was changed in IMS after this file was downloaded"**: another user edited that field after you downloaded the file. Download again and redo the edit.
