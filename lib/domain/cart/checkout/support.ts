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

export type CheckoutRefusal = 'cross_border_not_supported' | 'store_credit_not_supported' | 'no_exchange_rate' | 'out_of_stock' | 'contact_missing' | 'kit_not_usable'

export type CheckoutRefusalDetails =
  | { scheme: string | null; deliveryTerms: string | null } // cross_border_not_supported
  | { creditTotal: Money } // store_credit_not_supported
  | { currency: string } // no_exchange_rate
  | { missing: ('contact.name' | 'contact.email')[] } // contact_missing
  | { lineIndexes: number[] } // kit_not_usable: the basket lines whose kit cannot be expanded

export type CheckoutSupport = { ok: true } | { ok: false; code: CheckoutRefusal; message: string; details?: CheckoutRefusalDetails }

const refuse = (code: CheckoutRefusal, message: string, details: CheckoutRefusalDetails): CheckoutSupport => ({ ok: false, code, message, details })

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
  return { ok: true }
}
