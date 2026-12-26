import { classifyWcCouponLines, normaliseWcCouponCode, wcCouponTextSaysStoreCredit } from '@/lib/connectors/woocommerce/sync/coupon-classification'
import type { WcFullOrder } from '@/lib/connectors/woocommerce/sync/types'
import { toDecimal, type Decimal } from '@/lib/domain/math/decimal'
import { couponInfoFreeShipping, couponInfoId, LEGACY_DUTY_FEE_NAMES, RECORDED_FEE_KINDS, VAT_NUMBER_META_KEYS, WDR_META_KEY, type RecordedCatalogueEntry, type RecordedTaxRate, type WooRecording } from '@/lib/ops/woo-recording'
import type { TaxRateCandidate } from '@/lib/tax/resolve-rate'
import { couponFactsOf } from '../providers/woo-reference'
import { buildWooCatalogue } from '../providers/woo-catalogue'
import { destinationCountry, isEuDestination } from '../quote/destination'
import { parseFreeShippingMethods } from '../quote/free-shipping'
import { runSteps } from '../quote/compute-quote'
import type { QuoteDeps } from '../quote/gather-facts'
import { applyTaxTreatment } from '../quote/steps/tax-treatment'
import { requireDecimal, sumExact, toMoney } from '../quote/money'
import { toQuoteCurrency } from '../quote/shop-rate'
import type { CompleteQuote, CouponFact, FxFact, Money, ProductFact, QuoteAddress, QuoteFacts, QuoteInput, QuoteLine, TaxTreatment, ThresholdFxFact, VatRoundingFact } from '../quote/types'
import { parseWooRules, ruleChangeTime } from '../rules/parse-woo-rules'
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
 * MODES. `live`: only what the order settled is given (rate, business identifier, VAT rounding), and the recorded shipping and duty where the
 * options ask for them; everything else is gathered. Give its deps through `settledDeps`. The three recorded
 * modes give every fact, so that nothing outside is reached (`offlineQuoteDeps`); a fact the recording does not hold is a failed one, and the quote
 * says so. `recorded_prices` prices each line as the order did; `..._and_discounts` also takes the line amounts after discounts; `recorded_all`
 * also the shipping price and the duty fee. `recordedShipping` and `recordedDuty` take only those, in any mode.
 *
 * SHIPPING METHOD (open). Which `ShippingOption.id` the engine's provider will give a shop method is not known yet, so it is not mapped. With the
 * recorded shipping, the order's shipping line becomes the one option there is, under its own id; where the recording's settings hold a free
 * shipping method of the order's id (`free_shipping:<instance>`), that id is chosen and the engine has to offer it itself. Without it,
 * `shippingOptionId` is null. This holds in `live` mode too.
 *
 * A RULE'S OWN COUPON is a coupon line whose `coupon_info` id is 0; only a line without a readable record is told by the name of a rule's cart
 * label. It is no code of the quote. Where the discounts are computed, its rule has to be among the recording's: else `rule_missing`.
 *
 * MISSING DATA IS A SKIP, never a quote that is complete and wrong. Where the discounts are computed: a coupon the recording has no row for
 * (`coupon_missing`; store credit needs none, its amount is on the order), and a changed line price whose rule is gone (`rule_missing`).
 *
 * A LINE PRICE with `_wdr_discounts` is taken from that record: `initial_price` is the unit price before the rules (ex VAT, order currency), never
 * today's price. Its figures carry float noise, so they are read from their text and rounded to 8 decimals; `discounted_price` has to be the
 * line's subtotal within half a penny (the REST API writes it at 2 decimals); the price is the record's, not the rounded subtotal's.
 *
 * DUTY under the EU low-value scheme (`eu_ioss`) is always the engine's own flat duty: that is what the comparison tests. An older duty line
 * without `_wclc_fee_kind` cannot be told apart from it, so such an order is `legacy_duty`. The input is judged with what the order holds; a
 * `live` quote can gather a threshold rate the order did not have, so its caller asks `legacyDutySkip` again with the quote's treatment.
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
export type SkipReason =
  | 'cancelled' | 'failed' | 'no_lines' | 'unreadable_date'
  | 'blank_amount' // an amount of the order is empty or no number
  | 'unmapped_product' | 'deleted_product'
  | 'bad_quantity' | 'two_prices' // one product at two prices: the engine holds one
  | 'unreadable_sale_date' // a sale price whose dates cannot be read
  | 'unpriced_line' // no unit price of 2 decimals and no record of one
  | 'unreadable_wdr' | 'unknown_fee_kind'
  | 'credit_conflict' // the store-credit and coupon records disagree
  | 'no_coupon_type' // a coupon line without any record of its type
  | 'no_shipping_line' | 'two_shipping_lines'
  | 'rule_missing' | 'coupon_missing' | 'legacy_duty'
export type CaseMark = 'edited_since_order' | 'vat_rounding_undecided'
export type WcOrderFacts = { input: QuoteInput; overrides: Partial<QuoteFacts>; skip: null | SkipReason; marks: CaseMark[] }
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
  deletedExternalIds: string[]
  virtualProductIds: string[]
}

