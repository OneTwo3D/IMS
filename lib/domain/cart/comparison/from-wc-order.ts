import { classifyWcCouponLines, normaliseWcCouponCode, wcCouponTextSaysStoreCredit } from '@/lib/connectors/woocommerce/sync/coupon-classification'
import type { WcFullOrder } from '@/lib/connectors/woocommerce/sync/types'
import { toDecimal, type Decimal } from '@/lib/domain/math/decimal'
import { LEGACY_DUTY_FEE_NAMES, type RecordedCatalogueEntry, type RecordedTaxRate, type WooRecording } from '@/lib/ops/woo-recording'
import type { TaxRateCandidate } from '@/lib/tax/resolve-rate'
import { couponFactsOf } from '../providers/woo-reference'
import { buildWooCatalogue } from '../providers/woo-catalogue'
import { destinationCountry, isEuDestination } from '../quote/destination'
import { parseFreeShippingMethods } from '../quote/free-shipping'
import type { QuoteDeps } from '../quote/gather-facts'
import { requireDecimal, sumExact, toMoney } from '../quote/money'
import { toQuoteCurrency } from '../quote/shop-rate'
import type { CompleteQuote, CouponFact, FxFact, Money, ProductFact, QuoteAddress, QuoteFacts, QuoteInput, ThresholdFxFact, VatRoundingFact } from '../quote/types'
import { parseWooRules } from '../rules/parse-woo-rules'
import type { RulesFact } from '../rules/types'

/**
 * A PAST WOOCOMMERCE ORDER AS A QUOTE: the input, the facts the order settled, and the order's amounts in seven parts to compare a quote with.
 * Pure: it reads an order and a recording (lib/ops/woo-recording.ts, schema 2) and calls nothing.
 *
 * THE EXCHANGE RATE (check R1, answered 2026-12-23). An order's `_base_currency_exchange_rate` is GBP per unit of the order's currency and does
 * NOT hold Aelia's markup. The engine's rate (order currency per GBP) is 1 / value, to 10 decimals. The shop added the markup to it:
 * - orders created before 2026-12-23T13:56:00Z: 0.02 ADDED to the rate. As a percentage of the rate that is exactly 2 x value, since
 *   (1 / value) x (1 + 2 x value / 100) = 1 / value + 0.02;
 * - from that instant on: 2% OF the rate.
 * An order in the base currency has rate 1 and no surcharge, whatever its meta says. A foreign order without a value above zero has NO rate. The
 * unit price is converted and rounded to 2 decimals before the quantity. The evidence is EUR and USD orders; NOK rests on a single order line and is
 * NOT confirmed.
 *
 * MODES. `live`: only what the order settled is given (rate, business identifier, VAT rounding); everything else is gathered. The three recorded
 * modes give every fact, so that nothing outside is reached (`offlineQuoteDeps`); a fact the recording does not hold is a failed one, and the quote
 * says so. `recorded_prices` prices each line as the order did; `..._and_discounts` also takes the line amounts after discounts; `recorded_all`
 * also the shipping price and the duty fee. `recordedShipping` and `recordedDuty` take only those, in any mode.
 *
 * SHIPPING METHOD (open). Which `ShippingOption.id` the engine's provider will give a shop method is not known yet, so it is not mapped. With the
 * recorded shipping, the order's shipping line becomes the one option there is, under its own id; where the recording's settings hold a free
 * shipping method of the order's id (`free_shipping:<instance>`), that id is chosen and the engine has to offer it itself. Without it,
 * `shippingOptionId` is null.
 *
 * HOW AN ORDER IS READ (wooPartsOf). Line subtotals already hold a price-change rule. Coupon lines are discounts, a rule's virtual coupon (named
 * by its cart label) and loyalty coupons included; a store credit line is payment, not a discount. Duty is the fee lines of a duty kind, and the
 * older ones by name. The empty `Shipped by FedEx` line dispatch adds is not shipping. The total is the order total plus the store credit used
 * (the coupon line's amount, else what the stored parts exceed the total by); `smart_coupons_contribution` is never read. An order later updated
 * through the REST API had its VAT rounded again per line: the stored amounts are reported as they are, see `paidTotalOf`.
 *
 * BUSINESS IDENTIFIER. `is_vat_exempt` is what the shop decided. The order does not tell an EORI from a VAT number, and a recording holds neither:
 * an exempt order counts as a validated number of the fixed text `recorded`, which is sent nowhere.
 */

