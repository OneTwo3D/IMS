import { readWcShippingLineCourierKey } from '@/lib/connectors/woocommerce/sync/courier-key'
import type { WcFullOrder } from '@/lib/connectors/woocommerce/sync/types'
import { sumExact, toMoney } from '../quote/money'
import { toDecimal } from '@/lib/domain/math/decimal'
import { surchargeMismatches } from '../providers/woo-reference'
import type { ShippingOption } from '../providers/types'
import { computeQuote, runSteps } from '../quote/compute-quote'
import { gatherQuoteFacts, type QuoteDeps } from '../quote/gather-facts'
import { applyLines } from '../quote/steps/lines'
import { ENGINE_VERSION, type Quote, type QuoteFacts, type QuoteInput } from '../quote/types'
import { hasUnknownVirtual, unknownVirtualLines } from '../quote/virtual'
import { classify, type ChangeEvidence, type ClassifyArgs, type ComparisonCause, type ComparisonSkip, type ComparisonStatus, type PartDiff } from './classify'
import { channelSkip, madeByStaff, quoteMatches, storedTotalSkip, wooTreatmentOf } from './compare'
import {
  BASE_CURRENCY, discountSourcesOf, goodsPartsOf, identityOf, instantOf, legacyDutySkip, orderOnlySkip, quoteInputFromWcOrder, settledDeps, shipToOf, shippingLinesOf, wooPartsOf,
  type DiscountSources, type ReplayCatalogue, type ReplayMode, type WcOrderFacts, type WooParts,
} from './from-wc-order'
import { regionOf, type Region } from './region'
import { faultStreak, type FaultKind, type OrderEvent } from './streak'
import { redactTrace } from './trace-redaction'

/**
 * THE COMPARISON RUN: past orders quoted by the engine and judged. Pure: no database, settings, clock or network; everything through
 * `ComparisonPorts`, whose behaviour each member states. Nothing here logs, and no text of an error is read or returned: it could hold an address
 * or a code. See docs/cart-engine.md.
 */

export const MAX_ORDERS_PER_RUN = 200
/** A LIVE run asks for more than its cap, so that orders left for a later run do not keep those behind them waiting. */
const PENDING_PER_CAP = 4
const MAX_PENDING = 400
/** The orders a REPLAY run reads from the shop at most. */
const MAX_REPLAY_READS = 1000
/** An order older than this that is left for later because of its own state is given up. */
const GIVE_UP_AFTER_MS = 7 * 24 * 60 * 60 * 1000

export type ComparisonKind = 'LIVE' | 'REPLAY'
export type OrderRef = { salesOrderId: string; externalOrderId: string; orderCreatedAt: string }
/** `replayed`: the order has a REPLAY row. */
export type OlderOrderRef = OrderRef & { replayed: boolean }
export type OrderSelection = { from: Date; to: Date; regions: Region[] }

export type ComparisonRow = {
  salesOrderId: string; kind: ComparisonKind; status: ComparisonStatus; cause: ComparisonCause | null; skipReason: string | null
  /** Null, as `currency` is, only on a given-up order the shop's record of which could not be read. */
  region: Region | null; tradeAccount: boolean; currency: string | null; orderCreatedAt: Date
  parts: PartDiff[]; marks: string[]
  recordedFxRate: string | null; imsFxRate: string | null; fxRateDiffers: boolean
  surchargePercent: string | null; surchargeDiffers: boolean
  /** The shop's markup of the currency as this run read it, `none` where the shop states none; null in the base currency and where nothing was compared. */
  shopMarkup: string | null
  wooScheme: string | null; imsScheme: string | null
  trace: unknown; engineVersion: number; comparedAt: Date
}

/** The GBP prices observed last at or before an instant, and whether an observation of the product follows it (a price changed since). */
export type PriceInForce = { regularPrice: string | null; salePrice: string | null; changedSince: boolean }

export type ComparisonPorts = {
  /** The setting or key a run of this kind cannot do without, by name, or null. Asked before anything else. */
  missingSetting: (kind: ComparisonKind) => Promise<string | null>
  /** LIVE only: states when the comparison was first on, where nothing states it yet; never overwrites. False where what is stated is no date or lies ahead. */
  startLiveComparison: (now: Date) => Promise<boolean>
  /** LIVE only: a row per product whose GBP regular or sale price differs from its latest one. */
  recordPriceObservations: (now: Date) => Promise<void>
  /** By product id; a product with no observation at or before `at` has no entry. */
  pricesInForce: (productIds: string[], at: Date) => Promise<Map<string, PriceInForce>>
  /** LIVE only. IMS product id to the currencies the shop holds a fixed price in. Throws on a refused read. */
  fixedPriceProducts: () => Promise<Map<string, string[]>>
  /** Aelia's markup per currency. Throws on a refused read. */
  aeliaMarkups: () => Promise<Record<string, string | null>>
  /** The surcharges the IMS is set to use; null where the setting cannot be read. */
  imsSurcharges: () => Promise<Record<string, string> | null>
  /** 1 GBP in the currency at the instant, without surcharge; null where there is no rate. */
  imsFxRate: (currency: string, at: Date) => Promise<string | null>
  tradeRoles: () => Promise<string[]>
  /** WooCommerce orders not yet compared LIVE, oldest first. */
  pendingOrders: (limit: number) => Promise<OrderRef[]>
  /** Orders of the selection without those of `tried`; never compared first, then the longest ago compared. */
  olderOrders: (selection: OrderSelection, limit: number, tried: string[]) => Promise<OlderOrderRef[]>
  /** `code` is a word, never a message. 'not_found': the shop's own answer that it has no such order, which is no failed read. */
  readOrder: (externalOrderId: string) => Promise<{ ok: true; order: WcFullOrder } | { ok: false; code: string }>
  /**
   * The shop's sources as they are now, for this order: products are keyed by IMS product id, coupons by `couponKeyOf(code)`, roles by the shop's
   * customer id as text. Anything that cannot be read, the order's customer's roles too, is `ok: false`, never an empty list; a customer the shop
   * does not have has no entry in `roles`. `settings.freeShipping` is the stored setting. `limitedTaxRates`: how many of the shop's VAT rates are
   * limited to a state or postcode, which the engine leaves out.
   */
  catalogue: (order: WcFullOrder) => Promise<{ ok: true; value: ReplayCatalogue; limitedTaxRates?: number } | { ok: false; code: string }>
  /**
   * The engine's sources, asked for once per order; `roles` and `overrides` are not used. Its `coupons` MUST THROW where the shop cannot be read
   * (`wooCouponsSource` answers 'unsupported' then, which would be judged a failure). `dutyConfig` and `euFeeConfig` throw likewise.
   */
  liveDeps: () => Promise<QuoteDeps>
  /**
   * The orders of `ids` (IMS sales order ids or order numbers) whose LIVE row says they were given up after an error: `refs` can be read from the
   * shop again, `cannotCompare` lack their shop link or creation date. `notGivenUp` are those of `ids` that name no such order.
   */
  givenUpOrders: (ids: string[]) => Promise<{ refs: OrderRef[]; notGivenUp: string[]; cannotCompare: CannotCompare[] }>
  /**
   * A LIVE row is final: a second one of the same order is dropped. The one exception: a row given up after an error holds no verdict, and a row
   * that is not itself a give-up takes its place. A REPLAY row replaces the order's own REPLAY row.
   */
  save: (row: ComparisonRow) => Promise<void>
}

