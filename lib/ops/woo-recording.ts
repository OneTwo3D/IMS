/**
 * A RECORDED WOOCOMMERCE STORE, for the initial-import rehearsal (scripts/rehearse-woo-import.ts --recorded <file>).
 *
 * The recording is made by scripts/record-woo-store.ts with GET requests only (the read-only key; nothing is written to the
 * store). EVERYTHING that identifies a person is replaced HERE, before anything is stored, by deterministic placeholders:
 *
 *   - names, company, street lines, city, postcode, phone: fixed placeholders;
 *   - e-mail addresses and WooCommerce customer ids: a keyed hash (HMAC with a random per-recording salt that is thrown away),
 *     so the same buyer keeps ONE placeholder across orders (the customer-matching behaviour stays observable) but nothing can
 *     be recomputed from the recording;
 *   - IP address, user agent, customer note, order key, transaction id, payment URL, cart hash: fixed placeholders;
 *   - order meta and line-item meta: an entry that is not on a keep list is DROPPED, key included (only the number dropped is
 *     recorded). The kept keys are the ones the import code or the money arithmetic reads, and then only a value from a closed list
 *     or of a strict shape (`keptMetaValue`);
 *   - an order line's SKU that no product of the recording's catalogue has: a placeholder (`closeOrderSkus`);
 *   - line, shipping, fee, tax and coupon lines: field by field (`LINE_FIELDS`); a product name, shipping title, fee name or tax
 *     label becomes a fixed word, and a field nothing names keeps its type and loses its content;
 *   - the order's own id, number and line-item ids: renumbered from a base, so a recording does not name a real order;
 *   - unknown top-level strings: placeholders (a plugin that adds a field cannot leak through it).
 *
 * `assertNoPersonalData` then searches the finished JSON for every personal value it was given and THROWS if one survived,
 * which is what makes the redaction a checked property and not a hope. Only the shop's own text (catalogue, tax rates, rules,
 * coupon terms) is not searched. The billing / shipping `state` is free text in
 * WooCommerce for many countries, so only a region code from a fixed list is kept (see `regionCodeOrBlank`).
 *
 * A coupon line's `coupon_info` and `coupon_data`, and the order's `smart_coupons_contribution`, are rebuilt, not copied: the
 * importer needs the discount type and amounts to tell a discount from store credit (see `redactCouponInfo`, `redactCouponData`
 * and `redactContribution`). Coupon codes are personal (a store-credit code is money): they are replaced, and the final scan
 * looks for every original code too.
 *
 * SCHEMA 2 (what the recorder writes now) also holds what a replay through the cart engine needs (lib/domain/cart/comparison): prices,
 * categories and customs fields of the products, the shop's catalogue structure, its discount rules, the coupons the orders used and the
 * customers' roles. A schema 1 recording stays readable for the import rehearsal; a replay refuses it. In both, a coupon code is
 * `coupon-<n>` (`wlr-coupon-<n>` for a loyalty coupon) and a rule's cart label `rule-label-<n>`, the same wherever it appears. A Spanish
 * or Portuguese postcode becomes a FIXED one of the same VAT region (`representativePostcode`), never one with the customer's digits.
 */
import { createHmac, randomBytes } from 'node:crypto'
import { existsSync, realpathSync } from 'node:fs'
import path from 'node:path'

import { extractWcCustomsFields, type WcCustomsSource } from '../connectors/woocommerce/sync/customs-fields.ts'

import { WC_GENUINE_DISCOUNT_TYPES, WC_STORE_CREDIT_CONTRIBUTION_META_KEY, WC_STORE_CREDIT_DISCOUNT_TYPE, WC_UNMODELLED_CREDIT_META_KEYS, isReadableZeroCreditRecord, normaliseWcCouponCode, wcCouponTextSaysStoreCredit } from '../connectors/woocommerce/sync/coupon-classification.ts'
import type { WooCatalogueRead } from '../connectors/woocommerce/cart-reference.ts'
import type { WcFullOrder } from '../connectors/woocommerce/sync/types.ts'

export const WOO_RECORDING_SCHEMA = 2

/** The line meta key of Woo Discount Rules' record of a price. */
export const WDR_META_KEY = '_wdr_discounts'

/** Order-level meta keys whose VALUES are kept: they are money, flags and fee classification the import reads. */
export const KEPT_ORDER_META = new Set([
  '_base_currency_exchange_rate',
  '_order_total_base_currency', '_order_tax_base_currency', '_order_shipping_base_currency', '_order_shipping_tax_base_currency',
  '_cart_discount_base_currency', '_cart_discount_tax_base_currency',
  '_wclc_tax_component', '_wclc_duty_component', '_wclc_handling_component', '_wclc_eas_fees_folded',
  '_o3d_ioss_status', '_o3d_ioss_reason',
  // What the EU IOSS / VOEC / DDP treatment reads: the plugin's VAT account and conversion record, and the EU VAT record's total.
  '_o3d_ioss_vat_account', '_o3d_ioss_fx_rate', '_o3d_ioss_fx_pair', '_o3d_ioss_threshold_value', '_o3d_ioss_threshold_basis', 'vat_compliance_vat_paid',
  'is_vat_exempt', 'is_gift',
  // What the gateway paid out, and in which currency: the paid total of an order whose stored VAT was later re-rounded.
  '_paypal_fee', '_paypal_net', '_paypal_currency', '_stripe_fee', '_stripe_net', '_stripe_currency',
])
/** Line / shipping / fee meta keys whose values are kept. */
export const KEPT_ITEM_META = new Set([
  '_reduced_stock',
  '_line_subtotal_base_currency', '_line_subtotal_tax_base_currency', '_line_total_base_currency', '_line_tax_base_currency',
  '_o3d_is_voucher', '_o3d_is_voucher_for',
  '_wclc_fee', '_wclc_fee_kind',
  // Woo Discount Rules' record of a line's price: its numbers and rule ids (see `redactWdrRecord`), never a title or label.
  WDR_META_KEY,
])
const keepItemMeta = (key: string): boolean => KEPT_ITEM_META.has(key)
/** The per-coupon-line base-currency amounts the store-credit amount check of a foreign-currency order compares with. Kept on coupon lines only. */
const KEPT_COUPON_META = new Set(['discount_amount_base_currency', 'discount_amount_tax_base_currency'])
const keepCouponMeta = (key: string): boolean => keepItemMeta(key) || KEPT_COUPON_META.has(key)

// ---------------------------------------------------------------------------------------------
// The shapes a kept value must have. Integer parts are bounded, so a phone or account number typed where money belongs is not money.
// ---------------------------------------------------------------------------------------------
const DECIMAL_SHAPE = /^-?\d{1,7}(\.\d{1,12})?$/
/** A ledger account code, as `--vat-settings` also takes it: an account recorded in any other shape could equal none of them. */
export const VAT_ACCOUNT_SHAPE = /^\d{1,6}$/
const FX_PAIR_SHAPE = /^[A-Za-z]{3}>[A-Za-z]{3}$/
// A lower-case identifier with no long run of digits (which would be a phone number, not a status or an attribute term).
const SLUG_SHAPE = /^(?!.*\d(?:[_.-]?\d){7})[a-z0-9][a-z0-9_.-]{0,39}$/
const SKU_SHAPE = /^[A-Za-z0-9._+\/-]{1,64}$/
const CURRENCY_SHAPE = /^[A-Za-z]{3}$/
const DATE_SHAPE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(Z|[+-]\d{2}:\d{2})?$/
const FLAG_WORDS: ReadonlySet<string> = new Set(['', 'yes', 'no', '1', '0', 'true', 'false'])
/** The text the storefront plugin appends to its reason when it left differing FX meta unchanged; the only part of a reason the import reads. */
const PLUGIN_FX_CONFLICT_TEXT = 'FX meta already present and different from this decision'
/** field-mapping's WCLC_FEE_KINDS (that module loads the database client, which the recorder must not); a test compares the two. */
export const RECORDED_FEE_KINDS: readonly string[] = ['duty_flat', 'uhf', 'duty_fee']

const isDecimal = (value: unknown): boolean =>
  (typeof value === 'number' && Number.isFinite(value) && Math.abs(value) < 10_000_000) || (typeof value === 'string' && DECIMAL_SHAPE.test(value.trim()))
const matching = (value: unknown, shape: RegExp): boolean => typeof value === 'string' && shape.test(value)
const isFlag = (value: unknown): boolean =>
  typeof value === 'boolean' || value === 0 || value === 1 || (typeof value === 'string' && FLAG_WORDS.has(value.trim().toLowerCase()))
const isPlainObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)

/** A meta value that may be an object or JSON text: the parsed value (undefined when the text is not JSON) and how to write a rebuilt one back. */
function readJsonValue(value: unknown): { parsed: unknown; write: (rebuilt: Json) => Json } {
  if (typeof value !== 'string') return { parsed: value, write: (rebuilt) => rebuilt }
  try {
    return { parsed: JSON.parse(value) as unknown, write: (rebuilt) => JSON.stringify(rebuilt) }
  } catch {
    return { parsed: undefined, write: (rebuilt) => rebuilt }
  }
}

/** `vat_compliance_vat_paid`, rebuilt: whether it holds rates, its total and its currency. The rates themselves are not read by the import and are dropped. */
function redactVatRecord(value: unknown): Json {
  const { parsed, write } = readJsonValue(value)
  if (!isPlainObject(parsed)) return placeholderOfType(value)
  const out: Record<string, Json> = {}
  const rates = parsed.by_rates
  if (rates !== undefined && rates !== null && rates !== '') {
    out.by_rates = typeof rates !== 'object' ? 'redacted' : Object.keys(rates).length === 0 ? {} : { recorded: 1 }
  }
  if (parsed.total !== undefined) out.total = parsed.total === null || isDecimal(parsed.total) ? (parsed.total as Json) : 'redacted'
  if (parsed.currency !== undefined) out.currency = parsed.currency === null || parsed.currency === '' || matching(parsed.currency, CURRENCY_SHAPE) ? (parsed.currency as Json) : 'redacted'
  return write(out)
}