export type ReplayMode = 'live' | 'recorded_prices' | 'recorded_prices_and_discounts' | 'recorded_all'
export type ReplayOptions = { recordedShipping?: boolean; recordedDuty?: boolean }
export type WcOrderFacts = { input: QuoteInput; overrides: Partial<QuoteFacts>; skip: null | 'cancelled' | 'failed' | 'no_lines' | 'unmapped_product' | 'unsupported_line' }
export type WooParts = { linePrices: Money; discounts: Money; shipping: Money; duty: Money; fees: Money; vat: Money; total: Money }

/** What a recording does not record and a caller may state: the shop's settings. */
export type ReplaySettings = {
  freeShipping?: unknown[] // as the setting `cart_free_shipping_methods`
  euFeeConfig?: QuoteFacts['euFeeConfig'] // absent: the fee module's defaults
  dutyConfig?: QuoteFacts['dutyConfig']
  thresholdRates?: Record<string, string> // EUR or NOK per one unit of the currency, for orders that carry no rate of their own
}

/** A product of the recording: the fact without its prices, and the shop's GBP prices with the sale's dates. */
export type ReplayProduct = { fact: ProductFact; regular: string | null; sale: string | null; saleFrom: string | null; saleTo: string | null }

/** Plain JSON: everything a replay needs beside the order. Keys of `products` are the replay's own product ids. */
export type ReplayCatalogue = {
  productIdByExternal: Record<string, string>
  categoryIdByExternal: Record<string, string>
  brandIdByExternal: Record<string, string>
  sellableProductIds: string[]
  products: Record<string, ReplayProduct>
  ruleRows: Record<string, unknown>[]
  coupons: Record<string, Record<string, unknown>> // by the recording's placeholder code
  roles: Record<string, string[]> // by the recording's placeholder customer id
  taxRates: TaxRateCandidate[]
  settings: ReplaySettings
}

const BASE_CURRENCY = 'GBP'
const MARKUP_CHANGE = Date.parse('2026-12-23T13:56:00Z')
const RECORDED_ID = 'recorded'
const TAX_CATEGORIES: Readonly<Record<string, ProductFact['taxCategory']>> = { '': 'STANDARD', standard: 'STANDARD', 'reduced-rate': 'REDUCED', 'zero-rate': 'ZERO' }
const NOT_REQUESTED = { ok: false, reason: 'not_requested', code: 'not_requested' } as const
const NOT_RECORDED = { ok: false, reason: 'unconfigured', code: 'not_recorded' } as const

// --- The catalogue of a recording ---

const taxRateOf = (rate: RecordedTaxRate): TaxRateCandidate[] => {
  const taxCategory = Object.hasOwn(TAX_CATEGORIES, rate.class) ? TAX_CATEGORIES[rate.class]! : null
  // A rate of a state only is left out: the engine's rates have no region.
  if (taxCategory === null || rate.state !== '') return []
  return [{
    id: `wc-rate-${rate.id}`, name: rate.name, rate: toDecimal(rate.rate).div(100).toNumber(), accountingTaxType: null,
    countryCode: rate.country.toLowerCase() || null, taxCategory, usedFor: 'SALES', isCompound: rate.compound, reverseCharge: false, reportingCategory: null, components: [],
  }]
}

