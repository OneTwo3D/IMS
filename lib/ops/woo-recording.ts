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
 *   - order meta values and line-item meta values: replaced by a placeholder of the same JSON type, EXCEPT the allow-listed
 *     keys below, which the import code or the money arithmetic reads and which carry no personal data;
 *   - the order's own id, number and line-item ids: renumbered from a base, so a recording does not name a real order;
 *   - unknown top-level strings: placeholders (a plugin that adds a field cannot leak through it).
 *
 * `assertNoPersonalData` then searches the finished JSON for every personal value it was given and THROWS if one survived,
 * which is what makes the redaction a checked property and not a hope. The one field the search reads differently is the
 * billing / shipping `state`, which is kept on purpose: a county that repeats the city or an address line is not a leak
 * (see `maskPlaceNamesInStates`).
 *
 * A coupon line's `coupon_info` is rebuilt, not copied: the importer needs its discount type to tell a discount from store
 * credit (see `redactCouponInfo`).
 */
import { createHmac, randomBytes } from 'node:crypto'

import { WC_GENUINE_DISCOUNT_TYPES, WC_STORE_CREDIT_DISCOUNT_TYPE } from '../connectors/woocommerce/sync/coupon-classification.ts'
import type { WcFullOrder } from '../connectors/woocommerce/sync/types.ts'

export const WOO_RECORDING_SCHEMA = 1

/** Order-level meta keys whose VALUES are kept: they are money, flags and fee classification the import reads. */
export const KEPT_ORDER_META = new Set([
  '_base_currency_exchange_rate',
  '_order_total_base_currency', '_order_tax_base_currency', '_order_shipping_base_currency', '_order_shipping_tax_base_currency',
  '_cart_discount_base_currency', '_cart_discount_tax_base_currency',
  '_cogs_total_value_order_currency',
  '_wclc_tax_component', '_wclc_duty_component', '_wclc_handling_component', '_wclc_eas_fees_folded',
  '_o3d_ioss_status', '_o3d_ioss_reason',
  'is_vat_exempt', 'is_gift',
])
/** Line / shipping / fee meta keys whose values are kept. `pa_*` attribute slugs are kept too (see `keepItemMeta`). */
export const KEPT_ITEM_META = new Set([
  '_reduced_stock', '_cogs_value_order_currency',
  '_line_subtotal_base_currency', '_line_subtotal_tax_base_currency', '_line_total_base_currency', '_line_tax_base_currency',
  '_o3d_is_voucher', '_o3d_is_voucher_for',
  '_wclc_fee', '_wclc_fee_kind',
])
const keepItemMeta = (key: string): boolean => KEPT_ITEM_META.has(key) || key.startsWith('pa_')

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
  /** Lower-cased city values, and address lines that read as a bare place name: what a `state` may legitimately repeat. */
  cities: Set<string>
  addressPlaces: Set<string>
  /** Lower-cased values of every OTHER personal field: a value seen here is never excused in a `state`. */
  notPlaces: Set<string>
  orderIdBase: number
  customerIds: Map<number, number>
  emails: Map<string, string>
}

export function newRedactionContext(orderIdBase = 900_000, salt: Buffer = randomBytes(32)): RedactionContext {
  return { salt, personal: new Set(), cities: new Set(), addressPlaces: new Set(), notPlaces: new Set(), orderIdBase, customerIds: new Map(), emails: new Map() }
}

/** An address line with a number or one of these words is a dwelling or a street, never a county. */
const DWELLING_OR_STREET = /\d|\b(house|cottage|flat|apartment|apt|unit|lodge|farm|barn|villa|bungalow|manor|hall|court|road|rd|street|st|lane|ln|avenue|ave|drive|close|way|terrace|crescent|place|mews|row)\b/i

const noteAndRemember = (ctx: RedactionContext, value: unknown, field = ''): void => {
  if (typeof value !== 'string') return
  const trimmed = value.trim()
  // Very short values ("GB", "1", "A") would make the scan meaningless noise; the fields that matter are longer.
  if (trimmed.length < 4) return
  ctx.personal.add(trimmed)
  const lower = trimmed.toLowerCase()
  if (field === 'city' && !/\d/.test(lower)) ctx.cities.add(lower)
  else if ((field === 'address_1' || field === 'address_2') && !DWELLING_OR_STREET.test(lower)) ctx.addressPlaces.add(lower)
  else ctx.notPlaces.add(lower)
}