// The shop's prices carry float noise (11.960999999999999), so more decimals than money are let through.
const WDR_NUMBER = /^-?\d{1,7}(\.\d{1,20})?$/

/**
 * `_wdr_discounts`, rebuilt: the unit prices ex VAT before and after the rules, what was saved, and per applied rule its id and figures. The
 * rules' titles and labels, and the figures that include VAT, are dropped.
 */
function redactWdrRecord(value: unknown): Json {
  const { parsed, write } = readJsonValue(value)
  if (!isPlainObject(parsed)) return placeholderOfType(value)
  const number = (v: unknown): Json => ((typeof v === 'number' && Number.isFinite(v) && Math.abs(v) < 10_000_000) || (typeof v === 'string' && WDR_NUMBER.test(v)) ? (v as Json) : 'redacted')
  const slug = (v: unknown): Json => (matching(v, SLUG_SHAPE) ? (v as string) : 'redacted')
  const pick = (source: Record<string, unknown>, fields: Readonly<Record<string, (v: unknown) => Json>>): Record<string, Json> =>
    Object.fromEntries(Object.entries(fields).filter(([key]) => Object.hasOwn(source, key)).map(([key, keep]) => [key, keep(source[key])]))
  const rule = (entry: unknown): Json => (isPlainObject(entry)
    ? {
      ...pick(entry, { id: number, type: slug }),
      ...(isPlainObject(entry.discount) && { discount: pick(entry.discount, { applied_in: slug, discount_type: slug, discount_value: number, discount_quantity: number, discount_price: number }) }),
    }
    : 'redacted')
  const rules = (v: unknown): Json => (Array.isArray(v) ? v.map(rule)
    : isPlainObject(v) ? Object.fromEntries(Object.entries(v).map(([id, entry]) => [/^\d{1,10}$/.test(id) ? id : 'redacted_key', rule(entry)]))
      : 'redacted')
  return write(pick(parsed, { initial_price: number, discounted_price: number, saved_amount: number, is_free_product: (v) => (typeof v === 'boolean' ? v : 'redacted'), applied_rules: rules }))
}

/** The value kept for an allow-listed meta key: the original when it has the key's closed list or strict shape, otherwise a placeholder. */
function keptMetaValue(key: string, value: unknown): Json {
  if (value === '' || value === null) return value
  if (key === WDR_META_KEY) return redactWdrRecord(value)
  if (key === 'vat_compliance_vat_paid') return redactVatRecord(value)
  if (key === '_o3d_ioss_reason') return typeof value === 'string' && value.includes(PLUGIN_FX_CONFLICT_TEXT) ? PLUGIN_FX_CONFLICT_TEXT : placeholderOfType(value)
  const kept = key === 'is_vat_exempt' || key === 'is_gift' || key === '_o3d_is_voucher' || key === '_wclc_fee' ? isFlag(value)
    : key === '_wclc_fee_kind' ? typeof value === 'string' && RECORDED_FEE_KINDS.includes(value.trim())
      : key === '_o3d_ioss_status' ? matching(value, /^[a-z_-]{1,32}$/)
        : key === '_o3d_ioss_vat_account' ? VAT_ACCOUNT_SHAPE.test(String(value).trim()) && (typeof value === 'string' || typeof value === 'number')
          : key === '_paypal_currency' || key === '_stripe_currency' ? matching(value, CURRENCY_SHAPE)
          : key === '_o3d_ioss_threshold_basis' ? value === 'item'
          : key === '_o3d_ioss_fx_pair' ? typeof value === 'string' && FX_PAIR_SHAPE.test(value.trim())
            : key === '_o3d_is_voucher_for' ? (typeof value === 'number' || typeof value === 'string') && /^\d{1,7}$/.test(String(value))
              : isDecimal(value)
  return kept ? (value as Json) : placeholderOfType(value)
}

/**
 * A SKU resolves an order line to a product, so it is kept when it looks like one. Any other gets a replacement of its own, the same
 * wherever that SKU appears, so two products stay two products in the replay. The recorder applies the same rule to the catalogue.
 */
export function redactSku(ctx: RedactionContext, sku: string): string {
  return sku === '' || SKU_SHAPE.test(sku) ? sku : `redacted-sku-${hashed(ctx, 'sku', sku)}`
}

/** The order meta keys a customer-entered VAT number is kept under (field-mapping's list; that module loads the database client). */
export const VAT_NUMBER_META_KEYS: readonly string[] = ['_billing_vat', '_vat_number', 'billing_vat_number', '_billing_eu_vat_number', 'vat_number', '_vat_id', '_billing_vat_number', 'VAT Number']
const VAT_NUMBER_META: ReadonlySet<string> = new Set(VAT_NUMBER_META_KEYS)

type Json = null | boolean | number | string | Json[] | { [key: string]: Json }

/** A value of the same JSON type with nothing in it. */
export function placeholderOfType(value: unknown): Json {
  if (Array.isArray(value)) return []
  if (value === null || value === undefined) return null
  if (typeof value === 'object') return {}
  if (typeof value === 'number') return 0
  if (typeof value === 'boolean') return false
  return 'redacted'
}

export type RedactionContext = {
  salt: Buffer
  /** Every personal string seen, for the final scan. */
  personal: Set<string>
  /** Every original coupon code, for the same scan. */
  couponCodes: Set<string>
  /** Original (normalised) coupon code to its placeholder, across the whole recording. */
  codePlaceholders: Map<string, string>
  /** The same for a rule's cart label: a namespace of its own, as a real coupon can carry the name of a label. */
  labelPlaceholders: Map<string, string>
  /** And for a role slug outside the closed list, as a rule condition and a customer both carry it. */
  rolePlaceholders: Map<string, string>
  /** The coupons the orders used (normalised code to the code as written), which the recorder asks the shop for. No rule's virtual coupon. */
  askedCodes: Map<string, string>
  /** What kind of field each personal value was, for the final scan's message. */
  kinds: Map<string, string>
  orderIdBase: number
  customerIds: Map<number, number>
  emails: Map<string, string>
  /** Meta entries that were on no keep list. */
  droppedMeta: number
}

export function newRedactionContext(orderIdBase = 900_000, salt: Buffer = randomBytes(32)): RedactionContext {
  return { salt, personal: new Set(), couponCodes: new Set(), codePlaceholders: new Map(), labelPlaceholders: new Map(), rolePlaceholders: new Map(), askedCodes: new Map(), kinds: new Map(), orderIdBase, customerIds: new Map(), emails: new Map(), droppedMeta: 0 }
}

const noteAndRemember = (ctx: RedactionContext, value: unknown, kind: string): void => {
  if (typeof value !== 'string') return
  const trimmed = value.trim()
  // Very short values ("GB", "1", "A") would make the scan meaningless noise; the fields that matter are longer.
  if (trimmed.length >= 4) {
    ctx.personal.add(trimmed)
    ctx.kinds.set(trimmed, kind)
  }
}

/**
 * The placeholder of a coupon code: the same code, however written, has the same one everywhere in a recording. Numbered in the order of
 * first sight, so a number says nothing about the code. A loyalty coupon keeps its `wlr-` mark: that is how the engine knows one.
 */
export function codePlaceholder(ctx: RedactionContext, rawCode: string): string {
  const original = normaliseWcCouponCode(rawCode)
  if (original === '') return ''
  if (original.length >= 4) ctx.couponCodes.add(original)
  let placeholder = ctx.codePlaceholders.get(original)
  if (placeholder === undefined) {
    placeholder = `${original.startsWith('wlr-') ? 'wlr-' : ''}coupon-${ctx.codePlaceholders.size + 1}`
    ctx.codePlaceholders.set(original, placeholder)
  }
  return placeholder
}

/**
 * The placeholder of a rule's cart label, as a rule row and a virtual coupon line both carry it. The rules parser cannot compare a label with
 * `&`, `<` or a backslash and refuses it, so the placeholder of such a label keeps a `&`.
 */
function labelPlaceholder(ctx: RedactionContext, original: string): string {
  if (original.length >= 4) ctx.couponCodes.add(original)
  let placeholder = ctx.labelPlaceholders.get(original)
  if (placeholder === undefined) {
    placeholder = `rule-label-${ctx.labelPlaceholders.size + 1}${/[&<\\]/.test(original) ? '&' : ''}`
    ctx.labelPlaceholders.set(original, placeholder)
  }
  return placeholder
}

/**
 * The coupon id of a coupon line's `coupon_info` (`[id, code, type, amount, free shipping?]`), or null where it cannot be read. 0 is the virtual
 * coupon a discount rule makes; every coupon of the shop, loyalty and store credit included, has a positive id.
 */
export function couponInfoId(meta: unknown): number | null {
  const parsed = couponInfo(meta)
  if (!parsed) return null
  const id: unknown = parsed[0]
  const number = typeof id === 'number' ? id : typeof id === 'string' && /^\d+$/.test(id) ? Number(id) : null
  return number !== null && Number.isSafeInteger(number) && number >= 0 ? number : null
}

/** Whether `coupon_info` says the coupon gave free shipping: a fifth slot, written only where it did. */
export const couponInfoFreeShipping = (meta: unknown): boolean => couponInfo(meta)?.[4] === true

