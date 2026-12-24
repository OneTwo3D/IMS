/**
 * WHAT THE IMS CART ENGINE READS FROM THE SHOP: discount rules, customer roles, coupons, free-shipping methods and the products that
 * still hold a fixed price in another currency. READ ONLY: every request is a GET and nothing here has a method parameter.
 *
 * Two transports, both guarded. Rules and roles come from the onetwoInventory Helper plugin (1.6.0 or later, installed by the owner),
 * signed like the incumbents probe over `timestamp \n GET \n path \n nonce` and held to HELPER_READ_ALLOWLIST (aelia-rates.ts). Coupons,
 * shipping zones and product meta come from the WooCommerce REST API through the caller's `WooGetPort` (GET only, a short list of paths).
 *
 * This module returns plain data in the shop's own terms; it does not know the cart engine's types (code under lib/ may not import them).
 * A failed or unreadable answer is a failure with a closed code, never an empty result, and no error carries a response body, a URL or
 * a secret. No e-mail address and no coupon code leaves it.
 */

import { createHmac, randomBytes } from 'node:crypto'

import { connectorFetch, type ConnectorFetchOptions } from '@/lib/security/connector-fetch'
import { getSettingValues } from '@/lib/settings-store'
import { createWooPagedReader, type WooGetPort, type WooSourceOptions } from '@/lib/reconciliation-pack/woo-source'
import { WOO_CODE_VALUE_RE } from '@/lib/reconciliation-pack/woo-transport'
import { CUSTOMER_ROLES_PATH, CUSTOMER_ROLE_IDS_RE, DISCOUNT_RULES_PATH, helperReadHopRefusal } from './aelia-rates'
import { validateWooCommerceBaseUrl } from './url-safety'

export { CUSTOMER_ROLES_PATH, DISCOUNT_RULES_PATH }

const READ_TIMEOUT_MS = 15_000

export type ReferenceRead<T> = { ok: true; value: T } | { ok: false; code: 'not_configured' | 'unreachable' | 'unauthorised' | 'unreadable' | 'helper_too_old' }

export type CartReferenceDeps = {
  /** Test seam: the fetch seam itself. */
  fetchImpl?: typeof connectorFetch
  /** Test seam: the settings. Absent = the stored settings. */
  settings?: { url: string; secret: string }
  env?: ConnectorFetchOptions['env']
  now?: () => number
  nonce?: () => string
}

/** The signature the plugin checks. Exported so a test signs the same way. */
export function signCartReferenceRead(path: string, input: { timestamp: number; nonce: string }, secret: string): string {
  return createHmac('sha256', secret).update(`${input.timestamp}\nGET\n${path}\n${input.nonce}`).digest('hex')
}

const record = (value: unknown): Record<string, unknown> | null => (value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null)
const unreadable = { ok: false, code: 'unreadable' } as const

/** One signed GET; the answer is the `ok: true` object of the route, or a closed code. */
async function helperRead(path: string, query: Readonly<Record<string, string>>, deps: CartReferenceDeps): Promise<ReferenceRead<Record<string, unknown>>> {
  let url: string
  let secret: string
  try {
    if (deps.settings) ({ url, secret } = deps.settings)
    else {
      const config = await getSettingValues(['wc_url', 'wc_webhook_secret'])
      url = config.get('wc_url') ?? ''
      secret = config.get('wc_webhook_secret') ?? ''
    }
  } catch {
    return { ok: false, code: 'not_configured' }
  }
  if (!url || !secret) return { ok: false, code: 'not_configured' }
  const validated = validateWooCommerceBaseUrl(url)
  if (!validated.ok) return { ok: false, code: 'not_configured' }

  const base = new URL(validated.normalizedUrl)
  const endpoint = new URL(validated.normalizedUrl.replace(/\/+$/, '') + path)
  for (const [name, value] of Object.entries(query)) endpoint.searchParams.set(name, value)
  const timestamp = Math.floor((deps.now ?? Date.now)() / 1000)
  const nonce = (deps.nonce ?? (() => randomBytes(16).toString('hex')))()
  let res: Response
  try {
    res = await (deps.fetchImpl ?? connectorFetch)(endpoint, {
      method: 'GET',
      headers: { Accept: 'application/json', 'X-OTI-Timestamp': String(timestamp), 'X-OTI-Nonce': nonce, 'X-OTI-Signature': signCartReferenceRead(path, { timestamp, nonce }, secret) },
      signal: AbortSignal.timeout(READ_TIMEOUT_MS),
    }, { connectorName: 'WooCommerce', env: deps.env, refuseRedirects: true, hopGate: (hop) => helperReadHopRefusal(base, hop) })
  } catch {
    return { ok: false, code: 'unreachable' }
  }
  // WordPress answers 404 for a route no installed plugin registers.
  if (res.status === 404) return { ok: false, code: 'helper_too_old' }
  if (res.status === 401 || res.status === 403) return { ok: false, code: 'unauthorised' }
  if (res.status < 200 || res.status > 299) return { ok: false, code: 'unreachable' }
  let body: unknown
  try { body = await res.json() } catch { return unreadable }
  const root = record(body)
  return root && root.ok === true ? { ok: true, value: root } : unreadable
}

