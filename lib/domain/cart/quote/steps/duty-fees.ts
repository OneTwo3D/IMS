import { Prisma } from '@/app/generated/prisma/client'
import { toDecimal, type Decimal } from '@/lib/domain/math/decimal'
import { isAssignedIsoAlpha2 } from '@/lib/iso-3166-1-alpha2'
import { computeEuCustomsFees, DEFAULT_EU_FEE_CONFIG, type DutyQuoteState, type EuFeeConfig, type EuFeeResult } from '@/lib/trade/eu-customs-fees'
import type { DutyQuote, DutyRequest } from '../../providers/types'
import { requireDecimal, toExact, toMoney } from '../money'
import { providerFailure } from '../provider-failure'
import { countedTax, shipmentVat, type VatRate } from '../shipment-vat'
import type { IncompleteReason, Money, QuoteFacts, QuoteFee, QuoteInput, QuoteState, QuoteStep, QuoteTraceEntry, TaxTreatment } from '../types'
import { noCustomsGoods } from '../virtual'
import { thresholdRate } from './tax-treatment'

/**
 * Step 6: duty and fees, as the shop's landed cost plugin charges them (wclc 1.1.9; read 2026-12-24: class-wclc-calculator.php,
 * class-wclc-hs-surcharge.php, class-wclc-union-handling-fee.php, class-wclc-duty-fee.php, class-wclc-duty-request.php, class-wclc-dutify-client.php).
 * The one caller of the EU customs rule (lib/trade/eu-customs-fees.ts): units, dates, the threshold and the amounts of our own fees are its.
 *
 * - `eu_ioss`: a flat duty and, from its date, the Union handling fee, two taxable lines. Shipping plays no part.
 * - `eu_ddp` and an export delivered duty paid: one Duty Fee line from the duty quote: duty + excise + additional charges + the import VAT the VAT
 *   on goods and shipping does not cover (never netted off the duty) + the quote's handling where the settings include it.
 *   The quote's Union handling fee is taken out of the additional charges. In 'dutify' mode, or where ours is not owed, it is kept and the standard
 *   VAT is added on it, outside that credit; in 'wclc' mode ours replaces it. Where the quote carries none, ours is added in both modes (the module
 *   is asked in 'wclc' mode for that). Additional charges that are not fully itemised count as duty and nothing is added to them.
 * - A chosen option that includes duties: no duty fee; in the EU the handling fee, which is not duty, is charged alone.
 * - Monaco is charged as France. No other fees anywhere.
 * - Virtual lines never cross a border, and a gift card is no goods even where it is posted (`noCustomsGoods`): neither is in the fee rule's lines
 *   or the duty request. A basket of such lines only owes nothing: no fee, no duty question, no reason. (The shop's plugin sends only lines that
 *   need shipping.) Their VAT still counts towards the credit above, as the shop's cart tax does.
 *
 * No duty quote is asked for where the quote cannot be complete anyway (`cannotBeComplete`); the trace says `duty_not_asked`.
 * Unlike the shop, a duty quote that cannot be had is never replaced by a percentage of the goods: the quote is incomplete. So is one whose fee or
 * duty settings hold a value that cannot be used: the module would read it as "not owed" or throw.
 *
 * A fee carries its rate; its `tax` and `totals.feesNet` are for the later steps. `feesComplete` tells them whether every fee owed is listed.
 */

export type EuFeeConfigFact = Partial<EuFeeConfig>

const LABELS: Record<QuoteFee['kind'], string> = { duty_flat: 'EU Import Duty', uhf: 'EU Customs Fee', duty_fee: 'Import Duty' }
const HS_DIGITS_SENT = 6
const ZERO = toDecimal(0)
const PENNY = toDecimal('0.01')

const isPlainAmount = (value: unknown) => typeof value === 'string' && /^\d+(\.\d+)?$/.test(value)
const isSwitch = (value: unknown) => typeof value === 'boolean'

