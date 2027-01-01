import { logActivityInTransaction } from '@/lib/activity-log'
import { SENSITIVE_SETTING_KEYS } from '@/lib/settings-store'
import { reservedSettingKeyRefusal } from '@/lib/domain/settings/reserved-setting-keys'
import { COUPON_DISCOUNT_ENABLED_AT_KEY, COUPON_DISCOUNT_SWITCH_KEY, COUPON_RECLASS_JOURNALS_POSTED_KEY, COUPON_DEMO_CHECKS_PASSED_KEY } from '@/lib/domain/accounting/coupon-discount-shape'
import { CART_TRANSPORT_MODES, isTransportMode, parseCountryList } from '@/lib/domain/settings/cart-setting-values'
import { IMS_CREDIT_NOTE_PDF_STARTED_AT_KEY, IMS_CREDIT_NOTE_PDF_SWITCH_KEY, IMS_INVOICE_PDF_STARTED_AT_KEY, IMS_INVOICE_PDF_SWITCH_KEY } from '@/lib/domain/invoice-documents/ims/switch'
import { WMS_MERGE_CANDIDATE_MODES, WMS_MERGE_CANDIDATE_MODE_SETTING } from '@/lib/domain/wms/merge-candidate-mode'
import { HOST_NAME } from './host-name'

/**
 * THE SYSTEM-MANAGED SWITCHES AN OPERATOR MAY SET FROM THE COMMAND LINE (`npm run settings:get` / `settings:set`).
 *
 * These keys have no settings screen (or, for two of them, a screen that does not cover the switchover use), and the switchover runbook used to
 * set them with a hand-written SQL transaction. This module is the one place that decides which keys may be set that way, which values each
 * accepts, and which switch needs another switch on first; scripts/settings-cli.ts only parses arguments and prints.
 *
 * EVERY VALUE RULE HERE IS THE ONE THE READER APPLIES. Each boolean switch reads ON only for the exact string `true` (the owning module's
 * `=== 'true'`): `TRUE`, `1`, `yes` and a typo all read OFF, so this module refuses them instead of storing a value that would silently mean off.
 * The merge-candidate mode accepts the two values its screen accepts (`off`, `flag`; case and surrounding space ignored, stored lower case), and
 * refuses the reserved `hold`, which the reader would store-and-ignore.
 *
 * JSON VALUES. Two cart-engine settings are JSON documents. This module cannot import their parsers (nothing under `lib/` outside the cart engine may
 * import it), so the command passes the key's own parser to `validateSwitchValue`; without one a JSON value is refused. What is stored is the parsed
 * value written out again, so a key given twice cannot be stored.
 *
 * AN ALLOWLIST, NOT A DENYLIST. A key that is not listed is refused, and so is every key in the encrypted-settings set (a credential), before
 * anything is read or written, with a message that never echoes a stored value.
 *
 * ADMIN SWITCHES. The three supplier switches are ADMIN-with-fresh-sign-in in the screen (the supplier mapping screen), because they
 * change what IMS sends to the LIVE warehouse. A shell has no session, so the command assumes ADMIN authority from shell access to the host and, in
 * exchange, refuses to write one without `--confirm-admin` as well as `--yes`, and records the operator (`--by`) and that assumption in the audit entry.
 *
 * THE STOREFRONT CUSTOMER E-MAIL SWITCH (`storefront_customer_email_enabled`) has two rules the screen has too. (1) Turning it ON is refused unless step W is live and
 * WooCommerce's native customer e-mails are off (lib/domain/storefront-customer-email/switch-on-interlock.ts; it reads the store, so the command runs it, not
 * this db-free module). (2) Turning it ON records the instant in `storefront_customer_email_enabled_at` in the same transaction (`stampOnKey`): every history guard
 * of the e-mails is anchored to it.
 */

/** `days` is a whole number of days from 1 to 999; its `allowed` list is empty. */
export type SwitchKind = 'boolean' | 'enum' | 'json' | 'value' | 'days'

const DAYS_VALUE = /^[1-9]\d{0,2}$/

export type SwitchDefinition = {
  readonly key: string
  readonly kind: SwitchKind
  readonly allowed: readonly string[]
  /** `json` and `value`: what a refusal says the value must be. */
  readonly valueRule?: string
  /** `value` only: the text to store, or null where the value is not usable. */
  readonly parse?: (raw: string) => string | null
  /** No settings screen holds this setting; the dry run says so. */
  readonly noScreen?: boolean
  /** What the reader assumes when no row exists. */
  readonly defaultValue: string
  /** Switches that must already be `true` / a given value before this one may be turned on. */
  readonly requires?: ReadonlyArray<{ key: string; value: string; why: string }>
  /** The screen that sets this switch needs ADMIN and a fresh sign-in; the command needs `--confirm-admin` to write it and records that it assumed ADMIN. */
  readonly adminOnly?: boolean
  /** A row stamped with the ISO instant, in the same transaction, whenever the switch changes to ON (not when it is left as it is); the row is deleted when the switch changes to OFF. */
  readonly stampOnKey?: string
  /** Turning ON is refused by this interlock (run by the command, which may read the store; the registry stays free of the database client). */
  readonly turnOnInterlock?: 'storefront-customer-email' | 'quarantine-warehouses' | 'purchase-fx-bill-writer' | 'stock-adjustment-reasons'
  /**
   * Turning ON is refused while `whenKey` is `whenValue` and any of `settings` is blank (unset or only spaces). Settings rows only, so it is checked here,
   * in the dry run and again inside the write transaction.
   */
  /** Turning ON is refused while the setting holds this value (store-credit settlement: Xero does not apply a credit note to a DRAFT invoice, so it cannot be switched on while sales invoices post as drafts). */
  readonly refusedWhileSetting?: { key: string; value: string; why: string }
  readonly requiresMappedSettings?: { /** Absent = the settings are required whatever any other setting says (store-credit settlement: it refuses to post without them, so it must not be switched on without them). */ whenKey?: string; whenValue?: string; settings: ReadonlyArray<{ key: string; label: string }>; why: string }
  /**
   * Turning ON is refused until the code the switch depends on is installed (`installed` is a constant in this file that the last step of the work flips to
   * true), however well the settings are mapped. For a switch whose later steps are not built yet, so that turning it on cannot leave the books half-way
   * through a policy (purchase FX step 3).
   */
  readonly turnOnBlockedUntil?: { installed: boolean; why: string; /** The sentence that names what flips `installed`; defaults to the purchase FX one. */ hint?: string }
}

const BOOLEAN_VALUES = ['true', 'false'] as const

const booleanSwitch = (key: string, requires?: SwitchDefinition['requires'], adminOnly?: boolean): SwitchDefinition => ({
  key, kind: 'boolean', allowed: BOOLEAN_VALUES, defaultValue: 'false', requires, adminOnly,
})

const jsonSetting = (key: string, defaultValue: string, valueRule: string): SwitchDefinition => ({
  key, kind: 'json', allowed: [], defaultValue, valueRule, adminOnly: true, noScreen: true,
})

const valueSetting = (key: string, defaultValue: string, valueRule: string, parse: (raw: string) => string | null): SwitchDefinition => ({
  key, kind: 'value', allowed: [], defaultValue, valueRule, parse, adminOnly: true, noScreen: true,
})