/** The list in a coupon line's `coupon_info`, or null where it cannot be read. */
function couponInfo(meta: unknown): unknown[] | null {
  const entry = (Array.isArray(meta) ? (meta as { key?: unknown; value?: unknown }[]) : []).find((m) => m?.key === 'coupon_info')
  let parsed: unknown = entry?.value
  if (typeof parsed === 'string') {
    try { parsed = JSON.parse(parsed) } catch { return null }
  }
  return Array.isArray(parsed) && parsed.length >= 3 ? parsed : null
}

function hashed(ctx: RedactionContext, kind: string, value: string): string {
  return createHmac('sha256', ctx.salt).update(`${kind}\0${value.trim().toLowerCase()}`).digest('hex').slice(0, 10)
}

/**
 * The only `state` values a recording keeps: WooCommerce region codes, per country, that the store's tax rates can turn on. The import
 * itself only copies the state to the address county (tax is resolved by rate id and destination country), so anything else - every
 * typed county or town, whatever the country - is recorded blank, which the import accepts. Never derived from the customer's data.
 */
const KEPT_REGION_CODES: Readonly<Record<string, ReadonlySet<string>>> = Object.fromEntries(Object.entries({
  US: 'AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY AA AE AP',
  CA: 'AB BC MB NB NL NT NS NU ON PE QC SK YT',
  AU: 'ACT NSW NT QLD SA TAS VIC WA',
  PT: 'PT-01 PT-02 PT-03 PT-04 PT-05 PT-06 PT-07 PT-08 PT-09 PT-10 PT-11 PT-12 PT-13 PT-14 PT-15 PT-16 PT-17 PT-18 PT-20 PT-30',
  // The Canary Islands, Ceuta and Melilla are outside the EU VAT area.
  ES: 'TF GC CE ML',
}).map(([country, codes]) => [country, new Set(codes.split(' '))]))

/** A table's own entry for a name the payload chose: a field called `constructor` or `toString` must not find Object's built-in and be kept by it. */
function ownEntry<T>(table: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(table, key) ? table[key] : undefined
}

function regionCodeOrBlank(country: unknown, state: unknown): string {
  if (typeof country !== 'string' || typeof state !== 'string') return ''
  const code = state.trim().toUpperCase()
  return ownEntry(KEPT_REGION_CODES, country.trim().toUpperCase())?.has(code) ? code : ''
}

/**
 * SPAIN AND PORTUGAL. The VAT of an address there depends on its region (cart/quote/shipment-vat.ts), which the postcode tells, so a
 * recording cannot blank it. It writes one FIXED postcode of the same region instead. Where that postcode is the customer's own (in Portugal:
 * has the same four digits), none is recorded: writing another one would tell whose it was. A test compares these regions with the engine's
 * (code under lib/ outside lib/domain/cart may not import it).
 */
const REPRESENTATIVE_POSTCODES: Readonly<Record<'ES' | 'PT', Readonly<Record<string, string>>>> = {
  ES: { mainland: '28001', canary_islands: '35001', ceuta: '51001', melilla: '52001' },
  PT: { mainland: '1000-001', madeira: '9000-001', azores: '9500-001' },
}
const ES_STATE_REGIONS: Readonly<Record<string, string>> = { CN: 'canary_islands', GC: 'canary_islands', TF: 'canary_islands', CE: 'ceuta', ML: 'melilla' }
const PT_STATE_REGIONS: Readonly<Record<string, string>> = { '20': 'azores', '30': 'madeira' }
const ES_PREFIX_REGIONS: Readonly<Record<string, string>> = { '35': 'canary_islands', '38': 'canary_islands', '51': 'ceuta', '52': 'melilla' }

const comparablePostcode = (country: string, postcode: string): string => postcode.toUpperCase().replace(/[\s.-]/g, '').replace(new RegExp(`^${country}`), '')

/** Whether a postcode says what the fixed one says: the same, or in Portugal the same four digits. */
function ownsRepresentative(country: 'ES' | 'PT', own: string, fixed: string): boolean {
  const written = comparablePostcode(country, fixed)
  return country === 'PT' ? own.slice(0, 4) === written.slice(0, 4) : own === written
}

/** The fixed postcode written for a Spanish or Portuguese address; null where none is recorded (the address then stays unjudgeable). */
function representativePostcode(country: unknown, state: unknown, postcode: unknown): string | null {
  const code = typeof country === 'string' ? country.trim().toUpperCase() : ''
  if (code !== 'ES' && code !== 'PT') return null
  const own = comparablePostcode(code, typeof postcode === 'string' ? postcode : '')
  const stateCode = (typeof state === 'string' ? state : '').trim().toUpperCase().replace(`${code}-`, '')
  let region = ownEntry(code === 'ES' ? ES_STATE_REGIONS : PT_STATE_REGIONS, stateCode)
  if (region === undefined) {
    if (!(code === 'ES' ? /^\d{5}$/ : /^\d{4}(\d{3})?$/).test(own)) return null
    region = code === 'ES'
      ? ownEntry(ES_PREFIX_REGIONS, own.slice(0, 2)) ?? 'mainland'
      : own.startsWith('9') ? (Number(own.slice(0, 4)) < 9500 ? 'madeira' : 'azores') : 'mainland'
  }
  const fixed = REPRESENTATIVE_POSTCODES[code][region]!
  return ownsRepresentative(code, own, fixed) ? null : fixed
}

/**
 * A customer postcode that is a fixed one, or (Portugal) its four digits alone, is not sought by the final scan: it stands in other orders
 * by design.
 */
const isRepresentativePostcode = (value: unknown): boolean =>
  typeof value === 'string' && (['ES', 'PT'] as const).some((country) => Object.values(REPRESENTATIVE_POSTCODES[country]).some((fixed) => {
    const own = comparablePostcode(country, value.trim())
    return own === comparablePostcode(country, fixed) || (country === 'PT' && own === fixed.slice(0, 4))
  }))

function redactAddress(ctx: RedactionContext, address: Record<string, unknown> | undefined, orderId: number): Record<string, unknown> {
  const a = address ?? {}
  const kinds = { first_name: 'name', last_name: 'name', company: 'company', address_1: 'address line', address_2: 'address line', city: 'city', postcode: 'postcode', phone: 'phone', email: 'e-mail' }
  for (const [key, kind] of Object.entries(kinds)) {
    if (key !== 'postcode' || !isRepresentativePostcode(a[key])) noteAndRemember(ctx, a[key], kind)
  }
  const out: Record<string, unknown> = {
    first_name: 'Customer',
    last_name: `Recorded${orderId}`,
    company: '',
    address_1: a.address_1 ? '1 Fixture Street' : '',
    address_2: '',
    city: a.city ? 'Fixtureville' : '',
    state: regionCodeOrBlank(a.country, a.state),
    postcode: representativePostcode(a.country, a.state, a.postcode) ?? (a.postcode ? 'FX1 1AA' : ''),
    country: matching(a.country, /^[A-Za-z]{2}$/) ? a.country : '',
  }
  if ('email' in a) {
    const email = typeof a.email === 'string' ? a.email.trim().toLowerCase() : ''
    if (email === '') out.email = ''
    else {
      let mapped = ctx.emails.get(email)
      if (mapped === undefined) {
        mapped = `buyer-${hashed(ctx, 'email', email)}@example.invalid`
        ctx.emails.set(email, mapped)
      }
      out.email = mapped
    }
  }
  if ('phone' in a) out.phone = a.phone ? '000000' : ''
  return out
}

/** The entries that stay in a recording; the others are counted and dropped, key and all. */
function listedMeta(ctx: RedactionContext, meta: unknown, listed: (key: string) => boolean): unknown[] {
  if (!Array.isArray(meta)) return []
  const out = meta.filter((entry) => {
    const key = (entry as { key?: unknown } | null)?.key
    return typeof key === 'string' && listed(key)
  })
  ctx.droppedMeta += meta.length - out.length
  return out
}

/** Order keys that stay although their value is not kept: whether there is one is what is read. */
const PRESENCE_META = (key: string): boolean => VAT_NUMBER_META.has(key) || WC_UNMODELLED_CREDIT_META_KEYS.includes(key)
const COUPON_RECORDS: ReadonlySet<string> = new Set(['coupon_info', 'coupon_data'])

function redactMeta(ctx: RedactionContext, meta: unknown, kept: (key: string) => boolean): Json[] {
  if (!Array.isArray(meta)) return []
  return meta.map((entry, index) => {
    const m = (entry ?? {}) as { id?: unknown; key?: unknown; value?: unknown }
    const key = typeof m.key === 'string' ? m.key : ''
    // An unmodelled store-credit record must not turn into a harmless zero: anything but a readable zero stays unreadable, so it is still refused.
    if (WC_UNMODELLED_CREDIT_META_KEYS.includes(key)) return { id: index + 1, key, value: isReadableZeroCreditRecord(m.value) ? 0 : 'redacted' }
    // Whether the order holds a VAT number at all is what the replay reads, so an empty one stays empty.
    if (VAT_NUMBER_META.has(key) && m.value === '') return { id: index + 1, key, value: '' }
    return { id: index + 1, key, value: kept(key) ? keptMetaValue(key, m.value) : placeholderOfType(m.value) }
  })
}