export function replayCatalogueOf(recording: WooRecording, settings: ReplaySettings = {}): ReplayCatalogue {
  const shop = recording.shop
  if (recording.schemaVersion !== 2 || !shop) throw new Error('A schema 1 recording holds no prices and cannot be replayed; record the store again')
  // One product of the replay for each translation group of the shop's catalogue; language copies follow it (never a SKU match).
  const links = [...new Set(shop.catalogueMap.products.map((product) => product.group ?? product.id))].map((id) => ({ productId: `wc-${id}`, externalProductId: id }))
  const { maps, termsByProductId } = buildWooCatalogue(shop.catalogueMap, links)

  const products: Record<string, ReplayProduct> = {}
  const add = (entry: RecordedCatalogueEntry) => {
    const external = String(entry.variationId || entry.productId)
    const productId = maps.productIdByExternal.get(external)
    const terms = productId === undefined ? undefined : termsByProductId.get(productId)
    // Without its categories a product cannot be judged by rules and coupons: it stays unmapped.
    if (productId === undefined || !terms || (products[productId] && productId !== `wc-${external}`)) return
    const taxCategory = TAX_CATEGORIES[entry.taxClass ?? '']
    if (!taxCategory) return
    products[productId] = {
      regular: entry.regularPrice ?? null, sale: entry.salePrice ?? null, saleFrom: entry.saleFrom ?? null, saleTo: entry.saleTo ?? null,
      fact: {
        productId, sku: entry.sku, name: `Recorded product ${external}`, type: entry.type === 'variable' ? 'VARIABLE' : entry.variationId ? 'VARIANT' : 'SIMPLE',
        lifecycleStatus: 'ACTIVE', sellable: true, salesPriceBase: null, salePriceBase: null, salesPriceTaxInclusive: false, taxCategory,
        parentProductId: entry.variationId ? maps.productIdByExternal.get(String(entry.productId)) ?? null : null,
        ...terms,
        hsCodes: entry.hsCode ? [entry.hsCode] : [], countryOfOrigin: entry.countryOfOrigin ?? null, weightKg: entry.weight ?? null,
        oversellAllowed: false, lengthCm: entry.length ?? null, widthCm: entry.width ?? null, heightCm: entry.height ?? null,
        shippingClass: entry.shippingClass ?? null, originCode: null, isBackorder: false,
      },
    }
  }
  for (const entry of [...recording.catalogue, ...shop.parents]) add(entry)

  return {
    productIdByExternal: Object.fromEntries(maps.productIdByExternal), categoryIdByExternal: Object.fromEntries(maps.categoryIdByExternal),
    brandIdByExternal: Object.fromEntries(maps.brandIdByExternal), sellableProductIds: [...maps.sellableProductIds], products,
    ruleRows: shop.rules, coupons: Object.fromEntries(shop.coupons.map((coupon) => [coupon.code, coupon.row])), roles: shop.customerRoles,
    taxRates: recording.taxRates.flatMap(taxRateOf), settings,
  }
}

// --- Reading an order ---

type Order = WcFullOrder
type Meta = { key: string; value?: unknown }[] | undefined

const meta = (list: Meta, key: string): unknown => (list ?? []).find((entry) => entry.key === key)?.value
const DECIMAL_RE = /^-?\d+(\.\d+)?$/
const decimalMeta = (order: Order, key: string): Decimal | null => {
  const value = meta(order.meta_data as Meta, key)
  const text = typeof value === 'number' ? String(value) : value
  return typeof text === 'string' && DECIMAL_RE.test(text) ? toDecimal(text) : null
}
const amount = (value: unknown): Decimal => requireDecimal(value as string)
const sum = (values: unknown[]): Decimal => values.reduce<Decimal>((total, value) => total.add(amount(value)), toDecimal(0))

/** The order's GMT time as an instant; WooCommerce writes it without a zone, so no machine's time zone is applied. */
function instantOf(order: Order): string {
  const raw = String((order as { date_created_gmt?: unknown }).date_created_gmt ?? '')
  return /(Z|[+-]\d{2}:?\d{2})$/.test(raw) ? raw : `${raw}Z`
}

const isDispatchLine = (line: { method_title?: string; total?: string }) =>
  (line.method_title ?? '').trim().toLowerCase() === 'shipped by fedex' && amount(line.total ?? '0').isZero()

const isDutyFee = (fee: { name?: string; meta_data?: Meta }) =>
  Boolean(meta(fee.meta_data, '_wclc_fee_kind')) || LEGACY_DUTY_FEE_NAMES.includes((fee.name ?? '').trim())

function couponsOf(order: Order) {
  const classified = classifyWcCouponLines(order.coupon_lines ?? [], order.meta_data, order.fee_lines).lines
  return (order.coupon_lines ?? []).map((line, i) => ({
    code: String((line as { code?: unknown }).code ?? ''),
    gross: sum([(line as { discount?: string }).discount ?? '0', (line as { discount_tax?: string }).discount_tax ?? '0']),
    discount: amount((line as { discount?: string }).discount ?? '0'),
    credit: classified[i]!.kind === 'STORE_CREDIT',
    conflict: classified[i]!.creditConflict,
  }))
}

const shippingLinesOf = (order: Order) => (order.shipping_lines ?? []).filter((line) => !isDispatchLine(line))

/** The stored amounts and their VAT, before any credit. */
const storedParts = (order: Order): Decimal =>
  sum([...(order.line_items ?? []), ...shippingLinesOf(order), ...(order.fee_lines ?? [])].flatMap((line) => [line.total ?? '0', (line as { total_tax?: string }).total_tax ?? '0']))

