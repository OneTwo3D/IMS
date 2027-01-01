import type { Prisma } from '@/app/generated/prisma/client'
import { toDecimal } from '@/lib/domain/math/decimal'
import { storedAddress } from '../basket/input'
import { cartToQuoteInput, type CartView } from '../basket/service'
import type { BalanceLedger } from '../providers/balance-ledger'
import type { CompleteQuote, Money, QuoteAddress, QuoteInput } from '../quote/types'
import { CROSS_BORDER_INVOICING_READY } from './cross-border'

/** What can be checked out, and what a checkout keeps of what was priced (docs/cart-engine.md, "Checkout start and stock holds"). */

/** The minutes until a checkout that could not be completed is tried again, one for each failure; the last one holds from then on. */
export const RECOVERY_BACKOFF_MINUTES = [5, 10, 20, 40, 80] as const

/** A checkout younger than this in its state is left to the call that is at work on it. */
export const RECOVERY_MIN_AGE_MINUTES = 2

export type FrozenInput = QuoteInput & {
  contact: { name: string | null; email: string | null; phone: string | null }
  businessId?: { kind: 'eori' | 'vat_number'; value: string } // the identifier the check accepted, as it accepted it: personal data
}

export const frozenInputOf = (cart: CartView, pricedAt: Date, businessId: FrozenInput['businessId'] | null = null): FrozenInput => ({
  ...cartToQuoteInput(cart, pricedAt), contact: { ...cart.contact }, ...(businessId && { businessId }),
})

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const isText = (value: unknown) => typeof value === 'string'
const isOptionalText = (value: unknown) => value === null || isText(value)
const isAddress = (value: unknown) => value === null || storedAddress(value as Prisma.JsonValue) !== null

/** THE ONE READER of `cart_checkouts.frozen_input`: null where the column is empty or holds something else. */
export function readFrozenInput(value: Prisma.JsonValue): FrozenInput | null {
  if (!isRecord(value)) return null
  const { lines, customer, customerType, vatNumber, eori, shipTo, billTo, currency, codes, shippingOptionId, pricedAt, locale, contact, businessId } = value as Record<string, unknown>
  const ok =
    Array.isArray(lines) && lines.every((line) => isRecord(line) && isText(line.productId) && Number.isInteger(line.quantity)) &&
    isRecord(customer) && (customer.kind === 'guest' || (customer.kind === 'customer' && isText(customer.customerId))) &&
    (customerType === 'private' || customerType === 'business') &&
    isOptionalText(vatNumber) && isOptionalText(eori) && isAddress(shipTo) && isAddress(billTo) && isText(currency) &&
    Array.isArray(codes) && codes.every(isText) && isOptionalText(shippingOptionId) &&
    typeof pricedAt === 'string' && !Number.isNaN(Date.parse(pricedAt)) &&
    (locale === undefined || (['en', 'de', 'fr', 'es'] as unknown[]).includes(locale)) &&
    (businessId === undefined || (isRecord(businessId) && (businessId.kind === 'eori' || businessId.kind === 'vat_number') && isText(businessId.value))) &&
    isRecord(contact) && isOptionalText(contact.name) && isOptionalText(contact.email) && isOptionalText(contact.phone)
  return ok ? (value as unknown as Omit<FrozenInput, 'shipTo' | 'billTo'> & { shipTo: QuoteAddress | null; billTo: QuoteAddress | null }) : null
}

export type CheckoutRefusal = 'cross_border_not_supported' | 'gift_card_unavailable' | 'store_credit_not_supported' | 'no_exchange_rate' | 'out_of_stock' | 'contact_missing' | 'address_incomplete' | 'kit_not_usable'

export type CheckoutRefusalDetails =
  | { scheme: string | null; deliveryTerms: string | null } // cross_border_not_supported, gift_card_unavailable
  | { creditTotal: Money } // store_credit_not_supported
  | { currency: string } // no_exchange_rate
  | { missing: ('contact.name' | 'contact.email')[] } // contact_missing
  | { missing: AddressPart[] } // address_incomplete
  | { lineIndexes: number[] } // kit_not_usable: the basket lines whose kit cannot be expanded

export type CheckoutSupport = { ok: true } | { ok: false; code: CheckoutRefusal; message: string; details?: CheckoutRefusalDetails }

const refuse = (code: CheckoutRefusal, message: string, details: CheckoutRefusalDetails): CheckoutSupport => ({ ok: false, code, message, details })

type AddressPart = `${'shipTo' | 'billTo'}.${'line1' | 'city' | 'postcode'}`

/** Countries that have no postcode, and those whose address has no city. */
const NO_POSTCODE: ReadonlySet<string> = new Set(['AE', 'AO', 'BD', 'BH', 'BO', 'BS', 'BW', 'BZ', 'CL', 'CO', 'CW', 'GH', 'GT', 'HK', 'JM', 'KN', 'MZ', 'NG', 'NP', 'QA', 'SR', 'UG', 'ST', 'VN', 'WS', 'ZW'])
const NO_CITY: ReadonlySet<string> = new Set(['SG'])

/**
 * The parts a carrier needs and an address does not give: of each address the basket has, as both are written on the order (`checkoutParties`
 * takes one for the other where only one is given). With none, it is the delivery address that is missing.
 */
function missingAddressParts({ shipTo, billTo }: CartView): AddressPart[] {
  const given: Array<['shipTo' | 'billTo', QuoteAddress | null]> = shipTo === null && billTo === null
    ? [['shipTo', null]]
    : ([['shipTo', shipTo], ['billTo', billTo]] as const).filter(([, address]) => address !== null).map(([name, address]) => [name, address])
  return given.flatMap(([name, address]) => {
    const country = address?.country.toUpperCase() ?? ''
    const asked = ['line1', ...(NO_CITY.has(country) ? [] : ['city']), ...(NO_POSTCODE.has(country) ? [] : ['postcode'])] as Array<'line1' | 'city' | 'postcode'>
    return asked.filter((part) => !address?.[part]?.trim()).map((part) => `${name}.${part}` as const)
  })
}

/** Whether a complete quote of the basket can be checked out. Stock is judged apart, under its locks. */
export function checkoutSupport(quote: CompleteQuote, cart: CartView, ledger?: BalanceLedger): CheckoutSupport {
  const scheme = quote.treatment?.scheme ?? null
  const deliveryTerms = quote.treatment?.deliveryTerms ?? null
  if (!CROSS_BORDER_INVOICING_READY && !(scheme === 'domestic' || (scheme === 'export' && deliveryTerms === 'DDU'))) {
    return refuse('cross_border_not_supported', 'Baskets for this destination and delivery terms cannot be checked out yet.', { scheme, deliveryTerms })
  }
  if (!ledger && toDecimal(quote.credit.total).gt(0)) {
    return refuse('store_credit_not_supported', 'Store credit and gift cards cannot be used at checkout yet.', { creditTotal: quote.credit.total })
  }
  if (quote.fxRateToBase === null) return refuse('no_exchange_rate', 'There is no exchange rate for the currency of this basket.', { currency: quote.currency })
  const missing = (['name', 'email'] as const).filter((part) => !cart.contact[part]?.trim()).map((part) => `contact.${part}` as const)
  if (missing.length > 0) return refuse('contact_missing', 'The basket has no contact name or no contact e-mail address.', { missing })
  // Nothing is shipped where every line is virtual (the quote's shipping step).
  const parts = quote.lines.every((line) => line.virtual === true) ? [] : missingAddressParts(cart)
  if (parts.length > 0) return refuse('address_incomplete', 'An address of the basket is incomplete.', { missing: parts })
  return { ok: true }
}