/** What each fee setting may hold, where it is given at all. A Record, so a setting added to the module does not compile until it has a rule. */
const SETTING_RULES: Record<keyof EuFeeConfig, (value: unknown) => boolean> = {
  dutyPerUnit: isPlainAmount,
  uhfPerUnit: isPlainAmount,
  thresholdEur: isPlainAmount,
  uhfEffective: (value) => value instanceof Date && !Number.isNaN(value.getTime()), // text too: a stored fact is not revived here
  dutyEnabled: isSwitch,
  uhfEnabled: isSwitch,
  hsDigits: Number.isInteger,
  chargeUncoded: isSwitch,
  dutyFallbackPercent: isPlainAmount,
  uhfOverThreshold: (value) => value === 'wclc' || value === 'dutify',
  dutyFeeLineTaxable: isSwitch,
}

/**
 * The keys of the fee settings that cannot be used. A key that is present must hold a value: undefined would overwrite the module's default. A key the
 * module does not have (a misspelt one) is unusable too; its text is not repeated.
 */
function unusableSettings(config: unknown): string[] {
  // A plain object only: a Map, a Date or a class instance would show no keys of its own, and the module's defaults would apply unasked.
  const prototype: unknown = typeof config === 'object' && config !== null ? Object.getPrototypeOf(config) : undefined
  if (prototype !== Object.prototype && prototype !== null) return ['euFeeConfig']
  const values = config as Record<string, unknown>
  const bad = Object.entries(SETTING_RULES).filter(([key, isUsable]) => Object.hasOwn(values, key) && !isUsable(values[key])).map(([key]) => key)
  return Object.keys(values).some((key) => !Object.hasOwn(SETTING_RULES, key)) ? [...bad, 'unknown_key'] : bad
}

type Outcome = { fees?: QuoteFee[]; reasons?: IncompleteReason[]; trace?: QuoteTraceEntry[]; unknown?: boolean } // unknown: a fee may be owed and is not listed

const entry = (code: string, detail: QuoteTraceEntry['detail'] = {}): QuoteTraceEntry => ({ step: 6, code, detail })
const incomplete = (reason: IncompleteReason, code: string, detail?: QuoteTraceEntry['detail']): Outcome => ({ reasons: [reason], trace: [entry(code, detail)], unknown: true })
/** The `why` words of step 6, and the reasons the fee module gives. */
export type DutyWhy = 'shipping_not_chosen' | 'part_basket' | 'quote_incomplete' | 'a_penny_or_less' | NonNullable<EuFeeResult['reason']>

const notAsked = (why: DutyWhy): Outcome => ({ trace: [entry('duty_not_asked', { why })], unknown: true })
const vatMissing = (where: string) => incomplete('tax_rate_missing', 'vat_rate_missing', { for: where })

/** What became of the Union handling fee on a charged Duty Fee: the quote's is kept, ours is added or replaces the quote's, or there is none. */
type Handling = 'kept' | 'added' | 'replaced' | 'none'
const charged = (vatCredit: Decimal, handling: Handling) => entry('duty_fee_charged', { vatCredit: toMoney(vatCredit), handling })

const needsDutyQuote = (treatment: TaxTreatment) => treatment.scheme === 'eu_ddp' || (treatment.scheme === 'export' && treatment.deliveryTerms === 'DDP')
const isEuScheme = (treatment: TaxTreatment) => treatment.scheme === 'eu_ioss' || treatment.scheme === 'eu_ddp'
/** Monaco is in the French customs territory: the fee rule and the duty provider are asked about France. */
const customsCountry = (treatment: TaxTreatment) => (treatment.destination === 'MC' ? 'FR' : treatment.destination)
const isPartBasket = (state: QuoteState) => state.reasons.includes('product_unavailable') || state.reasons.includes('no_exchange_rate')
const includesDuties = (state: QuoteState) => state.shippingOptions.find((option) => option.id === state.shipping?.optionId)?.dutiesIncluded === true

function fee(kind: QuoteFee['kind'], net: Money, taxable: boolean, rate: VatRate | null, components: QuoteFee['components'] = null): QuoteFee {
  // Taxable and no rate: not known. Not taxable: no rate to apply.
  const applied = !taxable ? { taxRateId: null, taxRate: '0', tax: '0' } : rate ? { ...rate, tax: '0' } : { taxRateId: null, taxRate: null, tax: null }
  return { kind, label: LABELS[kind], net, taxable, taxRateId: applied.taxRateId, taxRate: applied.taxRate, tax: applied.tax, components }
}