function hashed(ctx: RedactionContext, kind: string, value: string): string {
  return createHmac('sha256', ctx.salt).update(`${kind}\0${value.trim().toLowerCase()}`).digest('hex').slice(0, 10)
}

function redactAddress(ctx: RedactionContext, address: Record<string, unknown> | undefined, orderId: number): Record<string, unknown> {
  const a = address ?? {}
  for (const key of ['first_name', 'last_name', 'company', 'address_1', 'address_2', 'city', 'postcode', 'phone', 'email']) noteAndRemember(ctx, a[key], key)
  const out: Record<string, unknown> = {
    first_name: 'Customer',
    last_name: `Recorded${orderId}`,
    company: '',
    address_1: a.address_1 ? '1 Fixture Street' : '',
    address_2: '',
    city: a.city ? 'Fixtureville' : '',
    state: typeof a.state === 'string' ? a.state : '',
    postcode: a.postcode ? 'FX1 1AA' : '',
    country: typeof a.country === 'string' ? a.country : '',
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

function redactMeta(ctx: RedactionContext, meta: unknown, kept: (key: string) => boolean): Json[] {
  if (!Array.isArray(meta)) return []
  return meta.map((entry, index) => {
    const m = (entry ?? {}) as { id?: unknown; key?: unknown; value?: unknown }
    const key = typeof m.key === 'string' ? m.key : ''
    return { id: index + 1, key, value: kept(key) ? (m.value as Json) : placeholderOfType(m.value) }
  })
}

/** Top-level order strings that are structure or money and carry no personal data. */
const KEPT_TOP_STRINGS = new Set([
  'status', 'currency', 'version', 'discount_total', 'discount_tax', 'shipping_total', 'shipping_tax', 'cart_tax', 'total', 'total_tax',
  'payment_method', 'payment_method_title', 'created_via', 'date_created', 'date_modified', 'date_completed', 'date_paid',
  'date_created_gmt', 'date_modified_gmt', 'date_completed_gmt', 'date_paid_gmt', 'lang', 'currency_symbol',
])

/** Coupon discount types that are kept verbatim: the ones the importer's classifier knows by name. */
const KEPT_COUPON_TYPES: ReadonlySet<string> = new Set([...WC_GENUINE_DISCOUNT_TYPES, WC_STORE_CREDIT_DISCOUNT_TYPE])

/**
 * `coupon_info` is WooCommerce's `[id, code, discount_type, amount]` (a JSON string). It is REBUILT from those four slots: the coupon id and
 * code are replaced, the type is kept only when the importer knows it (any other text becomes a fixed word that classifies the same way),
 * the amount only when it is a plain non-negative number, and anything after the fourth slot is dropped. A value that is not such an array
 * becomes the ordinary placeholder, which the importer refuses as unreadable.
 */
function redactCouponInfo(value: unknown, couponId: number, code: string): Json {
  let parsed: unknown = value
  if (typeof value === 'string') {
    try { parsed = JSON.parse(value) } catch { return placeholderOfType(value) }
  }
  if (!Array.isArray(parsed) || parsed.length < 3) return placeholderOfType(value)
  const [, , type, amount] = parsed as unknown[]
  const keptType: Json = type === null || type === '' ? type
    : typeof type !== 'string' ? 0
      : KEPT_COUPON_TYPES.has(type) ? type
        : /smart[_ -]?coupon|store[_ -]?credit|gift[_ -]?(?:card|cert)|wallet/i.test(type) ? 'store_credit' : 'unrecognised_type'
  const rebuilt: Json[] = [couponId, code, keptType]
  if (parsed.length > 3) rebuilt.push((typeof amount === 'number' && Number.isFinite(amount) && amount >= 0) || (typeof amount === 'string' && /^\d+(\.\d+)?$/.test(amount)) ? (amount as Json) : 0)
  return typeof value === 'string' ? JSON.stringify(rebuilt) : rebuilt
}

function redactLine<T extends Record<string, unknown>>(line: T, id: number): T {
  const out: Record<string, unknown> = { ...line, id }
  if ('image' in out) out.image = { id: 0, src: '' }
  return out as T
}

/** One order, redacted. `index` numbers it (and its lines) so the recording never names a real order. */
export function redactOrder(ctx: RedactionContext, order: WcFullOrder, index: number): WcFullOrder {
  const raw = order as unknown as Record<string, unknown>
  const id = ctx.orderIdBase + index + 1
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(raw)) {
    if (key === '_links') continue
    if (typeof value === 'string' && !KEPT_TOP_STRINGS.has(key) && !['order_key', 'number', 'customer_ip_address', 'customer_user_agent', 'customer_note', 'transaction_id', 'payment_url', 'cart_hash'].includes(key)) {
      out[key] = value === '' ? '' : `redacted-${key}`
    } else if (value !== null && typeof value === 'object' && !['billing', 'shipping', 'meta_data', 'line_items', 'tax_lines', 'shipping_lines', 'fee_lines', 'coupon_lines', 'refunds'].includes(key)) {
      // An unknown object field (a plugin's own block): keep the shape, drop the content.
      out[key] = placeholderOfType(value)
    } else out[key] = value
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
  out.cart_hash = typeof raw.cart_hash === 'string' && raw.cart_hash !== '' ? 'hash' : ''
  for (const key of ['customer_ip_address', 'customer_user_agent', 'customer_note', 'transaction_id', 'order_key', 'cart_hash', 'payment_url']) noteAndRemember(ctx, raw[key])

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
  out.meta_data = redactMeta(ctx, raw.meta_data, (key) => KEPT_ORDER_META.has(key))

  let nextLineId = id * 100
  const lines = (list: unknown, kind: 'line' | 'shipping' | 'fee' | 'coupon' | 'refund'): Json[] =>
    (Array.isArray(list) ? list : []).map((entry) => {
      const item = redactLine(entry as Record<string, unknown>, (nextLineId += 1)) as Record<string, unknown>
      const rawMeta = item.meta_data
      item.meta_data = redactMeta(ctx, rawMeta, keepItemMeta)
      if (kind === 'coupon') {
        const code = `COUPON${nextLineId}`
        item.code = code
        item.meta_data = (item.meta_data as Array<{ key: string; value: Json }>).map((m, i) =>
          m.key === 'coupon_info' ? { ...m, value: redactCouponInfo((rawMeta as Array<{ value?: unknown }>)[i]?.value, nextLineId, code) } : m)
      }
      if (kind === 'refund') { item.reason = ''; item.refund_total = item.refund_total ?? item.total }
      return item as Json
    })
  out.line_items = lines(raw.line_items, 'line')
  out.shipping_lines = lines(raw.shipping_lines, 'shipping')
  out.fee_lines = lines(raw.fee_lines, 'fee')
  out.coupon_lines = lines(raw.coupon_lines, 'coupon')
  out.tax_lines = Array.isArray(raw.tax_lines) ? raw.tax_lines.map((t, i) => ({ ...(t as Record<string, unknown>), id: id * 10 + i })) : []
  out.refunds = Array.isArray(raw.refunds) ? raw.refunds.map((r, i) => ({ id: id * 10 + i, reason: '', total: (r as { total?: unknown }).total ?? '0' })) : []
  return out as unknown as WcFullOrder
}

/**
 * The billing / shipping `state` is kept in the recording on purpose, and many shoppers type their town or a neighbouring address line there
 * too ("Kent" / "Kent", city "Derby" in "Derbyshire"). So, for the search only, a place name is removed from a `state` - and only when the
 * state holds no digit and none of the other personal values (a name, company, e-mail, phone, postcode, street line). A city is removed where
 * it stands as a word or before "shire"; an address line only when the whole state is that line. Every other field is searched unchanged.
 */
function maskPlaceNamesInStates(ctx: RedactionContext, document: unknown): void {
  const root = document as { orders?: unknown } | null
  const orders = Array.isArray(document) ? document : Array.isArray(root?.orders) ? root.orders : []
  const others = [...ctx.personal].map((v) => v.toLowerCase()).filter((v) => !ctx.cities.has(v) || ctx.notPlaces.has(v))
  for (const order of orders as Array<Record<string, unknown> | null>) {
    for (const side of ['billing', 'shipping']) {
      const address = order?.[side] as { state?: unknown } | null | undefined
      if (!address || typeof address.state !== 'string') continue
      let state = address.state.trim().toLowerCase()
      if (state === '' || /\d/.test(state)) continue
      if (ctx.addressPlaces.has(state) && !ctx.notPlaces.has(state) && !others.some((v) => v !== state && state.includes(v))) {
        address.state = ''
        continue
      }
      if (others.some((v) => state.includes(v))) continue
      for (const city of [...ctx.cities].sort((a, b) => b.length - a.length)) {
        if (ctx.notPlaces.has(city)) continue
        const escaped = city.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        state = state.replace(new RegExp(`(?<!\\p{L})${escaped}(?=shire(?!\\p{L})|(?!\\p{L}))`, 'gu'), ' ')
      }
      address.state = state
    }
  }
}

/** Throws when ANY personal value seen while redacting is still present in the serialised recording. */
export function assertNoPersonalData(ctx: RedactionContext, serialised: string): void {
  let searched = serialised
  try {
    const document: unknown = JSON.parse(serialised)
    maskPlaceNamesInStates(ctx, document)
    searched = JSON.stringify(document)
  } catch {
    // Not JSON: searched as it is, with nothing masked.
  }
  const hay = searched.toLowerCase()
  for (const needle of ctx.personal) {
    // Product catalogue words are not personal, and a customer note or a name that is also a public word cannot be separated here:
    // the scan errs on the side of refusing. A value with a quote, backslash or line break appears ESCAPED in JSON, so both forms are sought.
    const plain = needle.toLowerCase()
    if (hay.includes(plain) || hay.includes(JSON.stringify(plain).slice(1, -1))) throw new Error(`personal data survived redaction (a ${needle.length}-character value; refusing to store the recording)`)
  }
}

export type RecordedCatalogueEntry = { productId: number; variationId: number; sku: string; type: string; status: string; manageStock: boolean; stockQuantity: number | null }
export type RecordedTaxRate = { id: number; country: string; state: string; rate: string; name: string; class: string; compound: boolean; shipping: boolean; priority: number }

export type WooRecording = {
  schemaVersion: 1
  recordedAt: string
  /** How the recording was made: GET requests only, with the read-only key. */
  method: 'GET-only'
  statuses: string[]
  perPage: number
  /** What the store answered for each /orders page asked, including the first page past the last. */
  pages: Array<{ page: number; status: number; returned: number; totalHeader: number | null; totalPagesHeader: number | null; errorCode?: string }>
  orders: WcFullOrder[]
  catalogue: RecordedCatalogueEntry[]
  taxRates: RecordedTaxRate[]
}

export function validateRecording(value: unknown): WooRecording {
  const v = value as Partial<WooRecording> | null
  if (!v || v.schemaVersion !== WOO_RECORDING_SCHEMA || v.method !== 'GET-only') throw new Error('not a WooCommerce recording (schemaVersion/method)')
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

const TYPED_TOP_LEVEL = new Set([
  'id', 'parent_id', 'status', 'currency', 'version', 'prices_include_tax', 'date_created', 'date_modified', 'discount_total', 'discount_tax', 'shipping_total', 'shipping_tax', 'cart_tax', 'total', 'total_tax',
  'customer_id', 'order_key', 'billing', 'shipping', 'payment_method', 'payment_method_title', 'transaction_id', 'customer_ip_address', 'customer_user_agent', 'created_via', 'customer_note', 'date_completed', 'date_paid',
  'cart_hash', 'number', 'meta_data', 'line_items', 'tax_lines', 'shipping_lines', 'fee_lines', 'coupon_lines', 'refunds', 'payment_url', 'is_editable', 'needs_payment', 'needs_processing',
  'date_created_gmt', 'date_modified_gmt', 'date_completed_gmt', 'date_paid_gmt', 'currency_symbol',
])

export function censusRecording(recording: WooRecording): RecordingCensus {
  const count = <K extends string>(into: Record<K, number>, key: K) => { into[key] = (into[key] ?? 0) + 1 }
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