/**
 * `lockLost`: whether the run no longer holds the lock that keeps a second run away; asked before each order. `orders`: a LIVE run that judges
 * these given-up orders again instead of the waiting ones, and never gives one up.
 */
export type ComparisonOptions = { kind: ComparisonKind; maxOrders: number; now: Date; selection?: OrderSelection; lockLost?: () => boolean; orders?: string[] }

/** A database or settings fault met through a port: ours, never a failed read of the shop. */
export class OurFault extends Error {
  override readonly name = 'OurFault'
  constructor() {
    super('our_fault')
  }
}
export type StopReason = 'budget_spent' | 'unconfigured' | 'provider_refused' | 'shop_unreadable' | 'provider_unavailable' | 'errors' | 'lock_lost'
export type ErrorStep = 'read' | 'catalogue' | 'quote' | 'save'
/** An order given up after an error that a named run cannot take: what the IMS no longer holds of it. */
export type CannotCompare = { id: string; missing: ('shop_link' | 'creation_date')[] }
export type ComparisonSummary = {
  compared: number; matched: number; passed: number; failed: number; skipped: number; notCompared: number; errors: number
  /** `errors` by the step that threw: the shop's order record, its catalogue, the quote and judgement, or the save of the row. */
  errorsBy: Record<ErrorStep, number>
  /** Of `skipped`: orders given up after seven days. */
  gaveUp: number
  /** REPLAY: orders read from the shop that are in none of the regions asked for, and whether orders never replayed were left untried. */
  outOfRegion: number; more: boolean
  stopped: StopReason | null; missing?: string
  /** A run for named orders: those that are not given up after an error, so nothing was done with them. */
  notGivenUp?: string[]
  /** A run for named orders: those given up after an error that lack what reading them from the shop takes. */
  cannotCompare?: CannotCompare[]
}

export type Retry = 'provider' | 'budget_spent' | 'unconfigured' | 'provider_refused' | 'business_id' | 'balances' | 'product_terms'
type LineFact = { productId: string; unitPrice: string; regularUnitPrice: string }
type ShippingLine = WcFullOrder['shipping_lines'][number]

type FreeText = string | null | undefined

/** A shipping method's name as it is compared: without the duty words the shop appends, whitespace folded, case ignored. */
function labelOf(label: FreeText): string {
  return (label ?? '').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim().toLowerCase().replace(/ - (duties & tax included|without duties & tax)$/, '').trim()
}

const only = <T>(list: T[]): T | null => (list.length === 1 ? list[0]! : null)

/**
 * The option of the engine that is the order's shipping method, or null: never a guess. Free shipping by method id; else by courier key where the
 * line stores one (its text in brackets apart, where only one option has that rate); else by name. An order with two shipping lines has none.
 */
export function chooseShippingOption(lines: ShippingLine[], options: ShippingOption[]): ShippingOption | null {
  const line = only(lines)
  if (!line) return null
  if (line.method_id === 'free_shipping') {
    const id = `free_shipping:${(line as { instance_id?: string }).instance_id || '0'}`
    return options.find((option) => option.id === id) ?? null
  }
  const paid = options.filter((option) => option.source === 'provider')
  const key = readWcShippingLineCourierKey(line)
  if (key !== null) {
    const rate = (value: string) => value.split('(')[0]!.trim()
    return only(paid.filter((option) => option.courierKey === key)) ?? only(paid.filter((option) => option.courierKey !== null && rate(option.courierKey) === rate(key)))
  }
  const name = labelOf(line.method_title)
  return name === '' ? null : only(paid.filter((option) => labelOf(option.label) === name))
}

// Codes of questions that were never put to a provider, or that it refuses as they are: asking again gives the same, so the order fails.
const NOT_ASKED = ['product_terms_unknown', 'calcurates_no_address', 'calcurates_weight_missing', 'calcurates_bad_line', 'dutify_bad_request']
const FINAL = {
  shipping: new Set([...NOT_ASKED, 'http_400', 'http_422']),
  duty: new Set([...NOT_ASKED, 'dutify_http_400', 'dutify_http_422']),
  balances: new Set(NOT_ASKED),
}
// Codes that speak of the key or the account, not of the order: every other order would get the same.
const KEY_REFUSED: Record<keyof typeof FINAL, ReadonlySet<string>> = {
  shipping: new Set(['http_401', 'http_403', 'http_429']),
  duty: new Set(['dutify_auth', 'dutify_quota', 'dutify_rate_limited']),
  balances: new Set(),
}
const ENDS_THE_RUN: ReadonlySet<string> = new Set(['budget_spent', 'unconfigured', 'provider_refused'])

/** Why the order is to be tried again instead of judged: an answer is missing that another run may get. `shipping`: whether the quote needs a provider's price. */
export function retryReasonOf(facts: QuoteFacts, need: { shipping: boolean }): Retry | null {
  const found: Retry[] = []
  for (const source of ['shipping', 'duty', 'balances'] as const) {
    const answer = source === 'shipping' && !need.shipping ? undefined : facts[source]
    if (!answer || answer.ok || answer.reason === 'not_requested' || FINAL[source].has(answer.code)) continue
    found.push(answer.code === 'budget_spent' ? 'budget_spent'
      : answer.reason === 'unconfigured' ? 'unconfigured'
        : KEY_REFUSED[source].has(answer.code) ? 'provider_refused'
          : source === 'balances' ? 'balances' : 'provider')
  }
  if (facts.businessId?.state === 'unavailable') found.push('business_id')
  // What ends the run comes first.
  return found.find((reason) => ENDS_THE_RUN.has(reason)) ?? found[0] ?? null
}