/** Top-level order strings that are structure or money, each with the only shape kept. */
const TOP_STRINGS: Readonly<Record<string, (value: string) => boolean>> = (() => {
  const shaped = (shape: RegExp) => (value: string) => shape.test(value)
  const money = shaped(DECIMAL_SHAPE)
  const date = shaped(DATE_SHAPE)
  const slug = shaped(SLUG_SHAPE)
  return {
    status: slug, payment_method: slug, created_via: slug,
    currency: shaped(CURRENCY_SHAPE), version: shaped(/^\d{1,3}(\.\d{1,4}){0,3}$/), lang: shaped(/^[a-z]{2}([_-][A-Za-z]{2})?$/),
    currency_symbol: (value) => ['\u00a3', '\u20ac', '$', '&pound;', '&euro;', '&#36;'].includes(value),
    discount_total: money, discount_tax: money, shipping_total: money, shipping_tax: money, cart_tax: money, total: money, total_tax: money,
    date_created: date, date_modified: date, date_completed: date, date_paid: date,
    date_created_gmt: date, date_modified_gmt: date, date_completed_gmt: date, date_paid_gmt: date,
  }
})()
/** Top-level fields that are written below from their own rules. */
const TOP_REDACTED_BELOW: ReadonlySet<string> = new Set(['order_key', 'number', 'customer_ip_address', 'customer_user_agent', 'customer_note', 'transaction_id', 'payment_url', 'cart_hash', 'payment_method_title'])
const TOP_STRUCTURES: ReadonlySet<string> = new Set(['billing', 'shipping', 'meta_data', 'line_items', 'tax_lines', 'shipping_lines', 'fee_lines', 'coupon_lines', 'refunds'])
const TOP_NUMBERS: ReadonlySet<string> = new Set(['id', 'parent_id', 'customer_id', 'discount_total', 'discount_tax', 'shipping_total', 'shipping_tax', 'cart_tax', 'total', 'total_tax', 'store_credit_used'])

/** Coupon discount types that are kept verbatim: the ones the importer's classifier knows by name. */
const KEPT_COUPON_TYPES: ReadonlySet<string> = new Set([...WC_GENUINE_DISCOUNT_TYPES, WC_STORE_CREDIT_DISCOUNT_TYPE])

/** A type the importer knows is kept; any other text becomes a fixed word that the importer's classifier reads the same way. */
function redactCouponType(type: string, placeholders: Map<string, string>): string {
  if (type === '' || KEPT_COUPON_TYPES.has(type)) return type
  let placeholder = placeholders.get(type)
  if (placeholder === undefined) {
    const word = wcCouponTextSaysStoreCredit('', type) ? 'store_credit' : 'unrecognised_type'
    placeholder = placeholders.size === 0 ? word : `${word}_${placeholders.size + 1}`
    placeholders.set(type, placeholder)
  }
  return placeholder
}

/**
 * `coupon_info` is WooCommerce's `[id, code, discount_type, amount]` (a JSON string). It is REBUILT from those four slots: the coupon id and
 * code are replaced, the type is kept only when the importer knows it (any other text becomes a fixed word that classifies the same way),
 * the amount only when it is a plain non-negative number, a fifth slot only when it is `true` (free shipping), and anything else is dropped. `placeholders` is shared by the line's
 * records, so two that named different types still differ. A value that is not such an array
 * becomes the ordinary placeholder, which the importer refuses as unreadable.
 */
function redactCouponInfo(value: unknown, couponId: number | null, code: string, placeholders: Map<string, string>): Json {
  let parsed: unknown = value
  if (typeof value === 'string') {
    try { parsed = JSON.parse(value) } catch { return placeholderOfType(value) }
  }
  if (!Array.isArray(parsed) || parsed.length < 3) return placeholderOfType(value)
  const [, , type, amount] = parsed as unknown[]
  const keptType: Json = type === null ? null : typeof type !== 'string' ? 0 : redactCouponType(type.trim(), placeholders)
  const rebuilt: Json[] = [couponId, code, keptType]
  if (parsed.length > 3) rebuilt.push((typeof amount === 'number' && Number.isFinite(amount) && amount >= 0) || (typeof amount === 'string' && /^\d+(\.\d+)?$/.test(amount)) ? (amount as Json) : 0)
  if (parsed.length > 4 && parsed[4] === true) rebuilt.push(true)
  return typeof value === 'string' ? JSON.stringify(rebuilt) : rebuilt
}

/** Legacy `coupon_data`: only its discount type is read, so only that is rebuilt (the rest holds the code, description and e-mail restrictions). */
function redactCouponData(value: unknown, placeholders: Map<string, string>): Json {
  const { parsed, write } = readJsonValue(value)
  if (!isPlainObject(parsed)) return placeholderOfType(value)
  const type = parsed.discount_type
  return write(typeof type === 'string' && type.trim() !== '' ? { discount_type: redactCouponType(type.trim(), placeholders) } : {})
}

/**
 * `smart_coupons_contribution`, `{coupon code: amount}`: each code becomes the code its coupon line now carries (one that matches no line stays
 * unmatched), and an amount is kept only when it is money. Anything that is not such a map becomes a placeholder the importer still refuses.
 */
function redactContribution(value: unknown, codes: ReadonlyMap<string, string>): Json {
  const { parsed, write } = readJsonValue(value)
  if (!isPlainObject(parsed)) return placeholderOfType(value)
  const out: Record<string, Json> = {}
  let unmatched = 0
  for (const [rawCode, amount] of Object.entries(parsed)) {
    const code = normaliseWcCouponCode(rawCode)
    const replaced = code === '' ? '' : codes.get(code) ?? `UNMATCHED${(unmatched += 1)}`
    out[replaced] = isDecimal(amount) ? (amount as Json) : 'redacted'
  }
  return write(out)
}

/** The names of duty fee lines that carry no `_wclc_fee_kind`. */
export const LEGACY_DUTY_FEE_NAMES: readonly string[] = ['EU Import Duty', 'Import Duty', 'EU Duty']

type LineKind = 'line' | 'shipping' | 'fee' | 'coupon' | 'tax'
type FieldRule = (value: unknown, line: Record<string, unknown>, ctx: RedactionContext) => Json

const decimalField: FieldRule = (value) => (value === '' || value === null || isDecimal(value) ? (value as Json) : placeholderOfType(value))
const integerField: FieldRule = (value) => (Number.isSafeInteger(value) && Math.abs(value as number) < 10_000_000_000 ? (value as number) : placeholderOfType(value))
const slugField: FieldRule = (value) => (value === '' || matching(value, SLUG_SHAPE) ? (value as string) : placeholderOfType(value))
const fixedWord = (word: (line: Record<string, unknown>) => string): FieldRule => (value, line) => (typeof value !== 'string' ? placeholderOfType(value) : value === '' ? '' : word(line))
/** A line's per-rate tax amounts: rate id and money, nothing else. */
const taxesField: FieldRule = (value, _line, ctx) => (Array.isArray(value)
  ? value.map((entry) => {
    const t = (entry ?? {}) as Record<string, unknown>
    return Object.fromEntries(['id', 'total', 'subtotal'].filter((key) => key in t).map((key) => [key, (key === 'id' ? integerField : decimalField)(t[key], t, ctx)]))
  })
  : placeholderOfType(value))
const numberIn = (line: Record<string, unknown>, key: string): number => (Number.isSafeInteger(line[key]) ? (line[key] as number) : 0)

const MONEY_AND_TAXES: Readonly<Record<string, FieldRule>> = { total: decimalField, total_tax: decimalField, taxes: taxesField, tax_class: slugField, tax_status: slugField }

/** Every line field that is kept, per kind of line. A field not named here keeps its type and loses its content (booleans and null are kept). */
const LINE_FIELDS: Readonly<Record<LineKind, Readonly<Record<string, FieldRule>>>> = {
  line: {
    ...MONEY_AND_TAXES,
    name: fixedWord((line) => `Recorded product ${numberIn(line, 'product_id')}`),
    product_id: integerField, variation_id: integerField, quantity: decimalField, subtotal: decimalField, subtotal_tax: decimalField,
    price: decimalField,
    sku: (value, _line, ctx) => (typeof value === 'string' ? redactSku(ctx, value) : placeholderOfType(value)),
    image: () => ({ id: 0, src: '' }),
  },
  shipping: {
    ...MONEY_AND_TAXES,
    // The second, empty line that dispatch adds is told from a shipping method by its title.
    method_title: (value) => (typeof value !== 'string' ? placeholderOfType(value) : value === '' ? '' : value.trim().toLowerCase() === 'shipped by fedex' ? 'Shipped by FedEx' : 'Shipping'),
    method_id: slugField,
    instance_id: (value, _line, ctx) => (value === '' || matching(value, /^\d{1,7}$/) ? (value as string) : integerField(value, {}, ctx)),
  },
  fee: {
    ...MONEY_AND_TAXES,
    // A fee named for store credit is how a wallet plugin records a payment: the importer looks for the words, so they stay.
    // A duty line written before the duty plugin marked its fees is told from any other fee by its name, so those three names stay.
    name: (value) => (typeof value !== 'string' ? placeholderOfType(value) : value === '' ? '' : LEGACY_DUTY_FEE_NAMES.includes(value.trim()) ? value.trim() : wcCouponTextSaysStoreCredit(value, []) ? 'Fee (store credit)' : 'Fee'),
    amount: decimalField,
  },
  coupon: { discount: decimalField, discount_tax: decimalField, nominal_amount: decimalField },
  tax: {
    rate_id: integerField, tax_total: decimalField, shipping_tax_total: decimalField, rate_percent: decimalField,
    label: fixedWord((line) => `Tax ${numberIn(line, 'rate_id')}`),
    rate_code: fixedWord((line) => `TAX-${numberIn(line, 'rate_id')}`),
  },
}

function redactLine(ctx: RedactionContext, line: Record<string, unknown>, id: number, kind: LineKind): Record<string, unknown> {
  const rules = LINE_FIELDS[kind]
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(line)) {
    // Assigning `__proto__` would set the object's prototype rather than a field, so it is dropped.
    if (key === 'id' || key === 'meta_data' || key === 'code' || key === 'discount_type' || key === '__proto__') continue
    const rule = ownEntry(rules, key)
    out[key] = rule ? rule(value, line, ctx) : typeof value === 'boolean' || value === null ? value : placeholderOfType(value)
  }
  out.id = id
  return out
}

