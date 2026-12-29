# Product master (built, switched off)

The IMS is being made the place where product data is edited. It takes over from WooCommerce one group of fields at a time. What exists so far is the switch, the map of fields to groups, the working copy and publication of a product's text, the store for its pictures and downloads, brands, tags, category links and attributes, and the server side of the product editor. Only the brand and attribute screens and the webshop text of a category use any of it, and only while the switch is on; no job or push does, and every group is mastered by WooCommerce.

## The switch

`product_editor_enabled`, off by default, on only for the exact value `true`. An administrator sets it on the server with `npm run settings:set ... --yes --confirm-admin`. The product editor's screens answer not found, and its jobs are to do nothing, while it is off. The screens built so far are **Inventory > Brands** and **Inventory > Attributes**; the product editor has no screen yet; no job exists yet.

## Master groups

The map is in `lib/domain/product-master/groups.ts` (`groupOfField`), which is the one place that says which field belongs to which group. The languages are `en` (the source), `de`, `fr` and `es`.

| Group | Fields |
| --- | --- |
| `identity` | SKU, product type, parent product, lifecycle status, active |
| `content` | English name, short description, description and specifications; visibility in the catalogue; what a discontinued product does and its successor |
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

The import of product master data (below) reads the map. The push does not yet. Until the push reads it, the WooCommerce product direction setting (`wc_sync_product_direction`) alone decides what is sent to WooCommerce.

The map is stored in the setting `product_master_groups`, a JSON object of group to `woo` or `ims`. A group that is not named is `woo`. When the setting is absent or cannot be read, every group is `woo`, so nothing is pushed by mistake. No settings screen and no command writes it; the cut-over that will write it is not built yet.

A second setting, `product_master_groups_once_ims`, is a JSON list of the groups the IMS has mastered at some time. The cut-over is to add to it; nothing writes it yet. The import overwrites stored rows of such a group, after it is given back to WooCommerce, only when the group is named to it (below). A list that cannot be read counts as every group.

`identity`, `prices` and `identifiers` cannot be mastered by the IMS while WooCommerce product sync is off (`wc_sync_product_enabled`) or its direction is from WooCommerce (`wc_sync_product_direction` is `from_wc`, unset or unreadable).

## Working copy and publication

Code: `lib/domain/product-master/copy/`. Tables: `product_copies` (one per product and language) and `product_publications`. `product_contents`, the plain-text copy kept for the warehouse, is not written by any of it.

**A copy** holds name, slug, short description, description, specifications and search fields, a state (`DRAFT`, `IN_REVIEW`, `APPROVED`), who wrote it (`person`, `machine` or `imported`) and a version. Every save and approval names the version it edited (0 for the first save, when there is no copy yet) and is refused with `conflict` when the copy has changed since. A save that writes something adds 1 to the version and puts the copy back to `DRAFT`; a change of the English copy does not change the version of the translations. Refusals carry a code: `not_found`, `conflict`, `invalid`, `slug_taken`, `not_master`, `address_taken`.

- A slug is lower case `a-z`, `0-9` and hyphens, 1 to 200 characters, and unique within its language among the working copies.
- Names, labels, specification values and search fields are one line: line breaks become spaces, and control and text direction characters are refused. A canonical address is an https address or a path on the shop. A description with neither text nor a picture is stored as none.
- A save that changes a field whose group WooCommerce masters is refused with `not_master` and names the field.
- The import has its own way in (`saveImportedCopy`). It writes only what WooCommerce masters: of a copy that exists, a field whose group in that language the IMS masters keeps its value and is listed in the answer. A copy that does not exist yet is created whole.
- A person's save that changes a text locks the copy (a machine draft does not replace it) and marks it as typed in the IMS (`editedHere`): the import does not replace it either. An approval, a review and a save that changes nothing set neither mark. A translation edited in the shop is locked against machine drafts only, and follows the shop.

**Stale translations.** A translation is stale when the English text it was made from is not the current one. The English text is the name, descriptions, specifications, search title and search description.

- Every save and import of a translation says which English text it was made from (`sourceHash`: the `currentSourceHash` of the copy that was read, or null when there was no English copy). Without it the save is refused. It is recorded when one of those texts of the translation changes; a change of the slug or another field keeps the recorded one.
- Text made from an English text that has changed since is saved and marked stale.
- A save of the English copy marks and unmarks the translations by the same comparison, so taking an English change back clears the mark. Their text and state stay.
- Approving a translation can name the English text the approver saw, which is then recorded; without it the mark stays.

**Descriptions are sanitised** on every save and import (`sanitise.ts`). The sanitiser writes a new document from the input.

