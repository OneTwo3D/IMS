import { DOMESTIC_TERRITORIES, IOSS_THRESHOLD_EUR, VOEC_THRESHOLD_NOK, normaliseDestination } from '@/lib/domain/accounting/eu-vat-regime'
import { toDecimal } from '@/lib/domain/math/decimal'
import { businessVatRemoved, isEuDestination } from '../displayed-subtotal'
import { requireDecimal, toMoney } from '../money'
import type { IncompleteReason, QuoteState, QuoteStep, QuoteTraceEntry, TaxTreatment, ThresholdFxFact } from '../types'

/**
 * Step 5: tax treatment and delivery terms.
 *
 * - GB and the territories of its rate: domestic.
 * - EU-27 and Monaco: a business with a validated identifier (EORI or VAT number) has no VAT and ships DDU (owner's ruling of 2026-12-08); anything
 *   short of validated is treated as private. Private: IOSS up to and including 150 EUR, else DDP, both delivered duty paid.
 * - Norway: VOEC up to and including 3000 NOK, else an export. Whatever the customer type: the business rule is for the EU only.
 * - Everywhere else: an export, DDP where duty is quoted for the country, else DDU.
 *
 * The value compared is `goodsNet` (after rules and coupons, before shipping), at the plain exchange rate, to 2 decimals. A missing rate or missing
 * duty settings leave the treatment out, with a reason; neither is guessed.
 */

type Threshold = { currency: 'EUR' | 'NOK'; limit: string }

const EUR: Threshold = { currency: 'EUR', limit: IOSS_THRESHOLD_EUR }
const NOK: Threshold = { currency: 'NOK', limit: VOEC_THRESHOLD_NOK }

/** The rate, only when it is for the threshold's currency and above zero. */
function thresholdRate(fact: ThresholdFxFact | undefined, currency: Threshold['currency']): string | null {
  if (!fact?.ok || fact.currency !== currency || !/^\d+(\.\d+)?$/.test(fact.rate) || !toDecimal(fact.rate).gt(0)) return null
  return fact.rate
}

export const applyTaxTreatment: QuoteStep = (state, input, facts) => {
  const { goodsNet } = state.totals
  if (!input.shipTo || goodsNet === undefined) return state
  const destination = normaliseDestination(input.shipTo.country)
  const trace: QuoteTraceEntry[] = []
  const without = (reason: IncompleteReason): QuoteState => ({ ...state, reasons: [...state.reasons, reason], trace: [...state.trace, ...trace] })
  const treated = (treatment: Partial<TaxTreatment> & Pick<TaxTreatment, 'scheme' | 'deliveryTerms'>): QuoteState => ({
    ...state,
    treatment: { destination, vatRemoved: false, thresholdCurrency: null, intrinsicValue: null, convertedValue: null, ...treatment },
    trace: [...state.trace, ...trace],
  })

  if (destination === '') return without('no_address')
  if (DOMESTIC_TERRITORIES.GB!.includes(destination)) return treated({ scheme: 'domestic', deliveryTerms: null })
  if (businessVatRemoved(input, facts)) return treated({ scheme: 'eu_business', deliveryTerms: 'DDU', vatRemoved: true })

  const exportTerms = (): TaxTreatment['deliveryTerms'] | undefined =>
    facts.dutyConfig && (facts.dutyConfig.ddpCountries.some((country) => normaliseDestination(country) === destination) ? 'DDP' : 'DDU')

  const eu = isEuDestination(destination)
  if (eu && input.customerType === 'business') {
    trace.push({ step: 5, code: 'business_id_not_accepted', detail: { state: facts.businessId?.state ?? 'not_gathered' } })
  }
  const threshold = eu ? EUR : destination === 'NO' ? NOK : null
  if (!threshold) {
    const deliveryTerms = exportTerms()
    return deliveryTerms === undefined ? without('duty_unavailable') : treated({ scheme: 'export', deliveryTerms })
  }

  const rate = thresholdRate(facts.thresholdFx, threshold.currency)
  if (rate === null) return without('no_exchange_rate')
  const convertedValue = toMoney(requireDecimal(goodsNet).mul(rate))
  const measured = { thresholdCurrency: threshold.currency, intrinsicValue: goodsNet, convertedValue }
  const over = toDecimal(convertedValue).gt(threshold.limit)
  if (eu) return treated({ scheme: over ? 'eu_ddp' : 'eu_ioss', deliveryTerms: 'DDP', ...measured })
  if (!over) return treated({ scheme: 'voec', deliveryTerms: 'DDP', ...measured })
  const deliveryTerms = exportTerms()
  return deliveryTerms === undefined ? without('duty_unavailable') : treated({ scheme: 'export', deliveryTerms, ...measured })
}
