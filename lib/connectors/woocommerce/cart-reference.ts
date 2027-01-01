/**
 * WHAT THE IMS CART ENGINE READS FROM THE SHOP: discount rules, customer roles, coupons, free-shipping methods, the products that
 * still hold a fixed price in another currency and the structure of its catalogue (products, categories, brands). NO SHOP DATA IS CHANGED: every request is a GET and nothing here has a method parameter
 * (the helper plugin notes each signed read's one-time number in the shop's options table for a short time, and clears old ones).
 *
 * Two transports, both guarded. Rules, roles, the fixed-price list and the catalogue come from the onetwoInventory Helper plugin (1.6.0 or later, installed by the owner; 1.7.0 or later for origins and shipping classes),
 * signed like the incumbents probe over `timestamp \n GET \n path \n nonce` (the roles read: path and `?ids=`) and held to HELPER_READ_ALLOWLIST (aelia-rates.ts). Coupons
 * and shipping zones come from the WooCommerce REST API through the caller's `WooGetPort` (GET only, a short list of paths).
 *
 * This module returns plain data in the shop's own terms; it does not know the cart engine's types (code under lib/ may not import them).
 * A failed or unreadable answer is a failure with a closed code, never an empty result, and no error carries a response body, a URL or
 * a secret. No e-mail address and no coupon code is returned by the coupon read; the plugin passes on the options of a rule condition
 * only for `cart_item_products` and (operator and roles only) `user_role`, so coupon codes and customer data named in other conditions do not leave the shop.
 */

import { createHmac, randomBytes } from 'node:crypto'

import { decodeHtmlEntities } from '@/lib/products/category-name'
import { connectorFetch, type ConnectorFetchOptions } from '@/lib/security/connector-fetch'
import type { WooGetPort } from '@/lib/reconciliation-pack/woo-source'
import { WOO_CODE_VALUE_RE } from '@/lib/reconciliation-pack/woo-transport'
import { CATALOGUE_MAP_PATH, CUSTOMER_ROLES_PATH, CUSTOMER_ROLE_IDS_RE, DISCOUNT_RULES_PATH, FIXED_PRICE_PRODUCTS_PATH, helperReadHopRefusal } from './aelia-rates'
import { validateWooCommerceBaseUrl } from './url-safety'

export { CATALOGUE_MAP_PATH, CUSTOMER_ROLES_PATH, DISCOUNT_RULES_PATH, FIXED_PRICE_PRODUCTS_PATH }

const READ_TIMEOUT_MS = 15_000
/** The catalogue is the one large read (about 8,000 rows). */
const CATALOGUE_TIMEOUT_MS = 60_000

/**
 * The one vocabulary of failures of the reads in this file. The helper reads give it as `code`; the REST reads, which only learn from their
 * port that a request failed, give `unreachable` or `unreadable` as `reason` (the coupon read with the position of the code, `unreadable:2`).
 */
export type ReferenceFailure = 'not_configured' | 'unreachable' | 'unauthorised' | 'unreadable' | 'helper_too_old'
export type ReferenceRead<T> = { ok: true; value: T } | { ok: false; code: ReferenceFailure; transient?: boolean }
type RestFailure = Extract<ReferenceFailure, 'unreachable' | 'unreadable'>

export type CartReferenceDeps = {
  /** Say of a failure that it may pass (a timeout, a broken connection, 429, 5xx). */
  markTransient?: boolean
  /** Test seam: the fetch seam itself. */
  fetchImpl?: typeof connectorFetch
  /** Test seam: the settings. Absent = the stored settings. */
  settings?: { url: string; secret: string }
  env?: ConnectorFetchOptions['env']
  now?: () => number
  nonce?: () => string
}

/** The signature the plugin checks; `path` of the roles read ends in `?ids=<value>`. Exported so a test signs the same way. */
export function signCartReferenceRead(path: string, input: { timestamp: number; nonce: string }, secret: string): string {
  return createHmac('sha256', secret).update(`${input.timestamp}\nGET\n${path}\n${input.nonce}`).digest('hex')
}

