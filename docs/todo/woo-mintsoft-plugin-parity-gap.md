# woo-mintsoft plugin → IMS parity gap analysis

Goal: replace the legacy woo-mintsoft WordPress plugin + Python bridge with IMS-native
functionality. This maps every plugin/bridge feature to its IMS status.

Legend: ✅ done in IMS · ◐ partial · ✗ missing · ➕ IMS exceeds the plugin

## Where IMS already MEETS or EXCEEDS the plugin

| Category | Status | Notes |
|---|---|---|
| Order push (create/amend/cancel/dedup/courier-map/line-reconcile) | ✅ | `order-push.ts` + `order-push-sweep.ts`; adds refund-netting, hold/release, retry+dead-letter the plugin's Python sweep also has |
| Stock / inventory sync | ➕ | Plugin is **audit-only** (`inventory_compare.py`). IMS has live two-way sync, ALIGN_TO_WMS, discrepancy + cost-layer preservation |
| Product sync (incl. customs HS/COO/desc, barcode) | ✅ | `product-sync.ts` both directions + verify cron; plugin parity plus more. WC pa_* trade fields authoritative (overwrite-on-change, bhdm.2); sends the dedicated `customsDescription` (bhdm.1); fail-closed 2026 CN8 validation before Mintsoft push — non-declarable codes omitted + `INVALID_HS_CODE` discrepancy (bhdm.3); country-of-origin defaults to China when empty (`DEFAULT_COUNTRY_OF_ORIGIN`, bhdm.5) |
| Bundle / kit sync | ➕ | Plugin: none. IMS: full create/checksum/verify |
| Inbound ASN / booked-in | ➕ | Plugin: none. IMS: ASN create, booked-in webhook, dry-run, approval, PO reconcile |
| Returns | ➕ | Plugin: none. IMS: polling + linkage + reconcile |
| Webhooks (WC + Mintsoft) | ➕ | IMS has order/product/refund/ASN webhooks, idempotent inbox, echo-suppression |
| Scheduling / idempotency / dead-letter | ✅ | IMS crons + `WmsSyncJob` observability ≥ plugin's 120s sweep |
| Auth / security | ✅ | HMAC webhooks, encrypted creds, URL-safety, cron auth, maintenance/kill switch |

## Genuine REMAINING gaps to replace the plugin

