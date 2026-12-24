import { readWcShippingLineCourierKey } from '@/lib/connectors/woocommerce/sync/courier-key'
import type { WcFullOrder } from '@/lib/connectors/woocommerce/sync/types'
import { toDecimal } from '@/lib/domain/math/decimal'
import { surchargeMismatches } from '../providers/woo-reference'
import type { ShippingOption } from '../providers/types'
import { computeQuote, runSteps } from '../quote/compute-quote'
import { gatherQuoteFacts, type QuoteDeps } from '../quote/gather-facts'
import { applyLines } from '../quote/steps/lines'
import { ENGINE_VERSION, type Quote, type QuoteFacts, type QuoteInput } from '../quote/types'
import { classify, type ChangeEvidence, type ComparisonCause, type ComparisonSkip, type ComparisonStatus, type PartDiff } from './classify'
import { allEqual, channelSkip, comparePartsOf, madeByStaff, storedTotalSkip, wooTreatmentOf } from './compare'
import {
  BASE_CURRENCY, identityOf, instantOf, legacyDutySkip, quoteInputFromWcOrder, settledDeps, shipToOf, shippingLinesOf, wooPartsOf,
  type ReplayCatalogue, type ReplayMode, type WcOrderFacts, type WooParts,
} from './from-wc-order'
import { regionOf, type Region } from './region'
import { redactTrace } from './trace-redaction'

/**
 * THE COMPARISON RUN: past orders quoted by the engine and judged. Pure: no database, settings, clock or network; everything through
 * `ComparisonPorts`, whose behaviour each member states. Nothing here logs, and no text of an error is read or returned: it could hold an address
 * or a code. See docs/cart-engine.md.
 */

export const MAX_ORDERS_PER_RUN = 200

export type ComparisonKind = 'LIVE' | 'REPLAY'
export type OrderRef = { salesOrderId: string; externalOrderId: string; orderCreatedAt: string }
export type OrderSelection = { from: Date; to: Date; regions: Region[] }

export type ComparisonRow = {
  salesOrderId: string; kind: ComparisonKind; status: ComparisonStatus; cause: ComparisonCause | null; skipReason: string | null
  region: Region; tradeAccount: boolean; currency: string; orderCreatedAt: Date
  parts: PartDiff[]; marks: string[]
  recordedFxRate: string | null; imsFxRate: string | null; fxRateDiffers: boolean
  surchargePercent: string | null; surchargeDiffers: boolean
  wooScheme: string | null; imsScheme: string | null
  trace: unknown; engineVersion: number; comparedAt: Date
}

export type ComparisonPorts = {
  /** The setting or key a run of this kind cannot do without, by name, or null. Asked before anything else. */
  missingSetting: (kind: ComparisonKind) => Promise<string | null>
  /** LIVE only: states when the comparison was first on, where nothing states it yet. Never overwrites. */
  startLiveComparison: (now: Date) => Promise<void>
  /** LIVE only: a row per product whose GBP regular or sale price differs from its latest one. */
  recordPriceObservations: (now: Date) => Promise<void>
  /** Those of the products whose price was observed to change after `since`; a first observation is no change. */
  priceChangedProducts: (productIds: string[], since: Date) => Promise<string[]>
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
  olderOrders: (selection: OrderSelection, limit: number) => Promise<OrderRef[]>
  /** `code` is a word, never a message. 'not_found': the shop has no such order, which is no failed read. */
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
  /** A LIVE row is final: a second one of the same order is dropped. A REPLAY row replaces the order's own REPLAY row. */
  save: (row: ComparisonRow) => Promise<void>
}

export type ComparisonOptions = { kind: ComparisonKind; maxOrders: number; now: Date; selection?: OrderSelection }
export type StopReason = 'budget_spent' | 'unconfigured' | 'shop_unreadable'
export type ComparisonSummary = {
  compared: number; matched: number; passed: number; failed: number; skipped: number; notCompared: number; errors: number
  stopped: StopReason | null; missing?: string
}

