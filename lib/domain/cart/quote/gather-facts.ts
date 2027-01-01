import type { Prisma } from '@/app/generated/prisma/client'
import { resolveBaseCurrencyCode } from '@/lib/base-currency'
import { resolveFxRatesToBase } from '@/lib/currencies/fx-lookup'
import { R7_FX_MAX_RATE_AGE_DAYS } from '@/lib/reconciliation-pack/constants'
import { isValidCurrencyCode } from '@/lib/currencies/fx-select'
import type { db } from '@/lib/db'
import { webshopStatus } from '@/lib/products/lifecycle'
import type { TaxRateCandidate } from '@/lib/tax/resolve-rate'
import type { BalanceProvider, BusinessIdValidator, DutyProvider, ShippingProvider } from '../providers/types'
import { wooTermsOf, type WooCatalogue } from '../providers/woo-catalogue'
import type { RuleRefusal } from '../rules/parse-woo-rules'
import type { DiscountRule, RulesFact } from '../rules/types'
import { computeQuote, runSteps } from './compute-quote'
import { destinationCountry, isEuDestination } from './destination'
import { asksBusinessId } from './displayed-subtotal'
import { CART_FREE_SHIPPING_METHODS_KEY, parseFreeShippingMethods } from './free-shipping'
import { CART_CURRENCY_SURCHARGES_KEY, parseSurcharges } from './shop-rate'
import { applyCoupons } from './steps/coupons'
import { acceptedCredits } from './steps/credit'
import { inDate } from './steps/discount-rules'
import { buildDutyRequest, type EuFeeConfigFact } from './steps/duty-fees'
import { buildShippingRequest } from './steps/shipping'
import { applyTaxTreatment } from './steps/tax-treatment'
import type {
  BusinessIdFact, CouponFact, DutyConfigFact, FxFact, ProductFact, ProviderResult, Quote, QuoteFacts, QuoteInput, ThresholdFxFact,
} from './types'
import { hasUnknownVirtual } from './virtual'

/**
 * THE FACTS OF A QUOTE: the one impure part of the engine. It reads the database, asks the shop's loaders and the providers, and writes nothing.
 * Nothing here logs, and no code, address, e-mail or identifier goes into a fact (but the accepted business identifier) or an error.
 *
 * Order: the database (products, rates, settings), the shop's catalogue, then rules, coupons, roles and the business identifier; steps 1 to 3 on
 * those give the shipping request; steps 4 and 5 on its answer give the duty request. Balances are asked for an accepted store credit only.
 *
 * A source that fails gives a fact that says so, or no fact where the steps already report that: never an empty or a zero answer. Only a broken
 * installation (no base currency can be read, the database does not answer) or an unreadable pricing instant throws.
 */

export type QuoteDeps = {
  db: Pick<typeof db, 'product' | 'taxRate' | 'fxRate' | 'setting' | 'organisation'>
  shipping: ShippingProvider
  duty: DutyProvider
  balances: BalanceProvider
  businessIds: BusinessIdValidator
  /** `wooCatalogueSource()`. Called at most once a quote here; the maker of the deps shares one read with `rules` and `coupons`. */
  catalogue: () => Promise<{ ok: true; value: WooCatalogue } | { ok: false; code: string }>
  rules: (at: Date) => Promise<RulesFact>
  coupons: (codes: string[]) => Promise<CouponFact[]>
  roles: (customer: QuoteInput['customer']) => Promise<string[]>
  dutyConfig?: () => Promise<DutyConfigFact>
  euFeeConfig?: () => Promise<EuFeeConfigFact>
  /**
   * A fact given here replaces the gathered one, and its source is not called. `undefined` is not given. A given rule or coupon that needs the
   * shop's terms is still refused where the products, gathered here, have none that are known.
   */
  overrides?: Partial<QuoteFacts>
}

// --- What needs the shop's categories and brands ---