const hostNames = (raw: string) => {
  const hosts = raw.split(',').map((host) => host.trim().toLowerCase()).filter(Boolean)
  return hosts.every((host) => HOST_NAME.test(host)) ? hosts.join(',') : null
}
const roleSlugs = (raw: string) => {
  const roles = raw.split(',').map((role) => role.trim()).filter(Boolean)
  return roles.every((role) => /^[a-z0-9_-]{1,64}$/i.test(role)) ? roles.join(',') : null
}
const wholeBetween = (min: number, max: number) => (raw: string) => (/^\d{1,9}$/.test(raw) && Number(raw) >= min && Number(raw) <= max ? raw : null)
const dollars = (zero: boolean) => (raw: string) => (/^\d{1,6}(\.\d{1,6})?$/.test(raw) && (zero || Number(raw) > 0) || (!zero && raw === '') ? raw : null)
const callCount = (key: string, defaultValue: string) => valueSetting(key, defaultValue, 'a whole number from 0 to 999999999', wholeBetween(0, 999_999_999))
const timeLimit = (key: string, defaultValue: string, min: number, max: number) =>
  valueSetting(key, defaultValue, `a whole number of milliseconds from ${min} to ${max}`, wholeBetween(min, max))
const cartBoolean = (key: string, defaultValue: string): SwitchDefinition => ({ ...booleanSwitch(key, undefined, true), defaultValue, noScreen: true })

// Literals, not imports of the connector's constants: that module imports the database client, which this registry (and its tests) must not load.
// tests/settings-cli.test.ts holds them equal to the connector's exported constants.
const SUPPLIER_CREATE_KEY = 'mintsoft_supplier_create_enabled' // wms-connector-boundary-ok: 2026-11-19: operator switch registry names the setting key
const ASN_SEND_SUPPLIER_KEY = 'mintsoft_asn_send_supplier_enabled' // wms-connector-boundary-ok: 2026-11-19: operator switch registry names the setting key
const ASN_SUPPLIER_REQUIRED_KEY = 'mintsoft_asn_supplier_required' // wms-connector-boundary-ok: 2026-11-19: operator switch registry names the setting key

// The screen refuses "required" unless "send the supplier" is on (the field name is unverified until controlled-run step 2), so it is a prerequisite here too.
const ASN_REQUIRED_NEEDS_SEND = {
  key: ASN_SEND_SUPPLIER_KEY,
  value: 'true',
  why: 'refusing an ASN without a mapped supplier needs the supplier to be sent on the ASN as well (only after controlled-run step 2 has verified the field)',
}

const PARENT_SKU_DELETE_NEEDS_PARITY = {
  key: 'mintsoft_product_parity_enabled', // wms-connector-boundary-ok: 2026-11-19: operator switch registry names the setting key
  value: 'true',
  why: 'deleting a parent SKU does nothing unless product parity is also on',
}

// The reader is prepareSalesOrderWrite in app/actions/sales.ts (a literal there too, pinned by tests/domain/sales/sales-order-write-model.test.ts).
export const SALES_DISCOUNT_APPORTION_KEY = 'sales_order_discount_tax_apportion_enabled'

// Literals for the same reason; tests/settings-cli.test.ts holds them equal to lib/domain/storefront-customer-email/constants.ts.
export const STOREFRONT_EMAIL_SWITCH_KEY = 'storefront_customer_email_enabled'
export const STOREFRONT_EMAIL_ENABLED_AT_KEY = 'storefront_customer_email_enabled_at'
// The reader is isCustomerLanguageEnabled in lib/domain/customer-email/language-switch.ts (`=== 'true'`).
export const CUSTOMER_LANGUAGE_SWITCH_KEY = 'customer_language_enabled'

// PER-EVENT FX RATES FOR PURCHASING (o3d-hqvrp.51). The master switch, off by default; while it is off no purchase posting or valuation changes. Turning it on is
// refused while Xero sync is on and either account the variances post to is unmapped (literals, not imports of lib/connectors/xero/settings.ts: that module
// reads the store; tests/settings-cli.test.ts holds them equal to its keys).
export const PURCHASE_EVENT_FX_SWITCH_KEY = 'purchase_event_fx_rates_enabled'
/**
 * LOW-18 (step-2 review): THE INTERLOCK. Per-event FX for purchasing is built in three steps (1 the switch and accounts, 2 receipt-date valuation, 3 the
 * bill at the locked rate, the price-variance line and the FX-difference journal). Steps 1 and 2 alone value the stock at the prepayment rate while the
 * bill still goes to Xero at the PO rate, so turning the switch on before step 3 would leave a foreign purchase half-way through the policy. Turning it on
 * is refused while this is false, and the switch READS off while it is false (purchase-event-fx-settings.ts). Step 3 is installed in two parts (the bill side,
 * then supplier returns and credit notes). Both parts are installed and the interlock is RELEASED (true): the owner has ruled on bills IMS did not post
 * (`npm run purchase-fx:non-ims-bills`) and the demo-tenant probe (help-docs/xero-sync.md, 2026-12-12) passed. Releasing it does NOT turn the switch on: it
 * stays off by default until an admin turns it on with `npm run settings:set`, which still runs every other turn-on check (accounts mapped, bill writer).
 */
export const PURCHASE_EVENT_FX_STEPS_COMPLETE = true
/** Refund, credit-note, chargeback and invoice-update support for the discount-account shape: INSTALLED. The coupon-discount switch stays OFF by default and still needs `xero_coupon_reclass_journals_posted`; this constant only keeps the block's hook in place. */
export const COUPON_DISCOUNT_REFUND_SUPPORT_BUILT = true
export const PURCHASE_PRICE_VARIANCE_ACCOUNT_KEY = 'xero_purchase_price_variance_account'
export const REALISED_FX_ACCOUNT_KEY = 'xero_realised_fx_gain_loss_account'

// Store-credit settlement (see its entry below). Literals, not imports of lib/domain/accounting/store-credit-settlement.ts; tests/domain/accounting/store-credit-settlement.test.ts holds them equal to its keys.
export const STORE_CREDIT_SETTLEMENT_SWITCH_KEY = 'xero_store_credit_settlement_enabled'
export const STORE_CREDIT_ISSUED_ACCOUNT_KEY = 'xero_store_credit_issued_account'
export const STORE_CREDIT_SOLD_ACCOUNT_KEY = 'xero_store_credit_sold_account'

// The first-load archive command's write switch (scripts/first-load-<wms>-archive.ts reads it from the target with the import proof, `=== 'true'`).
// Off by default; turned on only at the owner's go for the one run at the cut-over, and back off afterwards. ADMIN: it lets a command write to the LIVE warehouse.
export const FIRST_LOAD_WMS_ARCHIVE_SWITCH_KEY = 'first_load_mintsoft_archive_enabled' // wms-connector-boundary-ok: 2026-11-21: operator switch registry names the setting key