/** One order, redacted. `index` numbers it (and its lines) so the recording never names a real order. */
export function redactOrder(ctx: RedactionContext, order: WcFullOrder, index: number): WcFullOrder {
  const raw = order as unknown as Record<string, unknown>
  const id = ctx.orderIdBase + index + 1
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(raw)) {
    if (key === '_links' || key === '__proto__') continue
    if (TOP_STRUCTURES.has(key) || TOP_REDACTED_BELOW.has(key)) out[key] = value
    else if (typeof value === 'string') out[key] = value === '' || ownEntry(TOP_STRINGS, key)?.(value) ? value : `redacted-${key}`
    else if (typeof value === 'number') out[key] = TOP_NUMBERS.has(key) && isDecimal(value) ? value : 0
    // An unknown object field (a plugin's own block): keep the shape, drop the content.
    else out[key] = typeof value === 'boolean' || value === null ? value : placeholderOfType(value)
  }
  out.id = id
  out.number = String(id)
  out.parent_id = 0
  out.order_key = `wc_order_recorded${id}`
  out.transaction_id = typeof raw.transaction_id === 'string' && raw.transaction_id !== '' ? `txn-${id}` : ''
  out.customer_ip_address = typeof raw.customer_ip_address === 'string' && raw.customer_ip_address !== '' ? '0.0.0.0' : ''
  out.customer_user_agent = ''
  out.customer_note = typeof raw.customer_note === 'string' && raw.customer_note !== '' ? 'Recorded customer note' : ''
  out.payment_url = ''
  // The gateway's title is free text; the method id says the same thing.
  if ('payment_method_title' in raw) out.payment_method_title = raw.payment_method_title ? String(out.payment_method ?? '') || 'Payment' : ''
  out.cart_hash = typeof raw.cart_hash === 'string' && raw.cart_hash !== '' ? 'hash' : ''
  const sought = { customer_ip_address: 'IP address', customer_user_agent: 'browser', customer_note: 'customer note', transaction_id: 'transaction id', order_key: 'order key', cart_hash: 'cart hash', payment_url: 'payment link' }
  for (const [key, kind] of Object.entries(sought)) noteAndRemember(ctx, raw[key], kind)

  const customerId = typeof raw.customer_id === 'number' ? raw.customer_id : 0
  if (customerId === 0) out.customer_id = 0
  else {
    let mapped = ctx.customerIds.get(customerId)
    if (mapped === undefined) {
      mapped = 500_000 + ctx.customerIds.size + 1
      ctx.customerIds.set(customerId, mapped)
    }
    out.customer_id = mapped
  }
  out.billing = redactAddress(ctx, raw.billing as Record<string, unknown> | undefined, id)
  out.shipping = redactAddress(ctx, raw.shipping as Record<string, unknown> | undefined, id)
  let nextLineId = id * 100
  /** Original (normalised) coupon code to the code that replaces it: lines that shared a code still share one, and the contribution map follows. */
  const codes = new Map<string, string>()
  const creditMarked = new Set<string>()
  const lines = (list: unknown, kind: Exclude<LineKind, 'tax'> | 'refund'): Json[] =>
    (Array.isArray(list) ? list : []).map((entry) => {
      const source = entry as Record<string, unknown>
      const lineId = (nextLineId += 1)
      const item = redactLine(ctx, source, lineId, kind === 'refund' ? 'line' : kind)
      const rawMeta = source.meta_data
      const kept = kind === 'coupon' ? keepCouponMeta : keepItemMeta
      const listed = listedMeta(ctx, rawMeta, (key) => kept(key) || PRESENCE_META(key) || (kind === 'coupon' && COUPON_RECORDS.has(key)))
      item.meta_data = redactMeta(ctx, listed, kept)
      if (kind === 'coupon') {
        const rawCode = String(source.code ?? '')
        const original = normaliseWcCouponCode(rawCode)
        // A line with no code still gets one of its own: an empty code is read as no coupon.
        const infoId = couponInfoId(rawMeta)
        // A rule's own coupon: id 0; without a readable record, the name of a rule's label.
        const virtual = original !== '' && (infoId === 0 || (infoId === null && ctx.labelPlaceholders.has(original)))
        const code = virtual ? labelPlaceholder(ctx, original) : codes.get(original) ?? (original === '' ? `coupon-line-${lineId}` : codePlaceholder(ctx, rawCode))
        if (original !== '' && !virtual) {
          codes.set(original, code)
          ctx.askedCodes.set(original, rawCode)
        }
        item.code = code
        const placeholders = new Map<string, string>()
        item.meta_data = (item.meta_data as Array<{ key: string; value: Json }>).map((m, i) => {
          const value = (listed as Array<{ value?: unknown }>)[i]?.value
          if (m.key === 'coupon_info') return { ...m, value: redactCouponInfo(value, infoId === null ? null : infoId === 0 ? 0 : lineId, code, placeholders) }
          return m.key === 'coupon_data' ? { ...m, value: redactCouponData(value, placeholders) } : m
        })
        if (typeof source.discount_type === 'string') item.discount_type = redactCouponType(source.discount_type.trim(), placeholders)
        // The classifier searches the code and every record for store-credit words. Where the original had them in the code, or in a value
        // that was blanked, the replaced code carries a fixed marker, so a replay refuses what the store would refuse.
        if (wcCouponTextSaysStoreCredit(rawCode, []) || (wcCouponTextSaysStoreCredit(rawCode, rawMeta) && !wcCouponTextSaysStoreCredit(code, item.meta_data))) {
          item.code = `${code}-STORE_CREDIT`
          if (!virtual) creditMarked.add(original)
        }
      }
      if (kind === 'refund') { item.reason = ''; item.refund_total = item.refund_total ?? item.total }
      return item as Json
    })
  out.line_items = lines(raw.line_items, 'line')
  out.shipping_lines = lines(raw.shipping_lines, 'shipping')
  out.fee_lines = lines(raw.fee_lines, 'fee')
  out.coupon_lines = lines(raw.coupon_lines, 'coupon')
  // Lines that shared a code share its marker too, so the contribution still matches all of them.
  for (const original of creditMarked) {
    const code = codes.get(original)
    if (code === undefined) continue
    const marked = `${code}-STORE_CREDIT`
    codes.set(original, marked)
    for (const line of out.coupon_lines as Array<{ code: string }>) if (line.code === code) line.code = marked
  }
  const rawOrderMeta = listedMeta(ctx, raw.meta_data, (key) => KEPT_ORDER_META.has(key) || PRESENCE_META(key) || key === WC_STORE_CREDIT_CONTRIBUTION_META_KEY) as Array<{ value?: unknown }>
  out.meta_data = (redactMeta(ctx, rawOrderMeta, (key) => KEPT_ORDER_META.has(key)) as Array<{ key: string; value: Json }>).map((m, i) => {
    if (m.key !== WC_STORE_CREDIT_CONTRIBUTION_META_KEY) return m
    const value = rawOrderMeta[i]?.value
    for (const rawCode of Object.keys((readJsonValue(value).parsed ?? {}) as object)) {
      const original = normaliseWcCouponCode(rawCode)
      if (isPlainObject(readJsonValue(value).parsed) && original.length >= 4) ctx.couponCodes.add(original)
    }
    return { ...m, value: redactContribution(value, codes) }
  })
  out.tax_lines = Array.isArray(raw.tax_lines)
    ? raw.tax_lines.map((entry, i) => {
      const source = entry as Record<string, unknown>
      const line = redactLine(ctx, source, id * 10 + i, 'tax')
      if ('meta_data' in source) line.meta_data = redactMeta(ctx, listedMeta(ctx, source.meta_data, () => false), () => false)
      return line
    })
    : []
  out.refunds = Array.isArray(raw.refunds) ? raw.refunds.map((r, i) => ({ id: id * 10 + i, reason: '', total: decimalField((r as { total?: unknown }).total ?? '0', {}, ctx) })) : []
  return out as unknown as WcFullOrder
}

/** The top-level fields the import's order type names. */
const TYPED_TOP_LEVEL = new Set([
  'id', 'parent_id', 'status', 'currency', 'version', 'prices_include_tax', 'date_created', 'date_modified', 'discount_total', 'discount_tax', 'shipping_total', 'shipping_tax', 'cart_tax', 'total', 'total_tax',
  'customer_id', 'order_key', 'billing', 'shipping', 'payment_method', 'payment_method_title', 'transaction_id', 'customer_ip_address', 'customer_user_agent', 'created_via', 'customer_note', 'date_completed', 'date_paid',
  'cart_hash', 'number', 'meta_data', 'line_items', 'tax_lines', 'shipping_lines', 'fee_lines', 'coupon_lines', 'refunds', 'payment_url', 'is_editable', 'needs_payment', 'needs_processing',
  'date_created_gmt', 'date_modified_gmt', 'date_completed_gmt', 'date_paid_gmt', 'currency_symbol',
])