/**
 * Price evidence of the lines: what the shop's records say of EVERY line whose live price differs from the order's. One changed product excuses no
 * other line; the two kinds may be mixed over lines. `earlier`: the lines as the engine prices them with the prices in force at the order, of the
 * products whose price changed since; a line has that evidence only where this arrives at the order's unit price. (A WooCommerce order stores no
 * regular price of its own, so there is none to hold it against.)
 */
export function priceEvidenceOf({ live, recorded, earlier, fixed, currency }: {
  live: LineFact[]; recorded: LineFact[]; earlier: LineFact[]; fixed: ReadonlyMap<string, string[]>; currency: string
}): { priceChangedSince: boolean; fixedCurrencyPrice: boolean } {
  const priceOf = (lines: LineFact[]) => new Map(lines.map((line) => [line.productId, `${toDecimal(line.unitPrice).toFixed(2)} ${toDecimal(line.regularUnitPrice).toFixed(2)}`]))
  const unitOf = (lines: LineFact[]) => new Map(lines.map((line) => [line.productId, toDecimal(line.unitPrice).toFixed(2)]))
  const [now, then] = [priceOf(live), priceOf(recorded)]
  const [ordered, before] = [unitOf(recorded), unitOf(earlier)]
  const differing = [...new Set([...now.keys(), ...then.keys()])].filter((productId) => now.get(productId) !== then.get(productId))
  const changed = (productId: string) => before.has(productId) && before.get(productId) === ordered.get(productId)
  const isFixed = (productId: string) => currency !== BASE_CURRENCY && (fixed.get(productId)?.includes(currency) ?? false)
  const explained = differing.every((productId) => changed(productId) || isFixed(productId))
  return { priceChangedSince: explained && differing.some(changed), fixedCurrencyPrice: explained && differing.some(isFixed) }
}

/** The mark of a changed rule or coupon the order used, or a rule the live quote applied that changed after the order (a new one). */
export function ruleChangedSince(marks: string[], live: Quote, rules: QuoteFacts['rules'], createdAt: string): boolean {
  if (marks.includes('edited_since_order')) return true
  if (!rules?.ok) return false
  const applied = appliedRules(live)
  return rules.rules.some((rule) => applied.has(rule.id) && changedAfter(rule.modifiedAt, createdAt))
}

const appliedRules = (live: Quote) => new Set(live.trace.filter((entry) => entry.code === 'rule_applied').map((entry) => String(entry.detail.ruleId)))
const changedAfter = (modifiedAt: string | null, since: string) => modifiedAt !== null && Date.parse(modifiedAt) > Date.parse(since)

/**
 * Rule or coupon evidence, per source: that something changed (`ruleChangedSince`) excuses no discount of something that did not. A coupon whose
 * discount in the quote differs from the order's must itself have changed since; the automatic rules are one source, of which at least one must
 * have. `otherSources`: that source differs and also holds a rule that did not change.
 */
function discountEvidenceOf(changed: boolean, sources: DiscountSources, live: Quoted, createdAt: string): { changed: boolean; otherSources: boolean } {
  const none = { changed: false, otherSources: false }
  if (!changed) return none
  const taken = new Map<number, string>()
  for (const { code, detail } of live.quote.trace) if (code === 'coupon_applied') taken.set(Number(detail.index), String(detail.amount))
  const couponChanged = (index: number) => {
    const fact = live.facts.coupons?.find((coupon) => coupon.index === index)
    return fact?.state === 'found' && changedAfter(fact.modifiedAt, createdAt)
  }
  if (sources.coupons.some((coupon) => toMoney(taken.get(coupon.index) ?? '0') !== coupon.discount && !coupon.changed && !couponChanged(coupon.index))) return none

  if (toMoney(sumExact(live.quote.lines.map((line) => line.ruleDiscount))) === sources.rules.discount) return { changed: true, otherSources: false }
  const rules = new Map(sources.rules.used.map((rule) => [rule.id, rule.changed]))
  const stated = live.facts.rules?.ok ? live.facts.rules.rules : []
  for (const id of appliedRules(live.quote)) {
    rules.set(id, rules.get(id) === true || changedAfter(stated.find((rule) => rule.id === id)?.modifiedAt ?? null, createdAt))
  }
  const states = [...rules.values()]
  return states.includes(true) ? { changed: true, otherSources: states.includes(false) } : none
}

// What an order's recorded facts settle and a live replay has to gather again, as the live quote did.
const GATHERED_LIVE = ['shipping', 'duty', 'freeShipping', 'euFeeConfig', 'dutyConfig', 'thresholdFx', 'taxRates', 'balances'] as const

/**
 * A replay of a LIVE run: the order's prices (and discounts) over the live quote. Shipping and duty are asked of the live providers, so that no
 * price or rule evidence can pass a shipping or duty difference; of the products only the two GBP prices are the order's, so that nothing else
 * (a weight, an origin) differs from the live quote. Null where the replay is a skip.
 */
export function replayOverlay(replay: WcOrderFacts, live: QuoteFacts, shippingOptionId: string | null): { input: QuoteInput; overrides: Partial<QuoteFacts> } | null {
  if (replay.skip !== null) return null
  const overrides: Partial<QuoteFacts> = { ...replay.overrides }
  for (const key of GATHERED_LIVE) delete overrides[key]
  const prices = new Map((replay.overrides.products ?? []).map((product) => [product.productId, product]))
  overrides.products = (live.products ?? []).map((product) => {
    const recorded = prices.get(product.productId)
    return recorded ? { ...product, salesPriceBase: recorded.salesPriceBase, salePriceBase: recorded.salePriceBase, soldFree: recorded.soldFree } : product
  })
  // The order was priced by the shop, which drops the sale price of an item a rule wins: its recorded prices are judged the same way.
  return { input: { ...replay.input, shippingOptionId }, overrides: { ...overrides, saleAgainstRule: 'shop' } }
}

/** The trace entries that say a sale price was set against a rule: the shop may have priced the basket otherwise. */
const SALE_ENTRIES: ReadonlySet<string> = new Set(['sale_price_kept', 'exclusive_rule_passed_over'])

/**
 * THE SHOP'S WAY WITH A SALE ITEM. The engine sells at the lower of the sale price and a rule's price; the shop drops the sale price. Where `live`
 * set a sale price against a rule and does not match the order, the same facts are priced the shop's way. Only where the item prices and discounts
 * then agree with the order's does `ask` quote it in full (shipping and duty can cost a request). `replay`: that quote. `shopLike`: what the
 * shop's discounts are read from, `live` itself where the question does not arise.
 */