- Only `p`, `h2` to `h4`, `ul`, `ol`, `li`, `blockquote`, `pre`, `hr`, `br`, `strong`, `em`, `code`, `sup`, `sub`, `del`, `a` (with `href`), `table`, `thead`, `tbody`, `tr`, `th`, `td` (with `colspan` and `rowspan` of 1 to 100) and `img` (with `src`, `alt`, `width`, `height`) come out.
- `b` becomes `strong`, `i` becomes `em`, `h1` becomes `h2`, `h5` and `h6` become `h4`. A table caption becomes a paragraph before the table, a figure caption a paragraph.
- Links may be https, http, mailto, tel or a path on the shop; pictures https or a path on the shop. A link to a place on the same page (`#...`) is lost and its text stays; an http picture is lost.
- Scripts, styles, frames, videos and drawings go with their content; any other tag goes and its text stays.
- A shortcode is recognised by its name: those WordPress and WooCommerce register, `gswpts_table` (kept), and any further names the caller gives, exactly as written (`[Video]` is not `[video]`). Brackets in two different blocks or across an empty line are not a pair, and their text stays. The tags of a known one that is not kept are removed and the enclosed text stays; a link or picture whose address holds one is refused. All other square brackets stay as written, so printer configuration such as `[stepper_z]` is untouched. `findShortcodes` lists the removed names and, separately, unknown brackets that look like a shortcode.

**Publishing** freezes what is approved into the next publication, which is never changed afterwards. It needs an approved English copy; another language is taken only when approved, and otherwise keeps what the previous publication held. Publishing with nothing changed writes nothing. It is refused while WooCommerce masters every group. A publication names the product's pictures and then its downloads in their order, each with its id, the storage key, type, width and height of its file. It also names the brand, the categories and the primary one, the tags and the attributes (by id, a list value by its id; a text attribute carries its text per language, a number, a yes or no and a linked product their value). It also holds the alt text of each picture and the title of each download, per language, as they were at that moment, so a page needs no row of the media store and deleting a picture changes nothing that is published: a later change of a text, of the pictures or of their order shows only after publishing again. The names of brands, categories, tags and attribute values are not frozen; they are read as they are. A change to any of these alone makes a new publication. **One address, one product:** publishing is refused (`address_taken`, naming the other product) where the newest publication of another product holds the slug in that language, and (`invalid`) where a copy still has a temporary `moving-` slug of an earlier import. The refusal says whether the holder is shown and, where not, why: **a product that is withdrawn or archived keeps its address** (a return must never find it taken) until a person gives it another slug and publishes it, or gives the waiting product another slug.

**Several products at once** are published in one transaction, all of them or none; a refusal names the product it is about. **Two published products that exchanged their slugs** have to be published that way: one after the other, each finds its new address still held by the other's publication. Each address is judged against the publications outside the set and against what the others in the set are about to hold. An `address_taken` refusal also carries, as data, the holder's id, SKU, the slug, the language, whether it is shown and why not. (The import makes first publications only and one at a time.)

**May it be shown?** `isShownToPublic` (`copy/publish.ts`) is the one answer for a page that shows a product: it has a publication, the shop has not stopped showing it (`products.shop_hidden_since`, set by the import below), no person has hidden it (`products.hidden_by_person_at`, with who), and it is not archived; and the same of its parent. A publication alone, or an approved copy, does not prove it. The two hiding marks are independent: the import never sets or clears a person's, and a person's action never clears the shop's. The reasons have codes: `never_published`, `archived`, `parent_not_shown`, `hidden_by_person`, `withdrawn_by_shop`. No public page reads it yet.

**The share picture** (`seo.shareImageMediaId`) is a picture of the same product; any other id is refused with `invalid`.

## The product editor (server side)

Code: `lib/domain/product-master/editor.ts`, actions in `app/actions/product-master.ts`. **No screen calls them yet**, so a person cannot use any of this now. Every action needs `inventory.edit` and answers `not_found` while the switch is off.

While WooCommerce masters every group, which is the case today: no text can be changed and nothing can be published (`not_master`). Hiding a product from the webshop, approving or sending to review a copy that exists, and giving a copy back to the import do not depend on a group of fields and would work.

| Action | What it does |
|---|---|
| `getProductEditor` | The four copies (none is created), their versions and states, where a locked one's text comes from (typed here, edited in the shop, origin unknown; an approval does not change it), for an outdated translation which English texts changed since (where that was recorded), temporary slugs, the fields that are read only and their groups, the publication and what differs from what would be published now (also a published language whose copy is no longer approved), why the product is not shown, the discontinued rule, and the pictures and downloads |
| `saveProductCopy`, `submitCopyForReview`, `approveCopy` | As under Working copy above. Approving a translation names the English text the approver saw and is refused (`conflict`) where it has changed since |
| `unlockProductCopyForImport` | Gives a copy back to the import: from the next run on it has the shop's text and follows the shop's status. Only while WooCommerce masters the text of that language |
| `publishProductAction` | Publishes one product or a set of at most 50 |
| `takeLanguageOffPublication` | Takes German, French or Spanish off the published page: the copy becomes a draft and the product is published without it, with whatever else is approved and waiting. Refused for English (hide the product instead), while WooCommerce masters every group, and wherever publishing would be refused; then nothing changes |
| `setProductHidden` | Hides the product from the webshop, or takes that off |
| `setDiscontinuedRule` | The rule and the successor; needs `content` mastered by the IMS. `redirect` needs a successor, and two products cannot redirect to each other |
| `deleteProductMedia` | Removes a picture or download; needs `media` mastered by the IMS. Refused while a copy or the newest publication uses it as share picture, naming the languages. The files stay, and a publication that names the picture still shows it |
| `setMediaTexts` | The alt text of a picture or the title of a download, by language: English belongs to `media`, the others to `translations`; an empty text removes one. Names the version of the pictures that was read, as a new order does (`conflict` where it has changed) |

