import { EU27, IOSS_THRESHOLD_EUR, VOEC_THRESHOLD_NOK } from '@/lib/domain/accounting/eu-vat-regime'
import { toDecimal, type Decimal } from '@/lib/domain/math/decimal'
import { destinationCountry, isEuDestination } from '../destination'
import { acceptedBusinessId, businessVatRemoved } from '../displayed-subtotal'
import { requireDecimal, sumMoney, toMoney } from '../money'
import type { IncompleteReason, QuoteInput, QuoteState, QuoteStep, QuoteTraceEntry, TaxTreatment, ThresholdFxFact } from '../types'
import { virtualLines } from '../virtual'

/**
 * Step 5: tax treatment and delivery terms.
 *
 * - GB and the Isle of Man, the UK VAT area: domestic. Jersey and Guernsey are not in it and are an export. (`DOMESTIC_TERRITORIES` of the regime
 *   module says where a UK rate is allowed, not where it is due.)
 * - EU-27: a business with a validated identifier (EORI or VAT number) has no VAT and ships DDU (owner's ruling of 2026-12-08). An EORI of valid
 *   format is accepted too when the EU service cannot be reached, with `business_id_unverified` for a manual check; a VAT number is not. Anything
 *   else is treated as private.
 * - EU-27 otherwise, and Monaco whoever buys: IOSS up to and including 150 EUR, else DDP, both delivered duty paid.
 * - Norway: VOEC where no single item is above 3000 NOK, else the whole order is an export. Whatever the customer type: the business rule is for the EU
 *   only.
 * - Everywhere else: an export, DDP where duty is quoted for the country, else DDU.
 *
 * WHAT IS COMPARED differs. Both take the goods that cross the border (after rules and coupons, without VAT and shipping), at the plain exchange rate,
 * to 2 decimals. The EU takes the whole order: `goodsNet` less the virtual lines, which are never shipped (`virtual_lines_not_in_customs_value`).
 * Norway takes the dearest single item, as the live shop does (`any_item_above`): the highest of the lines' net divided by their quantity, rounded only
 * after the conversion (`unit_value_compared`). `intrinsicValue` is the whole order's goods for both; `convertedValue` is what was compared. The shop's
 * thresholds may count virtual lines; how they do was not read.
 *
 * A missing rate or missing duty settings leave the treatment out, with a reason; neither is guessed. An export of virtual goods only needs no duty
 * settings. A country that is no known code is `no_address`.
 *
 * A basket of vouchers only (nothing is shipped and every line is ZERO) crosses no border: no threshold is judged and no threshold rate needed. The
 * scheme is the destination's below the threshold (`eu_ioss`, `voec`, else `export`), without delivery terms; an accepted EU business stays
 * `eu_business`, without delivery terms too.
 */

const UK_VAT_AREA = ['GB', 'IM']

type Threshold = { currency: 'EUR' | 'NOK'; limit: string }

const EUR: Threshold = { currency: 'EUR', limit: IOSS_THRESHOLD_EUR }
const NOK: Threshold = { currency: 'NOK', limit: VOEC_THRESHOLD_NOK }

/** The rate, only when it is for the threshold's currency and above zero. */
export function thresholdRate(fact: ThresholdFxFact | undefined, currency: Threshold['currency']): string | null {
  if (!fact?.ok || fact.currency !== currency || !/^\d+(\.\d+)?$/.test(fact.rate) || !toDecimal(fact.rate).gt(0)) return null
  return fact.rate
}

/**
 * The highest value of one unit among the lines, not rounded, and the basket position of its line (the first of equals). Null where no line has a
 * quantity.
 */
function dearestUnit(input: QuoteInput, lines: QuoteState['lines']): { value: Decimal; net: Decimal; quantity: number; index: number } | null {
  let dearest: { value: Decimal; net: Decimal; quantity: number; index: number } | null = null
  for (const line of lines) {
    if (!(line.quantity > 0)) continue
    const net = requireDecimal(line.net)
    const value = net.div(line.quantity)
    if (!dearest || value.gt(dearest.value)) dearest = { value, net, quantity: line.quantity, index: input.lines.findIndex((asked) => asked.productId === line.productId) }
  }
  return dearest
}