export type Retry = 'provider' | 'budget_spent' | 'unconfigured' | 'business_id' | 'balances'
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

// Codes of questions that were never put to a provider, or that it refused as they are: asking again gives the same, so the order fails.
const NOT_ASKED: ReadonlySet<string> = new Set(['product_terms_unknown', 'calcurates_no_address', 'calcurates_weight_missing', 'calcurates_bad_line', 'dutify_bad_request'])

/** Why the order is to be tried again instead of judged: an answer is missing that another run may get. `shipping`: whether the quote needs a provider's price. */
export function retryReasonOf(facts: QuoteFacts, need: { shipping: boolean }): Retry | null {
  const found: Retry[] = []
  for (const answer of [need.shipping ? facts.shipping : undefined, facts.duty, facts.balances]) {
    if (!answer || answer.ok || answer.reason === 'not_requested' || NOT_ASKED.has(answer.code)) continue
    found.push(answer.code === 'budget_spent' ? 'budget_spent' : answer.reason === 'unconfigured' ? 'unconfigured' : answer === facts.balances ? 'balances' : 'provider')
  }
  if (facts.businessId?.state === 'unavailable') found.push('business_id')
  // What ends the run comes first.
  return found.find((reason) => reason === 'budget_spent' || reason === 'unconfigured') ?? found[0] ?? null
}

/**
 * Price evidence of the lines: what the shop's records say of EVERY line whose live price differs from the order's. One changed product excuses no
 * other line; the two kinds may be mixed over lines.
 */
export function priceEvidenceOf({ live, recorded, observed, fixed, currency }: {
  live: LineFact[]; recorded: LineFact[]; observed: ReadonlySet<string>; fixed: ReadonlyMap<string, string[]>; currency: string
}): { priceChangedSince: boolean; fixedCurrencyPrice: boolean } {
  const priceOf = (lines: LineFact[]) => new Map(lines.map((line) => [line.productId, `${toDecimal(line.unitPrice).toFixed(2)} ${toDecimal(line.regularUnitPrice).toFixed(2)}`]))
  const [now, then] = [priceOf(live), priceOf(recorded)]
  const differing = [...new Set([...now.keys(), ...then.keys()])].filter((productId) => now.get(productId) !== then.get(productId))
  const isFixed = (productId: string) => currency !== BASE_CURRENCY && (fixed.get(productId)?.includes(currency) ?? false)
  const explained = differing.every((productId) => observed.has(productId) || isFixed(productId))
  return { priceChangedSince: explained && differing.some((productId) => observed.has(productId)), fixedCurrencyPrice: explained && differing.some(isFixed) }
}

/** The mark of a changed rule or coupon the order used, or a rule the live quote applied that changed after the order (a new one). */
export function ruleChangedSince(marks: string[], live: Quote, rules: QuoteFacts['rules'], createdAt: string): boolean {
  if (marks.includes('edited_since_order')) return true
  if (!rules?.ok) return false
  const applied = new Set(live.trace.filter((entry) => entry.code === 'rule_applied').map((entry) => String(entry.detail.ruleId)))
  return rules.rules.some((rule) => applied.has(rule.id) && rule.modifiedAt !== null && Date.parse(rule.modifiedAt) > Date.parse(createdAt))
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
    return recorded ? { ...product, salesPriceBase: recorded.salesPriceBase, salePriceBase: recorded.salePriceBase } : product
  })
  return { input: { ...replay.input, shippingOptionId }, overrides }
}

// --- The sources of one order ---

/** Each question once: an equal one is answered from memory, with a copy, so that no two quotes share a fact. */
function remembered<A extends unknown[], R>(call: (...args: A) => Promise<R>): (...args: A) => Promise<R> {
  const answers = new Map<string, Promise<R>>()
  return async (...args) => {
    const key = JSON.stringify(args)
    let answer = answers.get(key)
    if (!answer) answers.set(key, (answer = call(...args)))
    return structuredClone(await answer)
  }
}