Saves, approvals, publications and the other changes are written to the activity log with versions and field names, never product text. Where the IMS masters `content` and not `seo`, the English address and search fields are read only, and an English copy that does not exist yet cannot be started.

**Checks before approval** (`seo/checks.ts`) find nothing yet; a finding that blocks will refuse the approval.

**Preview.** `GET /api/preview/product/[id]?locale=de` shows the working copy of one language as a plain page of its own, for staff with `inventory.edit`, while the switch is on. It runs no script, is not indexed and can be framed by the IMS only. It loads pictures from the IMS, the public media address and the shop only, and its links go nowhere.

## Brands, tags, categories and attributes

Code: `lib/domain/product-master/taxonomy/`, actions in `app/actions/product-taxonomy.ts`. Every action needs `inventory.edit` and answers `not_found` while the switch is off. Refusals carry a code: those of the working copy, and `name_taken`, `in_use`, `variation_guard`, `ims_master` (the import only) and `busy`. `busy` means: repeat it (a deadlock, a serialisation failure, a lock not to be had, a row changed or a product moved in the meantime). `conflict` means: a person must look (a term of the shop linked to another row, an incomplete list of terms).

- **Brands** (`brands`; a product has at most one, `products.brandId`) and **tags** (`product_tags`, `product_tag_links`): one English name each, unique without regard to case and accents, and per language a slug, a description and search fields. A slug is unique per language within its kind.
- **Categories.** The tree stays `ProductCategory`. `product_category_links` holds the categories a product is shown in, and `product_category_copies` each category's webshop name, slug, description and search fields per language, edited on the category screen. `products.categoryId` stays the reporting category and is the primary one of the links.
- **The primary stays among the links.** When the product form, the product CSV import, Edit by CSV, the WooCommerce import, the deletion of a category or the primary category backfill script moves the primary of a product that has links, the link of the old primary goes and the new one is added; other links stay. Clearing the category is refused by the product form and Edit by CSV while the product is in other categories. The WooCommerce import and a script that find no category leave the category and the links of a product with any link as they are; the import comes to that only when the shop product has categories and the mirror knows none of them (one created within the five minutes the mirror is cached, say), and a shop product without categories changes nothing. Only the deletion of a category moves the primary to the next link left, in the order of the category ids. A product without links is untouched by all of this.
- **Deleting a category** removes its webshop texts in every language, and runs one at a time, after or before any save that assigns the category or one below it. A writer that was waiting for such a deletion and names the deleted category is refused saying so (the product form at the category field, the CSV import and Edit by CSV for that row alone).
- **Attributes** have a type: `list` (values, with a colour swatch where the attribute asks for one; only a list is used for variations), `text` (one line of at most 2,000 characters per language, in at least one language, not necessarily English; a language without one is absent from the publication), `number` (the unit belongs to the attribute), `yes_no` or `product` (a link to another product; deleting that product removes the assignment). The code, the type and the use for variations cannot change once a product uses the attribute, nor the code of a value in use.
- **Setting a product's attributes** changes only the attributes named: what is given replaces what the attribute held, an entry with nothing empties it, and an attribute that is not named stays.
- **Variation guard**, for an attribute used for variations: a variant cannot empty it and takes only a value its parent has; a parent keeps every value one of its variants carries.
- **Order.** A publication lists attributes by attribute position, then id, so moving an attribute gives each product holding it a new version at its next publication.
- **`updatedAt`.** Brand, tags, category links and attributes do not move `products.updatedAt`; a change of the primary category does.
- **Delete.** A brand, tag, attribute or value in use is not deleted; the refusal names the number of products.
- **Who may write.** What a product holds, and everything English, is in the `taxonomy` group; names and descriptions in the other languages are in `translations`. While WooCommerce masters the group, saves are refused with `not_master`. The import has its own way in (below).
- **The import's way in** (`lib/domain/product-master/import/taxonomy.ts`). Brands, tags, attributes, values, category texts and what a product holds are written through the same setters as a person's saves, with the same validation, locks and guards, through a second door that no screen or action can ask for. It is not refused with `not_master` while WooCommerce masters a group. What the IMS masters is not written: every entry names it in `kept`, and a brand, tag, attribute, value or category that exists is answered with its id and linked even when nothing of it is written. `ims_master` refuses only a row that would have to be created, and a change to what a product holds. An attribute that exists keeps its unit, whether it is filterable and its kind of swatch; a value keeps a colour the import does not give; languages and search fields the import does not give stay. An import that finds no link takes the row with the same name (brand, tag) or code (attribute, value); an attribute or value whose English label differs, apart from letter case and surrounding space, is refused with `name_taken` and keeps its label. An attribute or value a product names in its own words (it has no term of the shop) creates a row that is missing and changes none that is there, no label in any language, colour, type or position; `kept` names where it differs. The code of an imported attribute or value is made from its English label by one rule (`codeOf`), the same for the old variant options, never from the shop's slug; a linked row keeps its code. What the IMS keeps is taken out before `in_use` and `name_taken` are decided. The import finding no category changes nothing: the product's category and category links stay, and `kept` names them where there were any. A save that changes nothing writes nothing.
- **Switching a group to `ims`** is done only while no import runs: a map that was never stored has no row that a save could hold against the switch.
- **Who entered a row is not recorded.** What a person enters is protected by group alone: while the IMS masters a group the import does not write it. A group that goes back from `ims` to `woo` loses that protection. It is made safe outside the setters, and none of this is built yet: whatever writes `product_master_groups` records that a group was once `ims`, and the import overwrites existing rows of such a group only after an explicit confirmation (`--confirm-overwrite`), its plan listing those rows and the differences. The writer of `product_master_groups` also has to allow for a map that was never stored: a save in flight holds the stored row against a change, and there is no row to hold before the first one. A primary category set by hand while WooCommerce masters `taxonomy` is replaced by the shop's, as the WooCommerce import does today; the plan of the import lists those products.
- **Term links** (`shopping_term_links`): which WooCommerce term is which brand, tag, category, attribute or value, one link per connector, kind and term id, with the term's language; several terms (one per language) name one row. An attribute is linked by its taxonomy name (`pa_...`); an attribute a product names in its own words has no term and no link. A term that is linked does not move to another row (`conflict`), so a term renamed in the shop is still found. Deleting a brand, tag, category, attribute or value, a value with its attribute included, deletes its links (database triggers). Links of terms the shop no longer has are removed by `removeLinksOfGoneTerms`, only against the complete list of terms and only for brands, tags, categories and values; no program calls it yet.
- **Old variant options.** `attributesFromOptions` (`import/options.ts`) reads a variable product's `product_options` and its variants' names into list attributes used for variations. A variant whose name is not exactly one combination, in whatever order of the options it is read, gets no values (those with several readings are listed with them), neither do variants whose names read as the same combination (they are listed), and options that cannot have one code each are refused. A `+` that a code would lose is written `plus` (`PLA+` is `pla-plus`). It writes nothing.
- **Not built.** Picture logos and picture swatches cannot be uploaded (the media store holds product pictures only), so a picture swatch shows as missing. Tags have no screen; it comes with the product editor screens. The earlier product options stay as they are; the import reads them into attributes and leaves them in place.

