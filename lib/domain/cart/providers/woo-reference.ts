import { readAeliaRatesFromWc, type AeliaRatesReadDeps } from '@/lib/connectors/woocommerce/aelia-rates'
import {
  fetchWooCustomerRoles,
  fetchWooDiscountRuleRows,
  fetchWooFixedCurrencyPriceProducts,
  readWooCoupons,
  type CartReferenceDeps,
  type WooFreeShippingRow,
} from '@/lib/connectors/woocommerce/cart-reference'
import { parseAeliaRatesPayload } from '@/lib/currencies/aelia-ingest'
import { toDecimal } from '@/lib/domain/math/decimal'
import type { WooGetPort } from '@/lib/reconciliation-pack/woo-source'
import type { FreeShippingFact, FreeShippingMethod } from '../quote/free-shipping'
import type { CouponFact, QuoteInput, UnsupportedCouponWhy } from '../quote/types'
import { parseWooRules, type RuleRefusal, type WooIdMaps } from '../rules/parse-woo-rules'
import type { RulesFact } from '../rules/types'

/**
 * THE SHOP'S REFERENCE DATA AS QUOTE FACTS. Each source reads when it is called, holds the answer in memory only and writes nothing.
 * A read that fails is never an empty answer. Nothing here logs; no coupon code or e-mail address is put into a result.
 */

// --- Discount rules ---

/**
 * `maps` comes from `wooCatalogueSource` (woo-catalogue.ts) and is asked for once per read, here as in every source below, so none keeps a stale one.
 * The returned function takes the quote's `pricedAt` as `at`: it decides which rules are left out as already over, and the engine judges the
 * rest at that same instant.
 */
export function wooRulesSource(deps: { maps: () => Promise<WooIdMaps>; read?: CartReferenceDeps; rows?: () => ReturnType<typeof fetchWooDiscountRuleRows> }): (at: Date) => Promise<RulesFact> {
  return async (at) => {
    const failed = (why: RuleRefusal): RulesFact => ({ ok: false, unsupported: [{ ruleId: '*', why }] })
    let rows: Awaited<ReturnType<typeof fetchWooDiscountRuleRows>>
    try {
      rows = await (deps.rows ? deps.rows() : fetchWooDiscountRuleRows(deps.read))
    } catch {
      return failed('rules_unreadable')
    }
    if (!rows.ok) return failed('rules_unreadable')
    let maps: WooIdMaps
    try {
      maps = await deps.maps()
    } catch {
      return failed('maps_unreadable')
    }
    try {
      return parseWooRules(rows.value, maps, at)
    } catch {
      return failed('rules_unreadable')
    }
  }
}

// --- Coupons ---

export type CouponIdMaps = Pick<WooIdMaps, 'productIdByExternal' | 'categoryIdByExternal' | 'sellableProductIds'>
type FoundCoupon = Extract<CouponFact, { state: 'found' }>

const KINDS: Record<string, FoundCoupon['kind']> = { percent: 'percent', fixed_cart: 'fixed_cart', fixed_product: 'fixed_product', smart_coupon: 'store_credit' }
const LOYALTY_PREFIX = 'wlr-'
const CURRENCY_META = '_coupon_currency_data'
const DECIMAL_RE = /^\d+(\.\d+)?$/

class Unsupported extends Error {
  override readonly name = 'Unsupported'
  constructor(readonly why: UnsupportedCouponWhy = 'other') { super(why) }
}
function unsupported(why?: UnsupportedCouponWhy): never { throw new Unsupported(why) }

type Obj = Record<string, unknown>
const isObject = (value: unknown): value is Obj => value !== null && typeof value === 'object' && !Array.isArray(value)

const decimalText = (value: unknown): string => (typeof value === 'string' && DECIMAL_RE.test(value) ? value : unsupported())

/** Nothing stored is null, never ''. */
const optionalAmount = (value: unknown): string | null => (value === undefined || value === null || value === '' ? null : decimalText(value))

/** A spend limit of 0 is no limit. */
function spendLimit(value: unknown): string | null {
  const text = optionalAmount(value)
  return text !== null && toDecimal(text).gt(0) ? text : null
}

const flag = (value: unknown): boolean => (typeof value === 'boolean' ? value : unsupported())

function gmtInstant(value: unknown): string | null {
  if (value === null || value === '') return null
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(value) || Number.isNaN(Date.parse(`${value}Z`))) unsupported()
  return new Date(`${value as string}Z`).toISOString()
}

/** The entries of a restriction as shop ids; anything that is no id cannot be judged. */
function shopIds(list: unknown): string[] {
  if (!Array.isArray(list)) unsupported()
  return (list as unknown[]).map((id) => (/^[1-9]\d{0,17}$/.test(String(id)) ? String(id) : unsupported()))
}