// The unpaid-invoice revenue deferral switch (see its entry below).
export const INVOICE_BASIS_DEFERRAL_SWITCH_KEY = 'xero_defer_unpaid_invoiced_revenue_enabled'
export const INVOICE_BASIS_DEFERRAL_ENABLED_AT_KEY = 'xero_defer_unpaid_invoiced_revenue_enabled_at'
// o3d-ngmt.22 / o3d-v7fs5: deleting a refund recorded in error. The reader is refundDeleteEnabledFromSetting in lib/domain/sales/refund-delete-policy.ts (`=== 'true'`); a literal here
// for the same reason as the others, and tests/settings-cli.test.ts holds it equal to REFUND_DELETE_SETTING. ADMIN: a delete reverses stock, cost layers and journals and voids a
// credit note in the LIVE ledger. No turn-on prerequisite is encoded: a delete is refused case by case at the moment it is asked for (Xero sync off or the credit-note type off,
// a credit note the ledger will not void, books locked, stock moved), and the void needs only the baseline accounting.invoices grant, which is held on the connection, not in a settings row.
export const REFUND_DELETE_SWITCH_KEY = 'refund_delete_enabled'
// Refunds that return stock hold the units IN TRANSIT (a return expectation, COGS reversal DR Stock in Transit) until the parcel arrives, instead of restocking them at refund time. The reader is
// readReturnsInTransitEnabled in lib/domain/sales/return-expectation.ts (`=== 'true'`); a literal here for the same reason as the others (that module imports the database client), and
// tests/settings-cli.test.ts holds it equal to REFUND_RETURNS_IN_TRANSIT_SETTING. ADMIN: it changes the journals a refund posts to the LIVE ledger and where returned stock sits. Off, a refund restocks at refund time exactly as before.
// Turning it ON is refused while Xero sync is on and the Stock in Transit or Inventory account is unmapped: the refund's COGS reversal and the arrival's clearing journal post to those accounts and fail closed without them.
export const REFUND_RETURNS_IN_TRANSIT_SWITCH_KEY = 'refund_returns_in_transit_enabled'

// FRS 102 s13.4 part 2: the condition check on returns and the quarantine warehouse. The reader is readReturnConditionCheckEnabled in
// lib/domain/inventory/quarantine-warehouse.ts (`=== 'true'`); a literal here for the same reason as the others, and tests/settings-cli.test.ts holds it equal to
// RETURN_CONDITION_CHECK_SETTING_KEY. ADMIN: it changes which stock is sellable (allocation, available stock, the storefront push) on the LIVE system.
export const RETURN_CONDITION_CHECK_SWITCH_KEY = 'return_condition_check_enabled'

// FRS 102 s13.6: the part of a supplier credit the zero landed-cost floor cannot absorb is cleared from Stock in Transit to COGS. The reader is
// readLandedFloorCogsEnabled in lib/domain/purchasing/landed-floor-cogs.ts (`=== 'true'`); a literal here for the same reason as the others, and
// tests/settings-cli.test.ts holds it equal to LANDED_FLOOR_COGS_SWITCH_KEY. ADMIN: it posts journals to the LIVE ledger.
export const LANDED_FLOOR_COGS_SWITCH_KEY = 'landed_cost_floor_cogs_enabled'

// FRS 102 stock adjustments (owner-approved 2026-11-22): every adjustment needs an active reason with an account and a unit cost that is never an average. The readers are
// readStockAdjustmentReasonCostRequired (lib/domain/inventory/stock-adjustment-policy.ts, `row?.value === 'true'`) and the import / stock-count writers; a literal here for the same reason
// as the others, and tests/settings-cli.test.ts holds it equal to STOCK_ADJUSTMENT_REASON_COST_REQUIRED_KEY. ADMIN: it adds refusals to every live stock-adjustment flow. Turning it ON is
// refused while Xero sync is on and the inventory account is unmapped, and (interlock) while no active reason exists, or, with Xero sync on, none has an account.
export const STOCK_ADJUSTMENT_REASON_COST_SWITCH_KEY = 'stock_adjustment_reason_cost_required'
// A removal larger than the available stock releases the newest orders' reservations (app/actions/stock.ts reads `=== 'true'`). ADMIN: it takes stock away from open orders. No prerequisite: the
// release is decided case by case at the removal and refused when it cannot be done.
export const STOCK_ADJUSTMENT_RELEASE_RESERVED_SWITCH_KEY = 'stock_adjustment_release_reserved'
// Align-up books a rise in the warehouse stock as a receipt only against an ASN the warehouse has touched (the connector settings module, `=== 'true'`). ADMIN: it changes
// what align-up books on a LIVE warehouse. No prerequisite is encoded: the evidence is the ASN's own status or callback, which exists only once receipts have been reported, so there is nothing
// to configure first (with it on and no evidence a rise stays a discrepancy for the operator).
export const WMS_ALIGN_UP_EVIDENCE_SWITCH_KEY = 'mintsoft_align_up_requires_receipt_evidence' // wms-connector-boundary-ok: 2026-11-28: operator switch registry names the setting key

// Return cases (lib/domain/returns): one workflow for returns and refunds. A literal, not an import of lib/domain/returns/switch.ts; tests/returns/switch.test.ts holds it
// equal to RETURN_CASES_SWITCH_KEY. ADMIN: it will change how refunds are made on the LIVE system. NOT READY FOR USE: nothing opens a case yet. Off, nothing differs.
export const RETURN_CASES_SWITCH = 'return_cases_enabled'

// When a return case counts as late (lib/domain/returns/late-limits.ts; tests/returns/switch.test.ts holds the keys and defaults equal to it).
const daysSetting = (key: string, defaultValue: string): SwitchDefinition => ({ key, kind: 'days', allowed: [], defaultValue })