/** Whole strings the redactor writes itself, and the closed words it lets through: none of them says anything about a person. */
const OWN_WORDS: readonly RegExp[] = [
  /^(Customer|Recorded\d+|1 Fixture Street|Fixtureville|FX1 1AA|Recorded customer note|Payment|hash|000000|0\.0\.0\.0|GET-only)$/,
  /^(Recorded product \d+|Shipping|Shipped by FedEx|Fee|Fee \(store credit\)|Tax \d+|TAX-\d+)$/,
  /^((wlr-)?coupon-(line-)?\d+(-STORE_CREDIT)?|rule-label-\d+&?|UNMATCHED\d+)$/,
  /^(redacted(-[A-Za-z0-9_-]+)?|redacted_key|wc_order_recorded\d+|txn-\d+|buyer-[0-9a-f]{10}@example\.invalid|unrecognised_type(_\d+)?|store_credit(_\d+)?)$/,
  /^(percent|fixed_cart|fixed_product|smart_coupon|customer|subscriber|wholesale|other|simple|variable|variation|publish|private|draft|yes|no|true|false)$/,
  /^(duty_flat|uhf|duty_fee|product_level|cart_level|percentage|flat|fixed_price|(wdr_)?(simple|bulk|set|cart|buy_x_get_x|buy_x_get_y)_discount)$/,
  new RegExp(`^${PLUGIN_FX_CONFLICT_TEXT}$`),
]
/** A number or a date, as money, totals and instants are written. */
const NUMBER_OR_DATE: readonly RegExp[] = [/^-?\d{1,7}(\.\d{1,20})?$/, /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})?)?$/]
const words = (list: string): ReadonlySet<string> => new Set(list.split(' '))
/** Fields that hold amounts, ids, quantities, rates or dates: only there is a number or a date not searched. */
const NUMERIC_FIELDS = words(
  'id parent_id number customer_id product_id variation_id quantity price total total_tax subtotal subtotal_tax discount discount_tax ' +
  'discount_total shipping_total shipping_tax cart_tax tax_total shipping_tax_total rate_id rate_percent instance_id amount nominal_amount refund_total store_credit_used version ' +
  'date_created date_modified date_completed date_paid date_created_gmt date_modified_gmt date_completed_gmt date_paid_gmt ' +
  'schemaVersion recordedAt perPage page returned totalHeader totalPagesHeader status droppedMetaEntries')
/** The field names of an order as the store sends it: a name that is one of them says nothing. Any other key of an order is searched. */
const ORDER_FIELDS: ReadonlySet<string> = new Set([
  ...TYPED_TOP_LEVEL, ...TOP_STRUCTURES, ...NUMERIC_FIELDS, ...Object.values(LINE_FIELDS).flatMap((rules) => Object.keys(rules)),
  ...words('first_name last_name company address_1 address_2 city state postcode country email phone meta_data key value code discount_type reason name image src taxes parent_name global_unique_id cogs_value free_shipping store_credit_used'),
  // Names the shop sends that are also surnames (the language plugin's order field, a tax line's).
  ...words('lang compound'),
  // Inside the records that are kept.
  ...words('initial_price discounted_price saved_amount is_free_product applied_rules type applied_in discount_value discount_quantity discount_price by_rates recorded currency'),
])
/** The meta keys a recording can hold: all from closed lists. */
const META_KEYS: ReadonlySet<string> = new Set([...KEPT_ORDER_META, ...KEPT_ITEM_META, ...KEPT_COUPON_META, ...COUPON_RECORDS, ...VAT_NUMBER_META, ...WC_UNMODELLED_CREDIT_META_KEYS, WC_STORE_CREDIT_CONTRIBUTION_META_KEY])
/** The parts of a recording that are the shop's own text, or the recorder's own: no order is read into them. */
const SHOP_PARTS = words('catalogue taxRates shop pages statuses method recordedAt')

/** `whole`: a number where none is expected is compared as a whole. */
type Found = { text: string; whole: boolean }
type Walk = { field: string; inOrder: boolean; amounts: boolean; skus: ReadonlySet<string> }

/** Every value, and every unknown key of an order, that a person's data could be in. JSON text inside a value is opened. */
function searchable(value: unknown, at: Walk, into: Found[]): Found[] {
  const add = (text: string) => {
    if (text === '' || OWN_WORDS.some((shape) => shape.test(text))) return
    const number = NUMBER_OR_DATE.some((shape) => shape.test(text))
    if (number && (at.amounts || NUMERIC_FIELDS.has(at.field))) return
    into.push({ text: text.toLowerCase(), whole: number })
  }
  if (typeof value === 'string') {
    if (value.startsWith('[') || value.startsWith('{')) {
      try { return searchable(JSON.parse(value), at, into) } catch { /* text that is not JSON: searched as it is */ }
    }
    // An order line's SKU that is a product's SKU is the shop's text.
    if (!(at.field === 'sku' && at.skus.has(value))) add(value)
  } else if (typeof value === 'number') add(String(value))
  else if (Array.isArray(value)) {
    for (const entry of value) searchable(entry, at, into)
  } else if (isPlainObject(value)) {
    const metaKey = typeof value.key === 'string' && META_KEYS.has(value.key)
    for (const [name, entry] of Object.entries(value)) {
      if (at.inOrder && !ORDER_FIELDS.has(name) && !OWN_WORDS.some((shape) => shape.test(name)) && !/^\d{1,7}$/.test(name)) into.push({ text: name.toLowerCase(), whole: false })
      if (metaKey && name === 'key') continue
      searchable(entry, { ...at, field: name, inOrder: at.inOrder || name === 'orders', amounts: at.amounts || (metaKey && name === 'value') }, into)
    }
  }
  return into
}

/** The SKUs of the recording's own catalogue. */
function catalogueSkus(recording: Record<string, unknown>): Set<string> {
  const shop = isPlainObject(recording.shop) ? recording.shop : {}
  const map = isPlainObject(shop.catalogueMap) ? shop.catalogueMap : {}
  const entries = [recording.catalogue, shop.parents, map.products].flatMap((list) => (Array.isArray(list) ? (list as { sku?: unknown }[]) : []))
  return new Set(entries.flatMap((entry) => (typeof entry?.sku === 'string' && entry.sku !== '' ? [entry.sku] : [])))
}

/** Replaces every order line SKU that no product of the catalogue has: what only an order says can be a customer's text. */
export function closeOrderSkus(ctx: RedactionContext, orders: readonly WcFullOrder[], known: ReadonlySet<string>): void {
  for (const line of orders.flatMap((order) => order.line_items)) {
    if (line.sku && !known.has(line.sku)) line.sku = `redacted-sku-${hashed(ctx, 'sku', line.sku)}`
  }
}

const escaped = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * Throws when a personal value seen while redacting is still in the recording, as a whole word of what an order gave. The message names the
 * kind of field, never the value.
 */
export function assertNoPersonalData(ctx: RedactionContext, serialised: string): void {
  let parsed: unknown = serialised
  try { parsed = JSON.parse(serialised) } catch { /* not JSON: searched as one text */ }
  const recording = isPlainObject(parsed) && 'schemaVersion' in parsed && Array.isArray(parsed.orders) ? parsed : null
  const from = recording ? Object.fromEntries(Object.entries(recording).filter(([name]) => !SHOP_PARTS.has(name))) : parsed
  const strings = typeof from === 'string' ? [{ text: from.toLowerCase(), whole: false }]
    : searchable(from, { field: '', inOrder: false, amounts: false, skus: recording ? catalogueSkus(recording) : new Set() }, [])
  const found = (needle: string, inWord: string) => {
    const word = new RegExp(`(?<![${inWord}])${escaped(needle)}(?![${inWord}])`, 'u')
    return strings.some(({ text, whole }) => (whole ? text === needle : word.test(text)))
  }
  // The longest first: the message then names the most telling field.
  for (const needle of [...ctx.personal].sort((a, b) => b.length - a.length)) {
    // The scan errs on the side of refusing: a name that is also a public word cannot be told apart here.
    if (found(needle.toLowerCase(), '\\p{L}\\p{N}')) throw new Error(`personal data survived redaction (field kind: ${ctx.kinds.get(needle) ?? 'unknown'}; refusing to store the recording)`)
  }
  // An underscore is part of a word here: a code such as "flat" is otherwise found inside "flat_rate".
  for (const code of ctx.couponCodes) {
    if (found(code, '\\p{L}\\p{N}_')) throw new Error('a coupon code survived redaction (refusing to store the recording)')
  }
}

/** Whether a directory, symlinks followed, lies inside any git work tree. One that does not exist yet is judged by the nearest that does. */
export function insideGitWorkTree(directory: string): boolean {
  let current = path.resolve(directory)
  while (!existsSync(current) && path.dirname(current) !== current) current = path.dirname(current)
  for (current = realpathSync(current); ; current = path.dirname(current)) {
    if (existsSync(path.join(current, '.git'))) return true
    if (path.dirname(current) === current) return false
  }
}

/** What schema 2 records of a product or variation beside what schema 1 did: enough to price it offline. Shop's base-currency prices. */
export type RecordedProductDetail = {
  parentId: number
  regularPrice: string | null; salePrice: string | null; saleFrom: string | null; saleTo: string | null; modifiedAt: string | null
  categoryIds: string[]
  weight: string | null; length: string | null; width: string | null; height: string | null
  hsCode: string | null; countryOfOrigin: string | null
  taxClass: string; shippingClass: string | null
}
export type RecordedShop = {
  catalogueMap: WooCatalogueRead
  rules: Record<string, unknown>[]
  coupons: { code: string; row: Record<string, unknown> }[]
  /** Placeholder customer id to the roles of the closed list. */
  customerRoles: Record<string, string[]>
  /** The parents of the recorded variations, apart from `catalogue`: the import rehearsal makes a product of every entry of that. */
  parents: RecordedCatalogueEntry[]
  /** Shop ids of products and variations the orders name and the shop answered 404 for. */
  deletedProducts?: string[]
}