/** The order's sources, shared by its passes and replays. `refused()`: a read was refused, which the quote itself may not show. */
function sourcesOf(live: QuoteDeps): { deps: QuoteDeps; refused: () => boolean } {
  let refused = false
  const noted = <A extends unknown[], R>(call: (...args: A) => Promise<R>) => remembered(async (...args: A) => {
    try {
      return await call(...args)
    } catch (error) {
      refused = true
      throw error
    }
  })
  const catalogue = noted(live.catalogue)
  const options = remembered((request: Parameters<QuoteDeps['shipping']['options']>[0]) => live.shipping.options(request))
  const duty = remembered((request: Parameters<QuoteDeps['duty']['quote']>[0]) => live.duty.quote(request))
  const balances = remembered((codes: string[], currency: string) => live.balances.balances(codes, currency))
  const dutyConfig = live.dutyConfig && noted(live.dutyConfig)
  const euFeeConfig = live.euFeeConfig && noted(live.euFeeConfig)
  const deps: QuoteDeps = {
    db: live.db, businessIds: live.businessIds, shipping: { options }, duty: { quote: duty }, balances: { balances },
    catalogue: async () => {
      const read = await catalogue()
      if (!read.ok) refused = true
      return read
    },
    rules: remembered(live.rules), coupons: noted(live.coupons), roles: live.roles,
    ...(dutyConfig && { dutyConfig }), ...(euFeeConfig && { euFeeConfig }),
  }
  return { deps, refused: () => refused }
}

const rulesUnread = (facts: QuoteFacts) =>
  facts.rules?.ok === false && facts.rules.unsupported.some((refusal) => refusal.why === 'rules_unreadable' || refusal.why === 'maps_unreadable')

/** Thrown inside an order to leave it for a later run. */
class Retried extends Error {
  constructor(readonly reason: Retry | 'source' | 'shop') {
    super('retried')
  }
}

type Quoted = { input: QuoteInput; facts: QuoteFacts; quote: Quote }

async function quoted(input: QuoteInput, deps: QuoteDeps, overrides: Partial<QuoteFacts>): Promise<Quoted> {
  const facts = await gatherQuoteFacts(input, { ...deps, overrides })
  return { input, facts, quote: computeQuote(input, facts) }
}

/** Throws `Retried` where an answer is missing. */
function judgeable(result: Quoted, sources: { refused: () => boolean }, shipping: boolean): Quoted {
  const reason = retryReasonOf(result.facts, { shipping })
  if (reason) throw new Retried(reason)
  if (sources.refused() || rulesUnread(result.facts)) throw new Retried('source')
  return result
}

// --- One order ---

type RunWide = { fixed: Map<string, string[]>; markups: Record<string, string | null>; surcharges: Record<string, string> | null; tradeRoles: string[] }
type Judged = {
  live: Quoted | null; replays: Partial<Record<ReplayMode, Quote>>; evidence: ChangeEvidence
  skip: ComparisonSkip | null
}

const NO_EVIDENCE: ChangeEvidence = { priceChangedSince: false, ruleOrCouponChangedSince: false, manualEdit: false, fixedCurrencyPrice: false }
const skipped = (skip: ComparisonSkip): Judged => ({ live: null, replays: {}, evidence: NO_EVIDENCE, skip })