/** The store credit spent on the order, per coupon line position. A line that states no amount: what the parts exceed the total by. */
function creditsOf(order: Order): { index: number; used: Decimal }[] {
  const credits = couponsOf(order).map((coupon, index) => ({ index, used: coupon.gross, credit: coupon.credit })).filter((coupon) => coupon.credit)
  if (credits.length === 1 && credits[0]!.used.isZero()) {
    const rest = requireDecimal(toMoney(storedParts(order))).sub(amount(order.total))
    return [{ index: credits[0]!.index, used: rest.gt(0) ? rest : toDecimal(0) }]
  }
  return credits
}

export function wooPartsOf(order: WcFullOrder): WooParts {
  const fees = order.fee_lines ?? []
  return {
    linePrices: toMoney(sum((order.line_items ?? []).map((line) => line.subtotal))),
    discounts: toMoney(couponsOf(order).filter((coupon) => !coupon.credit).reduce((total, coupon) => total.add(coupon.discount), toDecimal(0))),
    shipping: toMoney(sum(shippingLinesOf(order).map((line) => line.total))),
    duty: toMoney(sum(fees.filter(isDutyFee).map((fee) => fee.total))),
    fees: toMoney(sum(fees.filter((fee) => !isDutyFee(fee)).map((fee) => fee.total))),
    vat: toMoney(amount(order.total_tax)),
    total: toMoney(creditsOf(order).reduce((total, credit) => total.add(credit.used), amount(order.total))),
  }
}

/** What the gateway says was paid: fee plus net, where both can be read and were paid out in the order's currency. Else null. */
export function paidTotalOf(order: WcFullOrder): Money | null {
  const paid = ['paypal', 'stripe'].flatMap((gateway) => {
    const fee = decimalMeta(order, `_${gateway}_fee`)
    const net = decimalMeta(order, `_${gateway}_net`)
    return fee && net && meta(order.meta_data as Meta, `_${gateway}_currency`) === order.currency ? [toMoney(fee.add(net))] : []
  })
  return paid.length === 1 ? paid[0]! : null
}

/** `per_line` where every stored line tax has at most 2 decimals although one worked out from the line has more: the shop rounded each. */
export function vatRoundingOf(order: WcFullOrder): VatRoundingFact {
  const percentOf = new Map((order.tax_lines ?? []).map((line) => [line.rate_id, (line as { rate_percent?: number }).rate_percent]))
  let unrounded = false
  for (const line of order.line_items ?? []) {
    if (amount((line as { total_tax?: string }).total_tax ?? '0').decimalPlaces() > 2) return 'at_subtotal'
    const rates = ((line as { taxes?: { id: number; total: string }[] }).taxes ?? []).filter((tax) => tax.total !== '').map((tax) => percentOf.get(tax.id))
    if (rates.length === 0 || rates.some((rate) => typeof rate !== 'number')) continue
    const tax = rates.reduce<Decimal>((total, rate) => total.add(amount(line.total).mul(String(rate)).div(100)), toDecimal(0))
    if (tax.decimalPlaces() > 2) unrounded = true
  }
  return unrounded ? 'per_line' : 'at_subtotal'
}

export function quotePartsOf(quote: CompleteQuote): WooParts {
  const linePrices = sumExact(quote.lines.map((line) => requireDecimal(line.unitPrice).mul(line.quantity).sub(requireDecimal(line.rulePriceChange)).toFixed()))
  const discounts = sumExact(quote.lines.flatMap((line) => [requireDecimal(line.ruleDiscount).sub(requireDecimal(line.rulePriceChange)).toFixed(), line.couponDiscount]))
  return {
    linePrices: toMoney(linePrices), discounts: toMoney(discounts), shipping: toMoney(quote.shipping?.net ?? '0'),
    duty: toMoney(sum(quote.fees.map((fee) => fee.net))), fees: '0.00', vat: quote.totals.taxTotal, total: quote.totals.grandTotal,
  }
}

// --- The facts the order settles ---

function fxOf(order: Order, pricedAt: string): FxFact {
  if (order.currency === BASE_CURRENCY) return { ok: true, rate: '1', surchargePercent: '0', asOf: pricedAt }
  const value = decimalMeta(order, '_base_currency_exchange_rate')
  if (!value || !value.gt(0)) return { ok: false }
  const added = Date.parse(pricedAt) < MARKUP_CHANGE
  return { ok: true, rate: toDecimal(1).div(value).toFixed(10), surchargePercent: added ? value.mul(2).toFixed() : '2', asOf: pricedAt }
}