| # | Gap | Cat | Status | Scope |
|---|---|---|---|---|
| G1 | **Split order → WC partial shipments** | 4 | ✅ DONE | Companion plugin (`onetwoinventory-helper.php`) gained a WMS-neutral `oti/v1/order/{id}/partial-shipment` route that records into `wp_partial_shipment` + sets WC status + fires wphub emails (PR #449); dispatch-sync pushes each despatched part to it via the shopping facade (PR #450, `q66in.1.5`). Deep IMS-internal line-level shipment re-modelling stays deferred (woo-level for now). |
| G2 | **Merge handling** | 5 | ✅ DONE | dispatch-sync repoints the link to the survivor and parks it `MERGED` (PR #450, `vn92.2`); the order-push sweep's `SYNCED`-only passes auto-skip `MERGED` = dual-sync prevention. Merged+split survivors reconcile atomically. (A merged **chip** in IMS is cosmetic — covered by the existing status chip.) |
| G3 | **Royal Mail Click & Drop label integration** | 12 | ✗ | Plugin's `wc_royalmail_clickdrop.py` fetches the C&D label and forwards it to Mintsoft (Pass 3). IMS has no C&D integration (only courier-service mapping). Standalone feature |
| G4 | **WMS status visible in WC admin** | 2/3 | ✅ DONE | Owner: WMS status must stay visible in the storefront. IMS's order-status sweep now pushes the live WMS status to the WC order as WMS-neutral `_oti_wms_*` meta (on change), and the companion plugin (v1.2.0) renders it: an order-edit "Warehouse (WMS)" meta box + an orders-list "Warehouse" column (legacy CPT + HPOS). Tracking is already in WC via `_wc_shipment_tracking_items`. |
| G5 | **AST Pro email trigger** | 3 | ◐ provider mapping DONE, email check open | **Provider mapping ported (o3d-zvec.1 part 2, owner decision D10)**: `lib/connectors/woocommerce/sync/ast-provider-mapping.ts` carries the plugin's `MINTSOFT_COURIER_TO_AST_PROVIDER` table verbatim (31 couriers; exact match, as the plugin has no aliases or case folding), `CLICKDROP_AST_PROVIDER` (`royal-mail`, order meta `_clickdrop_label_pushed`) and `FEDEX_AST_PROVIDER` (`fedex`, order meta `_fedex_tracking_number` / `_fedex_shipment_id`, resolved first as in the plugin). `pushImsTrackingToWc` applies it to the `_wc_shipment_tracking_items` item (`tracking_provider` = slug, empty `custom_tracking_provider` / `custom_tracking_link`, the plugin's direct-write shape), behind the Sync-page setting `wc_ast_provider_mapping_enabled` (default off: payload byte-identical to before, pinned by test). An unknown courier is written as before and counted (`wc_tracking_provider_unmapped`). The companion plugin's partial-shipment route writes the wphub tables and no AST item, so it needs no mapping. **Code read 2026-12-19 (AST Pro 5.1.0 on the live shop, read-only)**: the despatch email is NOT sent by the tracking write. See "G5 code findings" below. A meta-only write sends nothing by itself, but IMS pushes the tracking first and then sets the order `completed`, and WooCommerce's own Completed email (the shop's "Your order has been shipped" email, with AST's tracking block) is sent on that status change. IMS therefore needs no AST route. One provider fix came out of the read: `spring_global` is stored as `usps`, as AST resolved it for the old plugin. **Still open**: only a stage test order can prove the email arrives (manual check below) |
| G6 | Order-push fidelity nits | 1 | ◐ mostly DONE | **G6b customer VAT** ✅ (`SalesOrder.customerVatNumber`, extracted at WC import via `readWcCustomerVat`, sent as `VATNumber`). **G6c courier-pending** ✅ (push result `courierFallback` → warehouse comment on the WMS order). **G6a VAT penny-precision guard** ◐ advisory version landed: the pushed payload is checked against the order total with the plugin's accumulated-rounding tolerance (`lib/domain/wms/push-total-guard.ts`; see `mintsoft.md`). Still measure-first (owner decision D6): it records and shows, never blocks. It skips orders it cannot judge exactly (line-edited in IMS via `wcLineBaseline`, component check only; a `discountModel` other than LINE_ALLOCATED) so it cannot cry wolf. Payload adjusters (itemise shipping VAT, split a VAT-inclusive discount, net refunded VAT out of `TotalVat`) are NOT done. **Recipient** ✅ (the push sends the shipping address's name, company, phone and email, falling back to billing; see `lib/domain/wms/push-recipient.ts`). Store-credit-as-payment: **import and push DONE** (credit is classified from the coupon's recorded type, held in `storeCreditForeign`, kept out of `DiscountTotalExVat`; an unknown coupon type refuses the import). **Accounting half NOT done**: the sales invoice and credit note for a store-credit order are refused until the 813/816 payment posting is built. |
| G7 | Product-sync nits | 7 | ✅ already covered | **Barcode rule**: `resolveMintsoftBarcodePlan` never overwrites the WMS barcode (`conflict → omit`), backfills WMS→IMS (reverse-sync), maps to Mintsoft EAN. IMS's single-barcode/never-overwrite model is cleaner than the plugin's dual EAN/UPC cramming and surfaces a conflict rather than silently dual-populating. **Variation naming**: IMS-created (`"<parent> - <attrs>"`) and WC-synced (`"<parent> — <attrSuffix>"`) variants already include parent + attributes for picking clarity; SKU is a first-class field, so the plugin's "(SKU-Attr)" format is just a convention difference, not a functional gap. |
| G8 | Error-message PII scrubbing | 2 | ✅ DONE | `scrubWmsError` (emails/secrets via `redactActivityLogText`, plus IBAN + UK postcode, length-capped) applied to `WmsOrderPushLink.lastError` + dispatch-sync `WmsSyncLog.reason`. |

## Architecture decision (RESOLVED — option B, owner 2026-06-30)

The plugin writes WC partial shipments by inserting into the `wphub-partial-shipment`
tables from inside WordPress; IMS talks to WC over the standard REST API, which cannot.
**Resolved: extend the existing IMS companion plugin** (`onetwoinventory-helper.php`) with a
new HMAC-signed `oti/v1/order/{id}/partial-shipment` route that writes the wphub tables —
so only the **single** IMS companion plugin is needed for WooCommerce (no dependency on the
legacy woo-mintsoft plugin). The partial-shipment functionality stays at the woo level for
now (reuse wphub UI/emails); deep IMS-internal line-level shipment re-modelling is deferred.

**Cutover rule (coexistence):** while both IMS and the legacy Python bridge run, only one may
write back to WC or customers get double partial-shipment records / double emails. Deactivate
the legacy plugin/bridge when IMS owns writeback for a store. (This is why the companion
plugin uses neutral `_oti_wms_*` metas and its own lock name rather than re-coupling to the
legacy `_mintsoft_*` keys.)

## G5 code findings (read-only, AST Pro 5.1.0, 2026-12-19)

Proven by reading the code on the live host (nothing was written or sent):

- AST Pro registers REST routes `wc-ast/v3`, `wc/v1`, `wc/v2` and `wc/v3` `/orders/<id>/shipment-trackings` (plus `/providers` and a bulk route) (`ast-pro.php` rest_api_register_routes, `includes/api/class-wc-ast-pro-rest-api-controller.php`). The create route calls `insert_tracking_item_automatically()` with source `REST_API`.
- Writing `_wc_shipment_tracking_items` as plain order meta (what IMS does through `PUT /wc/v3/orders/<id>` `meta_data`) runs no AST code that sends mail or changes status. AST has no hook on that meta key. Its meta-related hooks are the carrier integrations (`added_post_meta` for GLS, DPD, The Courier Guy) and `woocommerce_after_order_object_save` for WC Shipping labels and multishipping, none of which reads `_wc_shipment_tracking_items`.
- AST's own paths (`add_tracking_item`, `insert_tracking_item_automatically`, `add_tracking_item_manually`, CSV and FTP import, the REST create route) all end by firing the action `update_order_status_after_adding_tracking` (`includes/class-ast-pro-actions.php`). Its handler (`includes/class-ast-pro-settings.php`, `update_order_status_after_adding_tracking`) acts only when the item's `status_shipped` is set: `1` moves the order to `completed` (or `shipped` when that status is enabled), or, if the order is already there, triggers the Completed (or Shipped) email directly; `2` does the same with `partial-shipped`; with `status_shipped` empty it only runs the TrackShip, PayPal and Stripe exports on a completed order.
- So the email belongs to the order STATUS change, not to the tracking. AST's `woocommerce_order_status_shipped` and `..._partial-shipped` hooks only send AST's own emails for AST's own statuses.
- Live settings (`ast_general_settings`, read with wp option get): the `shipped` status is off (`wc_ast_status_new_shipped` 0), so the customer despatch email is WooCommerce's standard Completed email, subject "Your {site_title} order #{order_number} has been shipped", enabled. AST adds the tracking block to Completed emails (`wc_ast_unclude_tracking_info.completed` 1). `partial-shipped` is on and registered.
- What the old plugin did (`wc-mintsoft-sync.php`, around lines 4693-4722): `AST_Pro_Actions::get_instance()->add_tracking_item()` with `status_shipped` 1, so AST moved the order to `completed` and WooCommerce sent the Completed email. Same email, same trigger: the status change.
- What IMS does: tracking first, then `PUT /orders/<id> {status: completed}` (`lib/connectors/woocommerce/sync/order-completion-jobs.ts`, `order-status.ts`), so the Completed email fires on WooCommerce's own transition with the tracking already stored.

Inferred, not proven (needs the stage check below): that the email then renders the tracking block and link correctly from the meta IMS wrote; and that TrackShip registers the shipment on that transition (the legacy plugin's reconcile comments say TrackShip needs tracking present at the instant of the transition, which tracking-first provides; the TrackShip re-fire sweep covers a stale read).

Known behavioural difference, accepted: tracking that arrives AFTER the order is already completed (a later tracking edit, a reconcile push) sends no email from IMS, where the old plugin's `status_shipped` 1 re-triggered the Completed email. IMS does not resend a despatch email on a tracking correction.

Decision: no switch to AST's REST route or the companion plugin. Posting to AST's route with `status_shipped` 1 would make AST complete the order itself, ahead of IMS's completion flow (which re-reads the order, fences the write and records the echo), and would send the email from a second place. Meta is kept; only the provider slug was the real gap.

Provider slugs against the live AST provider table: `royal-mail`, `parcelforce`, `evri`, `dhl-express`, `ups` and `fedex` are `ts_slug` values and resolve to themselves. `spring_global` is not a slug: AST lists it under `usps`, which is what the old plugin stored, so IMS now writes `usps` (`AST_PROVIDER_SLUG_RESOLUTION`). Re-check after an AST upgrade.

## G5 manual check: does the AST despatch email fire? (owner, stage only)

IMS writes `_wc_shipment_tracking_items` directly where the plugin called AST Pro's `add_tracking_item()`. Code cannot show whether AST Pro's email hook runs, so this is a one-off check on the STAGE store. Never run it against the live store. Owner decision D11: customer emails stay in WooCommerce, so the requirement is only that the WooCommerce despatch/completed email still arrives.

1. Confirm stage has Advanced Shipment Tracking Pro active, its customer "Shipped / Completed" email enabled, and outgoing mail going to a mailbox you can read (use a test customer address you own, not a real customer).
2. Place a TEST order on stage for a product that is NOT stocked in any Mintsoft warehouse (it shows as backorder, so Mintsoft will not dispatch it). Stage is wired to the live Mintsoft, so this is what stops a real parcel.
3. Leave `wc_ast_provider_mapping_enabled` OFF for the first run, so the result is the baseline behaviour.
4. Once the order is in IMS, record a despatch on it with a test tracking number and a courier from the table (for example Royal Mail), so IMS pushes tracking to WooCommerce and completes the order (o3d-zvec.15 path). Wait for the outbox to drain (Sync page shows no pending outbox rows for the order).
5. In WooCommerce admin on stage, open the order: confirm the tracking item is on it, the status is Completed, and the order notes show the customer email being sent (or check the mail log / test mailbox). Record: email arrived yes/no, tracking link rendered yes/no.
6. Repeat with `wc_ast_provider_mapping_enabled` ON on a second test order. Record whether the tracking link now renders as a link with the provider branding and whether the email still arrives.
7. Cancel both test orders afterwards.

Outcome:
- Email arrives: close the bead as a documentation fix (change G5 to DONE here).
- No email: the code read above says there should be one, so look first at the WooCommerce Completed email being enabled and at mail delivery. Only if the email is still missing, IMS must trigger AST through the onetwoinventory-helper companion plugin (a new signed route, like partial-shipment and trackship-refire), as a follow-up. Keep the mapping setting off until then.
- Also record, on the Spring Global test (if you can despatch one), that the tracking item reads provider `usps`.

## Sequencing / status
1. ✅ `q66in.1.5` split reconcile + G1 WC writeback (PRs #449, #450).
2. ✅ G2 merge repoint / dual-sync (PR #450).
3. ◐ G5/G4 — confirm customer despatch email actually fires + decide WC-admin visibility need.
4. ◻ G6/G7/G8 fidelity nits as needed. G3 Click & Drop is **out of scope** (owner).