export function ruleNeedsTerms(rule: DiscountRule): boolean {
  return (
    rule.filters.some((filter) => filter.kind === 'categories' || filter.kind === 'brands') ||
    (rule.type === 'buy_x_get_y' && rule.get.from.kind === 'cheapest_in_categories')
  )
}

export function couponNeedsTerms(coupon: CouponFact): boolean {
  return coupon.state === 'found' && (coupon.categoryIds.length > 0 || coupon.excludedCategoryIds.length > 0)
}

// --- Calls ---

const NOT_REQUESTED = { ok: false, reason: 'not_requested', code: 'not_requested' } as const

/** The answer, or `onFailure` for anything thrown or rejected with. What was thrown is not read: it can hold an address or a code. */
async function attempt<T, F>(call: () => Promise<T>, onFailure: F): Promise<T | F> {
  try {
    return await call()
  } catch {
    return onFailure
  }
}

const provider = <T>(call: () => Promise<ProviderResult<T>>): Promise<ProviderResult<T>> =>
  attempt(call, { ok: false, reason: 'error', code: 'provider_threw' } as ProviderResult<T>)

// --- The database ---

const PRODUCT_FIELDS = {
  id: true, sku: true, name: true, type: true, lifecycleStatus: true, ownLifecycleStatus: true, active: true, parentId: true,
  salesPriceBase: true, salePriceBase: true, salesPriceTaxInclusive: true, taxCategory: true, giftCard: true,
  hsCode: true, countryOfOrigin: true, weight: true, soldFree: true, depthCm: true, widthCm: true, heightCm: true,
} satisfies Prisma.ProductSelect

type ProductRow = Prisma.ProductGetPayload<{ select: typeof PRODUCT_FIELDS }>

const plain = (value: Prisma.Decimal | null) => (value === null ? null : value.toFixed())
const text = (value: string | null) => value?.trim() || null

/**
 * One product as a fact, without the shop's terms. A variant takes from its parent, field by field, what it has none of: the HS code, the origin,
 * the weight and each size, as WooCommerce itself answers for a variation.
 */
function productFact(row: ProductRow, parent: ProductRow | null): ProductFact {
  const own = <T>(read: (from: ProductRow) => T | null): T | null => read(row) ?? (parent ? read(parent) : null)
  const hsCode = own((from) => text(from.hsCode))
  return {
    productId: row.id, sku: row.sku, name: row.name, type: row.type, lifecycleStatus: row.lifecycleStatus,
    sellable: webshopStatus(row).sold && row.active,
    ...(row.ownLifecycleStatus && row.ownLifecycleStatus !== row.lifecycleStatus ? { ownLifecycleStatus: row.ownLifecycleStatus } : {}),
    salesPriceBase: plain(row.salesPriceBase), salePriceBase: plain(row.salePriceBase), salesPriceTaxInclusive: row.salesPriceTaxInclusive,
    taxCategory: row.taxCategory, parentProductId: row.parentId,
    categoryIds: [], categoryIdsWithAncestors: [], brandIds: [],
    hsCodes: hsCode === null ? [] : [hsCode],
    countryOfOrigin: own((from) => text(from.countryOfOrigin)),
    weightKg: own((from) => plain(from.weight)),
    soldFree: row.soldFree, // its own only: a variant does not take its parent's mark
    lengthCm: own((from) => plain(from.depthCm)), // the WooCommerce import stores the shop's length as the depth
    widthCm: own((from) => plain(from.widthCm)),
    heightCm: own((from) => plain(from.heightCm)),
    shippingClass: null, originCodes: null, isBackorder: false, virtual: null, giftCard: row.giftCard ?? null,
  }
}