export const SYSTEM_SWITCHES: readonly SwitchDefinition[] = [
  daysSetting('return_case_late_unanswered_days', '3'),
  daysSetting('return_case_late_unpaid_days', '3'),
  daysSetting('return_case_late_goods_days', '30'),
  booleanSwitch(RETURN_CASES_SWITCH, undefined, true),
  // Master switch of the scanner API (/api/mobile/v1/*): off answers 404 on every route. ADMIN: it opens an authenticated surface on the public internet.
  booleanSwitch('mobile_api_enabled', undefined, true),
  // The product editor inside the IMS (lib/domain/product-master/settings.ts). ADMIN: it opens the way to the IMS being the master of product data.
  booleanSwitch('product_editor_enabled', undefined, true),
  // Machine translation of product texts (lib/domain/product-master/translate/settings.ts; literals, held equal by a test). ADMIN: it sends product text to a paid outside service.
  booleanSwitch('product_translation_enabled', [{ key: 'product_editor_enabled', value: 'true', why: 'a translation is a draft of the product editor' }], true),
  valueSetting('product_translation_model', '', 'the model identifier of the translation service (lower-case letters, digits, dots, hyphens, colons), or empty for none', (raw) => (/^[a-z0-9][a-z0-9._:-]{0,99}$/.test(raw) || raw === '' ? raw : null)),
  valueSetting('product_translation_input_usd_per_mtok', '', 'US dollars per million input tokens, above 0 with at most 6 decimals, or empty for none', dollars(false)),
  valueSetting('product_translation_output_usd_per_mtok', '', 'US dollars per million output tokens, above 0 with at most 6 decimals, or empty for none', dollars(false)),
  valueSetting('product_translation_daily_budget_usd', '3', 'US dollars a day with at most 6 decimals; 0 sends nothing', dollars(true)),
  // Hosts besides the shop's own from which the product import may fetch pictures (lib/domain/product-master/settings.ts). ADMIN: the server then downloads from them.
  valueSetting('product_import_picture_hosts', '', 'host names separated by commas, or empty for none', hostNames),
  // The cart engine and the comparison of its quotes with shop orders; the readers are in lib/domain/cart/settings.ts. ADMIN: they switch on a second way of pricing a sale.
  booleanSwitch('cart_engine_enabled', undefined, true),
  booleanSwitch('cart_comparison_enabled', [{ key: 'cart_engine_enabled', value: 'true', why: 'the comparison run prices orders with the cart engine' }], true),
  // Two values of the cart engine, ADMIN because they change what a basket costs: the surcharge on converted prices and the free shipping methods.
  // Their keys and parsers are in lib/domain/cart/; literals here, held equal by tests.
  jsonSetting('cart_currency_surcharges', '{}', 'a JSON object of currency code (three capital letters, not the base currency) to percentage written as text, from "0" to "20" with at most 2 decimals, for example {"EUR":"2"}'),
  jsonSetting('cart_free_shipping_methods', '[]', 'a JSON array of free shipping methods, each with id ("free_shipping:<number>"), labels (en, de, fr, es), courierKey (text or null), countries, requires (none, coupon, min_amount, either or both), minAmount (text, or null where no minimum is needed) and ignoreDiscounts, with no id or country in two methods (see docs/cart-engine.md)'),
  // The comparison run's cap and trade roles, and the EU customs fee settings the engine prices with. ADMIN: they change what the run does and
  // what a basket costs. Literals, held equal to the readers' keys by tests.
  valueSetting('cart_comparison_max_orders_per_run', '25', 'a whole number from 1 to 200', wholeBetween(1, 200)),
  valueSetting('cart_comparison_trade_roles', '', 'WordPress role slugs separated by commas, or empty for none', roleSlugs),
  jsonSetting('cart_eu_fee_settings', 'none: not set, and the comparison run is then refused', 'a JSON object of the EU customs fee settings: dutyPerUnit, uhfPerUnit, thresholdEur and dutyFallbackPercent as text, hsDigits as a whole number, dutyEnabled, uhfEnabled, chargeUncoded and dutyFeeLineTaxable as true or false, uhfOverThreshold as "wclc" or "dutify", uhfEffective as an ISO date; {} states that the built-in values apply (see docs/cart-engine.md)'),
  // The plain settings of the cart engine's shipping and duty providers (lib/domain/cart/, lib/connectors/calcurates/, lib/connectors/dutify/).
  // ADMIN: they change what a basket costs and what the providers bill. Literals, held equal to the readers' keys by tests.
  timeLimit('cart_shipping_timeout_ms', '10000', 1, 60_000),
  callCount('cart_shipping_daily_call_budget', '50'),
  timeLimit('cart_duty_timeout_ms', '8000', 1000, 30_000),
  callCount('cart_duty_daily_call_budget', '25'),
  callCount('cart_duty_live_alert_calls', '100'),
  valueSetting('cart_duty_ddp_countries', '', 'country codes (ISO 3166-1 alpha-2) separated by commas, or empty for none', (raw) => parseCountryList(raw)?.join(',') ?? null),
  valueSetting('cart_duty_transport_mode', 'courier', `one of: ${CART_TRANSPORT_MODES.join(', ')}`, (raw) => (isTransportMode(raw) ? raw : null)),
  cartBoolean('cart_duty_preferential_rates', 'false'),
  cartBoolean('cart_duty_include_handling', 'none: not set, and a duty fee is then refused'),
  // Who takes the money of a webshop checkout: none, or the dummy, which takes none and runs only on an instance declared as not production
  // (lib/domain/cart/providers/). ADMIN: it lets a basket become a paid order. A literal, held equal to the reader's key by a test.
  valueSetting('cart_payment_provider', '', "'dummy' (takes no money: never where the accounting sync posts to the real ledger), or empty for none", (raw) => (raw === '' || raw === 'dummy' ? raw : null)),
  booleanSwitch('trackship_refire_enabled'),
  booleanSwitch('wc_withdrawal_outcome_enabled'),
  // The order discount of a manual order is taxed at its lines' rates (and the invoice, refund and VAT report follow). ADMIN: it changes the tax IMS stores on new orders and the lines it posts to the LIVE ledger. Off keeps the header-rate treatment byte for byte.
  booleanSwitch(SALES_DISCOUNT_APPORTION_KEY, undefined, true),
  booleanSwitch('mintsoft_product_parity_enabled'), // wms-connector-boundary-ok: 2026-11-19: operator switch registry names the setting key, as the owning connector does
  booleanSwitch('mintsoft_parent_sku_delete_enabled', [PARENT_SKU_DELETE_NEEDS_PARITY]), // wms-connector-boundary-ok: 2026-11-19: operator switch registry names the setting key
  booleanSwitch('wms_merge_hold_enabled', [
    { key: WMS_MERGE_CANDIDATE_MODE_SETTING, value: 'flag', why: 'the groups to hold come from merge-candidate detection, which only runs in flag mode (lib/domain/wms/merge-hold.ts)' },
  ]),
  { key: WMS_MERGE_CANDIDATE_MODE_SETTING, kind: 'enum', allowed: WMS_MERGE_CANDIDATE_MODES, defaultValue: 'off' },
  booleanSwitch('wms_mixed_warehouse_push_enabled'),
  booleanSwitch('wms_sku_rename_remap_enabled'),
  booleanSwitch('wms_despatch_date_enabled'),
  booleanSwitch('wms_despatch_quantity_check_enabled'),
  booleanSwitch('wc_invoice_note_enabled'),
  booleanSwitch('wc_invoice_document_enabled'),
  // Invoice PDFs rendered by IMS from the posted accounting entry (lib/domain/invoice-documents/ims). ADMIN: it changes the document a customer receives. Turning it ON stamps
  // the instant (`stampOnKey`): only invoices posted at or after it get an IMS-made PDF. Turning it off stops new ones; invoices already IMS's stay IMS's.
  { ...booleanSwitch(IMS_INVOICE_PDF_SWITCH_KEY, undefined, true), stampOnKey: IMS_INVOICE_PDF_STARTED_AT_KEY },
  // The same for credit note PDFs, by itself: only credit notes posted at or after its instant.
  { ...booleanSwitch(IMS_CREDIT_NOTE_PDF_SWITCH_KEY, undefined, true), stampOnKey: IMS_CREDIT_NOTE_PDF_STARTED_AT_KEY },
  booleanSwitch('wms_refund_remainder_task_enabled'),
  booleanSwitch('wc_order_amendment_write_enabled'),
  booleanSwitch('wc_order_amendment_unpaid_rewrite_enabled'),
  // Owner-requested (2026-12-09), so it is expected ON once deployed: an UNPAID storefront order keeps the stock reserved at import, and IMS releases it once the store's own hold-stock period has passed and the store still shows the order unpaid (read-only against the store). Literal, not an import of lib/connectors/woocommerce/sync/unpaid-reservation-release.ts; tests hold it equal to its key there.
  booleanSwitch('wc_release_unpaid_pending_reservations_enabled'),
  // Literal, not an import of the Xero allocation module (it imports the database client); tests hold it equal to CREDIT_NOTE_ALLOCATION_SETTING_KEY.
  booleanSwitch('xero_credit_note_allocation_enabled'),
  // o3d-k26m.17: storefront refund -> credit-note parity with the November 2026 plugin fixes (EAS fee gap and shipping fold, fee repayment hold, store-credit hold,
  // SC- numbering and no allocation). Literal, not an import of lib/domain/sales/refund-cn-parity.ts; tests hold it equal to REFUND_CN_PARITY_SETTING_KEY.
  booleanSwitch('wc_refund_credit_note_parity_enabled'),
  // Shop refunds IMS cannot book (orders sent before it started) are listed as tasks under Sync > Exceptions. Reads the shop only; no stock, money or ledger effect. Literal, not an import
  // of lib/connectors/woocommerce/sync/prestart-refund.ts (it imports the database client); tests hold it equal to WC_PRESTART_REFUND_TASKS_SETTING_KEY.
  booleanSwitch('wc_prestart_refund_tasks_enabled'),
  // A shop refund of an order held only as history gets that task instead of an IMS refund, so no credit note is asked for an invoice IMS did not make.
  // ADMIN: it changes what is recorded for a refund. Literal, not an import of the same module; tests hold it equal to PRESTART_REFUND_DIVERT_HISTORICAL_KEY.
  booleanSwitch('prestart_refund_divert_historical_enabled', [{
    key: 'wc_prestart_refund_tasks_enabled',
    value: 'true',
    why: 'the refund is only left out of the order while its task is raised and checked daily',
  }], true),
  // The guided booking on such a task: a person says what came back and IMS adds it by stock adjustment. ADMIN: it writes stock and cost. Literals, not imports of
  // lib/domain/prestart-refunds/booking.ts (it imports server code); tests hold them equal to its keys.
  booleanSwitch('prestart_refund_booking_enabled', undefined, true),
  // OFF: the old stock system books returns first (its return number and warehouse are asked). ON: IMS is the stock master; journals are dated today and posted.
  booleanSwitch('prestart_refund_ims_is_master', undefined, true),
  // Parallel phase: IMS queues its sales invoice as a DRAFT under an IMS-prefixed number while Xeroom still owns `sales.invoice` (owner ruling 2026-11-10, prefix decision 2026-12-12).
  // ADMIN: it writes to the LIVE ledger (drafts only: no payment, no PDF, no e-mail, never AUTHORISED). Off by default. Literals, not imports of
  // lib/domain/accounting/parallel-draft-invoice.ts; tests hold them equal to its keys. The prefix is an enum of the allowed prefixes (default IMS-).
  booleanSwitch('xero_parallel_draft_sales_invoices_enabled', undefined, true),
  { key: 'xero_parallel_draft_invoice_prefix', kind: 'enum', allowed: ['IMS-', 'IMS/', 'IMS_'], defaultValue: 'IMS-' },
  // o3d-0lpnb MED-3 / o3d-pnc8p note 1: before IMS creates a sales credit note, read Xero for one it did not raise that already credits the refund (Xeroom-era, by hand,
  // SC-<refund id>) and hold rather than duplicate it. Literal, not an import of lib/connectors/xero/order-credit-notes.ts; tests hold it equal to its key there.
  booleanSwitch('xero_credit_note_duplicate_check_enabled'),
  // o3d-l9gej: a recorded refund payment against a sales credit note is dated and rated on the day its cash went out, not the credit note's day. Literal, not an
  // import of lib/domain/accounting/credit-note-allocation.ts; tests hold it equal to REFUND_CASH_OUT_DATE_SETTING_KEY.
  // #1130 review LOW-6: it re-dates only the settlement rows that `xero_credit_note_allocation_enabled` posts, so that switch is its prerequisite.
  booleanSwitch('xero_refund_payment_cash_out_date_enabled', [{
    key: 'xero_credit_note_allocation_enabled',
    value: 'true',
    why: 'the cash-out date applies to the refund payments the credit-note settlement posts; with settlement off there is nothing for it to date',
  }]),
  // Unpaid-invoice deferral (FRS 102 s23.10): Group A1 also defers the unshipped revenue of an UNPAID order whose AUTHORISED invoice IMS posted after the switch went on, from
  // the invoice's document day. ADMIN: it changes the journals IMS posts to the LIVE ledger. Turning it ON stamps the instant (`stampOnKey`): only invoices posted
  // at or after it are deferred, so invoices already open stay in Sales (no backfill). Literals, not imports of lib/domain/accounting/invoice-basis-deferral.ts
  // (it imports the database client); tests hold them equal to its keys.
  { ...booleanSwitch(INVOICE_BASIS_DEFERRAL_SWITCH_KEY, undefined, true), stampOnKey: INVOICE_BASIS_DEFERRAL_ENABLED_AT_KEY },
  booleanSwitch(REFUND_DELETE_SWITCH_KEY, undefined, true),
  // The operator's record that the coupon-discount reclass journals (May to October, 200 to 220: posted by a tool outside IMS, so IMS holds no state for them) are posted and approved in the ledger.
  // It is the prerequisite of the coupon-discount switch below (the refusal hook): off, nothing can turn that switch on.
  booleanSwitch(COUPON_RECLASS_JOURNALS_POSTED_KEY, undefined, true),
  // The operator's attestation that the Xero demo-organisation checks passed (see COUPON_DEMO_CHECKS_PASSED_KEY for the list: explicit TaxAmount honoured on invoice and credit-note lines with matching Total/TotalTax,
  // foreign-currency VAT per tax type, the discount account is the intended one). The second prerequisite of the coupon-discount switch.
  booleanSwitch(COUPON_DEMO_CHECKS_PASSED_KEY, undefined, true),
  // Coupon discounts on the discount account (lib/domain/accounting/coupon-discount-shape.ts). ADMIN: it changes the lines IMS posts to the LIVE ledger. Turning it ON stamps the instant
  // (`stampOnKey`, the effective date): only invoices built at or after it take the new shape, so invoices already posted keep theirs (their credit notes are unchanged). Refused until the
  // reclass journals are recorded as posted, and with Xero sync on while the discount account is unmapped. Credit notes, refunds, chargebacks and updates take the shape of the invoice they act on.
  {
    ...booleanSwitch(COUPON_DISCOUNT_SWITCH_KEY, [{
      key: COUPON_RECLASS_JOURNALS_POSTED_KEY,
      value: 'true',
      why: 'the coupon-discount reclass journals (200 to 220) must be posted and approved in the ledger first, or the discounts they move would be counted twice; record that with settings:set once they are',
    }, {
      key: COUPON_DEMO_CHECKS_PASSED_KEY,
      value: 'true',
      why: 'the Xero demo-organisation checks must pass first (explicit VAT amount honoured on invoice and credit-note lines with the returned total and VAT matching, foreign-currency VAT per tax type, the discount account is the intended one); record that with settings:set once they have',
    }], true),
    stampOnKey: COUPON_DISCOUNT_ENABLED_AT_KEY,
    turnOnBlockedUntil: {
      installed: COUPON_DISCOUNT_REFUND_SUPPORT_BUILT,
      why: 'refund and credit-note support for the discount-account shape is not built yet, and a refund of such an invoice is refused',
      hint: 'It stays off until that support is installed (COUPON_DISCOUNT_REFUND_SUPPORT_BUILT in lib/domain/settings/system-switches.ts).',
    },
    requiresMappedSettings: {
      whenKey: 'xero_sync_enabled',
      whenValue: 'true',
      settings: [{ key: 'xero_discount_account', label: 'Discounts Given' }],
      why: 'the coupon discount is posted as a negative line on the discount account; with it unmapped an invoice would keep its discount netted into sales',
    },
  },
  // Store-credit settlement (lib/domain/accounting/store-credit-settlement.ts). ADMIN: it changes what IMS posts to the LIVE ledger. With it ON a sales invoice for an order that carries store credit is
  // posted at the full goods value and the credit settled by origin (a refund's credit note allocated, a marked 813 or 816 line), the customer's payment is registered for the order total, a refund's credit
  // note is the refund's own amount, and the EU VAT treatment applies to such an order. OFF: such an order is refused exactly as before. Refused until BOTH liability accounts are mapped, whatever Xero sync says.
  {
    ...booleanSwitch(STORE_CREDIT_SETTLEMENT_SWITCH_KEY, undefined, true),
    refusedWhileSetting: { key: 'xero_sync_sales_invoice', value: 'draft', why: 'Xero does not apply a credit note to a draft invoice, so every refund credit note allocation would fail and the credit would be left unsettled' },
    requiresMappedSettings: {
      settings: [
        { key: STORE_CREDIT_ISSUED_ACCOUNT_KEY, label: 'Customer Credits (store credit issued)' },
        { key: STORE_CREDIT_SOLD_ACCOUNT_KEY, label: 'Gift Card Sales (gift cards sold)' },
      ],
      why: 'a store-credit invoice is refused (nothing is sent) while the liability account its credit clears is unmapped, and the two accounts are the only place the credit is booked when it is not applied from a credit note',
    },
  },
  {
    ...booleanSwitch(LANDED_FLOOR_COGS_SWITCH_KEY, undefined, true),
    requiresMappedSettings: {
      whenKey: 'xero_sync_enabled',
      whenValue: 'true',
      settings: [
        { key: 'xero_cogs_account', label: 'COGS' },
        { key: 'xero_transit_account', label: 'Stock in Transit' },
        { key: 'xero_sync_cogs_journal', label: 'COGS journal sync type (xero_sync_cogs_journal)' },
      ],
      why: 'the floored supplier credit is journalled DR Stock in Transit / CR COGS as a COGS journal; with either account unmapped the receipt or recalculation that owes it is refused, and with the COGS journal sync type unset nothing would be posted',
    },
  },
  // Turning it ON is refused while any QUARANTINE warehouse still looks sellable (flags, allocations, bindings, open work): the command runs the
  // interlock in the dry run and again inside the write transaction (lib/domain/inventory/quarantine-warehouse.ts quarantineSwitchOnRefusal).
  { ...booleanSwitch(RETURN_CONDITION_CHECK_SWITCH_KEY, undefined, true), turnOnInterlock: 'quarantine-warehouses' },
  {
    ...booleanSwitch(REFUND_RETURNS_IN_TRANSIT_SWITCH_KEY, undefined, true),
    requiresMappedSettings: {
      whenKey: 'xero_sync_enabled',
      whenValue: 'true',
      settings: [
        { key: 'xero_transit_account', label: 'Stock in Transit' },
        { key: 'xero_inventory_account', label: 'Inventory' },
      ],
      why: 'a refund that returns stock in transit debits Stock in Transit on its COGS reversal, and the parcel\'s arrival moves it to Inventory; with either account unmapped the journal fails closed and the refund stays on the accounting retry list',
    },
  },
  {
    ...booleanSwitch(STOCK_ADJUSTMENT_REASON_COST_SWITCH_KEY, undefined, true),
    turnOnInterlock: 'stock-adjustment-reasons',
  },
  booleanSwitch(STOCK_ADJUSTMENT_RELEASE_RESERVED_SWITCH_KEY, undefined, true),
  booleanSwitch(WMS_ALIGN_UP_EVIDENCE_SWITCH_KEY, undefined, true),
  booleanSwitch(SUPPLIER_CREATE_KEY, undefined, true),
  booleanSwitch(ASN_SEND_SUPPLIER_KEY, undefined, true),
  booleanSwitch(ASN_SUPPLIER_REQUIRED_KEY, [ASN_REQUIRED_NEEDS_SEND], true),
  { ...booleanSwitch(STOREFRONT_EMAIL_SWITCH_KEY), stampOnKey: STOREFRONT_EMAIL_ENABLED_AT_KEY, turnOnInterlock: 'storefront-customer-email' },
  booleanSwitch(CUSTOMER_LANGUAGE_SWITCH_KEY),
  booleanSwitch(FIRST_LOAD_WMS_ARCHIVE_SWITCH_KEY, undefined, true),
  // ADMIN: it changes how purchase receipts and bills are valued in the LIVE ledger.
  {
    ...booleanSwitch(PURCHASE_EVENT_FX_SWITCH_KEY, undefined, true),
    // Refused while the producer-side hold shadows supplier bills: IMS must be the bill writer (lib/domain/purchasing/purchase-event-fx-switch-on.ts).
    turnOnInterlock: 'purchase-fx-bill-writer',
    turnOnBlockedUntil: {
      installed: PURCHASE_EVENT_FX_STEPS_COMPLETE,
      why: 'the last part of step 3 of the per-event purchase FX work is not signed off yet (the owner\'s ruling on bills IMS did not post, which get no exchange-rate journal, and the demo-tenant probe of the split bill); it is enabled by its own change once both are done',
    },
    requiresMappedSettings: {
      whenKey: 'xero_sync_enabled',
      whenValue: 'true',
      settings: [
        { key: REALISED_FX_ACCOUNT_KEY, label: 'Realised FX Gain/Loss' },
        { key: PURCHASE_PRICE_VARIANCE_ACCOUNT_KEY, label: 'Purchase Price Variance' },
      ],
      why: 'the per-event FX journals post the FX difference to the realised FX account and the bill-vs-order price difference to the purchase price variance account',
    },
  },
]