// --- The EU rule ---

/** What every question to the EU customs module shares. `toQuote` converts its EUR figures, rounding a total once. */
type EuContext = { lines: QuoteState['lines']; treatment: TaxTreatment; at: Date; config: EuFeeConfigFact; standard: VatRate | null; toQuote: (eur: Decimal) => Money }

function euContext(state: QuoteState, treatment: TaxTreatment, input: QuoteInput, facts: QuoteFacts): EuContext | Outcome {
  if (!facts.euFeeConfig) return incomplete('duty_unavailable', 'fee_settings_not_gathered') // never the module's defaults unasked: the shop's differ
  const bad = unusableSettings(facts.euFeeConfig)
  if (bad.length > 0) return { reasons: ['duty_unavailable'], trace: bad.map((key) => entry('fee_setting_unusable', { key })), unknown: true } // the key, never its value
  const rate = thresholdRate(facts.thresholdFx, 'EUR')
  if (rate === null) return incomplete('no_exchange_rate', 'fee_rate_missing')
  const at = new Date(input.pricedAt)
  if (Number.isNaN(at.getTime())) return incomplete('duty_unavailable', 'pricing_instant_unreadable') // the fee's date could not be judged
  const { standard } = shipmentVat(state, input, facts)
  const outside = noCustomsGoods(facts)
  const lines = state.lines.filter((line) => !outside(line))
  return { lines, treatment, at, config: facts.euFeeConfig, standard, toQuote: (eur) => toMoney(eur.div(toDecimal(rate))) }
}

function askModule(eu: EuContext, dutyFee?: { quote?: DutyQuoteState; calcuratesStandDown?: boolean }, over: EuFeeConfigFact = {}): EuFeeResult {
  return computeEuCustomsFees({
    destinationCountry: customsCountry(eu.treatment),
    customer: 'private', // a business that is not charged has another scheme
    consignmentValueEur: eu.treatment.convertedValue,
    lines: eu.lines.map((line) => ({ hsCodes: line.hsCodes })),
    at: eu.at,
    standardVatRatePercent: eu.standard ? toDecimal(eu.standard.taxRate).mul(100) : null,
    config: { ...eu.config, ...over },
    dutyFee,
  })
}

/** The module's regime does not fit the treatment, or it could not price: its threshold differs, or the value is unknown. */
const unpriced = (result: EuFeeResult) => incomplete('duty_unavailable', 'duty_regime_unpriced', { regime: result.regime, why: result.reason ?? null })

function flatFees(eu: EuContext): Outcome {
  const result = askModule(eu)
  if (result.regime !== 'flat_rate') return unpriced(result)
  const fees: QuoteFee[] = []
  if (result.duty) fees.push(fee('duty_flat', eu.toQuote(result.duty.net), true, eu.standard))
  if (result.uhf) fees.push(fee('uhf', eu.toQuote(result.uhf.net), true, eu.standard))
  if (fees.length > 0 && !eu.standard) return { ...vatMissing('flat_fees'), fees, unknown: false }
  return { fees, trace: [entry('flat_fees', { units: result.units })] }
}

/** The handling fee alone on a Duty Fee line, where shipping already includes the duty. */
function handlingAlone(eu: EuContext): Outcome {
  const result = askModule(eu, { calcuratesStandDown: true })
  if (result.regime !== 'over_threshold') return unpriced(result)
  const owed = result.overThresholdUhf
  const tooSmall: Outcome = { trace: [entry('duty_fee_not_charged', { why: 'a_penny_or_less' })] }
  // The module gives none for a fee of a penny or less as for one that is not owed. Asked with a large fee it tells the two apart.
  if (!owed) return askModule(eu, { calcuratesStandDown: true }, { uhfPerUnit: '100' }).overThresholdUhf ? tooSmall : {}
  if (result.vatRateMissing) return vatMissing('handling_fee')
  const net = eu.toQuote(owed.gross)
  if (toDecimal(net).lte(PENNY)) return tooSmall
  const handling = eu.toQuote(owed.handlingComponent)
  return {
    fees: [fee('duty_fee', net, false, null, { duty: '0.00', handling, tax: toMoney(toDecimal(net).sub(toDecimal(handling))) })],
    trace: [charged(ZERO, 'added')],
  }
}