/** The products of the basket that exist, and the parents of its variants (a rule can name a parent's SKU). */
export async function readProducts(client: QuoteDeps['db'], ids: string[]): Promise<ProductFact[]> {
  if (ids.length === 0) return []
  const rows: ProductRow[] = await client.product.findMany({ where: { id: { in: ids } }, select: PRODUCT_FIELDS, orderBy: { id: 'asc' } })
  const byId = new Map(rows.map((row) => [row.id, row]))
  const parentIds = [...new Set(rows.flatMap((row) => (row.parentId !== null && !byId.has(row.parentId) ? [row.parentId] : [])))]
  if (parentIds.length > 0) {
    for (const row of await client.product.findMany({ where: { id: { in: parentIds } }, select: PRODUCT_FIELDS, orderBy: { id: 'asc' } })) byId.set(row.id, row)
  }
  return [...byId.values()].map((row) => productFact(row, row.parentId === null ? null : byId.get(row.parentId) ?? null))
}

/** The active rates of the sales side, in a fixed order, as lib/tax/resolve-rate.ts reads them. Countries are stored in lower case. */
async function readTaxRates(client: QuoteDeps['db']): Promise<TaxRateCandidate[]> {
  const rows = await client.taxRate.findMany({
    where: { active: true, usedFor: { in: ['SALES', 'BOTH'] } },
    orderBy: [{ countryCode: 'asc' }, { taxCategory: 'asc' }, { name: 'asc' }, { id: 'asc' }],
    select: {
      id: true, name: true, rate: true, accountingTaxType: true, countryCode: true, taxCategory: true, usedFor: true,
      isCompound: true, reverseCharge: true, reportingCategory: true,
      components: {
        where: { active: true },
        orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
        select: { name: true, rate: true, compoundOnPrevious: true, accountingTaxType: true, sortOrder: true },
      },
    },
  })
  return rows.map((row) => ({ ...row, rate: Number(row.rate), components: row.components.map((part) => ({ ...part, rate: Number(part.rate) })) }))
}

/** A reserved row is read as it is, never through the helper that lets the environment stand in. */
const settingRow = async (client: QuoteDeps['db'], key: string) => (await client.setting.findUnique({ where: { key } }))?.value ?? null

async function readBaseCurrency(client: QuoteDeps['db']): Promise<string> {
  const base = await resolveBaseCurrencyCode({ organisation: client.organisation })
  if (!isValidCurrencyCode(base)) throw new Error('The base currency of the organisation is no currency code')
  return base
}

/**
 * The greatest age, in 24-hour periods and inclusive, of a stored rate at the pricing instant: the limit the reconciliation pack already uses (R7),
 * with its one exemption, a rate pinned by hand that is still the latest of its currency.
 */
export const CART_FX_MAX_RATE_AGE_DAYS = R7_FX_MAX_RATE_AGE_DAYS

/** 1 base unit in each currency at the instant, the plain stored rates; null where there is none that can be used, or only one that is too old. */
async function baseRates(client: QuoteDeps['db'], currencies: string[], at: Date, baseCurrency: string) {
  const outcomes = await resolveFxRatesToBase(client, { currencies, asOf: at, baseCurrency })
  return (currency: string) => {
    const outcome = outcomes.get(currency)
    if (!outcome?.ok) return null
    const tooOld = !outcome.manualOverride && at.getTime() - outcome.fetchedAt.getTime() > CART_FX_MAX_RATE_AGE_DAYS * 86_400_000
    return tooOld ? null : outcome
  }
}

async function readFx(client: QuoteDeps['db'], currency: string, at: Date, baseCurrency: string): Promise<FxFact> {
  if (currency === baseCurrency) return { ok: true, rate: '1', surchargePercent: '0', asOf: at.toISOString() }
  const surcharges = parseSurcharges(await settingRow(client, CART_CURRENCY_SURCHARGES_KEY), baseCurrency)
  const found = (await baseRates(client, [currency], at, baseCurrency))(currency)
  if (!surcharges.ok || !found) return { ok: false }
  return { ok: true, rate: found.rate.toFixed(8), surchargePercent: surcharges.byCurrency[currency] ?? '0', asOf: found.fetchedAt.toISOString() }
}