export const SYSTEM_SWITCH_KEYS: readonly string[] = SYSTEM_SWITCHES.map((s) => s.key)

export const SWITCH_AUDIT_ACTION = 'system_switch_set'
export const SWITCH_REASON_MAX = 500
export const SWITCH_BY_MAX = 80

export function findSwitch(key: string): SwitchDefinition | undefined {
  return SYSTEM_SWITCHES.find((s) => s.key === key)
}

export type SwitchRefusal = { ok: false; error: string }

/** The key must be on the allowlist and never a credential. The message names the key the caller typed and nothing stored. */
export function resolveSwitchKey(key: string | undefined): { ok: true; def: SwitchDefinition } | SwitchRefusal {
  if (!key) return { ok: false, error: 'A --key is required.' }
  if (SENSITIVE_SETTING_KEYS.has(key)) return { ok: false, error: `${key} is an encrypted credential setting; this command never reads or writes those.` }
  const def = findSwitch(key)
  if (!def) {
    // Where another writer owns the key, the refusal names it.
    const owned = reservedSettingKeyRefusal(key)
    return { ok: false, error: `${key} is not a system-managed switch this command may touch.${owned ? ` ${owned}` : ''} Allowed: ${SYSTEM_SWITCH_KEYS.join(', ')}.` }
  }
  return { ok: true, def }
}