/**
 * The IMS products of a restriction. A product the shop does not list or cannot sell can be in no basket and is left out; a sellable one the
 * IMS does not hold is a missing link and cannot be.
 */
function mappedProducts(list: unknown, maps: CouponIdMaps): string[] {
  const ids = shopIds(list).flatMap((id) => maps.productIdByExternal.get(id) ?? (maps.sellableProductIds.has(id) ? unsupported() : []))
  return [...new Set(ids)]
}

/** The canonical term ids of a restriction; a term in no list matches nothing in the shop and is left out. */
const mappedTerms = (list: unknown, map: Map<string, string>): string[] => [...new Set(shopIds(list).flatMap((id) => map.get(id) ?? []))]

/**
 * A list that restricts what the coupon applies to. Empty means "no restriction" to the engine, so one that named something and has nothing
 * left, a coupon that applies to no basket, is unsupported instead. An emptied exclusion list just excludes nothing.
 */
function including(list: unknown, mapped: string[]): string[] {
  return mapped.length === 0 && (list as unknown[]).length > 0 ? unsupported() : mapped
}

/** Aelia's own amounts per currency. The entry of the shop's base currency is not used: there the coupon's own amount counts. */
function perCurrency(metaData: unknown): FoundCoupon['perCurrency'] {
  const meta = Array.isArray(metaData) ? metaData.find((entry) => isObject(entry) && entry.key === CURRENCY_META) as Obj | undefined : unsupported()
  const value = meta?.value
  if (value === undefined || value === null || value === '' || (Array.isArray(value) && value.length === 0)) return {}
  if (!isObject(value)) unsupported()
  const out: FoundCoupon['perCurrency'] = {}
  for (const [currency, amounts] of Object.entries(value as Obj)) {
    if (currency === 'GBP') continue
    if (!/^[A-Z]{3}$/.test(currency) || !isObject(amounts)) unsupported()
    const row = amounts as Obj
    // Only an empty value falls back to the converted GBP limit: a stored "0" is this currency's own "no limit".
    out[currency] = { amount: optionalAmount(row.coupon_amount), minimumSpend: optionalAmount(row.minimum_amount), maximumSpend: optionalAmount(row.maximum_amount) }
  }
  return out
}

/** The fields of a coupon the loaders take, from the reduced row of `readWooCoupons`. Throws where the engine cannot express it. */
function couponOf(index: number, code: string, row: unknown, maps: CouponIdMaps): FoundCoupon {
  if (!isObject(row)) unsupported()
  const coupon = row as Obj
  const type = coupon.discount_type
  const kind = typeof type === 'string' && Object.hasOwn(KINDS, type) ? KINDS[type]! : unsupported('discount_type')
  const set = (value: unknown) => value !== null && value !== 0
  if (set(coupon.limit_usage_to_x_items)) unsupported('item_limit')
  if (set(coupon.usage_limit_per_user)) unsupported('per_user_limit')
  if (flag(coupon.other_restrictions)) unsupported('other') // a limit an add-on plugin keeps in coupon meta
  const { usage_limit: limit, usage_count: used } = coupon
  if (set(limit) && (typeof limit !== 'number' || typeof used !== 'number')) unsupported()
  return {
    index, state: 'found', kind,
    amount: decimalText(coupon.amount),
    expiresAt: gmtInstant(coupon.date_expires_gmt),
    minimumSpend: spendLimit(coupon.minimum_amount),
    maximumSpend: spendLimit(coupon.maximum_amount),
    productIds: including(coupon.product_ids, mappedProducts(coupon.product_ids, maps)),
    excludedProductIds: mappedProducts(coupon.excluded_product_ids, maps),
    categoryIds: including(coupon.product_categories, mappedTerms(coupon.product_categories, maps.categoryIdByExternal)),
    excludedCategoryIds: mappedTerms(coupon.excluded_product_categories, maps.categoryIdByExternal),
    excludeSaleItems: flag(coupon.exclude_sale_items),
    individualUse: flag(coupon.individual_use),
    freeShipping: flag(coupon.free_shipping),
    origin: code.trim().toLowerCase().startsWith(LOYALTY_PREFIX) ? 'loyalty' : 'ordinary',
    perCurrency: perCurrency(coupon.meta_data),
    usageLimitReached: set(limit) && (used as number) >= (limit as number),
    emailRestricted: flag(coupon.email_restricted),
    modifiedAt: gmtInstant(coupon.date_modified_gmt),
  }
}

