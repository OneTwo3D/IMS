# Product master (built, switched off)

The IMS is being made the place where product data is edited. It takes over from WooCommerce one group of fields at a time. What exists so far is the switch, the map of fields to groups, the working copy and publication of a product's text, and the store for its pictures and downloads: no screen, job or push uses them yet, and every group is mastered by WooCommerce.

## The switch

`product_editor_enabled`, off by default, on only for the exact value `true`. An administrator sets it on the server with `npm run settings:set ... --yes --confirm-admin`. The product editor's screens are to answer not found, and its jobs to do nothing, while it is off; none of them exists yet.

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

The import and the push do not yet read the map. Until the push reads it, the WooCommerce product direction setting (`wc_sync_product_direction`) alone decides what is sent to WooCommerce.

The map is stored in the setting `product_master_groups`, a JSON object of group to `woo` or `ims`. A group that is not named is `woo`. When the setting is absent or cannot be read, every group is `woo`, so nothing is pushed by mistake. No settings screen and no command writes it; the cut-over that will write it is not built yet.

`identity`, `prices` and `identifiers` cannot be mastered by the IMS while WooCommerce product sync is off (`wc_sync_product_enabled`) or its direction is from WooCommerce (`wc_sync_product_direction` is `from_wc`, unset or unreadable).

## Working copy and publication

Code: `lib/domain/product-master/copy/`. Tables: `product_copies` (one per product and language) and `product_publications`. `product_contents`, the plain-text copy kept for the warehouse, is not written by any of it.

**A copy** holds name, slug, short description, description, specifications and search fields, a state (`DRAFT`, `IN_REVIEW`, `APPROVED`), who wrote it (`person`, `machine` or `imported`) and a version. Every save and approval names the version it edited (0 for the first save, when there is no copy yet) and is refused with `conflict` when the copy has changed since. A save that writes something adds 1 to the version and puts the copy back to `DRAFT`; a change of the English copy does not change the version of the translations. Refusals carry a code: `not_found`, `conflict`, `invalid`, `slug_taken`, `not_master`.

- A slug is lower case `a-z`, `0-9` and hyphens, 1 to 200 characters, and unique within its language among the working copies.
- Names, labels, specification values and search fields are one line: line breaks become spaces, and control and text direction characters are refused. A canonical address is an https address or a path on the shop. A description with neither text nor a picture is stored as none.
- A save that changes a field whose group WooCommerce masters is refused with `not_master` and names the field.
- The import has its own way in (`saveImportedCopy`). It writes only what WooCommerce masters: of a copy that exists, a field whose group in that language the IMS masters keeps its value and is listed in the answer. A copy that does not exist yet is created whole.
- A person's save locks the copy: a machine draft and the import do not replace it.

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

**Publishing** freezes what is approved into the next publication, which is never changed afterwards. It needs an approved English copy; another language is taken only when approved, and otherwise keeps what the previous publication held. Publishing with nothing changed writes nothing. It is refused while WooCommerce masters every group. A publication names the product's pictures and then its downloads by id, in their order; brand, categories, tags and attributes are published empty until their stores exist. Alt texts and titles are not copied into the publication.

**The share picture** (`seo.shareImageMediaId`) is a picture of the same product; any other id is refused with `invalid`.

## Pictures and downloads

Code: `lib/domain/product-master/media/`. Table: `product_media`, one row per file. A picture or download belongs to one product.

**Two settings of the installation**, both environment variables. `PRODUCT_MEDIA_STORAGE_DIR` is an absolute folder that exists and that IMS can write; without it nothing is stored (`not_configured`), and there is no default. `PRODUCT_MEDIA_PUBLIC_BASE_URL` is the address under which that folder is served to the public. IMS only writes the folder: it uploads nowhere and does not serve the public copy. Without the public address `publicMediaUrl` throws `ProductMediaNotConfigured` (code `public_address_not_set`).

**What is accepted.** The type is decided from the bytes, never from the file name or the declared type.

- Pictures: PNG, JPEG, WebP, AVIF, GIF, at most 20 MB, 50 million pixels (all frames of an animation counted) and 16383 pixels on a side. **An AVIF may hold 16 million pixels at most** (for example 4000 x 4000), because it is always encoded anew; a larger one is refused (`too_large`), and the same picture saved as JPEG, PNG or WebP is taken up to the general limit. SVG is refused.
- Downloads: PDF and ZIP (which includes the office formats), at most 50 MB.
- Where a file scanner is configured (`FILE_SCAN_MODE`), a file it does not pass is refused (`scan_failed`).
- The same bytes for the same product are stored once; a repeat answers with the same id. A caller knows a picture by that `mediaId`: two pictures of the shop with the same bytes are one row here, which keeps the first shop id.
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
- `ingestMediaFromUrl` is the import's way, refused with `not_master` once the IMS masters `media`. It asks https on port 443 only, public addresses only (checked in the request's own DNS lookup and on every redirect), follows redirects to the same host only, reads at most 20 MB in at most 30 seconds, and judges the answer by its bytes. Its codes: `bad_url`, `blocked_address`, `redirect_refused`, `fetch_failed`, `timeout`, `too_large`, `bad_type`, `scan_failed`, `unreadable`, `too_slow`, `not_found`, `not_configured`, `not_master`, `busy`, `storage_failed`.

Both routes answer 404 while `product_editor_enabled` is off.

Deleting a product deletes its rows; the files stay in the folder. Nothing yet compares the folder with the rows: files of deleted products, and folders left by a process that was stopped mid-upload, stay until such a sweep exists.

Approving a copy and publishing are refused (`invalid`, naming `seo.shareImageMediaId`) while the share picture it names is no longer a picture of the product.

**Catalogue visibility and discontinued products.** `catalogueVisible` (on by default) false means the product is in no listing, search or sitemap while its page still answers. `discontinuedRule` is `keep`, `redirect` or `gone`, with an optional successor, never the product itself; deleting the successor clears the link and leaves the rule.

**Deleting a product** (possible only for a product with no history that the shop does not know) deletes its copies and publications with it.