/** The columns of a discount rule row that are passed on; the plugin selects the same ones. */
const RULE_COLUMNS = [
  'id', 'enabled', 'deleted', 'exclusive', 'priority', 'apply_to', 'filters', 'conditions', 'product_adjustments', 'cart_adjustments',
  'buy_x_get_x_adjustments', 'buy_x_get_y_adjustments', 'bulk_adjustments', 'set_adjustments', 'other_discounts', 'date_from', 'date_to',
  'usage_limits', 'rule_language', 'additional', 'max_discount_sum', 'discount_type', 'modified_on',
] as const

/**
 * The enabled, not deleted discount rules as rows of the shop's table: the columns above (text, number or null, as the database gives
 * them) and `usage_limit_reached: boolean`, the shop's own test for a rule whose usage limit is used up.
 */
export async function fetchWooDiscountRuleRows(deps: CartReferenceDeps = {}): Promise<ReferenceRead<unknown[]>> {
  const read = await helperRead(DISCOUNT_RULES_PATH, {}, deps)
  if (!read.ok) return read
  if (!Array.isArray(read.value.rules)) return unreadable
  const rows: unknown[] = []
  for (const raw of read.value.rules) {
    const row = record(raw)
    if (!row) return unreadable
    const reached = String(row.usage_limit_reached)
    if (reached !== '0' && reached !== '1') return unreadable
    const out: Record<string, unknown> = {}
    for (const column of RULE_COLUMNS) {
      const value = row[column]
      if (value !== null && typeof value !== 'string' && typeof value !== 'number') return unreadable
      out[column] = value
    }
    rows.push({ ...out, usage_limit_reached: reached === '1' })
  }
  return { ok: true, value: rows }
}

/** Ids cut into comma lists the roles route takes (at most 100 ids and 700 characters each). */
function idLists(ids: readonly number[]): string[] {
  const lists: string[] = []
  let list: string[] = []
  for (const id of ids) {
    if (list.length > 0 && !CUSTOMER_ROLE_IDS_RE.test([...list, String(id)].join(','))) { lists.push(list.join(',')); list = [] }
    list.push(String(id))
  }
  if (list.length > 0) lists.push(list.join(','))
  return lists
}

/** The role slugs of each shop customer, keyed by the customer id. An id the shop does not know has no key. */
export async function fetchWooCustomerRoles(externalCustomerIds: number[], deps: CartReferenceDeps = {}): Promise<ReferenceRead<Record<string, string[]>>> {
  if (!externalCustomerIds.every((id) => Number.isSafeInteger(id) && id > 0)) return unreadable
  const roles: Record<string, string[]> = {}
  for (const ids of idLists([...new Set(externalCustomerIds)])) {
    const read = await helperRead(CUSTOMER_ROLES_PATH, { ids }, deps)
    if (!read.ok) return read
    // PHP writes an empty map as [] unless told otherwise.
    const map = Array.isArray(read.value.roles) && read.value.roles.length === 0 ? {} : record(read.value.roles)
    if (!map) return unreadable
    const asked = new Set(ids.split(','))
    for (const [id, slugs] of Object.entries(map)) {
      if (!asked.has(id) || !Array.isArray(slugs) || !slugs.every((slug): slug is string => typeof slug === 'string')) return unreadable
      roles[id] = slugs
    }
  }
  return { ok: true, value: roles }
}

/** What a coupon read asks for: what the cart engine judges a coupon by, `code` to check the answer and the change time. */
const COUPON_FIELDS = [
  'code', 'discount_type', 'amount', 'date_expires_gmt', 'minimum_amount', 'maximum_amount', 'product_ids', 'excluded_product_ids',
  'product_categories', 'excluded_product_categories', 'exclude_sale_items', 'individual_use', 'free_shipping', 'usage_limit', 'usage_count',
  'usage_limit_per_user', 'limit_usage_to_x_items', 'email_restrictions', 'meta_data', 'date_modified_gmt',
] as const
/** The one coupon meta key passed on: Aelia's per-currency amounts. */
const COUPON_CURRENCY_META = '_coupon_currency_data'

