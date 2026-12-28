# Product master (built, switched off)

The IMS is being made the place where product data is edited. It takes over from WooCommerce one group of fields at a time. What exists so far is the switch, the map of fields to groups, and the working copy and publication of a product's text: no screen, job or push uses them yet, and every group is mastered by WooCommerce.

## The switch

`product_editor_enabled`, off by default, on only for the exact value `true`. An administrator sets it on the server with `npm run settings:set ... --yes --confirm-admin`. The product editor's screens are to answer not found, and its jobs to do nothing, while it is off; none of them exists yet.

## Master groups

The map is in `lib/domain/product-master/groups.ts` (`groupOfField`), which is the one place that says which field belongs to which group. The languages are `en` (the source), `de`, `fr` and `es`.

| Group | Fields |
| --- | --- |
| `identity` | SKU, product type, parent product, lifecycle status, active |
| `content` | English name, short description, description and specifications; visibility in the catalogue |
| `media` | pictures, downloads and their English texts |
| `taxonomy` | brand, categories, primary category, tags, attributes |
| `seo` | English slug and search fields |
| `translations` | every text, slug and search field in German, French and Spanish, including picture and download texts |
| `prices` | list price, sale price and its dates, whether the price includes tax |
| `identifiers` | barcode, MPN |
| `customs` | HS code, US tariff code, country of origin, customs description, weight, width, height, depth |

A field that has no language of its own, such as a price, a barcode or a picture, is in the same group whatever language is asked about. A field that is not in the map belongs to no group and has no master to move.

## What "master" means

Each group has one master, `woo` or `ims`:

- **Import.** For a group mastered by WooCommerce, the WooCommerce import writes the fields into the IMS. For a group mastered by the IMS, the import leaves them alone, also when somebody edited them in WooCommerce.
- **Push.** Only a group mastered by the IMS is pushed to WooCommerce.

The import and the push do not yet read the map. Until the push reads it, the WooCommerce product direction setting (`wc_sync_product_direction`) alone decides what is sent to WooCommerce.

The map is stored in the setting `product_master_groups`, a JSON object of group to `woo` or `ims`. A group that is not named is `woo`. When the setting is absent or cannot be read, every group is `woo`, so nothing is pushed by mistake. No settings screen and no command writes it; the cut-over that will write it is not built yet.

`identity`, `prices` and `identifiers` cannot be mastered by the IMS while WooCommerce product sync is off (`wc_sync_product_enabled`) or its direction is from WooCommerce (`wc_sync_product_direction` is `from_wc`, unset or unreadable).

## Working copy and publication

Code: `lib/domain/product-master/copy/`. Tables: `product_copies` (one per product and language) and `product_publications`. `product_contents`, the plain-text copy kept for the warehouse, is not written by any of it.

**A copy** holds name, slug, short description, description, specifications and search fields, a state (`DRAFT`, `IN_REVIEW`, `APPROVED`), who wrote it (`person`, `machine` or `imported`) and a version. Every save names the version it edited and is refused with `conflict` when the copy has changed since. Every save puts the copy back to `DRAFT`. Refusals carry a code: `not_found`, `conflict`, `invalid`, `slug_taken`, `not_master`.

- A slug is lower case `a-z`, `0-9` and hyphens, 1 to 200 characters, and unique within its language among the working copies.
- A save that changes a field whose group WooCommerce masters is refused with `not_master` and names the field. The import has its own way in (`saveImportedCopy`), which is not held to the map.
- A person's save locks the copy: a machine draft and the import do not replace it.
- When the English name, descriptions, specifications, search title or search description change, the other languages are marked stale. Their text and state stay. Saving or approving a translation clears the mark.

**Descriptions are sanitised** on every save and import (`sanitise.ts`). The sanitiser writes a new document from the input: only `p`, `h2` to `h4`, `ul`, `ol`, `li`, `strong`, `em`, `a` (with `href`), `table`, `thead`, `tbody`, `tr`, `th`, `td`, `br` and `img` (with `src`, `alt`, `width`, `height`) come out. Links may be https, http, mailto, tel or a path on the shop; pictures https or a path on the shop. Scripts, styles, frames and drawings go with their content; any other tag goes and its text stays. Storefront shortcodes are removed, except `gswpts_table`; `findShortcodes` names the removed ones. Bold and italic written as `b` and `i`, and merged table cells, are not kept.

**Publishing** freezes what is approved into the next publication, which is never changed afterwards. It needs an approved English copy; another language is taken only when approved, and otherwise keeps what the previous publication held. Publishing with nothing changed writes nothing. It is refused while WooCommerce masters every group. Pictures, brand, categories, tags and attributes are published empty until their stores exist.

**Catalogue visibility and discontinued products.** `catalogueVisible` (on by default) false means the product is in no listing, search or sitemap while its page still answers. `discontinuedRule` is `keep`, `redirect` or `gone`, with an optional successor, never the product itself; deleting the successor clears the link and leaves the rule.

**Deleting a product** (possible only for a product with no history that the shop does not know) deletes its copies and publications with it.
