import type { ShippingOption } from '../providers/types'
import type { CompleteQuote, IncompleteQuote, Quote, QuoteFee, QuoteLine, QuoteTotals, TaxTreatment } from '../quote/types'

/**
 * A quote as a comparison result may keep it: an ALLOWLIST that builds a new object. Nothing is copied by spreading, so a field that is not listed
 * here is dropped: descriptions, labels, delivery texts and whatever a later change adds. A listed value is kept only in the shape expected of it
 * (an id, a code word, an amount, an ISO code; at most 80 characters), else it reads `redacted`. Pure.
 */

const REDACTED = 'redacted'
const MAX_LENGTH = 80

type Keep = (value: unknown) => unknown

const shaped = (shape: RegExp): Keep => (value) =>
  value === null ? null : typeof value === 'string' && value.length <= MAX_LENGTH && shape.test(value) ? value : REDACTED

// No shape holds '@' or a line break.
const id = shaped(/^[A-Za-z0-9_.:()&+/#*-]+$/)
const word = shaped(/^[a-z0-9_]+$/)
const phrase = shaped(/^[a-z0-9_ ]+$/) // the engine's `why` words, some with spaces
const amount = shaped(/^-?\d+(\.\d+)?$/)
const country = shaped(/^[A-Z]{2}$/)
const currency = shaped(/^[A-Z]{3}$/)
const instant = shaped(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/)
const setting = shaped(/^[A-Za-z_]+$/) // the name of a fee or duty setting
const flag: Keep = (value) => (value === null || typeof value === 'boolean' ? value : REDACTED)
const count: Keep = (value) => (value === null || (typeof value === 'number' && Number.isInteger(value)) ? value : REDACTED)

const list = (keep: Keep): Keep => (value) => (Array.isArray(value) ? value.map(keep) : value === null ? null : REDACTED)

const object = (fields: Record<string, Keep>): Keep => (value) => {
  if (value === null || value === undefined) return value
  if (typeof value !== 'object' || Array.isArray(value)) return REDACTED
  const source = value as Record<string, unknown>
  return Object.fromEntries(Object.entries(fields).filter(([key]) => source[key] !== undefined).map(([key, keep]) => [key, keep(source[key])]))
}

/** Every key the engine writes into a trace `detail`, with the shape of its value. A test reads the sources to hold that none is missing. */
const DETAIL: Record<string, Keep> = {
  index: count, count, units: count,
  amount, vatCredit: amount, rate: amount, surchargePercent: amount,
  provider: word, reason: word, code: word, state: word, for: word, kind: word, handling: word, region: word, regime: word,
  why: phrase,
  ruleId: id, productId: id, sku: id,
  currency, country, key: setting,
}
export const DETAIL_KEYS: readonly string[] = Object.keys(DETAIL)

/** A key that is not listed is kept without its value, so that a missing entry shows; one that is not even a word is dropped. */
const detail: Keep = (value) => {
  if (value === null || typeof value !== 'object') return {}
  return Object.fromEntries(Object.entries(value as Record<string, unknown>)
    .filter(([key]) => /^[A-Za-z_]{1,40}$/.test(key))
    .map(([key, entry]) => [key, Object.hasOwn(DETAIL, key) ? DETAIL[key]!(entry) : REDACTED]))
}

// Typed by the fields of each type, so that a new field does not compile until it is kept or left out here.
const LINE: Record<Exclude<keyof QuoteLine, 'description'>, Keep> = {
  productId: id, sku: id, quantity: count, unitPrice: amount, priceSource: word, onSale: flag, regularUnitPrice: amount,
  ruleDiscount: amount, couponDiscount: amount, net: amount, rulePriceChange: amount, taxRateId: id, taxRate: amount, tax: amount,
  hsCodes: list(id), countryOfOrigin: country, weightKg: amount, categoryIds: list(id), categoryIdsWithAncestors: list(id),
}
const FEE: Record<Exclude<keyof QuoteFee, 'label'>, Keep> = {
  kind: word, net: amount, taxable: flag, taxRateId: id, taxRate: amount, tax: amount,
  components: object({ duty: amount, tax: amount, handling: amount }),
}
const SHIPPING: Record<Exclude<keyof NonNullable<Quote['shipping']>, 'label'>, Keep> = {
  optionId: id, courierKey: id, net: amount, taxRateId: id, taxRate: amount, tax: amount,
}
const OPTION: Record<Exclude<keyof ShippingOption, 'label' | 'currency'>, Keep> = {
  id, courierKey: id, net: amount, dutiesIncluded: flag, source: word,
}
const TREATMENT: Record<keyof TaxTreatment, Keep> = {
  scheme: word, deliveryTerms: shaped(/^(DDP|DDU)$/), destination: country, vatRemoved: flag, thresholdCurrency: currency, intrinsicValue: amount, convertedValue: amount,
}
const TOTALS: Record<keyof QuoteTotals | 'grandTotal', Keep> = {
  goodsSubtotal: amount, ruleDiscountTotal: amount, couponDiscountTotal: amount, goodsNet: amount, shippingNet: amount, feesNet: amount,
  taxByRate: list(object({ taxRateId: id, rate: amount, tax: amount })), taxTotal: amount, grandTotal: amount,
}
const BODY: Record<keyof CompleteQuote | keyof IncompleteQuote, Keep> = {
  status: word, reasons: list(word), engineVersion: count, currency, pricedAt: instant, fxRateToBase: amount,
  lines: list(object(LINE)), fees: list(object(FEE)), shipping: object(SHIPPING), shippingOptions: list(object(OPTION)), treatment: object(TREATMENT),
  rejectedCodes: list(object({ index: count, reason: word })),
  trace: list(object({ step: count, code: word, detail })),
  totals: object(TOTALS), credit: object({ applied: list(object({ index: count, amount })), total: amount }), amountDue: amount,
}

export function redactTrace(quote: Quote): unknown {
  return object(BODY)(quote)
}