export async function shopSaleReplay(woo: WooParts, live: Quoted, ask: () => Promise<Quote>, wooTreatment: ClassifyArgs['wooTreatment'] = null): Promise<{ replay?: Quote; shopLike: Quoted }> {
  if (!live.quote.trace.some((entry) => SALE_ENTRIES.has(entry.code)) || !differs(woo, live.quote, wooTreatment)) return { shopLike: live }
  const goods = computeQuote(live.input, { ...live.facts, saleAgainstRule: 'shop' })
  const parts = goodsPartsOf(goods.lines)
  if (parts.linePrices !== woo.linePrices || parts.discounts !== woo.discounts) return { shopLike: { ...live, quote: goods } }
  const replay = await ask()
  return { replay, shopLike: { ...live, quote: replay } }
}

// --- The sources of one order ---

/** Each question once: an equal one is answered from memory, with a copy, so that no two quotes share a fact. */
export function remembered<A extends unknown[], R>(call: (...args: A) => Promise<R>): (...args: A) => Promise<R> {
  const answers = new Map<string, Promise<R>>()
  return async (...args) => {
    const key = JSON.stringify(args)
    let answer = answers.get(key)
    if (!answer) answers.set(key, (answer = call(...args)))
    return structuredClone(await answer)
  }
}

/**
 * Whether every VAT rate the quote lacks may be lacking only because a flag is unknown: that of a ZERO product, which as a voucher (virtual) would
 * take the home country's zero rate and as goods has none abroad. Only a product nobody has marked: a Gift card answer of yes or no settles the rate
 * without the flag (`giftCardReading`). A rate missing on anything else is missing whatever the flag says.
 */
function ratesMissingByFlag({ facts, quote }: Quoted): boolean {
  const zero = new Set((facts.products ?? []).filter((product) => product.taxCategory === 'ZERO' && product.giftCard == null).map((product) => product.productId))
  const byFlag = new Set(unknownVirtualLines(facts, quote.lines).map((line) => line.productId).filter((productId) => zero.has(productId)))
  const missing = quote.trace.filter((entry) => entry.code === 'vat_rate_missing')
  return missing.length > 0 && missing.every((entry) => entry.detail.for === 'line' && byFlag.has(String(entry.detail.productId)))
}

/**
 * Whether the live quote lacks only what only the shop's catalogue can say: that a product is virtual or not (its helper plugin is older than 1.7.0,
 * or the catalogue does not hold the product), so that no shipping was asked. Such a quote says nothing about the engine, so the order is left, as
 * for a provider that did not answer. Not where the quote is incomplete for anything else too, nor where the goods, which do not depend on the flag,
 * already differ from the order's (read also the shop's way with a sale item): that order is judged, and fails, as any other.
 */
function notJudgeableTerms(live: Quoted, woo: WooParts): boolean {
  const { input, facts, quote } = live
  if (quote.status !== 'incomplete' || !hasUnknownVirtual(facts, quote.lines)) return false
  if (!quote.reasons.every((reason) => reason === 'shipping_unavailable' || (reason === 'tax_rate_missing' && ratesMissingByFlag(live)))) return false
  const agrees = (lines: Quote['lines']) => {
    const goods = goodsPartsOf(lines)
    return goods.linePrices === woo.linePrices && goods.discounts === woo.discounts
  }
  return agrees(quote.lines) || agrees(computeQuote(input, { ...facts, saleAgainstRule: 'shop' }).lines)
}

type Sources = { deps: QuoteDeps; refused: () => 'ours' | 'shop' | 'source' | null }

/** The order's sources, shared by its passes and replays. `refused()`: a read was refused, which the quote itself may not show. */
function sourcesOf(live: QuoteDeps): Sources {
  const refused = new Set<'ours' | 'shop' | 'source'>()
  const noted = <A extends unknown[], R>(kind: 'shop' | 'source', call: (...args: A) => Promise<R>) => remembered(async (...args: A) => {
    try {
      return await call(...args)
    } catch (error) {
      refused.add(error instanceof OurFault ? 'ours' : kind)
      throw error
    }
  })
  const catalogue = noted('shop', live.catalogue)
  const options = remembered((request: Parameters<QuoteDeps['shipping']['options']>[0]) => live.shipping.options(request))
  const duty = remembered((request: Parameters<QuoteDeps['duty']['quote']>[0]) => live.duty.quote(request))
  const balances = noted('source', (codes: string[], currency: string) => live.balances.balances(codes, currency))
  const dutyConfig = live.dutyConfig && noted('source', live.dutyConfig)
  const euFeeConfig = live.euFeeConfig && noted('source', live.euFeeConfig)
  const deps: QuoteDeps = {
    db: live.db, businessIds: live.businessIds, shipping: { options }, duty: { quote: duty }, balances: { balances },
    catalogue: async () => {
      const read = await catalogue()
      if (!read.ok) refused.add('shop')
      return read
    },
    rules: noted('shop', live.rules), coupons: noted('shop', live.coupons), roles: live.roles,
    ...(dutyConfig && { dutyConfig }), ...(euFeeConfig && { euFeeConfig }),
  }
  return { deps, refused: () => (['ours', 'shop', 'source'] as const).find((kind) => refused.has(kind)) ?? null }
}

/** For a REPLAY: every source of the shop, and the shipping and identifier services, throw; `ask` throws where one was reached, caught or not. */
export function sealedFrom(live: QuoteDeps): { deps: QuoteDeps; ask: <T>(run: () => Promise<T>) => Promise<T> } {
  let reached = false
  const never = async (): Promise<never> => {
    reached = true
    throw new Error('not_in_a_replay')
  }
  return {
    deps: { ...live, shipping: { options: never }, balances: { balances: never }, businessIds: { check: never }, catalogue: never, rules: never, coupons: never, roles: never },
    ask: async (run) => {
      const result = await run()
      if (reached) throw new Error('A replay reached a source it must not call')
      return result
    },
  }
}

const rulesUnread = (facts: QuoteFacts) =>
  facts.rules?.ok === false && facts.rules.unsupported.some((refusal) => refusal.why === 'rules_unreadable' || refusal.why === 'maps_unreadable')