/** Units of the threshold's currency per one unit of the quote's; left out where no threshold applies to the destination. */
async function readThresholdFx(client: QuoteDeps['db'], input: QuoteInput, at: Date, baseCurrency: string): Promise<ThresholdFxFact | undefined> {
  const country = input.shipTo ? destinationCountry(input.shipTo.country) : null
  const currency = country === null ? null : isEuDestination(country) ? 'EUR' : country === 'NO' ? 'NOK' : null
  if (currency === null) return undefined
  if (currency === input.currency) return { ok: true, currency, rate: '1', asOf: at.toISOString(), source: 'same_currency' }
  const rate = await baseRates(client, [currency, input.currency], at, baseCurrency)
  const threshold = rate(currency)
  const quoted = rate(input.currency)
  if (!threshold || !quoted) return { ok: false }
  const older = threshold.fetchedAt <= quoted.fetchedAt ? threshold.fetchedAt : quoted.fetchedAt
  return { ok: true, currency, rate: threshold.rate.div(quoted.rate).toFixed(), asOf: older.toISOString(), source: `fx_rates:${threshold.source}+${quoted.source}` }
}

// --- The business identifier ---

/** Asked for a business shipped to the EU-27 with an identifier, and nobody else. A check that fails accepts nobody. */
async function checkBusinessId(input: QuoteInput, deps: QuoteDeps): Promise<BusinessIdFact> {
  if (input.lines.length === 0 || !asksBusinessId(input)) return { state: 'not_checked' }
  const country = destinationCountry(input.shipTo!.country)!
  return attempt(() => deps.businessIds.check({ vatNumber: input.vatNumber, eori: input.eori, country }), { state: 'unavailable' } as const)
}

// --- Gathering ---

const refusedRules = (why: RuleRefusal): RulesFact => ({ ok: false, unsupported: [{ ruleId: '*', why }] })