// --- The duty quote ---

const AMOUNTS = ['duty', 'salesTax', 'additional', 'excise', 'handling'] as const

const isAmount = (value: unknown): value is string => typeof value === 'string' && /^\d+(\.\d{1,2})?$/.test(value) // to the penny, as shipping prices

/** The provider's answer is checked, not trusted: an object, amounts of zero or more in the quote's currency, and none above zero in one that priced nothing. */
function isReadable(quote: DutyQuote, currency: string): boolean {
  if (typeof quote !== 'object' || quote === null) return false
  if (quote.currency !== currency || (quote.state !== 'usable' && quote.state !== 'none')) return false
  const amounts: unknown[] = AMOUNTS.map((key) => quote[key])
  if (quote.unionHandling !== null) amounts.push(quote.unionHandling)
  if (!amounts.every(isAmount)) return false
  return quote.state !== 'none' || amounts.every((amount) => toDecimal(amount as string).isZero())
}

/** The Duty Fee of a usable quote. `eu` is null outside the EU, where there is no Union handling fee to tell apart. */
function quotedFee(state: QuoteState, input: QuoteInput, facts: QuoteFacts, quote: DutyQuote, eu: EuContext | null): Outcome {
  const amount = (key: (typeof AMOUNTS)[number]) => requireDecimal(quote[key])
  const includeHandling = facts.dutyConfig!.includeHandling

  // The VAT this quote already charges, on goods and shipping.
  const vat = shipmentVat(state, input, facts)
  const parts = [...vat.lines, vat.shipping]
  if (parts.some((part) => part === null)) return vatMissing('goods_and_shipping')
  const storeVat = parts.reduce((total, part) => total.add(countedTax(part!.tax, facts)), ZERO)
  const salesTax = amount('salesTax')
  const credit = storeVat.lt(salesTax) ? storeVat : salesTax
  const uncredited = salesTax.sub(credit)

  // The Union handling fee: the quote's, ours, or neither.
  const trace: QuoteTraceEntry[] = quote.state === 'none' ? [entry('duty_quote_priced_nothing')] : []
  let handled: Handling = 'none'
  let moved = ZERO // the quote's fee, taken out of its additional charges
  let kept = ZERO // the quote's fee where it stays, net
  let keptVat = ZERO
  let ours = ZERO // our fee as it goes on the line
  let oursNet = ZERO
  let taxable = false
  if (eu) {
    const result = askModule(eu, { quote: quote.state }, { uhfOverThreshold: 'wclc' }) // 'wclc': whether ours is owed, and what it adds
    if (result.regime !== 'over_threshold') return unpriced(result)
    const owed = result.overThresholdUhf
    const ambiguous = quote.unionHandling === null && amount('additional').gt(0)
    if (ambiguous && owed) trace.push(entry('union_fee_unidentified'))
    const theirs = toDecimal(quote.unionHandling ?? '0')
    moved = theirs.lt(amount('additional')) ? theirs : amount('additional')
    const mode = eu.config.uhfOverThreshold ?? DEFAULT_EU_FEE_CONFIG.uhfOverThreshold
    const replace = mode !== 'dutify' && owed !== null && !ambiguous
    kept = replace ? ZERO : moved
    const added = ambiguous || kept.gt(0) ? null : owed
    taxable = added?.placement === 'uhf_only_line' ? false : (eu.config.dutyFeeLineTaxable ?? DEFAULT_EU_FEE_CONFIG.dutyFeeLineTaxable)
    if (added && result.vatRateMissing) return vatMissing('handling_fee')
    // A kept fee on a line that is not taxed gets its VAT here: a 0% rate is none, as the module reads it for a fee of ours.
    const grossesKept = kept.gt(0) && !taxable
    if ((taxable || kept.gt(0)) && !eu.standard) return vatMissing('handling_fee')
    if (grossesKept && !toDecimal(eu.standard!.taxRate).gt(0)) return vatMissing('handling_fee')
    if (grossesKept) keptVat = toDecimal(toMoney(kept.mul(toDecimal(eu.standard!.taxRate))))
    if (added) {
      ours = toDecimal(eu.toQuote(added.gross))
      oursNet = toDecimal(eu.toQuote(added.handlingComponent))
    }
    if (kept.gt(0)) handled = 'kept'
    else if (added) handled = moved.gt(0) ? 'replaced' : 'added'
  }

  const duty = amount('duty').add(amount('excise')).add(amount('additional').sub(moved)).add(includeHandling ? amount('handling') : ZERO)
  const net = toMoney(duty.add(uncredited).add(kept).add(keptVat).add(ours))
  if (toDecimal(net).lte(PENNY)) return { trace: [...trace, entry('duty_fee_not_charged', { why: 'a_penny_or_less' })] }
  trace.push(charged(credit, handled))
  const components = { duty: toMoney(duty), handling: toMoney(kept.add(oursNet)) }
  const tax = toMoney(toDecimal(net).sub(toDecimal(components.duty)).sub(toDecimal(components.handling)))
  return { fees: [fee('duty_fee', net, taxable, eu?.standard ?? null, { ...components, tax })], trace }
}