const record = (value: unknown): Record<string, unknown> | null => (value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null)
const unreadable = { ok: false, code: 'unreadable' } as const

/** One signed GET; the answer is the `ok: true` object of the route, or a closed code. The product import's reads (product-master-read.ts) use it too. */
export async function helperRead(path: string, query: Readonly<Record<string, string>>, deps: CartReferenceDeps, timeoutMs?: number): Promise<ReferenceRead<Record<string, unknown>>> {
  let url: string
  let secret: string
  try {
    if (deps.settings) ({ url, secret } = deps.settings)
    else {
      // Loaded here, not at the top: the store recorder imports this file and passes `settings`, and must not load the database client.
      const { getSettingValues } = await import('@/lib/settings-store')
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
  // The ids of the roles read, and the page of a paged read, are signed with the path, as the plugin reads them (not URL-encoded).
  const signed = Object.entries(query).map(([name, value]) => `${name}=${value}`).join('&')
  const signedPath = signed === '' ? path : `${path}?${signed}`
  /** A fault that may pass: said only to a caller that asks, which may then read again. */
  const passing = (code: RestFailure) => ({ ok: false as const, code, ...(deps.markTransient && { transient: true }) })
  let res: Response
  try {
    res = await (deps.fetchImpl ?? connectorFetch)(endpoint, {
      method: 'GET',
      headers: { Accept: 'application/json', 'X-OTI-Timestamp': String(timestamp), 'X-OTI-Nonce': nonce, 'X-OTI-Signature': signCartReferenceRead(signedPath, { timestamp, nonce }, secret) },
      signal: AbortSignal.timeout(timeoutMs ?? READ_TIMEOUT_MS),
    }, {
      connectorName: 'WooCommerce',
      // A longer read also needs the transport's own limit raised (30 seconds unless set); everything else of the environment stays.
      env: timeoutMs === undefined ? deps.env : { ...process.env, ...deps.env, CONNECTOR_FETCH_TIMEOUT_MS: String(timeoutMs) },
      refuseRedirects: true, hopGate: (hop) => helperReadHopRefusal(base, hop),
    })
  } catch {
    return passing('unreachable')
  }
  // WordPress answers 404 for a route no installed plugin registers.
  if (res.status === 404) return { ok: false, code: 'helper_too_old' }
  if (res.status === 401 || res.status === 403) return { ok: false, code: 'unauthorised' }
  if (res.status < 200 || res.status > 299) {
    // The plugin says with its own code that it could not read what was asked for (`oti_cart_..._unreadable`); nothing else of the body is kept.
    const code = record(await res.json().catch(() => null))?.code
    const own = typeof code === 'string' && /^oti_(?:cart|pm)_[a-z]+_unreadable$/.test(code) ? 'unreadable' : 'unreachable'
    return res.status === 429 || res.status >= 500 ? passing(own) : { ok: false, code: own }
  }
  let text: string
  // A connection that broke while the answer arrived.
  try { text = await res.text() } catch { return passing('unreadable') }
  let body: unknown
  try { body = JSON.parse(text) } catch { return unreadable }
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
    // Sent only for a cart rule that shows no label: the shop then names its coupon by the title.
    if (typeof row.cart_title === 'string' && row.cart_title !== '') out.cart_title = row.cart_title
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

/** Meta of add-on plugins that limits a coupon where it holds anything but nothing: Perfect Brands, WooCommerce brands. */
const RESTRICTION_LIST_META = new Set(['_pwb_coupon_restriction', '_pwb_coupon_exclude_brands', 'product_brands', 'exclude_product_brands'])
/** Smart Coupons' location restrictions, but the one entry that only says where to look. */
const isLocationMeta = (key: string) => key.startsWith('sa_cbl_') && key !== 'sa_cbl_locations_lookup_in'
const QUANTITY_META = 'wc_sc_product_quantity_restrictions'
const PRICE_OF_PRODUCT_META = 'is_pick_price_of_product'

const isEmptyValue = (value: unknown): boolean => value === '' || value === null || (typeof value === 'object' && Object.keys(value as object).length === 0)

/** Whether any `min` or `max`, at any depth, holds something but nothing or zero. */
function holdsQuantityLimit(value: unknown): boolean {
  if (value === null || typeof value !== 'object') return false
  return Object.entries(value).some(([key, entry]) => (key === 'min' || key === 'max' ? !['', 0, '0', null].includes(entry as string) : holdsQuantityLimit(entry)))
}

/** Whether a coupon meta entry is a restriction the REST fields do not show. A shape that cannot be read counts as one. */
function isOtherRestriction(key: unknown, value: unknown): boolean {
  if (typeof key !== 'string') return false
  if (key === PRICE_OF_PRODUCT_META) return !(value === '' || value === 'no' || value === null)
  // The entry itself is a structure or empty; a lone number or text in its place cannot be read.
  if (key === QUANTITY_META) return !isEmptyValue(value) && (typeof value !== 'object' || holdsQuantityLimit(value))
  return (RESTRICTION_LIST_META.has(key) || isLocationMeta(key)) && !isEmptyValue(value)
}

/**
 * The coupon row without its code, its e-mail addresses and every other meta entry; `other_restrictions` says whether one of those limited it.
 * Null when the answer is not the one asked for.
 */
function reduceCoupon(raw: unknown, code: string): Record<string, unknown> | null {
  const row = record(raw)
  // A missing field is never read as "no restriction".
  if (!row || !COUPON_FIELDS.every((field) => Object.hasOwn(row, field))) return null
  // WordPress stores some characters of a code as HTML entities.
  if (typeof row.code !== 'string' || decodeHtmlEntities(row.code).trim().toLowerCase() !== code.trim().toLowerCase()) return null
  // PHP writes a list with a gap in its keys as an object.
  const restrictions = Array.isArray(row.email_restrictions) ? row.email_restrictions : record(row.email_restrictions)
  if (!restrictions || !Array.isArray(row.meta_data)) return null
  const out: Record<string, unknown> = {}
  for (const field of COUPON_FIELDS) if (field !== 'code' && field !== 'email_restrictions' && field !== 'meta_data') out[field] = row[field]
  out.email_restricted = Object.values(restrictions).length > 0
  out.other_restrictions = row.meta_data.some((entry) => isOtherRestriction(record(entry)?.key, record(entry)?.value))
  out.meta_data = row.meta_data.flatMap((entry) => {
    const meta = record(entry)
    return meta?.key === COUPON_CURRENCY_META ? [{ key: COUPON_CURRENCY_META, value: meta.value }] : []
  })
  return out
}

/**
 * One request per code. `value[i]` belongs to `codes[i]`: null when the shop has no published coupon of that code, else the REST fields of
 * COUPON_FIELDS without `code`, with `email_restricted: boolean` in place of `email_restrictions`, `other_restrictions: boolean` and only
 * the currency entry in `meta_data`. `used_by` is never asked for. All or nothing: the first code that cannot be read fails the call, and the reason names its
 * position (`unreachable:0`, `unreadable:2`), never the code.
 */
export async function readWooCoupons(port: WooGetPort, codes: string[]): Promise<{ ok: true; value: unknown[] } | { ok: false; reason: string }> {
  const value: unknown[] = []
  for (const [index, code] of codes.entries()) {
    const failed = (failure: RestFailure) => ({ ok: false, reason: `${failure}:${index}` }) as const
    // A blank `code` is no filter to WooCommerce: it would answer with every coupon.
    if (code.trim() === '') { value.push(null); continue }
    if (!WOO_CODE_VALUE_RE.test(code)) return failed('unreadable')
    let page: Awaited<ReturnType<WooGetPort['get']>>
    try {
      page = await port.get('coupons', { code, _fields: COUPON_FIELDS.join(',') })
    } catch {
      return failed('unreachable')
    }
    if (!page.ok || page.status !== 200) return failed('unreachable')
    if (!Array.isArray(page.body) || page.body.length > 1) return failed('unreadable')
    if (page.body.length === 0) { value.push(null); continue }
    const coupon = reduceCoupon(page.body[0], code)
    if (!coupon) return failed('unreadable')
    value.push(coupon)
  }
  return { ok: true, value }
}

/**
 * One `free_shipping` method of one zone. Zone 0 (the rest of the world) carries `zoneOrder` 0, but WooCommerce tries it last, after every
 * other zone: do not sort by `zoneOrder` alone.
 */
export type WooFreeShippingRow = { zoneId: string; zoneOrder: number; locations: { type: string; code: string }[]; id: string; title: string; enabled: boolean; requires: string; minAmount: string | null; ignoreDiscounts: boolean }

class Refused extends Error {
  constructor(readonly reason: RestFailure) { super(reason) }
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
  if (!page.ok || page.status !== 200) throw new Refused('unreachable')
  if (!Array.isArray(page.body)) throw new Refused('unreadable')
  return page.body
}

/** A method setting's value; undefined when the method has no such setting. A method with no settings stored has `[]` or `{}`; a missing field is unreadable. */
function methodSetting(settings: unknown, name: string): string | undefined {
  if (Array.isArray(settings) && settings.length === 0) return undefined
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
    return { ok: false, reason: error instanceof Refused ? error.reason : 'unreachable' }
  }
}

const POST_ID_RE = /^[1-9][0-9]{0,17}$/

/**
 * The products and variants of the shop that still hold a fixed price in a currency other than GBP, one row per id and currency; a
 * variant also carries its parent's id. No price is returned. An empty list comes only from a read that succeeded.
 */
export async function fetchWooFixedCurrencyPriceProducts(deps: CartReferenceDeps = {}): Promise<ReferenceRead<{ externalProductId: string; externalParentId: string | null; currency: string }[]>> {
  const read = await helperRead(FIXED_PRICE_PRODUCTS_PATH, {}, deps)
  if (!read.ok) return read
  if (!Array.isArray(read.value.products)) return unreadable
  const rows: { externalProductId: string; externalParentId: string | null; currency: string }[] = []
  for (const raw of read.value.products) {
    const row = record(raw)
    if (!row) return unreadable
    const { id, parent_id: parentId, currency } = row
    if (typeof id !== 'string' || !POST_ID_RE.test(id)) return unreadable
    if (parentId !== null && (typeof parentId !== 'string' || !POST_ID_RE.test(parentId))) return unreadable
    if (typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency)) return unreadable
    rows.push({ externalProductId: id, externalParentId: parentId, currency })
  }
  return { ok: true, value: rows }
}

/** The structure of the shop's catalogue, in the shop's own ids. No name, slug or price. */
export type WooCatalogueRead = {
  defaultLanguage: string | null
  /** Every product and variation that is not in the trash, drafts and private ones too. */
  products: {
    id: string; parentId: string | null; variation: boolean; sku: string | null
    group: string | null // shared by the language copies of one product; null without a translation group
    sellable: boolean // published, and for a variation the parent too
    categoryIds: string[]; brandIds: string[] // the product's own terms; empty on a variation, which has its parent's
    // Helper 1.7.0 and later; absent from an older answer, which is "not known", not "none".
    shippingClass?: string | null // the class slug; a variation without one has its parent's
    originCodes?: string[] // the origin codes of the product (a variation: of its parent); [] where it has no origin
    virtual?: boolean // the product's or variation's own flag
  }[]
  /** Every `group` here and above is the id of one of the copies: the default language's where there is one, else the lowest. */
  categories: { id: string; parentId: string | null; group: string | null }[]
  brands: { id: string; group: string | null }[]
}

const postId = (value: unknown): string => {
  if (typeof value !== 'string' || !POST_ID_RE.test(value)) throw new Refused('unreadable')
  return value
}
const optionalPostId = (value: unknown): string | null => (value === null ? null : postId(value))

/** Rows with unique ids, each `group` the id of a row in the same list. */
function catalogueRows<T extends { id: string; group: string | null }>(value: unknown, read: (row: Record<string, unknown>) => T): { rows: T[]; ids: Set<string> } {
  if (!Array.isArray(value)) throw new Refused('unreadable')
  const rows = value.map((raw) => read(object(raw)))
  const ids = new Set(rows.map((row) => row.id))
  if (ids.size !== rows.length || rows.some((row) => row.group !== null && !ids.has(row.group))) throw new Refused('unreadable')
  return { rows, ids }
}

function catalogueOf(root: Record<string, unknown>): WooCatalogueRead {
  const defaultLanguage = root.default_language === null ? null : text(root.default_language)
  const term = (row: Record<string, unknown>) => ({ id: postId(row.id), group: optionalPostId(row.group) })
  const categories = catalogueRows(root.categories, (row) => ({ ...term(row), parentId: optionalPostId(row.parent_id) }))
  const brands = catalogueRows(root.brands, term)
  const termsOf = (value: unknown, listed: Set<string>): string[] => {
    if (!Array.isArray(value)) throw new Refused('unreadable')
    return value.map((id) => (listed.has(postId(id)) ? (id as string) : refuseCatalogue()))
  }
  const products = catalogueRows(root.products, (row) => {
    if (typeof row.sellable !== 'boolean' || typeof row.variation !== 'boolean') refuseCatalogue()
    const product = {
      ...term(row), parentId: optionalPostId(row.parent_id), variation: row.variation as boolean, sku: row.sku === null ? null : text(row.sku),
      sellable: row.sellable as boolean, categoryIds: termsOf(row.category_ids, categories.ids), brandIds: termsOf(row.brand_ids, brands.ids),
      ...(row.shipping_class === undefined ? {} : { shippingClass: row.shipping_class === null ? null : text(row.shipping_class) || refuseCatalogue() }),
      ...(row.origin_codes === undefined ? {} : { originCodes: Array.isArray(row.origin_codes) ? row.origin_codes.map(text) : refuseCatalogue() }),
      ...(row.virtual === undefined ? {} : { virtual: typeof row.virtual === 'boolean' ? row.virtual : refuseCatalogue() }),
    }
    // A variation has its parent's terms and none of its own.
    if (product.variation && product.categoryIds.length + product.brandIds.length > 0) refuseCatalogue()
    return product
  })
  // A shop without products or categories is a read that went wrong: every named id would be ignored and rules would match nothing.
  if (products.rows.length === 0 || categories.rows.length === 0) refuseCatalogue()
  // A parent that is not listed is in the trash; a variation can be sold only under a listed parent that can, so never without one.
  const sellable = new Set(products.rows.filter((row) => row.sellable).map((row) => row.id))
  if (products.rows.some((row) => row.sellable && (row.parentId === null ? row.variation : !sellable.has(row.parentId)))) refuseCatalogue()
  return { defaultLanguage, products: products.rows, categories: categories.rows, brands: brands.rows }
}

function refuseCatalogue(): never {
  throw new Refused('unreadable')
}

/** The whole catalogue structure, or a failure: one bad row refuses the answer. */
export async function fetchWooCatalogueMap(deps: CartReferenceDeps = {}): Promise<ReferenceRead<WooCatalogueRead>> {
  const read = await helperRead(CATALOGUE_MAP_PATH, {}, deps, CATALOGUE_TIMEOUT_MS)
  if (!read.ok) return read
  try {
    return { ok: true, value: catalogueOf(read.value) }
  } catch (error) {
    if (!(error instanceof Refused)) throw error
    return unreadable
  }
}