export const BASE_CURRENCY = 'GBP'
const PAID_TOLERANCE = toDecimal('0.05')
// What the REST API's rounding of a line subtotal can differ by.
const HALF_PENNY = toDecimal('0.005')
const MARKUP_CHANGE = Date.parse('2026-12-23T13:56:00Z')
const RECORDED_ID = 'recorded'
const TAX_CATEGORIES: Readonly<Record<string, ProductFact['taxCategory']>> = { '': 'STANDARD', standard: 'STANDARD', 'reduced-rate': 'REDUCED', 'zero-rate': 'ZERO' }
const NOT_REQUESTED = { ok: false, reason: 'not_requested', code: 'not_requested' } as const
const NOT_RECORDED = { ok: false, reason: 'unconfigured', code: 'not_recorded' } as const

// --- The catalogue of a recording ---

// The rate is a percentage and the engine's `TaxRateCandidate` takes it as a number: no money goes through this float.
export const taxRateOf = (rate: RecordedTaxRate): TaxRateCandidate[] => {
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
  if (recording.schemaVersion !== 2 || !shop) throw new Error('A schema 1 recording holds no prices and cannot be replayed: a schema 2 recording is needed')
  // One product of the replay for each translation group of the shop's catalogue; language copies follow it (never a SKU match).
  const links = [...new Set(shop.catalogueMap.products.map((product) => product.group ?? product.id))].map((id) => ({ productId: `wc-${id}`, externalProductId: id }))
  const { maps, termsByProductId } = buildWooCatalogue(shop.catalogueMap, links)

  const products: Record<string, ReplayProduct> = {}
  const virtual: string[] = []
  const add = (entry: RecordedCatalogueEntry) => {
    const external = String(entry.variationId || entry.productId)
    const productId = maps.productIdByExternal.get(external)
    const terms = productId === undefined ? undefined : termsByProductId.get(productId)
    // Without its categories a product cannot be judged by rules and coupons: it stays unmapped.
    if (productId === undefined || !terms || (products[productId] && productId !== `wc-${external}`)) return
    const taxCategory = TAX_CATEGORIES[entry.taxClass ?? '']
    if (!taxCategory) return
    if (entry.virtual) virtual.push(productId)
    products[productId] = {
      regular: entry.regularPrice ?? null, sale: entry.salePrice ?? null, saleFrom: entry.saleFrom ?? null, saleTo: entry.saleTo ?? null,
      fact: {
        productId, sku: entry.sku, name: `Recorded product ${external}`, type: entry.type === 'variable' ? 'VARIABLE' : entry.variationId ? 'VARIANT' : 'SIMPLE',
        lifecycleStatus: 'ACTIVE', sellable: true, salesPriceBase: null, salePriceBase: null, salesPriceTaxInclusive: false, taxCategory,
        parentProductId: entry.variationId ? maps.productIdByExternal.get(String(entry.productId)) ?? null : null,
        ...terms,
        hsCodes: entry.hsCode ? [entry.hsCode] : [], countryOfOrigin: entry.countryOfOrigin ?? null, weightKg: entry.weight ?? null,
        oversellAllowed: false, soldFree: false, lengthCm: entry.length ?? null, widthCm: entry.width ?? null, heightCm: entry.height ?? null,
        shippingClass: entry.shippingClass ?? null, originCodes: terms.originCodes, isBackorder: false,
        virtual: terms.virtual ?? entry.virtual ?? null,
      },
    }
  }
  for (const entry of [...recording.catalogue, ...shop.parents]) add(entry)

  return {
    productIdByExternal: Object.fromEntries(maps.productIdByExternal), categoryIdByExternal: Object.fromEntries(maps.categoryIdByExternal),
    brandIdByExternal: Object.fromEntries(maps.brandIdByExternal), sellableProductIds: [...maps.sellableProductIds], products,
    ruleRows: shop.rules, coupons: Object.fromEntries(shop.coupons.map((coupon) => [coupon.code, coupon.row])), roles: shop.customerRoles,
    taxRates: recording.taxRates.flatMap(taxRateOf), settings, deletedExternalIds: shop.deletedProducts ?? [], virtualProductIds: virtual,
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

/** A GMT time of the shop as an instant; WooCommerce writes it without a zone, so no machine's time zone is applied. */
const gmt = (raw: string): string => (/(Z|[+-]\d{2}:?\d{2})$/.test(raw) ? raw : `${raw}Z`)

/** When the order was created, as an ISO instant; text that no date can be read from where the order has none. */
export const instantOf = (order: Order): string => gmt(String((order as { date_created_gmt?: unknown }).date_created_gmt ?? ''))

const isDispatchLine = (line: { method_title?: string; total?: string }) =>
  (line.method_title ?? '').trim().toLowerCase() === 'shipped by fedex' && amount(line.total ?? '0').isZero()

/** The `_wclc_fee_kind` of a fee line; '' where it has none. */
export const feeKindOf = (fee: { meta_data?: unknown }): string => String(meta(fee.meta_data as Meta, '_wclc_fee_kind') ?? '')

const isDutyFee = (fee: { name?: string; meta_data?: Meta }) =>
  Boolean(meta(fee.meta_data, '_wclc_fee_kind')) || LEGACY_DUTY_FEE_NAMES.includes((fee.name ?? '').trim())

const hasLegacyDuty = (order: Order) => (order.fee_lines ?? []).filter(isDutyFee).some((fee) => !meta(fee.meta_data as Meta, '_wclc_fee_kind'))

/**
 * An older duty line cannot be told from the flat duty the engine charges under the low-value scheme. For a quote with the recorded duty; a
 * `live` caller gives the treatment of the quote it got, as the threshold rate may only be known then.
 */
export const legacyDutySkip = (order: WcFullOrder, treatment: Pick<TaxTreatment, 'scheme'> | null): 'legacy_duty' | null =>
  treatment?.scheme === 'eu_ioss' && hasLegacyDuty(order) ? 'legacy_duty' : null

const classify = (order: Order) =>
  classifyWcCouponLines(order.coupon_lines ?? [], order.meta_data, order.fee_lines, { orderCurrency: order.currency, baseCurrency: BASE_CURRENCY })

/** What names each coupon line; no amount is read. */
const couponRefsOf = (order: Order) =>
  (order.coupon_lines ?? []).map((line) => ({ code: String((line as { code?: unknown }).code ?? ''), infoId: couponInfoId((line as { meta_data?: unknown }).meta_data) }))

function couponsOf(order: Order) {
  const classified = classify(order).lines
  const refs = couponRefsOf(order)
  return (order.coupon_lines ?? []).map((line, i) => ({
    ...refs[i]!,
    gross: sum([(line as { discount?: string }).discount ?? '0', (line as { discount_tax?: string }).discount_tax ?? '0']),
    discount: amount((line as { discount?: string }).discount ?? '0'),
    credit: classified[i]!.kind === 'STORE_CREDIT',
    freeShipping: couponInfoFreeShipping((line as { meta_data?: unknown }).meta_data),
    untyped: !['coupon_info', 'coupon_data'].some((key) => meta((line as { meta_data?: Meta }).meta_data, key) !== undefined),
  }))
}

/** The order's shipping lines, without the empty line dispatch adds. */
export const shippingLinesOf = (order: WcFullOrder) => (order.shipping_lines ?? []).filter((line) => !isDispatchLine(line))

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
  const total = DECIMAL_RE.test(String(order.total)) ? toDecimal(String(order.total)) : null
  const paid = ['paypal', 'stripe'].flatMap((gateway) => {
    const fee = decimalMeta(order, `_${gateway}_fee`)
    const net = decimalMeta(order, `_${gateway}_net`)
    if (!fee || !net) return []
    const currency = meta(order.meta_data as Meta, `_${gateway}_currency`)
    // PayPal stores no payout currency: the sum counts only where it is near the stored total.
    const counts = currency === undefined || currency === '' ? total !== null && fee.add(net).sub(total).abs().lte(PAID_TOLERANCE) : currency === order.currency
    return counts ? [toMoney(fee.add(net))] : []
  })
  return paid.length === 1 ? paid[0]! : null
}

/**
 * The VAT rounding rule the order's line and shipping taxes show: a stored tax of more than 2 decimals means `at_subtotal`; taxes of at most 2
 * where one worked out from the amount has more mean `per_line`. `undecided`: both rules give what is stored.
 */
export function vatRoundingFound(order: WcFullOrder): VatRoundingFact | 'undecided' {
  const percentOf = new Map((order.tax_lines ?? []).map((line) => [line.rate_id, (line as { rate_percent?: number }).rate_percent]))
  let unrounded = false
  for (const line of [...(order.line_items ?? []), ...shippingLinesOf(order)]) {
    if (amount((line as { total_tax?: string }).total_tax ?? '0').decimalPlaces() > 2) return 'at_subtotal'
    const rates = ((line as { taxes?: { id: number; total: string }[] }).taxes ?? []).filter((tax) => tax.total !== '').map((tax) => percentOf.get(tax.id))
    if (rates.length === 0 || rates.some((rate) => typeof rate !== 'number')) continue
    const tax = rates.reduce<Decimal>((total, rate) => total.add(amount(line.total).mul(String(rate)).div(100)), toDecimal(0))
    if (tax.decimalPlaces() > 2) unrounded = true
  }
  return unrounded ? 'per_line' : 'undecided'
}

/** The rule a quote of the order follows: where the order cannot tell, at the subtotal, the shop's setting. */
export function vatRoundingOf(order: WcFullOrder): VatRoundingFact {
  const found = vatRoundingFound(order)
  return found === 'undecided' ? 'at_subtotal' : found
}

/** The two parts that the lines alone settle: they need no shipping or duty. */
export function goodsPartsOf(lines: QuoteLine[]): Pick<WooParts, 'linePrices' | 'discounts'> {
  const linePrices = sumExact(lines.map((line) => requireDecimal(line.unitPrice).mul(line.quantity).sub(requireDecimal(line.rulePriceChange)).toFixed()))
  const discounts = sumExact(lines.flatMap((line) => [requireDecimal(line.ruleDiscount).sub(requireDecimal(line.rulePriceChange)).toFixed(), line.couponDiscount]))
  return { linePrices: toMoney(linePrices), discounts: toMoney(discounts) }
}

export function quotePartsOf(quote: CompleteQuote): WooParts {
  return {
    ...goodsPartsOf(quote.lines), shipping: toMoney(quote.shipping?.net ?? '0'),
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

export function identityOf(order: Order): Pick<QuoteInput, 'customerType' | 'vatNumber'> & { businessId: NonNullable<QuoteFacts['businessId']> } {
  const exempt = ['yes', '1', 'true'].includes(String(meta(order.meta_data as Meta, 'is_vat_exempt') ?? '').toLowerCase())
  const numbered = VAT_NUMBER_META_KEYS.some((key) => String(meta(order.meta_data as Meta, key) ?? '').trim() !== '')
  if (exempt) return { customerType: 'business', vatNumber: RECORDED_ID, businessId: { state: 'valid', identifier: { kind: 'vat_number', value: RECORDED_ID } } }
  if (numbered) return { customerType: 'business', vatNumber: RECORDED_ID, businessId: { state: 'invalid' } }
  return { customerType: 'private', vatNumber: null, businessId: { state: 'not_checked' } }
}

type AddressFields = { country?: string; state?: string; postcode?: string; city?: string; address_1?: string; address_2?: string; company?: string }

const addressOf = (address: AddressFields | undefined): QuoteAddress | null =>
  address?.country
    ? { country: address.country, state: address.state || null, postcode: address.postcode || null, city: address.city || null, line1: address.address_1 || null, line2: address.address_2 || null, company: address.company || null }
    : null

/** The address the order was shipped to: the shipping address, else the billing one. */
export const shipToOf = (order: WcFullOrder): QuoteAddress | null => addressOf(order.shipping as AddressFields) ?? addressOf(order.billing as AddressFields)

/**
 * A settled order's coupons were usable when it was placed: usage counts and an e-mail binding are not judged again. The shop accepted the code,
 * so one it has no coupon for now is missing data, which refuses the quote, not a code to reject.
 */
export function asSettled(coupons: CouponFact[]): CouponFact[] {
  return coupons.map((coupon): CouponFact => {
    if (coupon.state === 'not_found') return { index: coupon.index, state: 'unsupported', why: 'other' }
    return coupon.state === 'found' ? { ...coupon, usageLimitReached: false, emailRestricted: false } : coupon
  })
}

/** The dependencies of a `live` quote of a past order: the coupons it gathers are read as `asSettled`. */
export const settledDeps = (deps: QuoteDeps): QuoteDeps => ({ ...deps, coupons: async (codes) => asSettled(await deps.coupons(codes)) })

/** The key a `ReplayCatalogue` holds a coupon under. */
export const couponKeyOf = (code: string) => normaliseWcCouponCode(code).replace(/-store_credit$/, '')

/** The cart labels of the recording's rules, as a virtual coupon line is named. */
function ruleLabels(rows: ReplayCatalogue['ruleRows']): Set<string> {
  const labels = new Set<string>()
  const walk = (value: unknown, key: string): void => {
    if (typeof value === 'string') {
      if (key === 'cart_label' && value && value !== '0') labels.add(normaliseWcCouponCode(value))
      else if (value.startsWith('{') || value.startsWith('[')) {
        try { walk(JSON.parse(value), key) } catch { /* the rule parser reports it */ }
      }
    } else if (value !== null && typeof value === 'object') for (const [name, entry] of Object.entries(value)) walk(entry, name)
  }
  walk(rows, '')
  return labels
}

/** The rows the shop runs: a disabled or deleted rule gives nothing. */
const liveRules = (rows: ReplayCatalogue['ruleRows']) => rows.filter((row) => String(row.enabled ?? '1') !== '0' && String(row.deleted ?? '0') !== '1')

function couponFacts(codes: string[], catalogue: ReplayCatalogue): CouponFact[] {
  // A per-user limit is a usage count too; the shop judged it when the order was placed.
  const rows = codes.map((code) => (Object.hasOwn(catalogue.coupons, couponKeyOf(code)) ? { ...catalogue.coupons[couponKeyOf(code)]!, usage_limit: null, usage_limit_per_user: null } : null))
  return asSettled(couponFactsOf(codes, rows, {
    productIdByExternal: new Map(Object.entries(catalogue.productIdByExternal)), categoryIdByExternal: new Map(Object.entries(catalogue.categoryIdByExternal)),
    sellableProductIds: new Set(catalogue.sellableProductIds),
  }))
}

/** A found coupon that takes nothing: it keeps the code known where the order's own amounts give the discounts. */
function neutral(index: number, fact: CouponFact, credit: boolean, freeShipping: boolean): CouponFact {
  return {
    index, state: 'found', kind: credit ? 'store_credit' : 'percent', amount: '0', expiresAt: null, minimumSpend: null, maximumSpend: null,
    productIds: [], excludedProductIds: [], categoryIds: [], excludedCategoryIds: [], excludeSaleItems: false, individualUse: false,
    freeShipping: freeShipping || (fact.state === 'found' && fact.freeShipping), origin: 'loyalty', // 'loyalty' combines with everything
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

/** What `_wdr_discounts` says of a line: unit prices before and after the rules, what was saved, the rules that set the price and all it names. */
type WdrRecord = { initial: Decimal; discounted: Decimal; saved: Decimal; priceRules: string[]; rules: string[] }

/** A figure of the record: its text through Decimal, the shop's float noise rounded away. */
const tidy = (value: unknown): Decimal | null => {
  const text = typeof value === 'number' ? String(value) : value
  return typeof text === 'string' && DECIMAL_RE.test(text) ? toDecimal(text).toDecimalPlaces(8) : null
}

type AppliedRule = { id?: unknown; discount?: { applied_in?: unknown } }

/** Undefined where the line holds no record, null where it holds one that cannot be read. */
function wdrRecordOf(line: { meta_data?: unknown }): WdrRecord | null | undefined {
  let value = meta(line.meta_data as Meta, WDR_META_KEY)
  if (value === undefined || value === null || value === '') return undefined
  if (typeof value === 'string') {
    try { value = JSON.parse(value) } catch { return null }
  }
  if (!value || typeof value !== 'object') return null
  const record = value as { initial_price?: unknown; discounted_price?: unknown; saved_amount?: unknown; applied_rules?: unknown }
  const [initial, discounted, saved] = [tidy(record.initial_price), tidy(record.discounted_price), tidy(record.saved_amount)]
  if (!initial || !discounted || !saved || !record.applied_rules || typeof record.applied_rules !== 'object') return null
  const applied = Object.values(record.applied_rules as Record<string, AppliedRule>)
  if (applied.some((rule) => !/^\d+$/.test(String(rule?.id)))) return null
  const onPrice = applied.filter((rule) => rule.discount?.applied_in === 'product_level')
  return { initial, discounted, saved, priceRules: (onPrice.length > 0 ? onPrice : applied).map((rule) => String(rule.id)), rules: applied.map((rule) => String(rule.id)) }
}

type PricedLine = { productId: string; quantity: number; subtotal: Decimal; total: Decimal; record?: WdrRecord }

const sameRecord = (a: WdrRecord, b: WdrRecord) => a.initial.eq(b.initial) && a.discounted.eq(b.discounted)

/** The order's lines by product, or why they cannot be replayed. */
function linesOf(order: Order, catalogue: ReplayCatalogue): PricedLine[] | SkipReason {
  const lines = new Map<string, PricedLine>()
  for (const line of order.line_items) {
    const external = String(line.variation_id || line.product_id)
    if ([external, String(line.product_id)].some((id) => catalogue.deletedExternalIds.includes(id))) return 'deleted_product'
    const productId = catalogue.productIdByExternal[external]
    if (productId === undefined || !Object.hasOwn(catalogue.products, productId)) return 'unmapped_product'
    const quantity = Number(line.quantity)
    if (!Number.isInteger(quantity) || quantity < 1) return 'bad_quantity'
    const subtotal = amount(line.subtotal)
    const record = wdrRecordOf(line)
    // The line's subtotal is the price the record ends at, times the quantity.
    if (record === null || (record && subtotal.sub(record.discounted.mul(quantity)).abs().gt(HALF_PENNY))) return 'unreadable_wdr'
    const next: PricedLine = { productId, quantity, subtotal, total: amount(line.total), record }
    const known = lines.get(productId)
    if (!known) lines.set(productId, next)
    else {
      // With records the price is theirs: each subtotal is rounded on its own.
      const samePrice = known.record && record ? sameRecord(known.record, record) : !known.record && !record && known.subtotal.mul(quantity).eq(next.subtotal.mul(known.quantity))
      if (!samePrice) return 'two_prices'
      lines.set(productId, { ...known, quantity: known.quantity + quantity, subtotal: known.subtotal.add(next.subtotal), total: known.total.add(next.total) })
    }
  }
  return [...lines.values()]
}

/** Whether a sale that started or ended at `text` had done so: null where the date cannot be read. */
const saleInstant = (text: string | null, absent: number): number | null => {
  if (!text) return absent
  const instant = Date.parse(gmt(text))
  return Number.isNaN(instant) ? null : instant
}

/**
 * The product fact that prices the line as the order did: GBP prices that the engine converts back to the order's unit price before the rules
 * (the record's `initial_price` where there is one). A skip reason where the line has no unit price of its own to take, or the product's sale
 * cannot be dated.
 */
function productAtOrder(line: PricedLine, catalogue: ReplayCatalogue, fx: FxFact, at: number, ruleCoupon: boolean): ProductFact | SkipReason {
  const { fact: recorded, regular, sale, saleFrom, saleTo } = catalogue.products[line.productId]!
  // What the order took was sold: a recorded price of 0 asks for no mark.
  const fact: ProductFact = { ...recorded, soldFree: true }
  const reduced = regular && sale && toDecimal(sale).lt(regular) ? sale : null
  const [from, to] = [saleInstant(saleFrom, -Infinity), saleInstant(saleTo, Infinity)]
  if (reduced && (from === null || to === null)) return 'unreadable_sale_date'
  const onSale = reduced && from! <= at && at <= to! ? reduced : null
  const unit = line.record ? line.record.initial : line.subtotal.div(line.quantity)
  // Without a rate no line is priced; the engine says so.
  if (!fx.ok) return { ...fact, salesPriceBase: regular, salePriceBase: onSale }
  // A record is the shop's own price, whatever its decimals; without one only a price in pennies is a unit price.
  if (!line.record && unit.decimalPlaces() > 2) return 'unpriced_line'
  const converted = (gbp: string) => (fx.rate === '1' ? toMoney(gbp) : toQuoteCurrency(gbp, fx))
  const is = (gbp: string | null) => gbp !== null && unit.eq(converted(gbp))
  const own = unit.div(toDecimal(fx.rate).mul(toDecimal(fx.surchargePercent).div(100).add(1))).toFixed(12)
  // A rule changed the price: the price before it is the one a rule works from.
  if (line.record?.saved.gt(0)) return { ...fact, salesPriceBase: own, salePriceBase: onSale && toDecimal(onSale).lt(own) ? onSale : null }
  if (onSale && (is(onSale) || (ruleCoupon && is(regular)))) return { ...fact, salesPriceBase: is(onSale) ? regular : own, salePriceBase: is(onSale) ? own : onSale }
  return { ...fact, salesPriceBase: own, salePriceBase: null }
}

/** Every amount the order is read from is a number: a blank one is a skip, not a throw. */
function hasBlankAmount(order: Order): boolean {
  const is = (value: unknown) => typeof value === 'number' || (typeof value === 'string' && DECIMAL_RE.test(value))
  const unlessAbsent = (value: unknown) => value === undefined || is(value)
  type Line = { total?: unknown; total_tax?: unknown; subtotal?: unknown; discount?: unknown; discount_tax?: unknown }
  const lines = (order.line_items ?? []) as Line[]
  const charges = [...(order.shipping_lines ?? []), ...(order.fee_lines ?? [])] as Line[]
  const coupons = (order.coupon_lines ?? []) as Line[]
  return !(is(order.total) && is(order.total_tax) && lines.every((line) => is(line.subtotal) && is(line.total) && unlessAbsent(line.total_tax)) &&
    charges.every((line) => is(line.total) && unlessAbsent(line.total_tax)) && coupons.every((line) => unlessAbsent(line.discount) && unlessAbsent(line.discount_tax)))
}

type OrderCoupon = ReturnType<typeof couponsOf>[number]

/** Whether a coupon line is a rule's own coupon, told by its record or else by the rule's cart label. */
const ruleCouponIn = (labels: Set<string>) => (coupon: Pick<OrderCoupon, 'code' | 'infoId'>) =>
  coupon.infoId === 0 || (coupon.infoId === null && labels.has(normaliseWcCouponCode(coupon.code)))

const isAfter = (instant: string | null, since: string) => instant !== null && Date.parse(instant) > Date.parse(since)

/** The coupons the order's customer entered, in the order of the quote's codes; `position` is the coupon line's. */
const codedCoupons = <T extends Pick<OrderCoupon, 'code' | 'infoId'>>(coupons: T[], virtual: (coupon: T) => boolean) =>
  coupons.map((coupon, position) => ({ ...coupon, position })).filter((coupon) => coupon.code !== '' && !virtual(coupon))

/** The codes of the order a customer entered, as they are priced: no coupon a discount rule made. Held in memory only. */
export const orderCouponCodes = (order: Order, ruleRows: ReplayCatalogue['ruleRows']): string[] =>
  codedCoupons(couponRefsOf(order), ruleCouponIn(ruleLabels(liveRules(ruleRows)))).map((coupon) => coupon.code)

function couponChangedSince(catalogue: ReplayCatalogue, code: string, since: string): boolean {
  const modified = Object.hasOwn(catalogue.coupons, couponKeyOf(code)) ? catalogue.coupons[couponKeyOf(code)]!.date_modified_gmt : null
  return typeof modified === 'string' && modified !== '' && isAfter(gmt(modified), since)
}

/** The rules the order used: those a line's record names, and those whose cart label a rule coupon line of the order carries. */
function usedRulesOf(recordedIds: ReadonlySet<string>, ruleCoupons: OrderCoupon[], catalogue: ReplayCatalogue) {
  const names = ruleCoupons.map((coupon) => normaliseWcCouponCode(coupon.code))
  return liveRules(catalogue.ruleRows).filter((row) => recordedIds.has(String(row.id)) || [...ruleLabels([row])].some((label) => names.includes(label)))
}

/**
 * The order's own discounts, ex VAT, by where each came from. `coupons`: the entered ones, `index` in the quote's codes, store credit left out
 * (payment, no discount). `rules`: what the automatic rules took, price changes (from the lines' records) and the rules' own coupon lines, with
 * the rules the order used. `changed`: saved after the order. For a `live` or a computed quote of an order that is no skip.
 */
export type DiscountSources = {
  coupons: { index: number; discount: Money; changed: boolean }[]
  rules: { discount: Money; used: { id: string; changed: boolean }[] }
}

export function discountSourcesOf(order: WcFullOrder, catalogue: ReplayCatalogue): DiscountSources {
  const since = instantOf(order)
  const coupons = couponsOf(order)
  const virtual = ruleCouponIn(ruleLabels(liveRules(catalogue.ruleRows)))
  const records = order.line_items.map((line) => ({ quantity: Number(line.quantity), record: wdrRecordOf(line) }))
  const priceChanges = records.reduce(
    (total, { quantity, record }) => (record ? total.add(record.initial.sub(record.discounted).mul(quantity)) : total), toDecimal(0))
  const recordedIds = new Set(records.flatMap(({ record }) => record?.rules ?? []))
  return {
    coupons: codedCoupons(coupons, virtual).flatMap((coupon, index) =>
      (coupon.credit ? [] : [{ index, discount: toMoney(coupon.discount), changed: couponChangedSince(catalogue, coupon.code, since) }])),
    rules: {
      discount: toMoney(coupons.filter(virtual).reduce((total, coupon) => total.add(coupon.discount), priceChanges)),
      used: usedRulesOf(recordedIds, coupons.filter(virtual), catalogue).map((row) => ({ id: String(row.id), changed: isAfter(ruleChangeTime(row.modified_on), since) })),
    },
  }
}

const EMPTY_INPUT: QuoteInput = { lines: [], customer: { kind: 'guest' }, customerType: 'private', vatNumber: null, eori: null, shipTo: null, billTo: null, currency: BASE_CURRENCY, codes: [], shippingOptionId: null, pricedAt: '' }

/** The skips the order shows by itself, without anything of the shop; `quoteInputFromWcOrder` judges these first. */
export function orderOnlySkip(order: WcFullOrder): 'cancelled' | 'failed' | 'no_lines' | 'unreadable_date' | 'blank_amount' | null {
  if (order.status === 'cancelled') return 'cancelled'
  if (order.status === 'failed') return 'failed'
  if ((order.line_items ?? []).length === 0) return 'no_lines'
  if (Number.isNaN(Date.parse(instantOf(order)))) return 'unreadable_date'
  return hasBlankAmount(order) ? 'blank_amount' : null
}

export function quoteInputFromWcOrder(order: WcFullOrder, catalogue: ReplayCatalogue, mode: ReplayMode, options: ReplayOptions = {}): WcOrderFacts {
  const pricedAt = instantOf(order)
  const skipped = (skip: NonNullable<WcOrderFacts['skip']>): WcOrderFacts => ({ input: { ...EMPTY_INPUT, currency: order.currency, pricedAt }, overrides: {}, skip, marks: [] })
  const own = orderOnlySkip(order)
  if (own) return skipped(own)
  const lines = linesOf(order, catalogue)
  if (typeof lines === 'string') return skipped(lines)
  if ((order.fee_lines ?? []).some((fee) => feeKindOf(fee) !== '' && !RECORDED_FEE_KINDS.includes(feeKindOf(fee)))) return skipped('unknown_fee_kind')

  const recordedShipping = options.recordedShipping === true || mode === 'recorded_all'
  const recordedDuty = options.recordedDuty === true || mode === 'recorded_all'
  const recordedDiscounts = mode === 'recorded_prices_and_discounts' || mode === 'recorded_all'
  const computed = mode === 'recorded_prices'

  const labels = ruleLabels(liveRules(catalogue.ruleRows))
  const coupons = couponsOf(order)
  const virtual = ruleCouponIn(labels)
  // A rule's coupon that is told by its name has no record of a type, which says nothing about credit.
  const named = coupons.filter((coupon) => coupon.infoId === null && virtual(coupon) && !wcCouponTextSaysStoreCredit(coupon.code, [])).map((coupon) => coupon.code.trim())
  const untyped = coupons.filter((coupon) => coupon.untyped && !wcCouponTextSaysStoreCredit(coupon.code, [])).map((coupon) => coupon.code.trim())
  const problems = classify(order).signalProblems.filter((problem) => !named.includes(problem.code))
  if (problems.some((problem) => !untyped.includes(problem.code)) ||
    (order.fee_lines ?? []).some((fee) => wcCouponTextSaysStoreCredit(fee.name ?? '', []))) return skipped('credit_conflict')
  if (problems.length > 0) return skipped('no_coupon_type')

  const shippingLines = shippingLinesOf(order)
  if (shippingLines.length === 0 && !lines.every((line) => catalogue.virtualProductIds.includes(line.productId))) return skipped('no_shipping_line')
  if (recordedShipping && shippingLines.length > 1) return skipped('two_shipping_lines')

  const coded = codedCoupons(coupons, virtual)
  const codes = coded.map((coupon) => coupon.code)
  const shipTo = shipToOf(order)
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
  // Rules and coupons are used as they are now; a case judged with one changed since the order says so. It is the comparison's evidence for
  // `rule_or_coupon_changed`. Store credit is left out: it is payment, not a discount, and spending it may touch its record. Using an ordinary coupon
  // does not move its modified date (read in WooCommerce's source, and seen on 98 uses of 83 coupons since September 2026). Known gap: an amount
  // changed only by code may not move the date; such an order is then a failure to look at, never a wrong pass.
  const couponChanged = coded.filter((coupon) => !coupon.credit).some(({ code }) => couponChangedSince(catalogue, code, pricedAt))
  const usedRules = usedRulesOf(new Set(lines.flatMap((line) => line.record?.rules ?? [])), coupons.filter(virtual), catalogue)
  const marks: CaseMark[] = [
    ...(couponChanged || usedRules.some((row) => isAfter(ruleChangeTime(row.modified_on), pricedAt)) ? ['edited_since_order' as const] : []),
    ...(vatRoundingFound(order) === 'undecided' ? ['vat_rounding_undecided' as const] : []),
  ]
  const country = shipTo ? destinationCountry(shipTo.country) : null
  const dutyFees = (order.fee_lines ?? []).filter(isDutyFee).filter((fee) => !['duty_flat', 'uhf'].includes(feeKindOf(fee)))

  /** The shipping and duty taken from the order, where asked for: the same in every mode. */
  const fromOrder = (): Partial<QuoteFacts> => {
    const dutyTotal = sum(dutyFees.map((fee) => fee.total))
    // With the order's own duty fee, the handling fee is inside it: none of ours beside it.
    const fees = catalogue.settings.euFeeConfig ?? {}
    const euFeeConfig = dutyFees.length > 0
      ? { ...fees, uhfEnabled: false, dutyFeeLineTaxable: dutyFees.some((fee) => amount((fee as { total_tax?: string }).total_tax ?? '0').gt(0)) }
      : fees
    return {
      ...(recordedShipping && {
        shipping: option ? { ok: true as const, value: [option] } : NOT_REQUESTED,
        ...(catalogue.settings.freeShipping && { freeShipping }),
      }),
      ...(recordedDuty && {
        duty: { ok: true as const, value: { state: dutyTotal.gt(0) ? 'usable' as const : 'none' as const, duty: toMoney(dutyTotal), salesTax: '0.00', additional: '0.00', excise: '0.00', handling: '0.00', unionHandling: '0.00', currency: order.currency } },
        euFeeConfig,
        dutyConfig: { includeHandling: false, transportMode: 'postal' as const, preferentialRates: false, exportCountry: 'GB', ...catalogue.settings.dutyConfig, ddpCountries: dutyFees.length > 0 && country ? [country] : [] },
      }),
    }
  }
  const live: WcOrderFacts = { input, overrides: { ...settled, ...fromOrder() }, skip: null, marks }
  const legacyDuty = recordedDuty && hasLegacyDuty(order)
  // In live mode the rest is gathered. Only an older duty line still needs the order's facts, to be judged.
  if (mode === 'live' && !legacyDuty) return live

  if (computed) {
    const ids = new Set(liveRules(catalogue.ruleRows).map((row) => String(row.id)))
    const renamed = coupons.some((coupon) => virtual(coupon) && !labels.has(normaliseWcCouponCode(coupon.code)))
    const gone = lines.some((line) => line.record?.saved.gt(0) && (line.record.priceRules.length === 0 || line.record.priceRules.some((id) => !ids.has(id))))
    if (renamed || gone) return skipped('rule_missing')
    if (coded.some((coupon) => !coupon.credit && !Object.hasOwn(catalogue.coupons, couponKeyOf(coupon.code)))) return skipped('coupon_missing')
  }

  const products: ProductFact[] = []
  const ruleCoupon = coupons.some(virtual)
  for (const priced of lines) {
    const product = productAtOrder(priced, catalogue, fx, Date.parse(pricedAt), ruleCoupon)
    if (typeof product === 'string') return skipped(product)
    products.push(product)
  }
  // A rule can name the parent of a variant by its SKU.
  for (const parentId of new Set(products.flatMap((product) => product.parentProductId ?? []))) {
    const parent = catalogue.products[parentId]
    if (parent) products.push(parent.fact)
  }

  const { rules, roles } = rolesOf(order, catalogue, recordedDiscounts ? { ok: true, rules: [] } : rulesOf(catalogue, pricedAt))
  // Store credit is payment: the order's own line is enough to apply it where the shop's row no longer says so.
  const found = couponFacts(codes, catalogue).map((fact, i) => (coded[i]!.credit && !(fact.state === 'found' && fact.kind === 'store_credit') ? neutral(i, fact, true, coded[i]!.freeShipping) : fact))
  const credits = creditsOf(order)
  const thresholdFx = thresholdFxOf(order, country, catalogue.settings)
  const overrides: Partial<QuoteFacts> = {
    ...settled,
    products,
    rules,
    customerRoles: roles,
    ...(codes.length > 0 && { coupons: recordedDiscounts ? found.map((fact, i) => neutral(i, fact, coded[i]!.credit, coded[i]!.freeShipping)) : found }),
    ...(recordedDiscounts && { recordedLines: lines.map((l) => ({ productId: l.productId, subtotal: l.subtotal.toFixed(), total: l.total.toFixed() })) }),
    taxRates: catalogue.taxRates,
    ...(thresholdFx && { thresholdFx }),
    freeShipping,
    shipping: NOT_RECORDED,
    duty: NOT_RECORDED,
    euFeeConfig: catalogue.settings.euFeeConfig ?? {},
    ...(catalogue.settings.dutyConfig && { dutyConfig: catalogue.settings.dutyConfig }),
    ...fromOrder(),
    balances: credits.length > 0
      ? { ok: true, value: coded.flatMap((coupon, index) => credits.filter((credit) => credit.index === coupon.position).map((credit) => ({ index, balance: toMoney(credit.used), currency: order.currency }))) }
      : NOT_REQUESTED,
  }
  const legacySkip = legacyDuty ? legacyDutySkip(order, runSteps(input, overrides, applyTaxTreatment).treatment) : null
  if (legacySkip) return skipped(legacySkip)
  return mode === 'live' ? live : { input, overrides, skip: null, marks }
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