export function wooCouponsSource(port: WooGetPort, maps: () => Promise<CouponIdMaps>): (codes: string[]) => Promise<CouponFact[]> {
  return async (codes) => {
    const read = await readWooCoupons(port, codes)
    // The reader is all or nothing: a code that could not be read leaves every code unjudged, which makes the quote incomplete.
    if (!read.ok) return codes.map((_, index) => ({ index, state: 'unsupported', why: 'not_readable' }))
    let ids: CouponIdMaps | null
    try {
      ids = await maps()
    } catch {
      ids = null
    }
    return couponFactsOf(codes, read.value, ids)
  }
}

/** The facts of codes whose reduced rows (`readWooCoupons`) are at hand: null is a code the shop has no coupon for, null `ids` maps that could not be read. */
export function couponFactsOf(codes: string[], rows: readonly unknown[], ids: CouponIdMaps | null): CouponFact[] {
  return codes.map((code, index): CouponFact => {
    const row = rows[index]
    if (row === null) return { index, state: 'not_found' }
    if (!ids) return { index, state: 'unsupported', why: 'not_readable' }
    try {
      return couponOf(index, code, row, ids)
    } catch (error) {
      if (!(error instanceof Unsupported)) throw error
      return { index, state: 'unsupported', why: error.why }
    }
  })
}

// --- Customer roles ---

/** The shop ids of an IMS customer. */
async function linkedCustomerIds(customerId: string): Promise<number[]> {
  const { db } = await import('@/lib/db')
  const links = await db.shoppingCustomerLink.findMany({ where: { customerId, connector: 'woocommerce' }, select: { externalCustomerId: true } })
  return links.map((link) => Number(link.externalCustomerId))
}

/**
 * The shop's role slugs of a quote's customer. A guest has none to read (the rules step knows the guest role itself). A customer whose roles
 * are not known (no single shop account, or a failed read) throws: an empty list would satisfy every "is not" condition.
 */
export function wooRolesSource(deps: { read?: CartReferenceDeps; externalIds?: (customerId: string) => Promise<number[]> } = {}): (customer: QuoteInput['customer']) => Promise<string[]> {
  return async (customer) => {
    if (customer.kind === 'guest') return []
    const ids = await (deps.externalIds ?? linkedCustomerIds)(customer.customerId)
    if (ids.length !== 1) throw new Error('woo_roles_no_single_account')
    const read = await fetchWooCustomerRoles(ids, deps.read)
    if (!read.ok) throw new Error(`woo_roles_${read.code}`)
    const roles = read.value[String(ids[0])]
    if (!roles) throw new Error('woo_roles_unknown_account')
    return roles
  }
}

// --- Fixed prices the shop still holds in another currency ---

/** IMS product id to the currencies with a fixed price, sorted. A product the IMS does not hold is left out. Throws on a failed read, of the maps too. */
export function wooFixedPriceProductsSource(port: CartReferenceDeps, maps: () => Promise<Pick<WooIdMaps, 'productIdByExternal'>>): () => Promise<Map<string, string[]>> {
  return async () => {
    const read = await fetchWooFixedCurrencyPriceProducts(port)
    if (!read.ok) throw new Error(`woo_fixed_prices_${read.code}`)
    const { productIdByExternal } = await maps()
    const held = new Map<string, Set<string>>()
    for (const { externalProductId, currency } of read.value) {
      const productId = productIdByExternal.get(externalProductId)
      if (productId !== undefined) held.set(productId, (held.get(productId) ?? new Set()).add(currency))
    }
    return new Map([...held].map(([productId, currencies]) => [productId, [...currencies].sort()]))
  }
}

// --- The currency surcharge against Aelia's markup ---

/** The mark of a currency Aelia lists with an entry that cannot be read. It never matches a surcharge. */
const UNREADABLE_MARKUP = 'unreadable'

/**
 * Aelia's markup per currency, as it returns it. Throws on a failed or refused read. `strict`: also where an entry names no currency, as it is
 * then not known which currencies the shop lists.
 */
export function wooMarkupsSource(deps: { read?: AeliaRatesReadDeps; now?: Date; strict?: boolean } = {}): () => Promise<Record<string, string | null>> {
  return async () => {
    const read = await readAeliaRatesFromWc(deps.read)
    if (!read.ok) throw new Error(`woo_markups_${read.reason}`)
    const parsed = parseAeliaRatesPayload(read.body, deps.now)
    const unnamed = parsed.refused.filter((refusal) => refusal.currency === null).length
    if (deps.strict && unnamed > 0) throw new Error(`woo_markups_unnamed_entries_${unnamed}`)
    const markups: Record<string, string | null> = {}
    for (const entry of parsed.entries) markups[entry.currency] = entry.markup
    for (const { currency } of parsed.refused) if (currency !== null) markups[currency] = UNREADABLE_MARKUP
    return markups
  }
}