/** Thrown inside an order to leave it for a later run. 'shop': a read of the shop failed; 'source': one of the database or the settings. */
class Retried extends Error {
  override readonly name = 'Retried'
  constructor(readonly reason: Retry | 'not_found' | 'source' | 'shop') {
    super('retried')
  }
}

/** A read of the shop through a port: one that throws is a failed read like a refused one. */
async function fromShop<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read()
  } catch (error) {
    if (error instanceof OurFault) throw error
    throw new Retried('shop')
  }
}

export type Quoted = { input: QuoteInput; facts: QuoteFacts; quote: Quote }

async function quoted(input: QuoteInput, deps: QuoteDeps, overrides: Partial<QuoteFacts>): Promise<Quoted> {
  const facts = await gatherQuoteFacts(input, { ...deps, overrides })
  return { input, facts, quote: computeQuote(input, facts) }
}

/** Throws `Retried` where an answer is missing: first for what ends the run, then for a failed shop read, then for the order's own state. */
function judgeable(result: Quoted, sources: Sources, shipping: boolean): Quoted {
  const reason = retryReasonOf(result.facts, { shipping })
  if (reason && ENDS_THE_RUN.has(reason)) throw new Retried(reason)
  // The engine takes a source that threw as one that did not answer: a fault of our own is thrown again here.
  const held = sources.refused()
  if (held === 'ours') throw new OurFault()
  const refused = rulesUnread(result.facts) ? 'shop' : held
  if (refused === 'shop') throw new Retried('shop')
  if (reason ?? refused) throw new Retried((reason ?? refused)!)
  return result
}

// --- One order ---

type RunWide = { fixed: Map<string, string[]>; markups: Record<string, string | null>; surcharges: Record<string, string> | null; tradeRoles: string[] }
type Judged = {
  live: Quoted | null; replays: ClassifyArgs['replays']; evidence: ChangeEvidence
  skip: ComparisonSkip | null
  /** The pass rests on a changed rule while an unchanged one took part. */
  otherSources?: boolean
  /** The marks of the order's facts. */
  marks?: string[]
  /** The live quote that refused a product with a price of 0 for want of the mark; `live` and the verdict are those of the order with it taken as sold. */
  unmarkedFree?: Quoted
}

const NO_EVIDENCE: ChangeEvidence = { priceChangedSince: false, ruleOrCouponChangedSince: false, manualEdit: false, fixedCurrencyPrice: false }
const skipped = (skip: ComparisonSkip): Judged => ({ live: null, replays: {}, evidence: NO_EVIDENCE, skip })

/** A complete quote that does not match the order, its tax scheme included: what the replays are asked for. */
const differs = (woo: WooParts, quote: Quote, wooTreatment: ClassifyArgs['wooTreatment']) => quote.status === 'complete' && !quoteMatches(woo, quote, wooTreatment)

function wooPartsOrNull(order: WcFullOrder): WooParts | null {
  try {
    return wooPartsOf(order)
  } catch {
    return null
  }
}

/** The customer's roles as the shop holds them; none for a guest and for a customer it does not have. */
const rolesOf = (order: WcFullOrder, catalogue: ReplayCatalogue) => (order.customer_id ? catalogue.roles[String(order.customer_id)] : undefined)

/** A LIVE order: the engine as it is now, and only where that does not match, replays with what the evidence allows. */
async function judgeLive(ports: ComparisonPorts, run: RunWide, order: WcFullOrder, catalogue: ReplayCatalogue): Promise<Judged> {
  const facts = quoteInputFromWcOrder(order, catalogue, 'live')
  const skip = channelSkip(order.created_via) ?? facts.skip ?? storedTotalSkip(order)
  if (skip) return skipped(skip)

  const sources = sourcesOf(await ports.liveDeps())
  const roles = rolesOf(order, catalogue)
  const deps = settledDeps({
    ...sources.deps,
    // Not noted as a refused read: a refused one is the catalogue's, this is a customer the shop does not have.
    roles: async () => {
      if (!roles) throw new Error('no_such_customer')
      return [...roles]
    },
  })
  const lines = shippingLinesOf(order)
  let asSold: Partial<QuoteFacts> = {}
  const ask = (shippingOptionId: string | null) => quoted({ ...facts.input, shippingOptionId }, deps, { ...facts.overrides, ...asSold })

  // The engine chooses no option: the first pass lists them, the second is asked with the order's. An order that is to be tried again is left
  // after the first pass, before the duty provider (billed) is asked.
  let live = await ask(null)
  // A product with a price of 0 that is not marked is refused. The order is judged again with its price taken as sold, so that what else differs
  // is still found. The refused quote asked no shipping and no duty provider.
  let unmarkedFree: Quoted | undefined
  if (live.quote.trace.some((entry) => entry.code === 'line_refused' && entry.detail.why === 'zero_price')) {
    unmarkedFree = live
    asSold = { zeroPriceAsSold: true }
    live = await ask(null)
  }
  const chosen = lines.length > 0 ? chooseShippingOption(lines, live.quote.shippingOptions) : null
  const needsShipping = lines.length > 0 && chosen?.source !== 'free_shipping'
  judgeable(live, sources, needsShipping)
  if (chosen) live = judgeable(await ask(chosen.id), sources, needsShipping)
  const legacy = legacyDutySkip(order, live.quote.treatment)
  if (legacy) return skipped(legacy)
  if (notJudgeableTerms(live, wooPartsOf(order))) throw new Retried('product_terms')

  const replays: Judged['replays'] = {}
  if (!differs(wooPartsOf(order), live.quote, wooTreatmentOf(order))) return { live, replays, evidence: NO_EVIDENCE, skip: null, marks: facts.marks, unmarkedFree }

  // The live facts, the shop's way with sale items; shipping and duty are asked again, for what the basket then comes to.
  const { replay: asShop, shopLike } = await shopSaleReplay(wooPartsOf(order), live, async () => {
    const overrides: Partial<QuoteFacts> = { ...live.facts, saleAgainstRule: 'shop' }
    delete overrides.shipping
    delete overrides.duty
    return judgeable(await quoted(live.input, deps, overrides), sources, needsShipping).quote
  }, wooTreatmentOf(order))
  if (asShop) {
    replays.sale_as_shop = asShop
    if (quoteMatches(wooPartsOf(order), asShop, wooTreatmentOf(order))) return { live, replays, evidence: NO_EVIDENCE, skip: null, marks: facts.marks, unmarkedFree }
  }

  const createdAt = instantOf(order)
  const recorded = quoteInputFromWcOrder(order, catalogue, 'recorded_prices_and_discounts')
  const priced = recorded.skip === null ? runSteps(recorded.input, recorded.overrides, applyLines).lines : null
  const history = await ports.pricesInForce(live.quote.lines.map((line) => line.productId), new Date(createdAt))
  // The engine given the price in force at the order in place of the live one: same order, currency and rate, the products as the live quote had them.
  // The IMS stores no sale dates and the live quote takes a stored sale price as active, so the shop's dates are not applied here either.
  const earlier = runSteps(live.input, {
    ...live.facts,
    products: (live.facts.products ?? []).flatMap((product) => {
      const then = history.get(product.productId)
      // A price that was in force when the order was placed was sold at then.
      return then?.changedSince ? [{ ...product, salesPriceBase: then.regularPrice, salePriceBase: then.salePrice, soldFree: true }] : []
    }),
  }, applyLines).lines
  const changed = discountEvidenceOf(ruleChangedSince(facts.marks, shopLike.quote, live.facts.rules, createdAt), discountSourcesOf(order, catalogue), shopLike, createdAt)
  const evidence: ChangeEvidence = {
    ...(priced
      ? priceEvidenceOf({ live: live.quote.lines, recorded: priced, earlier, fixed: run.fixed, currency: order.currency })
      : { priceChangedSince: false, fixedCurrencyPrice: false }),
    manualEdit: madeByStaff(order.created_via),
    ruleOrCouponChangedSince: changed.changed,
  }
  const modes: ReplayMode[] = [
    ...(evidence.priceChangedSince || evidence.fixedCurrencyPrice || evidence.manualEdit ? ['recorded_prices' as const] : []),
    ...(evidence.ruleOrCouponChangedSince ? ['recorded_prices_and_discounts' as const] : []),
  ]
  for (const mode of modes) {
    const overlay = replayOverlay(quoteInputFromWcOrder(order, catalogue, mode), live.facts, chosen?.id ?? null)
    if (overlay) replays[mode] = judgeable(await quoted(overlay.input, deps, overlay.overrides), sources, needsShipping).quote
  }
  return { live, replays, evidence, skip: null, otherSources: changed.otherSources, marks: facts.marks, unmarkedFree }
}