/** A reason the quote already has, or a VAT rate of the goods or the shipping that the VAT step will find missing. */
function cannotBeComplete(state: QuoteState, input: QuoteInput, facts: QuoteFacts): boolean {
  const { lines, shipping } = shipmentVat(state, input, facts)
  return state.reasons.length > 0 || shipping === null || lines.includes(null)
}

function dutyFee(state: QuoteState, treatment: TaxTreatment, input: QuoteInput, facts: QuoteFacts, eu: EuContext | null): Outcome {
  // Without a chosen option there is nothing to ask about; the shipping step has given the reason, or did not ask for a quote that cannot be complete.
  if (!state.shipping) return notAsked(state.shippingNotAsked ? 'quote_incomplete' : 'shipping_not_chosen')
  if (isPartBasket(state)) return notAsked('part_basket') // the quote has its reason from the line left out
  if (includesDuties(state)) {
    const alone = eu ? handlingAlone(eu) : {}
    return { ...alone, trace: [entry('duty_included_in_shipping'), ...(alone.trace ?? [])] }
  }
  if (!facts.dutyConfig) return incomplete('duty_unavailable', 'duty_settings_not_gathered')
  if (typeof facts.dutyConfig.includeHandling !== 'boolean') return incomplete('duty_unavailable', 'duty_setting_unusable', { key: 'includeHandling' })
  if (!isAssignedIsoAlpha2(facts.dutyConfig.exportCountry)) return incomplete('duty_unavailable', 'duty_setting_unusable', { key: 'exportCountry' })
  if (!facts.duty || (!facts.duty.ok && facts.duty.reason === 'not_requested')) {
    // Nothing is asked for a quote that cannot be complete anyway, and not asking adds no reason of its own.
    return cannotBeComplete(state, input, facts) ? notAsked('quote_incomplete') : incomplete('duty_unavailable', 'duty_not_gathered')
  }
  if (!facts.duty.ok) return incomplete('duty_unavailable', 'provider_failed', { provider: 'duty', ...providerFailure(facts.duty) })
  if (!isReadable(facts.duty.value, input.currency)) return incomplete('duty_unavailable', 'duty_answer_unreadable')
  return quotedFee(state, input, facts, facts.duty.value, eu)
}

function outcome(state: QuoteState, treatment: TaxTreatment, input: QuoteInput, facts: QuoteFacts): Outcome {
  if (!isEuScheme(treatment)) return dutyFee(state, treatment, input, facts, null)
  const eu = euContext(state, treatment, input, facts)
  if (!('config' in eu)) return eu
  return treatment.scheme === 'eu_ioss' ? flatFees(eu) : dutyFee(state, treatment, input, facts, eu)
}

export const applyDutyAndFees: QuoteStep = (state, input, facts) => {
  const { treatment } = state
  if (!input.shipTo || !treatment || state.lines.length === 0) return state
  // Nothing is shipped (virtual lines only), or nothing sent is goods (gift cards): nothing is imported.
  if (state.shippingNotNeeded || state.lines.every(noCustomsGoods(facts)) || (treatment.scheme !== 'eu_ioss' && !needsDutyQuote(treatment))) return { ...state, feesComplete: true }
  const { fees = [], reasons = [], trace = [], unknown = false } = outcome(state, treatment, input, facts)
  return { ...state, fees: [...state.fees, ...fees], feesComplete: !unknown, reasons: [...state.reasons, ...reasons], trace: [...state.trace, ...trace] }
}