/** Parsed and written out again, or null where the text is not JSON. */
function canonicalJsonText(raw: string): string | null {
  try {
    return JSON.stringify(JSON.parse(raw))
  } catch {
    return null
  }
}

/** Normalise and validate a proposed value the way the owning reader and screen do. `accepts` is the reader's parser of a `json` value. */
export function validateSwitchValue(def: SwitchDefinition, raw: string, accepts?: (value: string) => boolean): { ok: true; value: string } | SwitchRefusal {
  if (def.kind === 'value') {
    const value = def.parse!(raw)
    return value === null ? { ok: false, error: `${def.key} must be ${def.valueRule}. Nothing was written.` } : { ok: true, value }
  }
  if (def.kind === 'json') {
    const value = canonicalJsonText(raw)
    if (value === null || !accepts?.(value)) return { ok: false, error: `${def.key} must be ${def.valueRule}. Nothing was written.` }
    return { ok: true, value }
  }
  if (def.kind === 'enum') {
    const value = raw.trim().toLowerCase()
    if (!def.allowed.includes(value)) return { ok: false, error: `${def.key} must be one of: ${def.allowed.join(', ')}.` }
    return { ok: true, value }
  }
  if (def.kind === 'days') {
    if (!DAYS_VALUE.test(raw)) return { ok: false, error: `${def.key} must be a whole number of days from 1 to 999.` }
    return { ok: true, value: raw }
  }
  // Boolean switches: the reader is `=== 'true'`, so anything else would be stored and read as off. Exact match, no trimming or case folding.
  if (!def.allowed.includes(raw)) return { ok: false, error: `${def.key} must be exactly 'true' or 'false' (anything else reads as off).` }
  return { ok: true, value: raw }
}