/**
 * A REPLAY: an older order with its own prices and shipping. Only the database, the duty provider and the fee and duty settings are live; every
 * other source throws, so that none is called by mistake (a duty call is billed, a shipping call counts against the day's limit).
 */
async function judgeReplay(ports: ComparisonPorts, order: WcFullOrder, catalogue: ReplayCatalogue): Promise<Judged> {
  const facts = quoteInputFromWcOrder(order, catalogue, 'recorded_prices', { recordedShipping: true })
  const skip = channelSkip(order.created_via) ?? facts.skip ?? storedTotalSkip(order)
  if (skip) return skipped(skip)

  const sources = sourcesOf(await ports.liveDeps())
  const sealed = sealedFrom(sources.deps)
  const ask = async (recorded: WcOrderFacts) => {
    const overrides: Partial<QuoteFacts> = { ...recorded.overrides }
    for (const key of ['duty', 'euFeeConfig', 'dutyConfig', 'taxRates'] as const) delete overrides[key]
    if (overrides.thresholdFx?.ok === false) delete overrides.thresholdFx
    return judgeable(await sealed.ask(() => quoted(recorded.input, sealed.deps, overrides)), sources, false)
  }

  const live = await ask(facts)
  const legacy = legacyDutySkip(order, live.quote.treatment)
  if (legacy) return skipped(legacy)
  const replays: Judged['replays'] = {}
  const { replay: asShop, shopLike } = await shopSaleReplay(wooPartsOf(order), live, async () => (await ask({ ...facts, overrides: { ...facts.overrides, saleAgainstRule: 'shop' } })).quote, wooTreatmentOf(order))
  if (asShop) {
    replays.sale_as_shop = asShop
    if (quoteMatches(wooPartsOf(order), asShop, wooTreatmentOf(order))) return { live, replays, evidence: NO_EVIDENCE, skip: null, marks: facts.marks }
  }
  const createdAt = instantOf(order)
  const changed = discountEvidenceOf(ruleChangedSince(facts.marks, shopLike.quote, live.facts.rules, createdAt), discountSourcesOf(order, catalogue), shopLike, createdAt)
  const evidence = { ...NO_EVIDENCE, ruleOrCouponChangedSince: changed.changed }
  if (evidence.ruleOrCouponChangedSince && differs(wooPartsOf(order), live.quote, wooTreatmentOf(order))) {
    const discounted = quoteInputFromWcOrder(order, catalogue, 'recorded_prices_and_discounts', { recordedShipping: true })
    if (discounted.skip === null) replays.recorded_prices_and_discounts = (await ask(discounted)).quote
  }
  return { live, replays, evidence, skip: null, otherSources: changed.otherSources, marks: facts.marks }
}

const regionOfOrder = (order: WcFullOrder) =>
  regionOf({ shippingCountry: shipToOf(order)?.country ?? null, vatExempt: identityOf(order).businessId.state === 'valid' })