export async function gatherQuoteFacts(input: QuoteInput, deps: QuoteDeps): Promise<QuoteFacts> {
  const at = new Date(input.pricedAt)
  if (Number.isNaN(at.getTime())) throw new Error('Quote input has no readable pricing instant')
  const given: Partial<QuoteFacts> = deps.overrides ?? {}
  const isGiven = (key: keyof QuoteFacts) => given[key] !== undefined
  /** The override, else what `gather` gives. */
  const fact = async <K extends keyof QuoteFacts>(key: K, gather: () => Promise<QuoteFacts[K]> | QuoteFacts[K]): Promise<QuoteFacts[K]> =>
    isGiven(key) ? given[key] : await gather()
  const facts: QuoteFacts = {}
  if (given.recordedLines !== undefined) facts.recordedLines = given.recordedLines // of a replayed order: nothing to gather it from
  if (given.zeroPriceAsSold !== undefined) facts.zeroPriceAsSold = given.zeroPriceAsSold // of the comparison: never gathered
  if (given.saleAgainstRule !== undefined) facts.saleAgainstRule = given.saleAgainstRule // of the comparison with the shop: never gathered
  /** A fact that is left out has no key, so that a stored copy is the same. */
  const set = <K extends keyof QuoteFacts>(key: K, value: QuoteFacts[K]) => {
    if (value !== undefined) facts[key] = value
  }

  // The database.
  const baseCurrency = (await fact('baseCurrency', () => readBaseCurrency(deps.db)))!
  set('baseCurrency', baseCurrency)
  const ids = [...new Set(input.lines.map((line) => line.productId))]
  let products = (await fact('products', () => readProducts(deps.db, ids)))!
  set('fx', await fact('fx', () => readFx(deps.db, input.currency, at, baseCurrency)))
  set('thresholdFx', await fact('thresholdFx', () => readThresholdFx(deps.db, input, at, baseCurrency)))
  set('taxRates', await fact('taxRates', () => readTaxRates(deps.db)))
  set('freeShipping', await fact('freeShipping', async () => parseFreeShippingMethods(await settingRow(deps.db, CART_FREE_SHIPPING_METHODS_KEY))))
  set('vatRounding', await fact('vatRounding', () => 'at_subtotal'))

  // The shop's catalogue. A product the basket names whose terms it does not tell has terms that are not known, which is not none.
  let termsUnknown = false
  if (!isGiven('products') && products.length > 0) {
    const read = await attempt(() => deps.catalogue(), { ok: false, code: 'unreadable' } as const)
    const termsOf = (productId: string) => (read.ok ? wooTermsOf(read.value, productId) : null)
    termsUnknown = products.some((product) => ids.includes(product.productId) && termsOf(product.productId) === null)
    products = products.map((product) => ({ ...product, ...termsOf(product.productId) }))
  }
  set('products', products)

  const customer = input.customer
  const [rules, coupons, roles, businessId] = await Promise.all([
    fact('rules', () => attempt(() => deps.rules(at), refusedRules('rules_unreadable'))),
    fact('coupons', () =>
      input.codes.length === 0
        ? undefined
        : attempt(() => deps.coupons(input.codes), input.codes.map((_, index): CouponFact => ({ index, state: 'unsupported', why: 'not_readable' }))),
    ),
    // Left out where they cannot be had: the rules step refuses a role condition then.
    fact('customerRoles', () => (customer.kind === 'guest' ? [] : attempt(() => deps.roles(customer), undefined))),
    fact('businessId', () => checkBusinessId(input, deps)),
  ])
  const needsTerms = termsUnknown && rules?.ok === true && rules.rules.some((rule) => inDate(rule, input.pricedAt) && ruleNeedsTerms(rule))
  set('rules', needsTerms ? refusedRules('product_terms_unknown') : rules)
  set('coupons', termsUnknown
    ? coupons?.map((coupon): CouponFact => (couponNeedsTerms(coupon) ? { index: coupon.index, state: 'unsupported', why: 'other' } : coupon))
    : coupons)
  set('customerRoles', roles)
  set('businessId', businessId)
  set('dutyConfig', await fact('dutyConfig', () => (deps.dutyConfig ? attempt(() => deps.dutyConfig!(), undefined) : undefined)))
  set('euFeeConfig', await fact('euFeeConfig', () => (deps.euFeeConfig ? attempt(() => deps.euFeeConfig!(), undefined) : undefined)))

  // The providers. With no line or no known country there is nothing to ask about yet.
  set('shipping', await fact('shipping', async () => {
    const request = buildShippingRequest(runSteps(input, facts, applyCoupons), input, facts)
    if (!request) return NOT_REQUESTED
    // A rate table can depend on categories: without them the question would be a different one. A product not known to be virtual or not may or may not be sent.
    if (termsUnknown || hasUnknownVirtual(facts, request.lines)) return { ok: false, reason: 'error', code: 'product_terms_unknown' }
    return provider(() => deps.shipping.options(request))
  }))
  set('duty', await fact('duty', async () => {
    const request = buildDutyRequest(runSteps(input, facts, applyTaxTreatment), input, facts)
    return request ? provider(() => deps.duty.quote(request)) : NOT_REQUESTED
  }))
  set('balances', await fact('balances', async () => {
    const state = runSteps(input, facts, applyCoupons)
    const payable = state.lines.length > 0 && input.shipTo !== null && destinationCountry(input.shipTo.country) !== null
    // All the codes, in their order: an answer names a credit by its position among them.
    return payable && acceptedCredits(state, facts).length > 0 ? provider(() => deps.balances.balances(input.codes, input.currency)) : NOT_REQUESTED
  }))

  return facts
}

export async function quote(input: QuoteInput, deps: QuoteDeps): Promise<Quote> {
  return computeQuote(input, await gatherQuoteFacts(input, deps))
}