const isAmountText = (value: unknown): value is string => typeof value === 'string' && DECIMAL_SHAPE.test(value)
/** An amount of the shop: the text of it, null where the shop holds nothing, and a word nothing reads as a number where it holds something else. */
const amountOrNull = (value: unknown): string | null => (value === undefined || value === null || value === '' ? null : isDecimal(value) ? String(value).trim() : 'redacted')
const dateOrNull = (value: unknown): string | null => (value === undefined || value === null || value === '' ? null : matching(value, DATE_SHAPE) ? (value as string) : 'redacted')
const idText = (value: unknown): string | null => (/^[1-9]\d{0,17}$/.test(String(value)) ? String(value) : null)

/** One product or variation as the REST API answered it, rebuilt field by field. No name, description or meta value is taken. */
export function recordedCatalogueEntry(ctx: RedactionContext, ids: { productId: number; variationId: number }, raw: unknown): RecordedCatalogueEntry {
  const r = (isPlainObject(raw) ? raw : {}) as Record<string, unknown>
  const dimensions = isPlainObject(r.dimensions) ? r.dimensions : {}
  const customs = extractWcCustomsFields(r as WcCustomsSource)
  const slug = (value: unknown) => (matching(value, SLUG_SHAPE) ? (value as string) : null)
  return {
    productId: ids.productId, variationId: ids.variationId,
    sku: redactSku(ctx, String(r.sku ?? '')),
    type: slug(r.type) ?? (ids.variationId ? 'variation' : 'simple'),
    status: slug(r.status) ?? '',
    virtual: typeof r.virtual === 'boolean' ? r.virtual : null, // not answered is not known, never "physical"
    parentId: ids.variationId ? ids.productId : 0,
    regularPrice: amountOrNull(r.regular_price), salePrice: amountOrNull(r.sale_price),
    saleFrom: dateOrNull(r.date_on_sale_from_gmt), saleTo: dateOrNull(r.date_on_sale_to_gmt), modifiedAt: dateOrNull(r.date_modified_gmt),
    categoryIds: (Array.isArray(r.categories) ? r.categories : []).flatMap((category) => idText((category as { id?: unknown }).id) ?? []),
    weight: amountOrNull(r.weight), length: amountOrNull(dimensions.length), width: amountOrNull(dimensions.width), height: amountOrNull(dimensions.height),
    hsCode: customs.hsCode, countryOfOrigin: matching(customs.countryOfOrigin, /^[A-Z]{2}$/) ? customs.countryOfOrigin : null,
    taxClass: slug(r.tax_class) ?? '', shippingClass: slug(r.shipping_class),
  }
}

/** The helper's catalogue structure: ids only, but for the SKU, which gets the same replacement as on the order lines. */
export function redactShopCatalogue(ctx: RedactionContext, read: WooCatalogueRead): WooCatalogueRead {
  return { ...read, products: read.products.map((product) => ({ ...product, sku: product.sku === null ? null : redactSku(ctx, product.sku) })) }
}

const RULE_TEXT_SHAPES: readonly RegExp[] = [DECIMAL_SHAPE, SKU_SHAPE, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/]
const ruleText = (value: string): string => (value === '' || RULE_TEXT_SHAPES.some((shape) => shape.test(value)) ? value : 'redacted')

/**
 * A rule's JSON column: cart labels and role slugs become their placeholder, SKUs their replacement, and any other text that is not an identifier
 * is blanked. A label the shop reads as empty ('' or '0') stays as it is.
 */
function redactRuleValue(ctx: RedactionContext, value: unknown, key: string, skus: boolean): Json {
  if (typeof value === 'string') {
    if (key === 'cart_label') {
      const original = normaliseWcCouponCode(value)
      return original === '' || original === '0' ? original : labelPlaceholder(ctx, original)
    }
    return skus ? redactSku(ctx, value) : ruleText(value)
  }
  if (Array.isArray(value)) return value.map((entry) => redactRuleValue(ctx, entry, key, skus))
  if (isPlainObject(value)) {
    const sku = value.type === 'product_sku'
    if (value.type === 'user_role' && isPlainObject(value.options)) {
      const { value: roles, ...options } = value.options
      const list = Array.isArray(roles) ? roles : isPlainObject(roles) ? Object.values(roles) : null
      return {
        type: 'user_role',
        options: {
          ...(redactRuleValue(ctx, options, 'options', skus) as Record<string, Json>),
          value: list ? list.map((slug) => (typeof slug === 'string' && slug !== '' ? rolePlaceholder(ctx, slug) : placeholderOfType(slug))) : placeholderOfType(roles),
        },
      }
    }
    return Object.fromEntries(Object.entries(value).filter(([name]) => name !== '__proto__').map(([name, entry]) => [
      /^[A-Za-z0-9_-]{1,64}$/.test(name) ? name : 'redacted_key',
      redactRuleValue(ctx, entry, name, (sku && name === 'value') || (skus && name !== 'type' && name !== 'method')),
    ]))
  }
  return value === null || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value)) ? value : placeholderOfType(value)
}

/** The helper's discount rule rows. Call BEFORE the orders are redacted: a virtual coupon line of an order is named by a rule's cart label. */
export function redactRuleRows(ctx: RedactionContext, rows: readonly unknown[]): Record<string, unknown>[] {
  return rows.map((row) => {
    const { cart_title: title, ...columns } = row as Record<string, unknown>
    const out = Object.fromEntries(Object.entries(columns).map(([column, value]) => {
      if (typeof value !== 'string') return [column, redactRuleValue(ctx, value, column, false)]
      const { parsed, write } = readJsonValue(value)
      return [column, parsed !== null && typeof parsed === 'object' ? write(redactRuleValue(ctx, parsed, column, false)) : ruleText(value)]
    }))
    if (typeof title === 'string') labelByTitle(ctx, out, normaliseWcCouponCode(title))
    return out
  })
}

/**
 * Where a cart rule shows no label, the shop names its coupon by the rule's title: the title's placeholder stands as the label, so the rule and
 * the order line carry the same one.
 */
function labelByTitle(ctx: RedactionContext, row: Record<string, unknown>, title: string): void {
  if (title === '') return
  for (const column of ['product_adjustments', 'bulk_adjustments']) {
    const { parsed, write } = readJsonValue(row[column])
    if (!isPlainObject(parsed) || !['1', 1, true].includes(parsed.apply_as_cart_rule as string)) continue
    if (['', '0'].includes(String(parsed.cart_label ?? '').trim())) row[column] = write({ ...(parsed as Record<string, Json>), cart_label: labelPlaceholder(ctx, title) })
  }
}

const COUPON_AMOUNTS = ['amount', 'minimum_amount', 'maximum_amount'] as const
const COUPON_ID_LISTS = ['product_ids', 'excluded_product_ids', 'product_categories', 'excluded_product_categories'] as const
const COUPON_FLAGS = ['exclude_sale_items', 'individual_use', 'free_shipping', 'email_restricted', 'other_restrictions'] as const
const COUPON_COUNTS = ['usage_limit', 'usage_count', 'usage_limit_per_user', 'limit_usage_to_x_items'] as const
const CURRENCY_DATA_META = '_coupon_currency_data'

/** Aelia's per-currency amounts, rebuilt; anything else than money in them becomes a word the engine's loader refuses. */
function redactCurrencyData(value: unknown): Json {
  if (value === undefined || value === null || value === '') return ''
  if (Array.isArray(value) && value.length === 0) return []
  if (!isPlainObject(value)) return 'redacted'
  return Object.fromEntries(Object.entries(value).filter(([currency]) => CURRENCY_SHAPE.test(currency)).map(([currency, amounts]) => [
    currency,
    isPlainObject(amounts)
      ? Object.fromEntries(['coupon_amount', 'minimum_amount', 'maximum_amount'].filter((key) => key in amounts).map((key) => [key, amounts[key] === '' || amounts[key] === null ? amounts[key] as Json : isDecimal(amounts[key]) ? amounts[key] as Json : 'redacted']))
      : 'redacted',
  ]))
}

/**
 * The coupon row of `readWooCoupons`, rebuilt from the fields the engine judges a coupon by. No code, description, e-mail address or
 * `used_by`: of an e-mail restriction only THAT there is one. Addresses seen are remembered, so the final scan refuses one that survived.
 */
export function recordedCoupon(ctx: RedactionContext, code: string, row: unknown): { code: string; row: Record<string, unknown> } {
  const r = (isPlainObject(row) ? row : {}) as Record<string, unknown>
  const out: Record<string, unknown> = {}
  const restrictions = isPlainObject(r.email_restrictions) || Array.isArray(r.email_restrictions) ? Object.values(r.email_restrictions) : []
  for (const list of [restrictions, Array.isArray(r.used_by) ? r.used_by : []]) for (const entry of list) noteAndRemember(ctx, entry, 'e-mail')
  out.discount_type = matching(r.discount_type, SLUG_SHAPE) ? r.discount_type : 'redacted'
  for (const field of COUPON_AMOUNTS) out[field] = r[field] === '' || r[field] === null || isAmountText(r[field]) ? r[field] : 'redacted'
  for (const field of ['date_expires_gmt', 'date_modified_gmt'] as const) out[field] = r[field] === '' || r[field] === null || matching(r[field], DATE_SHAPE) ? r[field] : 'redacted'
  for (const field of COUPON_ID_LISTS) out[field] = Array.isArray(r[field]) ? (r[field] as unknown[]).map((id) => (Number.isSafeInteger(id) ? id : 'redacted')) : 'redacted'
  for (const field of COUPON_FLAGS) out[field] = typeof r[field] === 'boolean' ? r[field] : 'redacted'
  for (const field of COUPON_COUNTS) out[field] = r[field] === null || Number.isSafeInteger(r[field]) ? r[field] : 'redacted'
  if (restrictions.length > 0) out.email_restricted = true
  out.meta_data = (Array.isArray(r.meta_data) ? r.meta_data : []).flatMap((entry) => {
    const meta = entry as { key?: unknown; value?: unknown }
    return meta?.key === CURRENCY_DATA_META ? [{ key: CURRENCY_DATA_META, value: redactCurrencyData(meta.value) }] : []
  })
  return { code: codePlaceholder(ctx, code), row: out }
}