/** The saved row of a judged order: ids, amounts, codes and the redacted quote; nothing of the customer and no coupon code. */
async function rowOf(ports: ComparisonPorts, run: RunWide, options: ComparisonOptions, ref: OrderRef, order: WcFullOrder, judged: Judged, catalogue: ReplayCatalogue | null, limitedTaxRates: number): Promise<ComparisonRow> {
  const { live, skip } = judged
  const created = new Date(instantOf(order))
  const orderCreatedAt = Number.isNaN(created.getTime()) ? new Date(ref.orderCreatedAt) : created
  const woo = wooPartsOrNull(order)
  const wooScheme = skip ? null : wooTreatmentOf(order)
  const judgement = classify({ woo, live: live?.quote ?? null, replays: judged.replays, evidence: judged.evidence, wooTreatment: wooScheme, skip, currency: order.currency })
  // An order that would pass but for the missing mark is no fault of the engine: it is left out under its own name, with the quote that refused.
  // Its cause stays, so that a changed price or rule is still said.
  const unmarkedOnly = judged.unmarkedFree !== undefined && (judgement.status === 'MATCH' || judgement.status === 'PASS_INPUT_CHANGED')
  const verdict = unmarkedOnly ? { ...judgement, status: 'SKIPPED' as const, skipReason: 'unmarked_free_product' satisfies ComparisonSkip } : judgement
  const fx = order.currency !== BASE_CURRENCY && live?.facts.fx?.ok ? live.facts.fx : null
  const foreign = order.currency !== BASE_CURRENCY && live !== null
  const imsFxRate = foreign ? await ports.imsFxRate(order.currency, orderCreatedAt) : null
  const sameRate = fx !== null && imsFxRate !== null && toDecimal(fx.rate).toFixed(6) === toDecimal(imsFxRate).toFixed(6)
  const rate = imsFxRate ?? fx?.rate
  const surchargeDiffers = foreign && (run.surcharges === null ||
    surchargeMismatches(run.markups, run.surcharges, [order.currency], rate ? { [order.currency]: rate } : {}).length > 0)
  const roles = (catalogue && rolesOf(order, catalogue)) ?? []
  return {
    salesOrderId: ref.salesOrderId, kind: options.kind, status: verdict.status, cause: verdict.cause, skipReason: verdict.skipReason,
    region: regionOfOrder(order), tradeAccount: roles.some((role) => run.tradeRoles.includes(role)), currency: order.currency, orderCreatedAt,
    parts: verdict.parts,
    marks: live ? [
      ...(judged.marks ?? []),
      // The order names a customer the shop no longer has: compared without roles, and never as a trade account.
      ...(order.customer_id && catalogue && !rolesOf(order, catalogue) ? ['customer_missing'] : []),
      ...(limitedTaxRates > 0 ? ['limited_tax_rates'] : []),
      ...(judged.otherSources ? ['other_discount_sources'] : []),
      ...(judged.unmarkedFree && !unmarkedOnly ? ['unmarked_free_product'] : []),
    ] : [],
    recordedFxRate: fx?.rate ?? null, imsFxRate, fxRateDiffers: foreign && !sameRate,
    surchargePercent: fx ? toDecimal(fx.surchargePercent).toFixed(2) : null, surchargeDiffers,
    shopMarkup: foreign ? run.markups[order.currency] ?? 'none' : null,
    wooScheme, imsScheme: live?.quote.treatment?.scheme ?? null,
    trace: live ? redactTrace((unmarkedOnly ? judged.unmarkedFree! : live).quote) : null, engineVersion: ENGINE_VERSION, comparedAt: options.now,
  }
}

type Outcome = ComparisonStatus | 'out_of_region'
/** What is known of an order when it throws: its record, whether the shop gave all that was asked, and whether it was the save. */
type Seen = { order?: WcFullOrder; readWell?: boolean; saveThrew?: boolean; skippedEarly?: boolean; step: ErrorStep }

async function compareOrder(ports: ComparisonPorts, run: RunWide, options: ComparisonOptions, ref: OrderRef, seen: Seen): Promise<Outcome> {
  const read = await fromShop(() => ports.readOrder(ref.externalOrderId))
  if (!read.ok) throw new Retried(read.code === 'not_found' ? 'not_found' : 'shop')
  const { order } = read
  seen.order = order
  const regions = options.kind === 'REPLAY' ? options.selection?.regions ?? [] : []
  if (regions.length > 0 && !regions.includes(regionOfOrder(order))) return 'out_of_region'

  // What the order shows by itself (an eBay order, a cancelled one, a blank amount) is skipped whatever the shop's catalogue says, so it is not read.
  seen.step = 'quote'
  const early = channelSkip(order.created_via) ?? orderOnlySkip(order)
  let judged: Judged
  let catalogue: ReplayCatalogue | null = null
  let limitedTaxRates = 0
  if (early) {
    seen.skippedEarly = true
    judged = skipped(early)
  } else {
    seen.step = 'catalogue'
    const shop = await fromShop(() => ports.catalogue(order))
    if (!shop.ok) throw new Retried('shop')
    seen.step = 'quote'
    catalogue = shop.value
    limitedTaxRates = shop.limitedTaxRates ?? 0
    judged = options.kind === 'LIVE' ? await judgeLive(ports, run, order, catalogue) : await judgeReplay(ports, order, catalogue)
    seen.readWell = true
  }
  seen.step = 'quote'
  const row = await rowOf(ports, run, options, ref, order, judged, catalogue, limitedTaxRates)
  seen.step = 'save'
  try {
    await ports.save(row)
  } catch (error) {
    seen.saveThrew = true
    throw error
  }
  return row.status
}

/**
 * The words for which an old order is given up: its own state, and a failed shop read where another order was read well in the same run
 * (`shop_read`, decided at the end of the run). Never a fault of the run, the key or a settings read.
 */
const OWN_STATE: ReadonlySet<string> = new Set(['provider', 'business_id', 'balances', 'product_terms', 'not_found', 'error', 'shop_read'])

/**
 * The row of a LIVE order that is given up: nothing was compared. Null where it is not to be given up. `order` is absent where the shop's record
 * could not be read, and the region and currency are null then.
 */
function givenUp(options: ComparisonOptions, ref: OrderRef, order: WcFullOrder | undefined, word: string): ComparisonRow | null {
  if (options.kind !== 'LIVE' || !OWN_STATE.has(word)) return null
  // What the order says of itself may be what threw.
  const read = <T>(value: () => T): T | null => {
    try {
      return value()
    } catch {
      return null
    }
  }
  const created = order ? read(() => new Date(instantOf(order))) : null
  const orderCreatedAt = created && !Number.isNaN(created.getTime()) ? created : new Date(ref.orderCreatedAt)
  if (!(options.now.getTime() - orderCreatedAt.getTime() > GIVE_UP_AFTER_MS)) return null
  return {
    salesOrderId: ref.salesOrderId, kind: options.kind, status: 'SKIPPED', cause: null, skipReason: `not_comparable_${word}`,
    region: order ? read(() => regionOfOrder(order)) : null, tradeAccount: false, currency: order?.currency ?? null, orderCreatedAt,
    parts: [], marks: [], recordedFxRate: null, imsFxRate: null, fxRateDiffers: false, surchargePercent: null, surchargeDiffers: false, shopMarkup: null,
    wooScheme: null, imsScheme: null, trace: null, engineVersion: ENGINE_VERSION, comparedAt: options.now,
  }
}

const STOPPED_BY: Record<FaultKind, StopReason> = { shop: 'shop_unreadable', provider: 'provider_unavailable', errors: 'errors' }

/** What an order that was not judged adds to the faults in a row. */
function eventOf(reason: Retried['reason'] | null, saveFailed: boolean, step: ErrorStep): OrderEvent {
  if (saveFailed || reason === null) return 'errors'
  if (reason === 'shop') return step === 'read' ? 'shop' : 'shop_data'
  return reason === 'provider' ? reason : 'neutral'
}