// --- The request to the provider ---

/** Whether the duty step would use a provider's answer: asked of the step itself, so that its condition is stated once. */
export function needsDutyAnswer(state: QuoteState, input: QuoteInput, facts: QuoteFacts): boolean {
  return applyDutyAndFees(state, input, { ...facts, duty: undefined }).trace.some((t) => t.step === 6 && t.code === 'duty_not_gathered')
}

/**
 * What the duty provider is asked, from the state after step 5, as the shop's plugin builds it. Null where the duty step would not use an answer
 * (`needsDutyAnswer`): not `eu_ddp` or an export delivered duty paid, no lines or a part of the basket only, no chosen option where one is needed, an option that
 * includes duties, duty or fee settings that are missing or unusable, a fee rate that is missing, or a quote that cannot be complete anyway. An origin country that is none is sent as unknown.
 */
export function buildDutyRequest(state: QuoteState, input: QuoteInput, facts: QuoteFacts): DutyRequest | null {
  const { treatment, shipping } = state
  const settings = facts.dutyConfig
  if (!needsDutyAnswer(state, input, facts) || !input.shipTo || !treatment || !shipping || !settings) return null

  const outside = noCustomsGoods(facts)
  const lines: DutyRequest['lines'] = state.lines.filter((line) => !outside(line)).map((line) => {
    const code = line.hsCodes.map((raw) => raw.replace(/\D/g, '')).find((digits) => digits !== '')
    const origin = line.countryOfOrigin?.trim().toUpperCase() ?? ''
    const weight = line.weightKg?.trim() ?? ''
    return {
      key: line.productId,
      title: line.description,
      unitPrice: toExact(requireDecimal(line.net).div(line.quantity).toDecimalPlaces(4, Prisma.Decimal.ROUND_HALF_UP)),
      quantity: line.quantity,
      hsCode: code?.slice(0, HS_DIGITS_SENT) ?? null,
      hsCountry: null, // the shop's setting is empty: a code is sent as the worldwide subheading
      originCountry: isAssignedIsoAlpha2(origin) ? origin : null,
      weightKg: /^\d+(\.\d+)?$/.test(weight) ? toDecimal(weight).mul(line.quantity).toDecimalPlaces(4, Prisma.Decimal.ROUND_HALF_UP).toFixed() : null,
    }
  })
  return {
    exportCountry: settings.exportCountry,
    importCountry: customsCountry(treatment),
    importState: input.shipTo.state?.trim().toUpperCase() || null,
    currency: input.currency,
    shippingNet: shipping.net,
    importType: treatment.scheme === 'export' && input.customerType === 'business' ? 'commercial' : 'private',
    transportMode: settings.transportMode,
    preferentialRates: settings.preferentialRates,
    lines,
  }
}

const INSTANT_RE = /^(\d{4}-\d{2}-\d{2})(T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2}))?$/

/** The stored JSON of the EU fee settings: an object of the module's settings, `uhfEffective` as an ISO date or instant. The value is never repeated. */
export function parseEuFeeSettings(raw: string): { ok: true; value: EuFeeConfigFact } | { ok: false } {
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    return { ok: false }
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value) || Object.hasOwn(value, '__proto__')) return { ok: false }
  const settings = { ...(value as Record<string, unknown>) }
  if (typeof settings.uhfEffective === 'string') {
    const day = INSTANT_RE.exec(settings.uhfEffective)?.[1]
    const midnight = new Date(day ?? '')
    // `Date` reads 30 February as 2 March: the day has to come back as it was written.
    if (Number.isNaN(midnight.getTime()) || midnight.toISOString().slice(0, 10) !== day) return { ok: false }
    settings.uhfEffective = new Date(settings.uhfEffective)
  }
  return unusableSettings(settings).length === 0 ? { ok: true, value: settings as EuFeeConfigFact } : { ok: false }
}