/** The rate the EU or Norway threshold is compared at: 1 in its own currency, the order's recorded conversion, else one the caller states. */
function thresholdFxOf(order: Order, country: string | null, settings: ReplaySettings): ThresholdFxFact | undefined {
  const currency = country === null ? null : isEuDestination(country) ? 'EUR' : country === 'NO' ? 'NOK' : null
  if (currency === null) return undefined
  if (currency === order.currency) return { ok: true, currency, rate: '1' }
  const recorded = decimalMeta(order, '_o3d_ioss_fx_rate')
  const pair = String(meta(order.meta_data as Meta, '_o3d_ioss_fx_pair') ?? '').toUpperCase()
  if (recorded?.gt(0) && pair === `${order.currency}>${currency}`) return { ok: true, currency, rate: recorded.toFixed() }
  const stated = settings.thresholdRates?.[order.currency]
  return stated ? { ok: true, currency, rate: stated } : { ok: false }
}

const VAT_META_KEYS = ['_billing_vat', '_vat_number', 'billing_vat_number', '_billing_eu_vat_number', 'vat_number', '_vat_id', '_billing_vat_number']

function identityOf(order: Order): Pick<QuoteInput, 'customerType' | 'vatNumber'> & { businessId: NonNullable<QuoteFacts['businessId']> } {
  const exempt = ['yes', '1', 'true'].includes(String(meta(order.meta_data as Meta, 'is_vat_exempt') ?? '').toLowerCase())
  const numbered = VAT_META_KEYS.some((key) => String(meta(order.meta_data as Meta, key) ?? '').trim() !== '')
  if (exempt) return { customerType: 'business', vatNumber: RECORDED_ID, businessId: { state: 'valid', identifier: { kind: 'vat_number', value: RECORDED_ID } } }
  if (numbered) return { customerType: 'business', vatNumber: RECORDED_ID, businessId: { state: 'invalid' } }
  return { customerType: 'private', vatNumber: null, businessId: { state: 'not_checked' } }
}

type AddressFields = { country?: string; state?: string; postcode?: string; city?: string; address_1?: string; address_2?: string; company?: string }

const addressOf = (address: AddressFields | undefined): QuoteAddress | null =>
  address?.country
    ? { country: address.country, state: address.state || null, postcode: address.postcode || null, city: address.city || null, line1: address.address_1 || null, line2: address.address_2 || null, company: address.company || null }
    : null

/** A settled order's coupons were usable when it was placed: usage counts and an e-mail binding are not judged again. */
export function asSettled(coupons: CouponFact[]): CouponFact[] {
  return coupons.map((coupon) => (coupon.state === 'found' ? { ...coupon, usageLimitReached: false, emailRestricted: false } : coupon))
}

const bare = (code: string) => normaliseWcCouponCode(code).replace(/-store_credit$/, '')

/** The cart labels of the recording's rules, as a virtual coupon line is named. */
function ruleLabels(rows: ReplayCatalogue['ruleRows']): Set<string> {
  const labels = new Set<string>()
  const walk = (value: unknown, key: string): void => {
    if (typeof value === 'string') {
      if (key === 'cart_label' && value) labels.add(normaliseWcCouponCode(value))
      else if (value.startsWith('{') || value.startsWith('[')) {
        try { walk(JSON.parse(value), key) } catch { /* the rule parser reports it */ }
      }
    } else if (value !== null && typeof value === 'object') for (const [name, entry] of Object.entries(value)) walk(entry, name)
  }
  walk(rows, '')
  return labels
}

function couponFacts(codes: string[], catalogue: ReplayCatalogue): CouponFact[] {
  // A per-user limit is a usage count too; the shop judged it when the order was placed.
  const rows = codes.map((code) => (Object.hasOwn(catalogue.coupons, bare(code)) ? { ...catalogue.coupons[bare(code)]!, usage_limit: null, usage_limit_per_user: null } : null))
  return asSettled(couponFactsOf(codes, rows, {
    productIdByExternal: new Map(Object.entries(catalogue.productIdByExternal)), categoryIdByExternal: new Map(Object.entries(catalogue.categoryIdByExternal)),
    sellableProductIds: new Set(catalogue.sellableProductIds),
  }))
}

