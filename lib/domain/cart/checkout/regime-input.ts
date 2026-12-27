import {
  normaliseDestination, type EuVatRegimeDecision, type EuVatRegimeInput, type RateMappingFact, type ThresholdFxFact,
} from '@/lib/domain/accounting/eu-vat-regime'
import { toDecimal } from '@/lib/domain/math/decimal'
import { identifierAsChecked } from '../providers/business-id-format'
import { asksBusinessId } from '../quote/displayed-subtotal'
import { sumMoney, toMoney } from '../quote/money'
import type { CompleteQuote, QuoteInput, TaxTreatment } from '../quote/types'
import { checkoutParties, toPennies } from './parties'
import type { FrozenInput } from './support'

/**
 * THE VAT DECISION OF A CART ORDER (docs/cart-engine.md, "The VAT scheme of an order"): what `resolveEuVatRegime` is asked, built from the frozen
 * quote and input alone, and whether its answer is the scheme the shopper was priced with. Pure.
 */

export type RegimeAccounts = EuVatRegimeInput['accounts']

/** The exchange rate the quote's threshold was judged with, never a later one. */
function thresholdFx(quote: CompleteQuote, treatment: TaxTreatment): { fact: ThresholdFxFact; unreadable: string[] } {
  const { thresholdCurrency, thresholdRate, thresholdRateAsOf, thresholdRateSource } = treatment
  if (thresholdCurrency === null) return { fact: { state: 'unavailable', reason: 'no threshold was judged for this quote' }, unreadable: [] }
  if (!thresholdRate || !thresholdRateAsOf || !thresholdRateSource) {
    const reason = 'the exchange rate the threshold was judged with has no rate, date or source'
    return { fact: { state: 'unavailable', reason }, unreadable: [reason] }
  }
  return {
    fact: { state: 'ok', rate: thresholdRate, sameCurrency: quote.currency === thresholdCurrency, asOf: thresholdRateAsOf, source: thresholdRateSource },
    unreadable: [],
  }
}

/**
 * The goods, after discounts and without VAT, each as the quote compared it: Norway by the unit value of the exact net, the EU by the sum of the
 * goods in whole pennies (which is also what the order's lines hold). Fees and shipping are no goods.
 */
function goodsLines(quote: CompleteQuote, norway: boolean): EuVatRegimeInput['goodsLines'] {
  const goods = quote.lines.filter((line) => !line.voucher)
  const pennies = toPennies(goods.map((line) => line.net), sumMoney(goods.map((line) => line.net)))
  return quote.lines.map((line) => {
    const voucher = line.voucher ? ('yes' as const) : ('no' as const)
    const total = norway ? line.net : line.voucher ? toMoney(line.net) : pennies[goods.indexOf(line)]!
    return { total, quantity: String(line.quantity), voucher, voucherStrict: voucher }
  })
}

export function regimeInputFromQuote({ quote, input, rates, accounts }: {
  quote: CompleteQuote
  input: FrozenInput
  rates: ReadonlyMap<string, RateMappingFact> // by IMS tax rate id
  accounts: RegimeAccounts
}): EuVatRegimeInput {
  const treatment = quote.treatment!
  const parties = checkoutParties(input)
  const shippingCountry = parties.shipping.country || null
  const billingCountry = parties.billing.country || null
  const fx = thresholdFx(quote, treatment)
  // In whole pennies that add up to the order's tax, so that the stamp's VAT total is the order's.
  const taxes = toPennies(quote.totals.taxByRate.map((entry) => entry.tax), quote.totals.taxTotal)
  return {
    unreadable: fx.unreadable,
    mode: 'decide',
    pluginFx: { state: 'absent' },
    pluginThresholdBasis: 'absent',
    shippingCountry,
    billingCountry,
    currency: quote.currency,
    goodsLines: goodsLines(quote, (normaliseDestination(shippingCountry) || normaliseDestination(billingCountry)) === 'NO'),
    rates: quote.totals.taxByRate.map((entry, position) => ({
      wooRateId: position, // there is no shop rate: the place in the quote's list
      tax: taxes[position]!,
      mapping: (entry.taxRateId !== null && rates.get(entry.taxRateId)) || { state: 'unmapped' as const },
    })),
    orderTax: quote.totals.taxTotal,
    vatExempt: treatment.vatRemoved ? 'yes' : 'no',
    pluginFxConflict: false,
    vatRecord: { state: 'absent' },
    eas: { state: 'absent' },
    thresholdFx: fx.fact,
    accounts,
    pluginVatAccount: null,
    giftCardFlag: 'off',
    overThresholdDutyFee: quote.fees.some((fee) => fee.kind === 'duty_fee' && toDecimal(fee.net).gt(0)),
  }
}