/** How far a plain-number markup, turned into a percentage of the rate, may be from the surcharge. */
const PLAIN_TOLERANCE = '0.05'

export function surchargeMismatches(markups: Record<string, string | null>, surcharges: Record<string, string>, currencies: string[], rates: Record<string, string>): { currency: string; aelia: string | null; ims: string }[] {
  const agrees = (markup: string | null, ims: string, rate: string | undefined) => {
    if (markup === null) return toDecimal(ims).isZero()
    const percent = /^(\d+(?:\.\d+)?)\s*%$/.exec(markup)?.[1]
    if (percent !== undefined) return toDecimal(percent).eq(ims)
    // A plain number is an amount added to the rate (check P1, quote/shop-rate.ts).
    if (!DECIMAL_RE.test(markup) || rate === undefined || !DECIMAL_RE.test(rate) || !toDecimal(rate).gt(0)) return false
    return toDecimal(markup).div(rate).mul(100).sub(ims).abs().lte(PLAIN_TOLERANCE)
  }
  return currencies.flatMap((currency) => {
    const aelia = markups[currency] ?? null
    const ims = surcharges[currency] ?? '0'
    return agrees(aelia, ims, rates[currency]) ? [] : [{ currency, aelia, ims }]
  })
}

// --- Free shipping against the setting ---

const CONTINENTS = ['AF', 'AS', 'EU', 'NA', 'OC', 'SA']
/** The shop's zone of every country no other zone names, tried last; its method is enabled and unused (docs/cart-engine.md). */
const REST_OF_WORLD_ZONE = '0'

/** The setting's `countries` for a shop zone; null where the setting cannot express the zone. */
function zoneCountries(locations: WooFreeShippingRow['locations']): string[] | null {
  if (locations.every((l) => l.type === 'country')) return locations.map((l) => l.code)
  const continents = new Set(locations.filter((l) => l.type === 'continent').map((l) => l.code))
  return continents.size === locations.length && CONTINENTS.every((code) => continents.has(code)) ? ['*'] : null
}

const sameSet = (a: string[], b: string[]) => a.length === b.length && a.every((value) => b.includes(value))

const usesMinimum = (requires: string) => requires === 'min_amount' || requires === 'either' || requires === 'both'

function differences(row: WooFreeShippingRow, method: FreeShippingMethod): string[] {
  const out: string[] = []
  const countries = zoneCountries(row.locations)
  if (!countries || !sameSet(countries, method.countries)) out.push('countries')
  const requires = row.requires === '' ? 'none' : row.requires
  if (requires !== method.requires) out.push('requires')
  // The shop's minimum and discount switch count only where the method asks for an amount.
  if (usesMinimum(requires)) {
    const same = row.minAmount !== null && DECIMAL_RE.test(row.minAmount) && method.minAmount !== null && toDecimal(row.minAmount).eq(method.minAmount)
    if (usesMinimum(method.requires) && !same) out.push('minAmount')
    if (row.ignoreDiscounts !== method.ignoreDiscounts) out.push('ignoreDiscounts')
  }
  return out
}

/** The shop's enabled methods of its rest-of-world zone: the setting cannot express that zone, so they are compared with nothing. */
export const uncheckedFreeShipping = (shop: WooFreeShippingRow[]): string[] => shop.filter((row) => row.enabled && row.zoneId === REST_OF_WORLD_ZONE).map((row) => row.id)

/**
 * The differences both ways: enabled methods of the shop that the setting does not hold, or holds with other values, and methods of the setting
 * that the shop has disabled or does not have. Labels and courier are not the shop's to say.
 */
export function freeShippingMismatches(shop: WooFreeShippingRow[], setting: FreeShippingFact): { id: string; what: string }[] {
  const ofShop = shop
    .filter((row) => row.enabled && row.zoneId !== REST_OF_WORLD_ZONE)
    .flatMap((row) => {
      if (!setting.ok) return [{ id: row.id, what: 'setting_unreadable' }]
      const method = setting.methods.find((m) => m.id === row.id)
      if (!method) return [{ id: row.id, what: 'missing' }]
      const what = differences(row, method)
      return what.length > 0 ? [{ id: row.id, what: what.join(', ') }] : []
    })
  if (!setting.ok) return ofShop
  const onlySetting = setting.methods.flatMap(({ id }) => {
    const held = shop.filter((row) => row.id === id)
    if (held.some((row) => row.enabled)) return []
    return [{ id, what: held.length > 0 ? 'disabled_in_shop' : 'only_in_setting' }]
  })
  return [...ofShop, ...onlySetting]
}