/** A found coupon that takes nothing: it keeps the code known where the order's own amounts give the discounts. */
function neutral(index: number, fact: CouponFact, credit: boolean): CouponFact {
  return {
    index, state: 'found', kind: credit ? 'store_credit' : 'percent', amount: '0', expiresAt: null, minimumSpend: null, maximumSpend: null,
    productIds: [], excludedProductIds: [], categoryIds: [], excludedCategoryIds: [], excludeSaleItems: false, individualUse: false,
    freeShipping: fact.state === 'found' && fact.freeShipping, origin: 'loyalty', // 'loyalty' combines with everything
    perCurrency: {}, usageLimitReached: false, emailRestricted: false, modifiedAt: null,
  }
}

function rulesOf(catalogue: ReplayCatalogue, pricedAt: string): RulesFact {
  return parseWooRules(catalogue.ruleRows, {
    productIdByExternal: new Map(Object.entries(catalogue.productIdByExternal)), categoryIdByExternal: new Map(Object.entries(catalogue.categoryIdByExternal)),
    brandIdByExternal: new Map(Object.entries(catalogue.brandIdByExternal)), sellableProductIds: new Set(catalogue.sellableProductIds),
  }, new Date(pricedAt))
}

const RECORDED_ROLES = ['customer', 'subscriber', 'wholesale']

/** The customer's roles, or a refusal where a role rule cannot be judged by them: not recorded, or `other` against a role outside the list. */
function rolesOf(order: Order, catalogue: ReplayCatalogue, rules: RulesFact): { rules: RulesFact; roles: string[] } {
  if (!order.customer_id) return { rules, roles: [] }
  const roles = catalogue.roles[String(order.customer_id)]
  const asked = rules.ok ? rules.rules.flatMap((rule) => rule.conditions.flatMap((c) => (c.kind === 'customer_role' ? c.roles : []))) : []
  const unjudged = asked.length > 0 && (!roles || (roles.includes('other') && asked.some((role) => !RECORDED_ROLES.includes(role))))
  return { rules: unjudged ? { ok: false, unsupported: [{ ruleId: '*', why: 'condition' }] } : rules, roles: roles ?? [] }
}

type PricedLine = { productId: string; quantity: number; subtotal: Decimal; total: Decimal; flagged: boolean }

/** The order's lines by product, or why they cannot be replayed. */
function linesOf(order: Order, catalogue: ReplayCatalogue): PricedLine[] | 'unmapped_product' | 'unsupported_line' {
  const lines = new Map<string, PricedLine>()
  for (const line of order.line_items) {
    const external = String(line.variation_id || line.product_id)
    const productId = catalogue.productIdByExternal[external]
    if (productId === undefined || !Object.hasOwn(catalogue.products, productId)) return 'unmapped_product'
    const quantity = Number(line.quantity)
    if (!Number.isInteger(quantity) || quantity < 1) return 'unsupported_line'
    const next = { productId, quantity, subtotal: amount(line.subtotal), total: amount(line.total), flagged: Boolean(meta(line.meta_data as Meta, '_wdr_discounts')) }
    const known = lines.get(productId)
    if (!known) lines.set(productId, next)
    else {
      if (!known.subtotal.mul(quantity).eq(next.subtotal.mul(known.quantity))) return 'unsupported_line'
      lines.set(productId, { ...known, quantity: known.quantity + quantity, subtotal: known.subtotal.add(next.subtotal), total: known.total.add(next.total), flagged: known.flagged || next.flagged })
    }
  }
  return [...lines.values()]
}

/**
 * The product fact that prices the line as the order did: GBP prices that the engine converts back to the order's unit price. A line whose price
 * a rule changed keeps the catalogue's prices, so that the rule is applied once. Null where the line has no unit price of its own to take.
 */
function productAtOrder(line: PricedLine, catalogue: ReplayCatalogue, fx: FxFact, at: number, ruleCoupon: boolean): ProductFact | null {
  const { fact, regular, sale, saleFrom, saleTo } = catalogue.products[line.productId]!
  const onSale = regular && sale && toDecimal(sale).lt(regular) &&
    (!saleFrom || Date.parse(`${saleFrom}Z`) <= at) && (!saleTo || at <= Date.parse(`${saleTo}Z`)) ? sale : null
  const fromCatalogue = { ...fact, salesPriceBase: regular, salePriceBase: onSale }
  const unit = line.subtotal.div(line.quantity)
  // Without a rate no line is priced; the engine says so.
  if (!fx.ok) return fromCatalogue
  const converted = (gbp: string) => (fx.rate === '1' ? toMoney(gbp) : toQuoteCurrency(gbp, fx))
  const is = (gbp: string | null) => gbp !== null && unit.eq(converted(gbp))
  if (line.flagged && !is(regular) && !is(onSale)) return regular ? fromCatalogue : null
  if (unit.decimalPlaces() > 2) return null
  const own = unit.div(toDecimal(fx.rate).mul(toDecimal(fx.surchargePercent).div(100).add(1))).toFixed(12)
  if (onSale && (is(onSale) || (ruleCoupon && is(regular)))) return { ...fromCatalogue, salePriceBase: is(onSale) ? own : onSale, salesPriceBase: is(onSale) ? regular : own }
  return { ...fact, salesPriceBase: own, salePriceBase: null }
}