/** The rate of the first goods or shipping line that has an amount and carries 0%; gift cards are no goods. */
function zeroRatedSale(quote: CompleteQuote): { taxRateId: string | null } | null {
  const sold = [...quote.lines.filter((line) => !line.voucher), ...(quote.shipping ? [quote.shipping] : [])]
  return sold.find((part) => !toDecimal(part.net).isZero() && part.taxRate !== null && toDecimal(part.taxRate).isZero()) ?? null
}

export type RegimeAgreement = { ok: true } | { ok: false; code: string; reason: string }

/**
 * Whether the resolver's answer is the quote's scheme. A basket of gift cards only is named after its destination (`eu_ioss`, `voec`) without a
 * judged threshold: no VAT is charged on it, so it is outside the scheme. The same for a scheme quote whose tax is exactly nothing (free goods and
 * shipping, or an amount too small to tax): the VAT rules skip an order without tax, and the order is stamped as they say, with no scheme, as an
 * imported one is. In no scheme quote may goods or shipping with an amount carry a 0% rate, whatever else is taxed: a rate set to nothing by
 * mistake would sell without VAT.
 */
export function regimeAgreesWithQuote(decision: EuVatRegimeDecision, quote: CompleteQuote, rates: ReadonlyMap<string, RateMappingFact>): RegimeAgreement {
  const treatment = quote.treatment! // a complete quote has one
  if (decision.kind === 'REFUSE') {
    return { ok: false, code: decision.code, reason: `the quote says ${treatment.scheme} and the VAT rules refuse (${decision.code}): ${decision.reason}` }
  }
  const answered = decision.kind === 'SCHEME' ? decision.regime : decision.vatExemptB2b ? 'SKIP vat_exempt_b2b' : 'SKIP'
  const vouchersOnly = treatment.thresholdCurrency === null && treatment.deliveryTerms === null
  const untaxed = vouchersOnly || quote.totals.taxTotal === '0.00'
  const scheme = treatment.scheme === 'eu_ioss' || treatment.scheme === 'voec' || treatment.scheme === 'eu_ddp'
  const zero = scheme ? zeroRatedSale(quote) : null
  if (zero) {
    const mapped = zero.taxRateId === null ? undefined : rates.get(zero.taxRateId)
    const name = mapped?.state === 'mapped' ? mapped.name : zero.taxRateId
    return { ok: false, code: 'scheme_sale_at_zero_rate', reason: `the quote says ${treatment.scheme} and goods or shipping with an amount carry the 0% tax rate "${name}"` }
  }
  const expected = {
    domestic: 'SKIP', export: 'SKIP', eu_business: 'SKIP vat_exempt_b2b', eu_ddp: untaxed ? 'SKIP' : 'DDP',
    eu_ioss: untaxed ? 'SKIP' : 'IOSS', voec: untaxed ? 'SKIP' : 'VOEC',
  }[treatment.scheme]
  return answered === expected ? { ok: true } : { ok: false, code: 'other_scheme', reason: `the quote says ${treatment.scheme} and the VAT rules answer ${answered}` }
}

export type AcceptedId = NonNullable<FrozenInput['businessId']>

/**
 * The identifier that was accepted: as the frozen input holds it. An input rebuilt from the basket for a late payment has none, and there it is
 * what the checker would have made of the typed one.
 */
export function acceptedIdOf(input: FrozenInput, treatment: TaxTreatment): AcceptedId | null {
  if (input.businessId) return input.businessId
  const kind = treatment.acceptedIdKind
  if (!kind) return null
  const value = identifierAsChecked(kind, kind === 'eori' ? input.eori : input.vatNumber)
  return value === null ? null : { kind, value }
}

/**
 * The VAT number and EORI an order holds. An accepted identifier is stored as the checker accepted it. A typed VAT number is stored where nobody was
 * asked about it: no check is made, or the EORI counted first. A refused one is not stored.
 */
export function orderIdentifiers(
  input: Pick<QuoteInput, 'customerType' | 'vatNumber' | 'eori' | 'shipTo'>, accepted: AcceptedId | null, unverified = false,
): { customerVatNumber: string | null; customerEori: string | null } {
  if (!asksBusinessId(input)) return { customerVatNumber: input.vatNumber, customerEori: null }
  if (accepted?.kind === 'vat_number') return { customerVatNumber: accepted.value, customerEori: null }
  if (accepted?.kind === 'eori') return { customerVatNumber: unverified ? null : input.vatNumber, customerEori: accepted.value }
  return { customerVatNumber: null, customerEori: null }
}