export const applyTaxTreatment: QuoteStep = (state, input, facts) => {
  const { goodsNet } = state.totals
  if (!input.shipTo || goodsNet === undefined) return state
  const destination = destinationCountry(input.shipTo.country)
  const trace: QuoteTraceEntry[] = []
  const without = (reason: IncompleteReason, code?: string, detail: QuoteTraceEntry['detail'] = {}): QuoteState => ({
    ...state,
    reasons: [...state.reasons, reason],
    trace: [...state.trace, ...trace, ...(code ? [{ step: 5 as const, code, detail }] : [])],
  })
  if (destination === null) return without('no_address')
  const treated = (treatment: Partial<TaxTreatment> & Pick<TaxTreatment, 'scheme' | 'deliveryTerms'>): QuoteState => ({
    ...state,
    treatment: { destination, vatRemoved: false, thresholdCurrency: null, intrinsicValue: null, convertedValue: null, ...treatment },
    trace: [...state.trace, ...trace],
  })

  const zero = new Set((facts.products ?? []).filter((product) => product.taxCategory === 'ZERO').map((product) => product.productId))
  const vouchersOnly = state.shippingNotNeeded && state.lines.every((line) => zero.has(line.productId))

  if (UK_VAT_AREA.includes(destination)) return treated({ scheme: 'domestic', deliveryTerms: null })
  if (businessVatRemoved(input, facts)) {
    const unverified = facts.businessId?.state === 'unverified'
    if (unverified) trace.push({ step: 5, code: 'business_id_unverified', detail: {} })
    const acceptedIdKind = acceptedBusinessId(facts)!.kind // `businessVatRemoved` has found one
    return { ...treated({ scheme: 'eu_business', deliveryTerms: vouchersOnly ? null : 'DDU', vatRemoved: true, acceptedIdKind }), businessIdUnverified: unverified }
  }

  const exportTerms = (): TaxTreatment['deliveryTerms'] | undefined =>
    facts.dutyConfig && (facts.dutyConfig.ddpCountries.some((country) => destinationCountry(country) === destination) ? 'DDP' : 'DDU')

  // A virtual line is never shipped, and a gift card is no goods even where it is sent by post: neither is part of the value that is judged.
  const isVirtual = virtualLines(facts)
  const outside = (line: (typeof state.lines)[number]) => line.voucher === true || isVirtual(line)
  const virtual = state.lines.filter(outside).length
  const customsNet = virtual === 0 ? goodsNet : sumMoney(state.lines.filter((line) => !outside(line)).map((line) => line.net))
  const noteVirtual = () => {
    if (virtual > 0) trace.push({ step: 5, code: 'virtual_lines_not_in_customs_value', detail: { count: virtual } })
  }
  const exported = (measured: Partial<TaxTreatment> = {}): QuoteState => {
    const deliveryTerms = exportTerms() ?? (state.shippingNotNeeded ? null : undefined) // nothing shipped: no duty, so no setting is wanted
    if (deliveryTerms === undefined) return without('duty_unavailable', 'export_duty_settings_missing')
    if (deliveryTerms === 'DDP' && measured.thresholdCurrency === undefined) noteVirtual()
    return treated({ scheme: 'export', deliveryTerms, ...measured })
  }

  const eu = isEuDestination(destination)
  if (EU27.has(destination) && input.customerType === 'business') {
    trace.push({ step: 5, code: 'business_id_not_accepted', detail: { state: facts.businessId?.state ?? 'not_gathered' } })
  }
  const threshold = eu ? EUR : destination === 'NO' ? NOK : null
  if (vouchersOnly) {
    noteVirtual()
    return treated({ scheme: eu ? 'eu_ioss' : threshold ? 'voec' : 'export', deliveryTerms: null })
  }
  if (!threshold) return exported()

  const rate = thresholdRate(facts.thresholdFx, threshold.currency)
  if (rate === null) return without('no_exchange_rate', 'threshold_rate_missing', { currency: threshold.currency })
  // Norway judges the dearest unit, the EU the whole order.
  const dearest = threshold.currency === 'NOK' ? dearestUnit(input, state.lines.filter((line) => !outside(line))) : null
  // Multiplied before it is divided: a unit value that does not end would be cut first, and could fall short of the limit.
  const convertedValue = toMoney(dearest ? dearest.net.mul(rate).div(dearest.quantity) : requireDecimal(customsNet).mul(rate))
  const fx = facts.thresholdFx as Extract<ThresholdFxFact, { ok: true }> // `thresholdRate` has found its rate
  const measured = {
    thresholdCurrency: threshold.currency, intrinsicValue: customsNet, convertedValue, thresholdRate: rate,
    ...(fx.asOf && { thresholdRateAsOf: fx.asOf }), ...(fx.source && { thresholdRateSource: fx.source }),
  }
  noteVirtual()
  if (dearest) trace.push({ step: 5, code: 'unit_value_compared', detail: { index: dearest.index, amount: toMoney(dearest.value), converted: convertedValue } })
  const over = toDecimal(convertedValue).gt(threshold.limit)
  if (eu) return treated({ scheme: over ? 'eu_ddp' : 'eu_ioss', deliveryTerms: 'DDP', ...measured })
  if (!over) return treated({ scheme: 'voec', deliveryTerms: 'DDP', ...measured })
  return exported(measured)
}