const EMPTY_INPUT: QuoteInput = { lines: [], customer: { kind: 'guest' }, customerType: 'private', vatNumber: null, eori: null, shipTo: null, billTo: null, currency: BASE_CURRENCY, codes: [], shippingOptionId: null, pricedAt: '' }

export function quoteInputFromWcOrder(order: WcFullOrder, catalogue: ReplayCatalogue, mode: ReplayMode, options: ReplayOptions = {}): WcOrderFacts {
  const pricedAt = instantOf(order)
  const skipped = (skip: NonNullable<WcOrderFacts['skip']>): WcOrderFacts => ({ input: { ...EMPTY_INPUT, currency: order.currency, pricedAt }, overrides: {}, skip })
  if (order.status === 'cancelled') return skipped('cancelled')
  if (order.status === 'failed') return skipped('failed')
  if ((order.line_items ?? []).length === 0) return skipped('no_lines')
  if (Number.isNaN(Date.parse(pricedAt))) return skipped('unsupported_line')
  const lines = linesOf(order, catalogue)
  if (typeof lines === 'string') return skipped(lines)
  const coupons = couponsOf(order)
  if (coupons.some((coupon) => coupon.conflict) || (order.fee_lines ?? []).some((fee) => wcCouponTextSaysStoreCredit(fee.name ?? '', []))) return skipped('unsupported_line')

  const recordedShipping = options.recordedShipping === true || mode === 'recorded_all'
  const recordedDuty = options.recordedDuty === true || mode === 'recorded_all'
  const recordedDiscounts = mode === 'recorded_prices_and_discounts' || mode === 'recorded_all'
  const shippingLines = shippingLinesOf(order)
  if (recordedShipping && shippingLines.length > 1) return skipped('unsupported_line')

  const labels = ruleLabels(catalogue.ruleRows)
  const coded = coupons.map((coupon, position) => ({ ...coupon, position })).filter((coupon) => coupon.code !== '' && !labels.has(normaliseWcCouponCode(coupon.code)))
  const codes = coded.map((coupon) => coupon.code)
  const shipTo = addressOf(order.shipping as AddressFields) ?? addressOf(order.billing as AddressFields)
  const identity = identityOf(order)
  const fx = fxOf(order, pricedAt)

  const freeShipping = parseFreeShippingMethods(catalogue.settings.freeShipping ? JSON.stringify(catalogue.settings.freeShipping) : null)
  const line = shippingLines[0] as { method_id?: string; instance_id?: string; total: string } | undefined
  const methodId = line ? `${line.method_id ?? ''}:${line.instance_id || '0'}` : null
  const isFree = freeShipping.ok && freeShipping.methods.some((method) => method.id === methodId)
  const option = line && !isFree ? { id: `${RECORDED_ID}:${methodId}`, label: 'Recorded shipping', courierKey: null, net: toMoney(line.total), dutiesIncluded: false, source: 'provider' as const } : null

  const input: QuoteInput = {
    lines: lines.map(({ productId, quantity }) => ({ productId, quantity })),
    customer: order.customer_id ? { kind: 'customer', customerId: `wc-customer-${order.customer_id}` } : { kind: 'guest' },
    customerType: identity.customerType, vatNumber: identity.vatNumber, eori: null,
    shipTo, billTo: addressOf(order.billing as AddressFields),
    currency: order.currency, codes,
    shippingOptionId: !recordedShipping || !line ? null : isFree ? methodId : option!.id,
    pricedAt,
  }
  const settled: Partial<QuoteFacts> = { baseCurrency: BASE_CURRENCY, fx, businessId: identity.businessId, vatRounding: vatRoundingOf(order) }
  if (mode === 'live') return { input, overrides: settled, skip: null }

  const products: ProductFact[] = []
  const ruleCoupon = coupons.some((coupon) => labels.has(normaliseWcCouponCode(coupon.code)))
  for (const priced of lines) {
    const product = productAtOrder(priced, catalogue, fx, Date.parse(pricedAt), ruleCoupon)
    if (!product) return skipped('unsupported_line')
    products.push(product)
  }
  // A rule can name the parent of a variant by its SKU.
  for (const parentId of new Set(products.flatMap((product) => product.parentProductId ?? []))) {
    const parent = catalogue.products[parentId]
    if (parent) products.push(parent.fact)
  }

  const country = shipTo ? destinationCountry(shipTo.country) : null
  const { rules, roles } = rolesOf(order, catalogue, recordedDiscounts ? { ok: true, rules: [] } : rulesOf(catalogue, pricedAt))
  const found = couponFacts(codes, catalogue)
  const credits = creditsOf(order)
  const dutyFees = (order.fee_lines ?? []).filter(isDutyFee).filter((fee) => !['duty_flat', 'uhf'].includes(String(meta(fee.meta_data as Meta, '_wclc_fee_kind') ?? '')))
  const dutyTotal = sum(dutyFees.map((fee) => fee.total))
  const thresholdFx = thresholdFxOf(order, country, catalogue.settings)
  // With the order's own duty fee, the handling fee is inside it: none of ours beside it.
  const fees = catalogue.settings.euFeeConfig ?? {}
  const euFeeConfig = recordedDuty && dutyFees.length > 0
    ? { ...fees, uhfEnabled: false, dutyFeeLineTaxable: dutyFees.some((fee) => amount((fee as { total_tax?: string }).total_tax ?? '0').gt(0)) }
    : fees
  const dutyConfig = recordedDuty
    ? { includeHandling: false, transportMode: 'postal' as const, preferentialRates: false, exportCountry: 'GB', ...catalogue.settings.dutyConfig, ddpCountries: dutyFees.length > 0 && country ? [country] : [] }
    : catalogue.settings.dutyConfig

  const overrides: Partial<QuoteFacts> = {
    ...settled,
    products,
    rules,
    customerRoles: roles,
    ...(codes.length > 0 && { coupons: recordedDiscounts ? found.map((fact, i) => neutral(i, fact, coded[i]!.credit)) : found }),
    ...(recordedDiscounts && { recordedLines: lines.map((l) => ({ productId: l.productId, subtotal: toMoney(l.subtotal), total: toMoney(l.total) })) }),
    taxRates: catalogue.taxRates,
    ...(thresholdFx && { thresholdFx }),
    freeShipping,
    shipping: recordedShipping ? (option ? { ok: true, value: [option] } : NOT_REQUESTED) : NOT_RECORDED,
    duty: recordedDuty
      ? { ok: true, value: { state: dutyTotal.gt(0) ? 'usable' : 'none', duty: toMoney(dutyTotal), salesTax: '0.00', additional: '0.00', excise: '0.00', handling: '0.00', unionHandling: '0.00', currency: order.currency } }
      : NOT_RECORDED,
    balances: credits.length > 0
      ? { ok: true, value: coded.flatMap((coupon, index) => credits.filter((credit) => credit.index === coupon.position).map((credit) => ({ index, balance: toMoney(credit.used), currency: order.currency }))) }
      : NOT_REQUESTED,
    euFeeConfig,
    ...(dutyConfig && { dutyConfig }),
  }
  return { input, overrides, skip: null }
}

// --- Replay reaches nothing ---

/**
 * Dependencies for a replay: every source and the database throw and are noted in `calls`. quote() turns a provider's throw into a failed fact,
 * so a caller checks that `calls` is empty.
 */
export function offlineQuoteDeps(overrides: Partial<QuoteFacts>): { deps: QuoteDeps; calls: string[] } {
  const calls: string[] = []
  const refuse = (name: string) => async (): Promise<never> => {
    calls.push(name)
    throw new Error(`a replay must not reach ${name}`)
  }
  const table = (name: string) => new Proxy({}, { get: (_, method) => refuse(`db.${name}.${String(method)}`) })
  const deps: QuoteDeps = {
    db: { product: table('product'), taxRate: table('taxRate'), fxRate: table('fxRate'), setting: table('setting'), organisation: table('organisation') } as unknown as QuoteDeps['db'],
    shipping: { options: refuse('shipping') }, duty: { quote: refuse('duty') }, balances: { balances: refuse('balances') }, businessIds: { check: refuse('businessIds') },
    catalogue: refuse('catalogue'), rules: refuse('rules'), coupons: refuse('coupons'), roles: refuse('roles'),
    overrides,
  }
  return { deps, calls }
}