/** The coupon row without its code, its e-mail addresses and every other meta entry; null when the answer is not the one asked for. */
function reduceCoupon(raw: unknown, code: string): Record<string, unknown> | null {
  const row = record(raw)
  // A missing field is never read as "no restriction".
  if (!row || !COUPON_FIELDS.every((field) => Object.hasOwn(row, field))) return null
  if (typeof row.code !== 'string' || row.code.trim().toLowerCase() !== code.trim().toLowerCase()) return null
  if (!Array.isArray(row.email_restrictions) || !Array.isArray(row.meta_data)) return null
  const out: Record<string, unknown> = {}
  for (const field of COUPON_FIELDS) if (field !== 'code' && field !== 'email_restrictions' && field !== 'meta_data') out[field] = row[field]
  out.email_restricted = row.email_restrictions.length > 0
  out.meta_data = row.meta_data.flatMap((entry) => {
    const meta = record(entry)
    return meta?.key === COUPON_CURRENCY_META ? [{ key: COUPON_CURRENCY_META, value: meta.value }] : []
  })
  return out
}

/**
 * One request per code. `value[i]` belongs to `codes[i]`: null when the shop has no published coupon of that code, else the REST fields of
 * COUPON_FIELDS without `code`, with `email_restricted: boolean` in place of `email_restrictions` and only the currency entry in
 * `meta_data`. `used_by` is never asked for.
 */
export async function readWooCoupons(port: WooGetPort, codes: string[]): Promise<{ ok: true; value: unknown[] } | { ok: false; reason: string }> {
  const value: unknown[] = []
  for (const code of codes) {
    // A blank `code` is no filter to WooCommerce: it would answer with every coupon.
    if (code.trim() === '') { value.push(null); continue }
    if (!WOO_CODE_VALUE_RE.test(code)) return { ok: false, reason: 'code_unsendable' }
    const page = await port.get('coupons', { code, _fields: COUPON_FIELDS.join(',') })
    if (!page.ok || page.status !== 200) return { ok: false, reason: 'read_failed' }
    if (!Array.isArray(page.body) || page.body.length > 1) return { ok: false, reason: 'unreadable' }
    if (page.body.length === 0) { value.push(null); continue }
    const coupon = reduceCoupon(page.body[0], code)
    if (!coupon) return { ok: false, reason: 'unreadable' }
    value.push(coupon)
  }
  return { ok: true, value }
}

export type WooFreeShippingRow = { zoneId: string; zoneOrder: number; locations: { type: string; code: string }[]; id: string; title: string; enabled: boolean; requires: string; minAmount: string | null; ignoreDiscounts: boolean }

class Refused extends Error {
  constructor(readonly reason: 'read_failed' | 'unreadable') { super(reason) }
}

function whole(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new Refused('unreadable')
  return value
}

function text(value: unknown): string {
  if (typeof value !== 'string') throw new Refused('unreadable')
  return value
}

function object(value: unknown): Record<string, unknown> {
  const out = record(value)
  if (!out) throw new Refused('unreadable')
  return out
}

/** A shipping zone list: not paged by WooCommerce, so one request gives all of it. */
async function zoneList(port: WooGetPort, path: 'shipping/zones' | `shipping/zones/${number}/${'locations' | 'methods'}`, fields: string): Promise<unknown[]> {
  const page = await port.get(path, { _fields: fields })
  if (!page.ok || page.status !== 200) throw new Refused('read_failed')
  if (!Array.isArray(page.body)) throw new Refused('unreadable')
  return page.body
}

/** A method setting's value; undefined when the method has no such setting. A method with no settings at all has `[]`. */
function methodSetting(settings: unknown, name: string): string | undefined {
  if (settings === undefined || (Array.isArray(settings) && settings.length === 0)) return undefined
  const setting = object(settings)[name]
  return setting === undefined ? undefined : text(object(setting).value)
}

/**
 * The `free_shipping` methods of every shipping zone, zone 0 included. The settings are those the REST API returns, which on this shop are
 * the ones in force (the currency plugin's copy for the base currency). `id` is as the shop writes it on an order (`free_shipping:127`),
 * `minAmount` is GBP, `enabled` is the method's own switch.
 */