## The import from WooCommerce

`npm run product-master:import` copies the products of the connected shop, with their translations, into the IMS. It only reads the shop (helper plugin 1.8.1 or later, see [WooCommerce](woocommerce.md#product-master-reads-plugin-181-for-the-product-import)). Code: `lib/domain/product-master/import/`, `scripts/import-product-master.ts`.

```bash
npm run product-master:import -- [--plan] [--report <file>]
npm run product-master:import -- --apply [--limit <n>] [--product <sku> ...] [--confirm-overwrite <group> ...] [--confirm-withdrawals <n>] [--report <file>]
```

- **Without `--apply` nothing is written to the database.** The screen shows counts and the first five lines of each list; `--report` writes every line to a JSON file readable only by its owner. The folder is tried before anything is done, with a new file of its own name (a report that cannot be written refuses the run), the report is written as `--apply` goes, and written also when the run is stopped (`endedEarly`). Each time it is written beside (`<file>.writing`) and renamed over it, so the file there is always a whole report. No address in a list carries its query or fragment.
- **It is refused** while `product_editor_enabled` is off, in maintenance mode, and while another run is going. The media store (`PRODUCT_MEDIA_STORAGE_DIR`) has to be set before pictures can be applied.
- **The shop is read whole first**, every product, variation and term, also with `--limit` and `--product`. A read that times out, breaks off, or is answered 429 or 5xx is made again, three times in all. The plan is **incomplete**, and `--apply` writes nothing, when a page or a product cannot be read, a translation group is refused, the shop lists a product and then says it has none, it lists no product at all, or fewer entries arrive than it counts. A product that stays unreadable holds up the whole import until it is put right in the shop.
- **What is decided over the whole shop.** Whether an attribute of a product's own is a list or a text, whether it is used for variations, and its translations are decided over every product the shop has in English, matched in the IMS or not. Only what a matched product holds is written.
- **Order.** Categories, brands, tags, attributes and values, then one product after another, a parent before its variants. A fault in one of them ends that one only. Texts are sanitised as on every save; a video, frame, `[video]` or `[embed]` becomes a paragraph holding its address when that is https and the shop's own, YouTube or Vimeo, and is left out otherwise. `--limit` takes the first products by SKU, the same ones each time; with `--limit` or `--product` the categories, brands, tags and attributes are still written in full.
- **What is written.** Products are matched by SKU; none is created. Each language gets a copy: `imported` in English, `machine` for a translation that still is the machine's, else `person` and locked against machine drafts; it goes on following the shop (the plan counts the ones locked only because the shop cannot say where they come from; that mark goes once the shop can say). The import does not replace a copy whose text a person typed in the IMS. A translation of an older English text, or one the shop can say nothing about, is marked outdated. A GTIN is stored only where the product has no barcode. A product hidden in the shop is not listed in the webshop; "catalogue only" and "search only" stay visible.
- **Approved or draft.** A copy is approved only for a language that is public in the shop: status `publish` with no password, for the product, its translation and, of a variant, the parent. Anything else (draft, private, pending, password, any other status) is saved as a draft, and so are the translations where the English text is not taken. A copy nobody in the IMS has touched follows the shop from one run to the next; **a state a person has set stays**.
- **First publication.** Made only for a product that is public in the shop and not archived in the IMS (the variant and its parent), with an approved English copy, and complete: nothing of it was left out by the plan, and no step of it or of its parent failed, was busy or was refused. It is also held back where a copy that a person has typed in the IMS has another text than the shop, and where an approved copy is in a language the shop no longer shows the product in (set to draft or deleted there, or a variation's own text removed or made the same as its parent's): publishing takes every approved copy. The languages are judged again in the transaction that writes the publication. Otherwise it is listed under `notPublished`, and a later run that completes it makes the publication. A picture that is too large, of a type that is not taken, or gone from the shop (404 or 410) does not hold it back. Every other picture that is not there does, until a later run has it: a host that is not named, no file in the shop, a redirect that is refused, a file that cannot be read, an answer that is no picture (such as a maintenance page). Nor is it made at an address that another product's publication holds: it is then listed under `addressTaken` with the holder and why the holder is not shown, and the run ends with exit code 6. A variant with no text of its own gets none. It is made only where the shop masters content, search fields, translations, pictures and taxonomy, which is judged again, with the archived state, in the transaction that writes it. Later changes are not published by the import.
- **Pictures** are fetched once and shared by the languages, **only from the shop's own host** (with and without `www.`) and the hosts named in the setting `product_import_picture_hosts` (empty unless set: `npm run settings:set -- --key product_import_picture_hosts --value <host,host> ...`), also after a redirect. An address that gives nothing is tried once in a run. Two addresses with the same bytes are one picture, and the other addresses are remembered (the newest 10). An entry of the setting that is no host name is left out and named.
- **Withdrawn from the shop.** While WooCommerce masters `content`, a product the shop does not show (draft, private, pending, password, any other status, or its parent so) is marked with the time since when (`products.shop_hidden_since`), also where a person approved or locked its copy and also when other steps of it fail; the mark goes when the shop shows it again. **The English product decides**, for all languages; a public variation under a parent that is not public is marked like the parent. A product with a copy or a publication that a complete list of the shop lacks is marked too (not on a run with `--limit` or `--product`, which marks only what it imports); one that cannot be read is not touched, because nothing is applied then. A product whose SKU the shop no longer has, while the shop product it is linked to (by the shop's id, `products.externalProductId`) is still there, is listed under `skuChanged` and judged like any other by the English post of that shop product's translation group (the plan counts the links that point at a translation; a post with no English source is judged itself, and the line says so): not public there, or under a parent that is not public, it is withdrawn as well (and counts for the brake below); public, a mark it had is taken off, unless another IMS product has the new SKU, which the line then names and nothing is changed. A run with `--limit` or `--product` changes no mark of such a product, and its line says so. A marked product that this run cannot match with one product of the shop keeps the mark and is listed under `stillMarked`. The publication stays as it is. While the IMS masters `content`, the mark is neither set nor taken off. Published products are listed under `withdrawn`, ones never published under `neverPublic`, and the mark taken off under `returned`; these three need nobody and leave the exit code 0.
- **A brake on many withdrawals.** Where a run would newly take more than 10 products AND more than 5 percent of those shown now out of the webshop, the plan says so at the top, and `--apply` writes nothing unless `--confirm-withdrawals <n>` names exactly that number. A variant counts where it or its parent is newly marked. More often than a decision this is a fault of the shop or of its plugin: look at the lists first. **It counts one run**, so a run in parts (`--product`, or a growing `--limit`) can take more than that out without a number. **It stops the whole run**, not only the withdrawals: texts, pictures and products shown again wait too, and the exit code is 3.
- **Old variant options** are read only for variable products that the shop's complete list really lacks, variants included.
- **Slugs** are judged as they are after the run, so two products can exchange them in one run. **The slugs of one product move in all languages or in none, each with its text**, and products that exchange them move together: one transaction. Where one of those copies was typed in the IMS, or its new slug is taken, or the move fails, none of them is written and the case is listed; the English text then stays too, and its translations with it. A language whose slug the IMS masters keeps it and holds nothing back. A copy a person has typed in the IMS with another slug than the shop's therefore keeps the product's other slugs where they are, with their texts and those of the products it exchanges slugs with, until the two agree. The plan lists this under `heldByLock`: the copy that is the cause, its slug and the shop's, and what waits for it; the run ends with exit code 6, and none of these products gets a first publication (`notPublished`). A lock taken while the run goes on is listed under `keptByPerson` and counts for exit code 6 as well. A published product stays published as it is: the import does not publish again, so a publication that is not what the shop has (another address, or a language the shop no longer shows) or not what would be published now (texts, pictures and downloads, brand, categories, tags, attributes, visibility or the discontinued rule) is listed under `publishedBehind` (no exit code of its own) until it is published again. A copy with the shop's own slug holds nothing. **What a person can do:** in WooCommerce, give that language the slug the IMS copy has; the next run then writes what waited (the edited copy keeps its own text). Where products exchange slugs, the other product holds that slug in the shop, so set all of them back together. Where the edited copy has a temporary `moving-` slug (listed under `temporarySlugs` too), do not put that into the shop: follow the advice for `temporarySlugs`. Giving the IMS copy the shop's slug instead is not possible yet where the IMS masters `content` only, because the slug belongs to `seo`, which WooCommerce still masters: it comes with the product screen. With `--limit` or `--product` only what the run imports moves, and the plan of such a run names the holder. A copy an earlier version of the import left under `moving-<id>` is listed under `temporarySlugs`.
- **Where the IMS is the master, nothing is written and nothing is created**: no copy of a language whose text it masters, no category, brand, tag, attribute, picture or barcode. A new copy takes no search fields while the IMS masters `seo` (it takes the slug, which a copy cannot be without). What is left out is listed under `keptByIms`. A group it mastered before is written only when named with `--confirm-overwrite <group>`; without that the run is refused before anything is written.
- **A second run** with nothing changed writes nothing. A stopped run is started again.
- **Not followed:** a picture removed or reordered in the shop, a new file behind an unchanged picture address, a value or a text of its own that a variant no longer has. These stay and are listed under `keptNotInShop` (a new file behind the same address cannot be seen). A category renamed in the shop keeps the IMS category it is linked to, and is listed; where the WooCommerce product sync has since filed a product under the category at the shop's new name, the import leaves that as the primary category.

Exit codes: 0 done (with `--plan`: the plan is whole); 3 refused or wrong usage, also `--apply` on an incomplete read or without the number the brake asks for; 4 something was busy, run again; 5 something failed, the run was stopped, or the plan of `--plan` is incomplete; 6 done, but something was left out that stays out until a person puts it right (the entries of `refused`, `notInIms`, `nameTaken`, `sameCode`, `noCode`, `equalLabels`, `attributeSameLabel`, `attributesRefused`, `ambiguousNames`, `repeatedValues`, `noValues`, `notAssigned`, `notImported`, `slugTaken`, `invalidText`, `gtinRefused`, `picturesWithoutFile`, `pictureHosts`, `temporarySlugs`, `stillMarked`, `skuChanged`, `heldByLock`, the orphans, and `skipped` and `addressTaken` of the run). With more than one: 5, then 4, then 6. What is kept (by the IMS or a person) leaves 0.

### The lists of the plan

Whoever starts the import reads them before `--apply`. "Shop" means the fix is made in WooCommerce and the plan is run again.

| List | What it means | What to do |
|---|---|---|
| orphans | A translation group without an English product, with a SKU the IMS does not have, or whose copies have different SKUs | Shop (or add the product to the IMS) |
| missing languages | Products without a German, French or Spanish copy | Translate in the shop, or accept |
| `refused` | A record of the shop could not be read and is left out | Shop; developer where the text names a field |
| `notInIms` | A SKU the IMS cannot match, or matches differently (variant under another parent, two products with one SKU) | Put the SKU right on one side |
| `nameTaken` | A shop term whose name or code belongs to another one | Rename or merge in the shop |
| `sameCode`, `noCode`, `equalLabels`, `attributeSameLabel` | Attribute or value labels that cannot be told apart, or give no code | Rename in the shop. Two attributes with one English label are never joined |
| `attributesRefused`, `ambiguousNames`, `repeatedValues`, `noValues`, `notAssigned` | Variants or products that get no values, or not all of what they hold. A variant with only some of its values, or the same values as another, gets none | Put the options or variant names right; assign by hand where the IMS is the master |
| `storedDiffers`, `ownTranslationsDiffer` | A stored attribute, or a translation, differs between sources | Check; the most frequent translation is taken |
| `translationsNotPaired` | A translated value of a product's own attribute that cannot be matched to an English one (the attribute by its key, a value by the variations or by being written the same), or an attribute the translation has no partner for | Shop, or translate in the IMS later |
| `notImported`, `slugTwoLanguages`, `variationsWithoutLanguage` | Terms or variations the shop holds incompletely | Shop |
| `noindex`, `visibility`, `unpublishedInShop` | Pages hidden from search engines, catalogue-only or search-only products, products, variants and languages that are not public (by status) or archived | Check that this is meant |
| `gtinRefused`, `gtinDifferent` | A GTIN that is wrong or taken, or differs from the stored barcode | Check the product itself |
| `swatches`, `severalBrands` | What is taken only in part | Nothing, unless the choice is wrong |
| `shortcodesRemoved`, `shortcodesUnknown`, `textLost`, `videos`, `videosLeftOut` | What happens to the text of a description | Read; edit the text in the shop where it matters |
| `slugChanged`, `slugTaken`, `invalidText` | Addresses written differently, or a copy that cannot be saved | Shop |
| `picturesWithoutFile`, `picturesOnlyInCopy` | Pictures that are not imported | Upload in the shop |
| `pictureHosts` | Pictures at another host than the shop's and the named ones, by host | Name the host in `product_import_picture_hosts` if it is meant, else put the picture into the shop |
| `keptNotInShop` | What the IMS holds and the shop no longer has, or another order of its pictures | Remove or reorder by hand if it should follow |
| `withdrawn`, `neverPublic`, `returned` | Published products the shop stopped showing, products marked that were never published, and products shown again | Check that this is meant |
| `stillMarked` | A product marked as not shown that the run cannot match with one product of the shop (two with its SKU, say): the mark stays | Put the SKU right in the shop |
| `skuChanged` | The shop's SKU of a product differs from the IMS one (the linked shop product is still there): nothing of it is updated; it is withdrawn where the English post of that shop product is not public, and shown again where it is | Put the SKU right on one side |
| `heldByLock` | A copy a person typed in the IMS has another slug than the shop: neither it nor what has to move with it is written | Give that language in the shop the slug of the IMS copy; in an exchange all of them together; for a `moving-` slug see `temporarySlugs` |
| `publishedBehind` | A publication is not what the shop has or what would be published now; the import does not publish again (it does not change the exit code) | Nothing can be done in the IMS yet: publishing again, and taking a language off (`takeLanguageOffPublication`), need the product editor's screen and a group of fields mastered by the IMS |
| `temporarySlugs` | A copy under a temporary `moving-` slug | Give it its own slug |
| `translationStateUnknown`, `staleTranslations` | Translations locked against machine drafts or outdated | Re-translate, or approve later in the IMS |
| `categoryRenamed`, `primaryChanges` | The category tree or a primary category differs | Check before applying |
| `imsDifferences` | Everything the import would change in a group the IMS masters or mastered before, also what it would add or empty | Decide before `--confirm-overwrite` |

### The lists of a run

| List | What it means |
|---|---|
| `failed` | Not imported; put it right and run again (exit code 5) |
| `busy` | Something else was writing, or the database ended the save; run again (exit code 4) |
| `addressTaken` | No first publication: another product's publication has the address; the line says whether that one is shown, and why not (exit code 6) |
| `notPublished` | No first publication yet, with what holds it back |
| `skipped` | A picture that running again does not get (exit code 6); `notPublished` says whether it holds a publication back |
| `keptByIms` | The IMS is the master. Not a failure |
| `ownDiffers` | A product's own attribute differs from the stored one, which stays. Shown on every run |
| `keptByPerson` | A person has typed that copy in the IMS, or set its state. Not a failure |
| `keptCategories` | The shop gives no category, so the stored ones stay |

## Pictures and downloads

Code: `lib/domain/product-master/media/`. Table: `product_media`, one row per file. A picture or download belongs to one product.

**Two settings of the installation**, both environment variables. `PRODUCT_MEDIA_STORAGE_DIR` is an absolute folder that exists and that IMS can write; without it nothing is stored (`not_configured`), and there is no default. `PRODUCT_MEDIA_PUBLIC_BASE_URL` is the address under which that folder is served to the public. IMS only writes the folder: it uploads nowhere and does not serve the public copy. Without the public address `publicMediaUrl` throws `ProductMediaNotConfigured` (code `public_address_not_set`).

**What is accepted.** The type is decided from the bytes, never from the file name or the declared type.

- Pictures: PNG, JPEG, WebP, AVIF, GIF, at most 20 MB, 50 million pixels (all frames of an animation counted) and 16383 pixels on a side. **An AVIF may hold 16 million pixels at most** (for example 4000 x 4000), because it is always encoded anew; a larger one is refused (`too_large`), and the same picture saved as JPEG, PNG or WebP is taken up to the general limit. SVG is refused.
- Downloads: PDF and ZIP (which includes the office formats), at most 50 MB.
- Where a file scanner is configured (`FILE_SCAN_MODE`), a file it does not pass is refused (`scan_failed`).
- The same bytes for the same product are stored once; a repeat answers with the same id. A caller knows a picture by that `mediaId`: two pictures of the shop with the same bytes are one row here, which keeps the first shop id and remembers the other addresses (`source_aliases`).
- A repeat looks at the row's files: the original at its recorded size, every smaller copy there and not empty. What is gone or short is made again from the uploaded bytes and put back under the same key, and the answer says `restored: true`. A sound file is never written again.
- One picture is prepared at a time in each process. An upload that waits more than 60 seconds is refused (`busy`).
- Each step of decoding or encoding a picture may run 5 minutes; a picture that takes longer is refused (`too_slow`). The limit is noticed only while the library reports progress: reading a header and encoding an AVIF are not ended by it.
- A repeat that cannot put every file back is refused (`storage_failed`) and the reason logged.
- A folder or disk that cannot be written is refused with `storage_failed`, and the reason is logged.

**What is stored.** A picture loses its location, camera data, comments and other metadata, and anything after the end of the picture.

- JPEG, PNG, WebP and GIF keep their compressed pixels unchanged. Of the rest of the file only the parts needed to show the picture are kept, small fields at their proper length or written from their known values.
- The compressed picture data is never cut or changed. Bytes inside it, or in a JPEG directly after it and before the end marker, are not examined, and neither is the inside of a decoding table.
- The colour profile stays where it is a well formed ICC profile, and its own content is kept as it is. A PNG's profile name is replaced.
- The animation of a GIF or WebP stays. An animated PNG is stored as its still picture.
- A picture with a rotation note is turned and encoded anew, and an AVIF is always encoded anew. A 16-bit PNG and a 10 or 12-bit AVIF keep their depth. The smaller copies are always 8-bit.

A download is stored as it was uploaded, with whatever its own format says about it.

**Files.** `p/<productId>/<folder>/<slug>_NN.<ext>`: the slug of the English copy (else made from the product name), a number counted per product, one folder per file. Beside a picture lie copies at 160, 320, 640, 960 and 1600 pixels wide, in webp and jpeg, only for widths not larger than the picture. There are no AVIF copies.

**Order.** `position` counts pictures and downloads each from 1. `reorderMedia` names every file of the product and the version it saw (`products.media_version`), which each added file and each new order raises (without moving the product's `updatedAt`). A new order is recorded in the activity log. It is refused with `not_master` while WooCommerce masters `media`. `missingAlt` lists the pictures without alt text in a language.

**Ways in.**

- `POST /api/product-media` (multipart: `productId`, `kind` = `image` or `download`, one `file`): needs `inventory.edit`, and `media` mastered by the IMS. The body is limited to 10 MB, the most the web layer passes on to a route; a larger body is refused with `too_large`.
- `GET /api/product-media/[id]` (`?width=640&format=jpeg`): the staff preview, for a signed-in user with `inventory`.
- `ingestMediaFromUrl` is the import's way, refused with `not_master` once the IMS masters `media`. It asks https on port 443 only, public addresses only (checked in the request's own DNS lookup and on every redirect), follows redirects to the same host only (for the import: to the hosts it may fetch from), reads at most 20 MB in at most 30 seconds, and judges the answer by its bytes. Its codes: `bad_url`, `blocked_address`, `redirect_refused`, `fetch_failed`, `gone` (404 or 410), `timeout`, `too_large`, `bad_type`, `scan_failed`, `unreadable`, `too_slow`, `not_found`, `not_configured`, `not_master`, `busy`, `storage_failed`.

Both routes answer 404 while `product_editor_enabled` is off.

Deleting a product deletes its rows; the files stay in the folder. Nothing yet compares the folder with the rows: files of deleted products, and folders left by a process that was stopped mid-upload, stay until such a sweep exists.

Approving a copy and publishing are refused (`invalid`, naming `seo.shareImageMediaId`) while the share picture it names is no longer a picture of the product.

**Catalogue visibility and discontinued products.** `catalogueVisible` (on by default) false means the product is in no listing, search or sitemap while its page still answers. `discontinuedRule` is `keep`, `redirect` or `gone`, with an optional successor, never the product itself; `redirect` needs one, and deleting the successor clears the link and leaves the rule.

**Deleting a product** (possible only for a product with no history that the shop does not know) deletes its copies and publications with it.