const RECORDED_ROLES: ReadonlySet<string> = new Set(['customer', 'subscriber', 'wholesale'])
/** The discount plugin's own word for a guest, in a rule condition. */
const GUEST_ROLE = 'woo_discount_rules_guest'

/** A role slug is a shop's own word and can name a person or a firm: only the closed list is kept, any other has a placeholder. */
function rolePlaceholder(ctx: RedactionContext, slug: string): string {
  if (RECORDED_ROLES.has(slug) || slug === GUEST_ROLE) return slug
  let placeholder = ctx.rolePlaceholders.get(slug)
  if (placeholder === undefined) {
    placeholder = `role-${ctx.rolePlaceholders.size + 1}`
    ctx.rolePlaceholders.set(slug, placeholder)
  }
  return placeholder
}

/** A customer's roles as recorded: the same words and placeholders as the rule conditions. */
export function closedCustomerRoles(ctx: RedactionContext, slugs: readonly string[]): string[] {
  return [...new Set(slugs.map((slug) => rolePlaceholder(ctx, slug)))].sort()
}

export type RecordedCatalogueEntry = { productId: number; variationId: number; sku: string; type: string; status: string; manageStock?: boolean; stockQuantity?: number | null; virtual?: boolean | null } & Partial<RecordedProductDetail>
export type RecordedTaxRate = { id: number; country: string; state: string; rate: string; name: string; class: string; compound: boolean; shipping: boolean; priority: number }

export type WooRecording = {
  schemaVersion: 1 | 2
  recordedAt: string
  /** How the recording was made: GET requests only, with the read-only key. */
  method: 'GET-only'
  statuses: string[]
  perPage: number
  /** What the store answered for each /orders page asked, including the first page past the last. */
  pages: Array<{ page: number; status: number; returned: number; totalHeader: number | null; totalPagesHeader: number | null; errorCode?: string }>
  orders: WcFullOrder[]
  /** How many meta entries of the orders were on no keep list and are not here. */
  droppedMetaEntries?: number
  catalogue: RecordedCatalogueEntry[]
  taxRates: RecordedTaxRate[]
  /** Tax rates of the shop that hold for some postcodes or cities only. They are not in `taxRates`: a rate here has no such limit. */
  limitedTaxRates?: number
  /** Schema 2: the shop's rules, coupons, catalogue structure and roles. */
  shop?: RecordedShop
}

export function validateRecording(value: unknown): WooRecording {
  const v = value as Partial<WooRecording> | null
  if (!v || (v.schemaVersion !== 1 && v.schemaVersion !== WOO_RECORDING_SCHEMA) || v.method !== 'GET-only') throw new Error('not a WooCommerce recording (schemaVersion/method)')
  const shop = v.shop
  if (v.schemaVersion === 2 && (!shop || !Array.isArray(shop.rules) || !Array.isArray(shop.coupons) || !Array.isArray(shop.catalogueMap?.products) || !isPlainObject(shop.customerRoles) || !Array.isArray(shop.parents))) {
    throw new Error('a schema 2 recording is missing its shop part (catalogueMap, rules, coupons, customerRoles, parents)')
  }
  if (!Array.isArray(v.orders) || !Array.isArray(v.pages) || !Array.isArray(v.catalogue) || !Array.isArray(v.taxRates)) throw new Error('recording is missing orders, pages, catalogue or taxRates')
  const ids = new Set<number>()
  for (const order of v.orders) {
    if (typeof order?.id !== 'number' || ids.has(order.id)) throw new Error('recording holds an order with a missing or repeated id')
    ids.add(order.id)
  }
  return v as WooRecording
}

/** The page past the last one, as the real store answered it (the fake replays exactly this). */
export function recordedPastEnd(recording: WooRecording): { status: number; errorCode?: string } | null {
  const last = [...recording.pages].sort((a, b) => b.page - a.page)[0]
  return last ? { status: last.status, errorCode: last.errorCode } : null
}

// ---------------------------------------------------------------------------------------------
// What the recording itself shows (no IMS involved): the payload quirks, as counts.
// ---------------------------------------------------------------------------------------------

export type RecordingCensus = {
  orders: number
  byStatus: Record<string, number>
  byCurrency: Record<string, number>
  guestOrders: number
  guestOrdersWithEmail: number
  distinctBuyerEmails: number
  distinctCustomerIds: number
  lines: number
  linesWithoutSku: number
  linesWithoutProductId: number
  variationLines: number
  /** Lines whose SKU is not in the recorded catalogue. */
  linesSkuNotInCatalogue: number
  /** Money fields that are numbers, not strings (a line's `price`, a store-credit total). */
  numericMoneyFields: Record<string, number>
  pricesIncludeTaxOrders: number
  ordersWithFeeLines: number
  feeLines: number
  ordersWithCouponLines: number
  ordersWithRefundsEmbedded: number
  ordersWithoutTaxLines: number
  shippingLinesWithoutTaxes: number
  distinctOrderMetaKeys: number
  distinctLineMetaKeys: number
  topLevelKeysNotInTheTypedPayload: string[]
  createdVia: Record<string, number>
  taxRateIdsOnOrders: number[]
  taxRateIdsNotInRecordedTable: number[]
}

export function censusRecording(recording: WooRecording): RecordingCensus {
  const count = <K extends string>(into: Record<K, number>, key: K) => { into[key] = (Object.hasOwn(into, key) ? into[key] : 0) + 1 }
  const bySku = new Map(recording.catalogue.filter((c) => c.sku !== '').map((c) => [c.sku, c]))
  const byStatus: Record<string, number> = {}
  const byCurrency: Record<string, number> = {}
  const createdVia: Record<string, number> = {}
  const numeric: Record<string, number> = {}
  const orderMeta = new Set<string>()
  const lineMeta = new Set<string>()
  const extraTop = new Set<string>()
  const buyers = new Set<string>()
  const customers = new Set<number>()
  const rateIds = new Set<number>()
  const known = new Set(recording.taxRates.map((r) => r.id))
  const c = { feeLines: 0, guest: 0, guestEmail: 0, lines: 0, noSku: 0, noProduct: 0, variation: 0, notInCatalogue: 0, includeTax: 0, fee: 0, coupon: 0, refunds: 0, noTax: 0, shipNoTax: 0 }
  for (const order of recording.orders) {
    const o = order as unknown as Record<string, unknown>
    count(byStatus, order.status)
    count(byCurrency, order.currency)
    count(createdVia, String(o.created_via ?? ''))
    for (const key of Object.keys(o)) if (!TYPED_TOP_LEVEL.has(key)) extraTop.add(key)
    const email = String((order.billing as { email?: string }).email ?? '')
    if (order.customer_id === 0) { c.guest += 1; if (email !== '') c.guestEmail += 1 } else customers.add(order.customer_id)
    if (email !== '') buyers.add(email)
    if (order.prices_include_tax) c.includeTax += 1
    if (order.fee_lines.length > 0) c.fee += 1
    c.feeLines += order.fee_lines.length
    if (order.coupon_lines.length > 0) c.coupon += 1
    if (order.refunds.length > 0) c.refunds += 1
    if (order.tax_lines.length === 0) c.noTax += 1
    for (const m of order.meta_data ?? []) orderMeta.add(m.key)
    for (const t of order.tax_lines) rateIds.add(t.rate_id)
    for (const s of order.shipping_lines) {
      if (s.taxes.length === 0) c.shipNoTax += 1
      for (const t of s.taxes) rateIds.add(t.id)
    }
    for (const line of order.line_items) {
      c.lines += 1
      if (!line.sku) c.noSku += 1
      if (!line.product_id) c.noProduct += 1
      if (line.variation_id) c.variation += 1
      if (line.sku && !bySku.has(line.sku)) c.notInCatalogue += 1
      for (const [key, value] of Object.entries(line as unknown as Record<string, unknown>)) if (typeof value === 'number' && ['price', 'cogs_value'].includes(key)) count(numeric, `line.${key}`)
      for (const m of line.meta_data ?? []) lineMeta.add(m.key)
    }
    for (const key of ['store_credit_used']) if (typeof o[key] === 'number') count(numeric, `order.${key}`)
  }
  return {
    orders: recording.orders.length,
    byStatus,
    byCurrency,
    guestOrders: c.guest,
    guestOrdersWithEmail: c.guestEmail,
    distinctBuyerEmails: buyers.size,
    distinctCustomerIds: customers.size,
    lines: c.lines,
    linesWithoutSku: c.noSku,
    linesWithoutProductId: c.noProduct,
    variationLines: c.variation,
    linesSkuNotInCatalogue: c.notInCatalogue,
    numericMoneyFields: numeric,
    pricesIncludeTaxOrders: c.includeTax,
    ordersWithFeeLines: c.fee,
    feeLines: c.feeLines,
    ordersWithCouponLines: c.coupon,
    ordersWithRefundsEmbedded: c.refunds,
    ordersWithoutTaxLines: c.noTax,
    shippingLinesWithoutTaxes: c.shipNoTax,
    distinctOrderMetaKeys: orderMeta.size,
    distinctLineMetaKeys: lineMeta.size,
    topLevelKeysNotInTheTypedPayload: [...extraTop].sort(),
    createdVia,
    taxRateIdsOnOrders: [...rateIds].sort((a, b) => a - b),
    taxRateIdsNotInRecordedTable: [...rateIds].filter((id) => !known.has(id)).sort((a, b) => a - b),
  }
}