const differs = (woo: WooParts, quote: Quote) => quote.status === 'complete' && !allEqual(comparePartsOf(woo, quote))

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
  const ask = (shippingOptionId: string | null) => quoted({ ...facts.input, shippingOptionId }, deps, facts.overrides)

  // The engine chooses no option: the first pass lists them, the second is asked with the order's.
  let live = await ask(null)
  const chosen = lines.length > 0 ? chooseShippingOption(lines, live.quote.shippingOptions) : null
  if (chosen) live = await ask(chosen.id)
  const legacy = legacyDutySkip(order, live.quote.treatment)
  if (legacy) return skipped(legacy)
  const needsShipping = lines.length > 0 && chosen?.source !== 'free_shipping'
  judgeable(live, sources, needsShipping)

  const replays: Judged['replays'] = {}
  if (!differs(wooPartsOf(order), live.quote)) return { live, replays, evidence: NO_EVIDENCE, skip: null }

  const createdAt = instantOf(order)
  const recorded = quoteInputFromWcOrder(order, catalogue, 'recorded_prices_and_discounts')
  const priced = recorded.skip === null ? runSteps(recorded.input, recorded.overrides, applyLines).lines : null
  const observed = new Set(await ports.priceChangedProducts(live.quote.lines.map((line) => line.productId), new Date(createdAt)))
  const evidence: ChangeEvidence = {
    ...(priced
      ? priceEvidenceOf({ live: live.quote.lines, recorded: priced, observed, fixed: run.fixed, currency: order.currency })
      : { priceChangedSince: false, fixedCurrencyPrice: false }),
    manualEdit: madeByStaff(order.created_via),
    ruleOrCouponChangedSince: ruleChangedSince(facts.marks, live.quote, live.facts.rules, createdAt),
  }
  const modes: ReplayMode[] = [
    ...(evidence.priceChangedSince || evidence.fixedCurrencyPrice || evidence.manualEdit ? ['recorded_prices' as const] : []),
    ...(evidence.ruleOrCouponChangedSince ? ['recorded_prices_and_discounts' as const] : []),
  ]
  for (const mode of modes) {
    const overlay = replayOverlay(quoteInputFromWcOrder(order, catalogue, mode), live.facts, chosen?.id ?? null)
    if (overlay) replays[mode] = judgeable(await quoted(overlay.input, deps, overlay.overrides), sources, needsShipping).quote
  }
  return { live, replays, evidence, skip: null }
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
  let reached = false
  const never = async (): Promise<never> => {
    reached = true
    throw new Error('not_in_a_replay')
  }
  const deps: QuoteDeps = {
    ...sources.deps, shipping: { options: never }, balances: { balances: never }, businessIds: { check: never },
    catalogue: never, rules: never, coupons: never, roles: never,
  }
  const ask = async (recorded: WcOrderFacts) => {
    const overrides: Partial<QuoteFacts> = { ...recorded.overrides }
    for (const key of ['duty', 'euFeeConfig', 'dutyConfig', 'taxRates'] as const) delete overrides[key]
    if (overrides.thresholdFx?.ok === false) delete overrides.thresholdFx
    const result = await quoted(recorded.input, deps, overrides)
    if (reached) throw new Error('A replay reached a source it must not call')
    return judgeable(result, sources, false)
  }

  const live = await ask(facts)
  const legacy = legacyDutySkip(order, live.quote.treatment)
  if (legacy) return skipped(legacy)
  const evidence = { ...NO_EVIDENCE, ruleOrCouponChangedSince: ruleChangedSince(facts.marks, live.quote, facts.overrides.rules, instantOf(order)) }
  const replays: Judged['replays'] = {}
  if (evidence.ruleOrCouponChangedSince && differs(wooPartsOf(order), live.quote)) {
    const discounted = quoteInputFromWcOrder(order, catalogue, 'recorded_prices_and_discounts', { recordedShipping: true })
    if (discounted.skip === null) replays.recorded_prices_and_discounts = (await ask(discounted)).quote
  }
  return { live, replays, evidence, skip: null }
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
  const verdict = classify({ woo, live: live?.quote ?? null, replays: judged.replays, evidence: judged.evidence, wooTreatment: wooScheme, skip, currency: order.currency })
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
    marks: live ? [...quoteInputFromWcOrder(order, catalogue!, 'live').marks, ...(limitedTaxRates > 0 ? ['limited_tax_rates'] : [])] : [],
    recordedFxRate: fx?.rate ?? null, imsFxRate, fxRateDiffers: foreign && !sameRate,
    surchargePercent: fx ? toDecimal(fx.surchargePercent).toFixed(2) : null, surchargeDiffers,
    wooScheme, imsScheme: live?.quote.treatment?.scheme ?? null,
    trace: live ? redactTrace(live.quote) : null, engineVersion: ENGINE_VERSION, comparedAt: options.now,
  }
}