/** The value a reader would use for a stored row: the stored value, or the default when unset. */
export function effectiveValue(def: SwitchDefinition, stored: string | null | undefined): string {
  if (stored === null || stored === undefined) return def.defaultValue
  if (def.kind === 'json') return stored
  if (def.kind === 'value') return def.parse!(stored) ?? 'none: the stored value is not valid'
  if (def.kind === 'enum') return stored.trim().toLowerCase() === 'flag' ? 'flag' : 'off'
  if (def.kind === 'days') return DAYS_VALUE.test(stored) ? stored : def.defaultValue
  return stored === 'true' ? 'true' : 'false'
}

function isOn(def: SwitchDefinition, value: string): boolean {
  return def.kind === 'boolean' ? value === 'true' : value !== def.defaultValue
}

type ReadClient = { setting: { findUnique(args: { where: { key: string } }): Promise<{ value: string } | null> } }

/**
 * Cross-key rules. Turning a switch ON needs every prerequisite already satisfied; turning a prerequisite OFF is refused while a switch that needs
 * it is on (otherwise the dependent switch would sit on, reading as consent, while its gate is shut).
 */
export async function crossKeyRefusal(client: ReadClient, def: SwitchDefinition, proposed: string): Promise<string | null> {
  if (isOn(def, proposed)) {
    if (def.turnOnBlockedUntil && !def.turnOnBlockedUntil.installed) {
      return `${def.key} cannot be turned on yet: ${def.turnOnBlockedUntil.why}. ${def.turnOnBlockedUntil.hint ?? 'It stays off until that step is installed (PURCHASE_EVENT_FX_STEPS_COMPLETE in lib/domain/settings/system-switches.ts).'}`
    }
    if (def.refusedWhileSetting) {
      const row = await client.setting.findUnique({ where: { key: def.refusedWhileSetting.key } })
      if (row?.value === def.refusedWhileSetting.value) return `${def.key} cannot be turned on while ${def.refusedWhileSetting.key} is ${def.refusedWhileSetting.value}: ${def.refusedWhileSetting.why}. Change that setting first.`
    }
    const mapped = def.requiresMappedSettings
    if (mapped) {
      const when = mapped.whenKey === undefined ? null : await client.setting.findUnique({ where: { key: mapped.whenKey } })
      if (mapped.whenKey === undefined || when?.value === mapped.whenValue) {
        const missing: string[] = []
        for (const setting of mapped.settings) {
          const row = await client.setting.findUnique({ where: { key: setting.key } })
          if (!row?.value?.trim()) missing.push(`${setting.label} (${setting.key})`)
        }
        if (missing.length > 0) {
          const condition = mapped.whenKey === undefined ? 'while' : `while ${mapped.whenKey} is ${mapped.whenValue} and`
          return `${def.key} cannot be turned on ${mapped.whenKey === undefined ? `while ${missing.join(' and ')}` : `${condition} ${missing.join(' and ')}`} ${missing.length === 1 ? 'is' : 'are'} not mapped: ${mapped.why}. Map ${missing.length === 1 ? 'it' : 'them'} first (Sync > Accounting settings).`
        }
      }
    }
    for (const req of def.requires ?? []) {
      const reqDef = findSwitch(req.key)!
      const row = await client.setting.findUnique({ where: { key: req.key } })
      if (effectiveValue(reqDef, row?.value) !== req.value) {
        return `${def.key} cannot be turned on while ${req.key} is not ${req.value}: ${req.why}. Set ${req.key} first.`
      }
    }
    return null
  }
  for (const other of SYSTEM_SWITCHES) {
    for (const req of other.requires ?? []) {
      if (req.key !== def.key) continue
      if (proposed === req.value) continue
      const row = await client.setting.findUnique({ where: { key: other.key } })
      if (isOn(other, effectiveValue(other, row?.value))) {
        return `${def.key} cannot move away from ${req.value} while ${other.key} is on. Turn ${other.key} off first.`
      }
    }
  }
  return null
}

export function adminRefusal(def: SwitchDefinition): string {
  return `${def.key} needs ADMIN with a fresh sign-in in the screen. This command assumes ADMIN authority from shell access to the host: add --confirm-admin to confirm you act as an ADMIN, and --by names who is accountable.`
}

export type SwitchReading = {
  key: string
  stored: string | null
  effective: string
  defaultValue: string
  lastAudit: { at: Date; by: string | null; reason: string | null; oldValue: string | null; newValue: string | null } | null
}

type AuditReadClient = ReadClient & {
  activityLog: {
    findFirst(args: Record<string, unknown>): Promise<{ createdAt: Date; metadata: unknown } | null>
  }
}

export async function readSwitch(client: AuditReadClient, def: SwitchDefinition): Promise<SwitchReading> {
  const row = await client.setting.findUnique({ where: { key: def.key } })
  const audit = await client.activityLog.findFirst({
    where: { entityType: 'SETTING', entityId: def.key, action: SWITCH_AUDIT_ACTION },
    orderBy: { createdAt: 'desc' },
    select: { createdAt: true, metadata: true },
  })
  const meta = (audit?.metadata ?? {}) as Record<string, unknown>
  const text = (v: unknown) => (typeof v === 'string' ? v : null)
  return {
    key: def.key,
    stored: row?.value ?? null,
    effective: effectiveValue(def, row?.value),
    defaultValue: def.defaultValue,
    lastAudit: audit
      ? { at: audit.createdAt, by: text(meta.by), reason: text(meta.reason), oldValue: text(meta.oldValue), newValue: text(meta.newValue) }
      : null,
  }
}

/** A client that can run a raw query (a Prisma client or transaction). Optional on the clients here: a fake without it yields no stamp. */
type RawQueryClient = { $queryRaw?: (query: TemplateStringsArray, ...values: unknown[]) => Promise<unknown> }

/**
 * WHICH ROW, ON WHICH DATABASE, A TURN-ON CHECK WAS RUN AGAINST (the purchase FX switch's audit rows).
 *
 * `row` is the Postgres `xmin` of the stored setting row: the id of the transaction that last wrote it. ANY later write of that row (a settings screen, a
 * database edit by SQL, a flip to false and back, a restore) gives it another xmin, so an audit row stamped with the xmin of the row as it was when the checks
 * passed is only still true of THAT stored value. `database` is the database name plus its oid. It is NOT a reliable installation identity: installations are
 * often all named alike and a fresh cluster's first database usually gets the same oid, so the stamps of two installations can be equal. What catches a LOGICAL
 * restore (a dump loaded into another database, an audit row carried over from a stage or demo install) is the row's xmin, which the restoring transaction changes. A PHYSICAL copy of
 * the data directory (a base backup, point-in-time recovery, a ZFS snapshot or clone used to build another installation) keeps the xmin, the name and the oid, so it
 * is NOT detected: the help page tells operators to re-assert after any restore or copy. Non-write events that rewrite the row or change the oid (a table-rewriting
 * migration on settings, an in-place major-version upgrade from a version before 15, a dump-and-load upgrade, a no-op UPDATE of the row) give a one-off false warning until re-asserted.
 * Both are null when the client cannot run a raw query (a test fake): then nothing is stamped and nothing can be compared.
 */
