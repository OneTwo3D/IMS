import { EU27, IOSS_THRESHOLD_EUR, VOEC_THRESHOLD_NOK } from '@/lib/domain/accounting/eu-vat-regime'
import { toDecimal } from '@/lib/domain/math/decimal'
import { destinationCountry, isEuDestination } from '../destination'
import { businessVatRemoved } from '../displayed-subtotal'
import { requireDecimal, toMoney } from '../money'
import type { IncompleteReason, QuoteState, QuoteStep, QuoteTraceEntry, TaxTreatment, ThresholdFxFact } from '../types'

/**
 * Step 5: tax treatment and delivery terms.
 *
 * - GB and the Isle of Man, the UK VAT area: domestic. Jersey and Guernsey are not in it and are an export. (`DOMESTIC_TERRITORIES` of the regime
 *   module says where a UK rate is allowed, not where it is due.)
 * - EU-27: a business with a validated identifier (EORI or VAT number) has no VAT and ships DDU (owner's ruling of 2026-12-08). An EORI of valid
 *   format is accepted too when the EU service cannot be reached, with `business_id_unverified` for a manual check; a VAT number is not. Anything
 *   else is treated as private.
 * - EU-27 otherwise, and Monaco whoever buys: IOSS up to and including 150 EUR, else DDP, both delivered duty paid.
 * - Norway: VOEC up to and including 3000 NOK, else an export. Whatever the customer type: the business rule is for the EU only.
 * - Everywhere else: an export, DDP where duty is quoted for the country, else DDU.
 *
 * The value compared is `goodsNet` (after rules and coupons, before shipping), at the plain exchange rate, to 2 decimals. A missing rate or missing
 * duty settings leave the treatment out, with a reason; neither is guessed. A country that is no known code is `no_address`.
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

  if (UK_VAT_AREA.includes(destination)) return treated({ scheme: 'domestic', deliveryTerms: null })
  if (businessVatRemoved(input, facts)) {
    if (facts.businessId?.state === 'unverified') trace.push({ step: 5, code: 'business_id_unverified', detail: {} })
    return treated({ scheme: 'eu_business', deliveryTerms: 'DDU', vatRemoved: true })
  }

  const exportTerms = (): TaxTreatment['deliveryTerms'] | undefined =>
    facts.dutyConfig && (facts.dutyConfig.ddpCountries.some((country) => destinationCountry(country) === destination) ? 'DDP' : 'DDU')

  const eu = isEuDestination(destination)
  if (EU27.has(destination) && input.customerType === 'business') {
    trace.push({ step: 5, code: 'business_id_not_accepted', detail: { state: facts.businessId?.state ?? 'not_gathered' } })
  }
  const threshold = eu ? EUR : destination === 'NO' ? NOK : null
  if (!threshold) {
    const deliveryTerms = exportTerms()
    return deliveryTerms === undefined ? without('duty_unavailable', 'export_duty_settings_missing') : treated({ scheme: 'export', deliveryTerms })
  }

  const rate = thresholdRate(facts.thresholdFx, threshold.currency)
  if (rate === null) return without('no_exchange_rate', 'threshold_rate_missing', { currency: threshold.currency })
  const convertedValue = toMoney(requireDecimal(goodsNet).mul(rate))
  const measured = { thresholdCurrency: threshold.currency, intrinsicValue: goodsNet, convertedValue }
  const over = toDecimal(convertedValue).gt(threshold.limit)
  if (eu) return treated({ scheme: over ? 'eu_ddp' : 'eu_ioss', deliveryTerms: 'DDP', ...measured })
  if (!over) return treated({ scheme: 'voec', deliveryTerms: 'DDP', ...measured })
  const deliveryTerms = exportTerms()
  return deliveryTerms === undefined ? without('duty_unavailable', 'export_duty_settings_missing') : treated({ scheme: 'export', deliveryTerms, ...measured })
}