export async function runCartComparison(ports: ComparisonPorts, options: ComparisonOptions): Promise<ComparisonSummary> {
  const summary: ComparisonSummary = {
    compared: 0, matched: 0, passed: 0, failed: 0, skipped: 0, notCompared: 0, errors: 0, errorsBy: { read: 0, catalogue: 0, quote: 0, save: 0 }, gaveUp: 0, outOfRegion: 0, more: false, stopped: null,
  }
  const { selection } = options
  if (options.kind === 'REPLAY' && !selection) throw new Error('A replay run needs a selection of orders')
  if (options.orders && options.kind !== 'LIVE') throw new Error('Named orders are judged by a LIVE run only')
  const missing = await ports.missingSetting(options.kind)
  if (missing !== null) return { ...summary, stopped: 'unconfigured', missing }
  const cap = Math.min(MAX_ORDERS_PER_RUN, Math.max(0, Math.floor(options.maxOrders) || 0))
  const live = options.kind === 'LIVE'
  if (live) {
    if (!(await ports.startLiveComparison(options.now))) return { ...summary, stopped: 'unconfigured', missing: 'cart_comparison_started_at' }
    await ports.recordPriceObservations(options.now)
  }
  if (cap === 0) return summary

  let shop: Pick<RunWide, 'fixed' | 'markups'>
  try {
    shop = { fixed: live ? await ports.fixedPriceProducts() : new Map(), markups: await ports.aeliaMarkups() }
  } catch (error) {
    return { ...summary, stopped: error instanceof OurFault ? 'errors' : 'shop_unreadable' }
  }
  const run: RunWide = { ...shop, surcharges: await ports.imsSurcharges(), tradeRoles: await ports.tradeRoles() }

  const failedAt = (step: ErrorStep) => {
    summary.errors++
    summary.errorsBy[step]++
  }
  const tried: string[] = []
  let pendingRead = false
  const nextBatch = async (): Promise<OrderRef[]> => {
    if (live) {
      if (pendingRead) return []
      pendingRead = true
      if (options.orders) {
        const found = await ports.givenUpOrders(options.orders)
        summary.notGivenUp = found.notGivenUp
        summary.cannotCompare = found.cannotCompare
        return found.refs
      }
      return ports.pendingOrders(Math.min(MAX_PENDING, PENDING_PER_CAP * cap))
    }
    // Page on: an order outside the regions saves no row and would otherwise come first for ever.
    if (tried.length >= MAX_REPLAY_READS) return []
    return ports.olderOrders(selection!, Math.min(MAX_ORDERS_PER_RUN, MAX_REPLAY_READS - tried.length), [...tried])
  }

  const streak = faultStreak()
  const shopFailed: { ref: OrderRef; order?: WcFullOrder }[] = []
  let oneReadWell = false
  let batch: OrderRef[] = []
  let probe = false
  while (!summary.stopped && summary.compared + summary.skipped < cap) {
    if (options.lockLost?.()) {
      summary.stopped = 'lock_lost'
      break
    }
    if (batch.length === 0) {
      try {
        batch = [...(await nextBatch())]
      } catch (error) {
        // Nothing is done yet where the first page fails; after that the summary of what was done is kept.
        if (tried.length === 0) throw error
        failedAt('read')
        summary.stopped = 'errors'
        break
      }
    }
    if (batch.length === 0) break
    const ref = probe ? batch.pop()! : batch.shift()!
    tried.push(ref.salesOrderId)
    const seen: Seen = { step: 'read' }
    let event: OrderEvent
    try {
      const outcome = await compareOrder(ports, run, options, ref, seen)
      if (outcome === 'out_of_region') summary.outOfRegion++
      else if (outcome === 'SKIPPED') summary.skipped++
      else {
        summary.compared++
        summary[outcome === 'MATCH' ? 'matched' : outcome === 'FAIL' ? 'failed' : 'passed']++
      }
      // An order outside the regions read no catalogue either.
      event = outcome === 'out_of_region' ? 'early' : outcome === 'SKIPPED' ? (seen.skippedEarly ? 'early' : 'skipped') : 'compared'
    } catch (error) {
      const reason = error instanceof Retried ? error.reason : null
      // A verdict at hand is not turned into a give-up because it could not be saved, nor is an order given up for a fault of our own.
      // Nor does a run for named orders give one up again: a give-up of another word would stop blocking without a verdict.
      const row = seen.saveThrew || error instanceof OurFault || options.orders ? null : givenUp(options, ref, seen.order, reason ?? 'error')
      const saved = row !== null && (await ports.save(row).then(() => true, () => false))
      if (saved) {
        summary.skipped++
        summary.gaveUp++
      } else if (reason) summary.notCompared++
      else failedAt(seen.step)
      if (live && !options.orders && reason === 'shop') shopFailed.push({ ref, order: seen.order })
      if (reason && ENDS_THE_RUN.has(reason)) summary.stopped = reason as StopReason
      event = eventOf(reason, row !== null && !saved, seen.step)
    }
    oneReadWell ||= seen.readWell === true
    const answer = streak.after(event, batch.length > 0)
    probe = answer === 'probe'
    if (answer !== 'go' && answer !== 'probe') summary.stopped ??= STOPPED_BY[answer]
  }

  // An old order whose shop read failed is given up only where the shop gave another in this run, and not where the run stopped because the
  // shop could not be read: else it may be the shop that is down.
  // The lock can be lost during the last order, or between two of these rows.
  // A run that had already stopped keeps its reason: that is what has to be put right.
  let lost = summary.stopped === 'lock_lost'
  const lockGone = () => {
    if (options.lockLost?.()) {
      lost = true
      summary.stopped ??= 'lock_lost'
    }
    return lost
  }
  lockGone()
  for (const { ref, order } of oneReadWell && summary.stopped !== 'shop_unreadable' && !lost ? shopFailed : []) {
    if (lockGone()) break
    const row = givenUp(options, ref, order, 'shop_read')
    if (!row) continue
    summary.notCompared--
    try {
      await ports.save(row)
      summary.skipped++
      summary.gaveUp++
    } catch {
      failedAt('save')
    }
  }

  if (!live) {
    try {
      // Those never replayed come first.
      const next = (await ports.olderOrders(selection!, 1, [...tried]))[0]
      summary.more = next !== undefined && !next.replayed
    } catch {
      failedAt('read')
      summary.more = true
    }
  }
  return summary
}