export type SwitchVersionStamp = { database: string | null; row: string | null }

export async function readSwitchVersionStamp(client: RawQueryClient, key: string): Promise<SwitchVersionStamp> {
  if (typeof client.$queryRaw !== 'function') return { database: null, row: null }
  const db = (await client.$queryRaw`SELECT current_database()::text AS name, (SELECT oid::text FROM pg_database WHERE datname = current_database()) AS oid`) as Array<{ name: string; oid: string }>
  const row = (await client.$queryRaw`SELECT xmin::text AS v FROM settings WHERE key = ${key}`) as Array<{ v: string }>
  return { database: db[0] ? `${db[0].name}:${db[0].oid}` : null, row: row[0]?.v ?? null }
}

export type SwitchWriteInput = {
  def: SwitchDefinition
  value: string
  by: string
  reason: string
  adminConfirmed?: boolean
  /**
   * A turn-on interlock that reads the database (the command supplies it; this registry stays free of the client). Run INSIDE the write
   * transaction, only when the switch changes to ON; a refusal aborts the write.
   */
  turnOnTxCheck?: (tx: unknown) => Promise<string | null>
  /**
   * The purchase FX switch only: set by the command once the bill-writer check (which reads the installation env file, so only the command can run it) has
   * PASSED. Without it, re-writing a stored `true` records nothing: the audit row of a re-assertion says the turn-on checks passed, so it is never written
   * by a caller that did not run them.
   */
  turnOnChecksPassed?: boolean
}

type TxClient = RawQueryClient & ReadClient & {
  setting: ReadClient['setting'] & { upsert(args: Record<string, unknown>): Promise<unknown>; deleteMany(args: Record<string, unknown>): Promise<unknown> }
  activityLog: { create(args: Record<string, unknown>): Promise<unknown> }
}

export type SwitchWriteClient = {
  $transaction<T>(fn: (tx: TxClient) => Promise<T>, options?: Record<string, unknown>): Promise<T>
}

export type SwitchWriteResult =
  | { ok: true; changed: boolean; /** An unchanged value that still wrote an audit entry (a re-assertion of a stored `true` whose turn-on checks passed). */ audited?: boolean; oldValue: string | null; newValue: string }
  | SwitchRefusal

class SwitchRefused extends Error {}

/** The audit metadata that ties a purchase FX audit row to the stored row and database it was written for (see `SwitchVersionStamp`); empty for any other switch or when nothing can be stamped. */
function versionMetadata(def: SwitchDefinition, stamp: SwitchVersionStamp | null): Record<string, string> {
  if (def.turnOnInterlock !== 'purchase-fx-bill-writer' || !stamp) return {}
  return { ...(stamp.database ? { installation: stamp.database } : {}), ...(stamp.row ? { settingVersion: stamp.row } : {}) }
}

/**
 * Upsert the settings row, write the audit entry and read the value back, all in ONE transaction. The audit write is the durable
 * logActivityInTransaction (it does not swallow failure), so a failed audit aborts the upsert; a read-back that differs from what was written
 * aborts both. Serializable, so a concurrent writer of the same key (or of a prerequisite) makes this fail rather than interleave.
 * An unchanged value writes nothing, not even an audit row (except the re-assertion of a stored `true` of the purchase FX switch, which is audited).
 */
export async function writeSwitch(client: SwitchWriteClient, input: SwitchWriteInput): Promise<SwitchWriteResult> {
  const { def, value, by, reason, adminConfirmed, turnOnTxCheck, turnOnChecksPassed } = input
  if (def.adminOnly && !adminConfirmed) return { ok: false, error: adminRefusal(def) }
  try {
    return await client.$transaction(async (tx) => {
      const refusal = await crossKeyRefusal(tx, def, value)
      if (refusal) throw new SwitchRefused(refusal)
      const before = await tx.setting.findUnique({ where: { key: def.key } })
      const oldValue = before?.value ?? null
      if (oldValue === value) {
        // A `true` of this switch can be in force without ever having gone through the command (a restore, an edit before the release): a passing re-assertion
        // (the command has run the checks: `turnOnChecksPassed`) is recorded, so the audit trail shows who verified it and when. Other unchanged writes stay silent.
        // The in-transaction check runs here too, before the audit row, exactly as for a change to ON.
        if (def.turnOnInterlock === 'purchase-fx-bill-writer' && isOn(def, value) && turnOnChecksPassed) {
          if (turnOnTxCheck) {
            const interlock = await turnOnTxCheck(tx)
            if (interlock) throw new SwitchRefused(interlock)
          }
          const stamp = await readSwitchVersionStamp(tx, def.key)
          await logActivityInTransaction(tx as never, {
            userId: null,
            entityType: 'SETTING',
            entityId: def.key,
            action: SWITCH_AUDIT_ACTION,
            tag: 'settings',
            description: `System switch ${def.key} re-asserted as ${value} by ${by} (already ${value}; the turn-on checks passed): ${reason}`,
            ...(def.adminOnly ? { level: 'WARNING' as const } : {}),
            metadata: { by, reason, oldValue, newValue: value, via: 'settings:set', reassertion: true, ...versionMetadata(def, stamp), ...(def.adminOnly ? { adminAuthorityAssumed: true } : {}) },
          })
          return { ok: true, changed: false, audited: true, oldValue, newValue: value } as const
        }
        return { ok: true, changed: false, oldValue, newValue: value } as const
      }
      if (turnOnTxCheck && isOn(def, value)) {
        const interlock = await turnOnTxCheck(tx)
        if (interlock) throw new SwitchRefused(interlock)
      }
      await tx.setting.upsert({ where: { key: def.key }, create: { key: def.key, value }, update: { value } })
      if (def.stampOnKey && isOn(def, value)) {
        const at = new Date().toISOString()
        await tx.setting.upsert({ where: { key: def.stampOnKey }, create: { key: def.stampOnKey, value: at }, update: { value: at } })
      } else if (def.stampOnKey) {
        // Turned OFF: the stamp goes with it, so a later switch-on by a direct write (SQL, a restore) has no stale instant to anchor the guards.
        await tx.setting.deleteMany({ where: { key: def.stampOnKey } })
      }
      const stamp = def.turnOnInterlock === 'purchase-fx-bill-writer' ? await readSwitchVersionStamp(tx, def.key) : null
      await logActivityInTransaction(tx as never, {
        userId: null,
        entityType: 'SETTING',
        entityId: def.key,
        action: SWITCH_AUDIT_ACTION,
        tag: 'settings',
        description: `System switch ${def.key} changed from ${oldValue ?? `(unset, default ${def.defaultValue})`} to ${value} by ${by}: ${reason}`,
        ...(def.adminOnly ? { level: 'WARNING' as const } : {}),
        metadata: { by, reason, oldValue, newValue: value, via: 'settings:set', ...versionMetadata(def, stamp), ...(def.adminOnly ? { adminAuthorityAssumed: true } : {}) },
      })
      const after = await tx.setting.findUnique({ where: { key: def.key } })
      if (after?.value !== value) throw new Error(`Read-back of ${def.key} did not match what was written; nothing was committed.`)
      return { ok: true, changed: true, oldValue, newValue: value } as const
    }, { isolationLevel: 'Serializable', timeout: 30_000 })
  } catch (error) {
    if (error instanceof SwitchRefused) return { ok: false, error: error.message }
    throw error
  }
}
