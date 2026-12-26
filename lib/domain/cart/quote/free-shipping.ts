import { normaliseDestination } from '@/lib/domain/accounting/eu-vat-regime'
import { isAssignedIsoAlpha2 } from '@/lib/iso-3166-1-alpha2'
import type { ShippingOption } from '../providers/types'
import { destinationCountry } from './destination'
import { requireDecimal } from './money'
import type { Money } from './types'

/**
 * The shop's free shipping methods: the setting and the option they give. Pure: the stored text is passed in.
 *
 * As WooCommerce does it (read on 2026-12-24 in includes/shipping/free-shipping/class-wc-shipping-free-shipping.php, is_available):
 * - 'coupon', 'either', 'both' look for a valid coupon that grants free shipping.
 * - 'min_amount', 'either', 'both' take the displayed subtotal (including VAT); unless the method ignores discounts, less the discounts and their
 *   VAT; rounded to 2 decimals, at least the minimum.
 * - no requirement: always offered.
 * A zone of the shop is a list of countries here; its postcode and state restrictions are not modelled.
 */

export const CART_FREE_SHIPPING_METHODS_KEY = 'cart_free_shipping_methods'

export type FreeShippingMethod = {
  id: string; labels: { en: string; de: string; fr: string; es: string }; courierKey: string | null // id as the shop writes it on the order: 'free_shipping:127'
  countries: string[] // ISO codes; ['*'] is every country no other method names
  requires: 'none' | 'coupon' | 'min_amount' | 'either' | 'both'
  minAmount: string | null // GBP, compared including VAT; required for min_amount, either and both
  ignoreDiscounts: boolean // true: compared before discounts
}

export type FreeShippingFact = { ok: true; methods: FreeShippingMethod[] } | { ok: false }

const FIELDS = ['id', 'labels', 'courierKey', 'countries', 'requires', 'minAmount', 'ignoreDiscounts']
const LANGUAGES = ['en', 'de', 'fr', 'es']
const REQUIRES: Record<FreeShippingMethod['requires'], { minimum: boolean }> = {
  none: { minimum: false }, coupon: { minimum: false }, min_amount: { minimum: true }, either: { minimum: true }, both: { minimum: true },
}

/** Exactly these keys, so that a misspelt one is not silently dropped. */
function hasKeys(value: unknown, keys: string[]): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const own = Object.keys(value)
  return own.length === keys.length && keys.every((key) => Object.hasOwn(value, key))
}

const isText = (value: unknown): value is string => typeof value === 'string' && value.trim() !== ''

const isCountry = (value: unknown) => typeof value === 'string' && isAssignedIsoAlpha2(value) && normaliseDestination(value) === value // not 'UK' or 'EL', which would match nothing

function isMethod(value: unknown): value is FreeShippingMethod {
  if (!hasKeys(value, FIELDS)) return false
  const { id, labels, courierKey, countries, requires, minAmount, ignoreDiscounts } = value
  if (typeof id !== 'string' || !/^free_shipping:[1-9]\d*$/.test(id)) return false
  if (!hasKeys(labels, LANGUAGES) || !LANGUAGES.every((language) => isText(labels[language]))) return false
  if (courierKey !== null && !isText(courierKey)) return false
  if (!Array.isArray(countries) || countries.length === 0 || new Set(countries).size !== countries.length) return false
  if (!(countries.length === 1 && countries[0] === '*') && !countries.every(isCountry)) return false
  if (typeof requires !== 'string' || !Object.hasOwn(REQUIRES, requires)) return false
  if (minAmount === null ? REQUIRES[requires as FreeShippingMethod['requires']].minimum : typeof minAmount !== 'string' || !/^\d+(\.\d{1,2})?$/.test(minAmount)) return false
  return typeof ignoreDiscounts === 'boolean'
}

const unique = (values: string[]) => new Set(values).size === values.length

/**
 * The stored setting: a JSON array of methods. No row is no methods. Anything that does not parse, two methods with one id and two that name one
 * country (or both '*') are `ok: false` as a whole, which a caller must treat as "not known", never as "no free shipping".
 */
export function parseFreeShippingMethods(raw: string | null): FreeShippingFact {
  if (raw === null) return { ok: true, methods: [] }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { ok: false }
  }
  if (!Array.isArray(parsed) || !parsed.every(isMethod)) return { ok: false }
  if (!unique(parsed.map((method) => method.id)) || !unique(parsed.flatMap((method) => method.countries))) return { ok: false }
  return { ok: true, methods: parsed }
}

/**
 * The free option of the destination, or null. An unreadable setting also gives null here: the caller looks at `fact.ok` and reports it.
 * `minAmountInQuoteCurrency` is called only where the minimum decides.
 */
export function freeShippingOption(
  fact: FreeShippingFact,
  input: { country: string; locale: 'en' | 'de' | 'fr' | 'es'; subtotalBeforeDiscounts: Money; subtotalAfterDiscounts: Money; couponGrants: boolean; minAmountInQuoteCurrency: (gbp: string) => Money },
): ShippingOption | null {
  if (!fact.ok) return null
  const country = destinationCountry(input.country)
  if (country === null) return null
  const method = fact.methods.find((m) => m.countries.includes(country)) ?? fact.methods.find((m) => m.countries.includes('*'))
  if (!method) return null

  const met = () => {
    if (method.minAmount === null) return false
    const subtotal = method.ignoreDiscounts ? input.subtotalBeforeDiscounts : input.subtotalAfterDiscounts
    return requireDecimal(subtotal).gte(requireDecimal(input.minAmountInQuoteCurrency(method.minAmount)))
  }
  const available = {
    none: () => true,
    coupon: () => input.couponGrants,
    min_amount: met,
    either: () => input.couponGrants || met(),
    both: () => input.couponGrants && met(),
  }[method.requires]()
  if (!available) return null
  return { id: method.id, label: method.labels[input.locale], courierKey: method.courierKey, net: '0.00', dutiesIncluded: false, source: 'free_shipping' }
}
