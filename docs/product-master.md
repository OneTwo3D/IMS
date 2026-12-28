# Product master (built, switched off)

The IMS is being made the place where product data is edited. It takes over from WooCommerce one group of fields at a time. What exists so far is the switch and the map of fields to groups: no screen, job or push uses them yet, and every group is mastered by WooCommerce.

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