type Outcome = ComparisonStatus | 'out_of_region'

async function compareOrder(ports: ComparisonPorts, run: RunWide, options: ComparisonOptions, ref: OrderRef): Promise<Outcome> {
  const read = await ports.readOrder(ref.externalOrderId)
  if (!read.ok) throw new Retried(read.code === 'not_found' ? 'source' : 'shop')
  const { order } = read
  const regions = options.kind === 'REPLAY' ? options.selection?.regions ?? [] : []
  if (regions.length > 0 && !regions.includes(regionOfOrder(order))) return 'out_of_region'

  // An eBay order is skipped whatever the shop's catalogue says, so it is not read.
  const channel = channelSkip(order.created_via)
  let judged: Judged
  let catalogue: ReplayCatalogue | null = null
  let limitedTaxRates = 0
  if (channel) judged = skipped(channel)
  else {
    const shop = await ports.catalogue(order)
    if (!shop.ok) throw new Retried('shop')
    catalogue = shop.value
    limitedTaxRates = shop.limitedTaxRates ?? 0
    judged = options.kind === 'LIVE' ? await judgeLive(ports, run, order, catalogue) : await judgeReplay(ports, order, catalogue)
  }
  const row = await rowOf(ports, run, options, ref, order, judged, catalogue, limitedTaxRates)
  await ports.save(row)
  return row.status
}

const SHOP_FAILURES_TO_STOP = 3

export async function runCartComparison(ports: ComparisonPorts, options: ComparisonOptions): Promise<ComparisonSummary> {
  const summary: ComparisonSummary = { compared: 0, matched: 0, passed: 0, failed: 0, skipped: 0, notCompared: 0, errors: 0, stopped: null }
  if (options.kind === 'REPLAY' && !options.selection) throw new Error('A replay run needs a selection of orders')
  const missing = await ports.missingSetting(options.kind)
  if (missing !== null) return { ...summary, stopped: 'unconfigured', missing }
  const cap = Math.min(MAX_ORDERS_PER_RUN, Math.max(0, Math.floor(options.maxOrders) || 0))
  const live = options.kind === 'LIVE'
  if (live) {
    await ports.startLiveComparison(options.now)
    await ports.recordPriceObservations(options.now)
  }
  if (cap === 0) return summary

  let shop: Pick<RunWide, 'fixed' | 'markups'>
  try {
    shop = { fixed: live ? await ports.fixedPriceProducts() : new Map(), markups: await ports.aeliaMarkups() }
  } catch {
    return { ...summary, stopped: 'shop_unreadable' }
  }
  const run: RunWide = { ...shop, surcharges: await ports.imsSurcharges(), tradeRoles: await ports.tradeRoles() }

  // More than the cap is asked for, so that orders left for a later run do not keep the queue behind them waiting.
  const refs = live
    ? await ports.pendingOrders(Math.min(MAX_ORDERS_PER_RUN, 2 * cap))
    : await ports.olderOrders(options.selection!, MAX_ORDERS_PER_RUN)
  let shopFailures = 0
  for (const ref of refs) {
    if (summary.compared + summary.skipped >= cap) break
    try {
      const outcome = await compareOrder(ports, run, options, ref)
      shopFailures = 0
      if (outcome === 'out_of_region') continue
      if (outcome === 'SKIPPED') summary.skipped++
      else {
        summary.compared++
        summary[outcome === 'MATCH' ? 'matched' : outcome === 'FAIL' ? 'failed' : 'passed']++
      }
    } catch (error) {
      if (!(error instanceof Retried)) {
        summary.errors++
        continue
      }
      summary.notCompared++
      if (error.reason === 'budget_spent' || error.reason === 'unconfigured') summary.stopped = error.reason
      shopFailures = error.reason === 'shop' ? shopFailures + 1 : 0
      if (shopFailures >= SHOP_FAILURES_TO_STOP) summary.stopped = 'shop_unreadable'
      if (summary.stopped) break
    }
  }
  return summary
}