export async function readWooFreeShippingMethods(port: WooGetPort): Promise<{ ok: true; value: WooFreeShippingRow[] } | { ok: false; reason: string }> {
  try {
    const zones = new Map<number, number>()
    for (const raw of await zoneList(port, 'shipping/zones', 'id,order')) {
      const zone = object(raw)
      zones.set(whole(zone.id), whole(zone.order))
    }
    if (!zones.has(0)) zones.set(0, 0)
    const rows: WooFreeShippingRow[] = []
    for (const [zoneId, zoneOrder] of zones) {
      const free = (await zoneList(port, `shipping/zones/${zoneId}/methods`, 'instance_id,method_id,title,enabled,order,settings'))
        .map(object)
        .filter((method) => text(method.method_id) === 'free_shipping')
      if (free.length === 0) continue
      const locations = (await zoneList(port, `shipping/zones/${zoneId}/locations`, 'type,code')).map((raw) => {
        const location = object(raw)
        return { type: text(location.type), code: text(location.code) }
      })
      for (const method of free) {
        if (typeof method.enabled !== 'boolean') throw new Refused('unreadable')
        rows.push({
          zoneId: String(zoneId), zoneOrder, locations,
          id: `free_shipping:${whole(method.instance_id)}`, title: text(method.title), enabled: method.enabled,
          requires: methodSetting(method.settings, 'requires') ?? '',
          minAmount: methodSetting(method.settings, 'min_amount') ?? null,
          ignoreDiscounts: methodSetting(method.settings, 'ignore_discounts') === 'yes',
        })
      }
    }
    return { ok: true, value: rows }
  } catch (error) {
    return { ok: false, reason: error instanceof Refused ? error.reason : 'read_failed' }
  }
}

/** The currency switcher's product meta keys that hold a fixed price per currency (products, then variants). */
const FIXED_PRICE_META: ReadonlySet<string> = new Set(['_regular_currency_prices', '_sale_currency_prices', 'variable_regular_currency_prices', 'variable_sale_currency_prices'])
const SHOP_BASE_CURRENCY = 'GBP'
/** Product meta is large, so fewer rows a page than the reconciliation walks; variants need one walk per parent, so a larger budget. */
const FIXED_PRICE_WALK: WooSourceOptions = { perPage: 50, budget: 3000 }

/** The currencies other than GBP with a non-empty price in one meta value (a map, or its JSON text). Throws on any other shape. */
function pricedCurrencies(value: unknown): string[] {
  let map: unknown = value
  if (typeof value === 'string') {
    if (value.trim() === '') return []
    map = JSON.parse(value)
  }
  if (map === null || (Array.isArray(map) && map.length === 0)) return []
  return Object.entries(object(map)).flatMap(([currency, price]) => {
    if (price === null || (typeof price === 'string' && price.trim() === '')) return []
    if (!/^[A-Z]{3}$/.test(currency) || (typeof price !== 'string' && typeof price !== 'number')) throw new Refused('unreadable')
    return currency === SHOP_BASE_CURRENCY ? [] : [currency]
  })
}

type PricedRecord = { id: string; currencies: string[]; variations: number[] }

/** Reduces a product or variant to its id, the currencies it is priced in and its variant ids: no price is kept. */
function parsePricedRecord(raw: unknown): PricedRecord {
  const row = object(raw)
  const id = whole(row.id)
  if (id === 0 || !Array.isArray(row.meta_data)) throw new Refused('unreadable')
  const currencies = new Set<string>()
  for (const entry of row.meta_data) {
    const meta = object(entry)
    if (FIXED_PRICE_META.has(text(meta.key))) for (const currency of pricedCurrencies(meta.value)) currencies.add(currency)
  }
  const variations = row.variations ?? []
  if (!Array.isArray(variations)) throw new Refused('unreadable')
  return { id: String(id), currencies: [...currencies].sort(), variations: variations.map(whole) }
}

/** The products and variants of the shop that still hold a fixed price in a currency other than GBP, one row per id and currency. */
export async function readWooFixedCurrencyPriceProducts(port: WooGetPort, options: WooSourceOptions = {}): Promise<{ ok: true; value: { externalProductId: string; currency: string }[] } | { ok: false; reason: string }> {
  const read = createWooPagedReader(port, { ...FIXED_PRICE_WALK, ...options })
  const products = await read('products', { status: 'any', _fields: 'id,variations,meta_data' }, parsePricedRecord)
  if (!products.ok) return { ok: false, reason: products.reason }
  const found = [...products.rows]
  for (const parent of products.rows) {
    if (parent.variations.length === 0) continue
    const variants = await read(`products/${Number(parent.id)}/variations`, { status: 'any', _fields: 'id,meta_data' }, parsePricedRecord)
    if (!variants.ok) return { ok: false, reason: variants.reason }
    found.push(...variants.rows)
  }
  return { ok: true, value: found.flatMap((product) => product.currencies.map((currency) => ({ externalProductId: product.id, currency }))) }
}
