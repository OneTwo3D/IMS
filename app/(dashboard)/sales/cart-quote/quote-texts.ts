import type { AddressData } from '@/app/actions/customers'
import type { IncompleteReason, QuoteInput, QuoteTraceEntry } from '@/lib/domain/cart/quote/types'
import type { CartTestOptions } from '@/lib/domain/cart/test-quote'
import { toIsoCountryCode } from '@/lib/countries'
import { formatMoneyCodeExact } from '@/lib/utils'

/** The words and the pure parts of the "Cart test quote" page. Types only from lib/domain/cart: this file is part of the browser bundle. */

const REASONS: Record<IncompleteReason, string> = {
  no_lines: 'There are no products in the basket.',
  no_address: 'There is no delivery address, or its country is not known.',
  product_unavailable: 'A product in the basket cannot be sold or has no usable price.',
  no_exchange_rate: 'There is no exchange rate that can be used for this currency.',
  unsupported_rule: 'A discount rule cannot be applied, or the discount rules could not be read.',
  unsupported_coupon: 'A code cannot be applied, or could not be read.',
  shipping_unavailable: 'No shipping price is available.',
  shipping_not_chosen: 'No shipping option is chosen.',
  tax_rate_missing: 'A VAT rate that is needed is not configured.',
  duty_unavailable: 'The duty or customs fees cannot be worked out.',
  balance_unavailable: 'A store-credit balance could not be read.',
}

const TRACE: Record<string, string> = {
  converted: 'Prices converted from GBP',
  line_refused: 'A line was left out',
  rules_off_by_coupon: 'A coupon switches the discount rules off',
  rule_unsupported: 'A discount rule cannot be applied',
  rules_unusable: 'The discount rules cannot be used',
  rule_applied: 'Discount rule applied',
  coupon_no_rate: 'No exchange rate for a coupon',
  coupon_unsupported: 'A code cannot be applied',
  coupon_applied: 'Coupon applied',
  coupon_spend_not_judged: 'A spend limit could not be judged without a VAT rate',
  credit_email_restricted: 'Store credit is limited to certain e-mail addresses',
  recorded_discounts: 'Discounts taken from a past order',
  recorded_discounts_missing: 'A past order holds no discount for a line',
  shipping_provider_not_gathered: 'No shipping price was asked for',
  shipping_provider_unreadable: 'The shipping answer cannot be read',
  product_terms_unknown: "The shop's categories of a product are not known",
  provider_failed: 'A source did not answer',
  free_shipping_unreadable: 'The free shipping setting cannot be read',
  free_shipping_no_rate: 'No exchange rate for the free shipping minimum',
  free_shipping_minimum_not_judged: 'The free shipping minimum could not be judged',
  business_id_unverified: 'The business identifier is accepted but not verified',
  business_id_not_accepted: 'The business identifier is not accepted',
  duty_not_asked: 'No duty quote was asked for',
  duty_fee_charged: 'Duty fee charged',
  duty_fee_not_charged: 'No duty fee to charge',
  duty_included_in_shipping: 'Duty is included in the shipping price',
  duty_quote_priced_nothing: 'The duty quote priced nothing',
  fee_setting_unusable: 'A fee setting cannot be used',
  flat_fees: 'Flat customs fees charged',
  union_fee_unidentified: 'The Union handling fee could not be identified in the duty quote',
  duty_answer_unreadable: 'The duty answer cannot be read',
  duty_not_gathered: 'No duty quote was asked for',
  duty_regime_unpriced: 'The duty rules of this destination cannot be priced',
  duty_setting_unusable: 'A duty setting cannot be used',
  duty_settings_not_gathered: 'The duty settings are missing',
  fee_settings_not_gathered: 'The fee settings are missing',
  pricing_instant_unreadable: 'The pricing time cannot be read',
  fee_rate_missing: 'An exchange rate for a fee is missing',
  vat_rate_missing: 'A VAT rate is not configured',
  vat_rate_unusable: 'A configured VAT rate cannot be used',
  vat_rate_ambiguous: 'More than one VAT rate could apply',
  special_vat_region: 'This region has its own VAT rates',
  vat_region_not_judged: 'The VAT region cannot be told from the address',
  balance_not_gathered: 'No balance was asked for',
  balance_answer_unreadable: 'The balance answer cannot be read',
  balance_missing: 'A balance is missing',
  balance_rate_missing: 'No exchange rate for a balance',
  credit_empty: 'The store credit is empty',
  credit_not_needed: 'The store credit is not needed',
  credit_applied: 'Store credit applied',
}

export const STEP_NAMES: Record<QuoteTraceEntry['step'], string> = {
  1: 'Prices', 2: 'Discount rules', 3: 'Coupons', 4: 'Shipping', 5: 'Tax treatment', 6: 'Duty and fees', 7: 'VAT', 8: 'Totals', 9: 'Store credit',
}

const textOf = (table: Record<string, string>, code: string) => (Object.hasOwn(table, code) ? table[code]! : code)
export const reasonText = (reason: string) => textOf(REASONS, reason)
export const traceText = (code: string) => textOf(TRACE, code)

/** Which source gave no usable answer, told from the trace, one sentence each. */
export function silentSources(trace: QuoteTraceEntry[]): string[] {
  const sentences = trace.flatMap(({ code, detail }) => {
    if (detail.why === 'rules_unreadable') return ["The shop's discount rules did not answer (is the shop connected?)."]
    if (detail.why === 'maps_unreadable' || detail.why === 'product_terms_unknown' || code === 'product_terms_unknown') {
      return ["The shop's catalogue did not give what is needed: the shop is not connected or did not answer, or a product is not linked to it."]
    }
    if (detail.why === 'customer_roles_unknown') return ["The customer's roles could not be read from the shop."]
    if (code === 'coupon_unsupported' && detail.why === 'other') return ["A code could not be read or judged from the shop's coupons."]
    if (code === 'provider_failed' && detail.provider === 'shipping') return ['No test shipping price was given.']
    if (code === 'provider_failed' && detail.provider === 'duty') return ['No test duty quote was given.']
    if (code === 'provider_failed' && detail.provider === 'balances') return ["The shop's store-credit balances did not answer."]
    return []
  })
  return [...new Set(sentences)]
}

/** An amount with its currency and every decimal it has: nothing is rounded here. */
export function money(amount: string | null | undefined, currency: string): string {
  if (amount === null || amount === undefined) return 'not known'
  return formatMoneyCodeExact(amount, currency, { fractionDigits: Math.max(2, amount.split('.')[1]?.length ?? 0) })
}

/** `start()` marks a request; what it returns says whether no later one has started since. */
export function latestOnly() {
  let latest = 0
  return () => {
    const own = ++latest
    return () => own === latest
  }
}

// --- The form ---

export type BasketFormState = {
  lines: { productId: string; label: string; quantity: string }[]
  customerId: string; customerType: 'private' | 'business'; vatNumber: string; eori: string
  country: string; state: string; postcode: string; city: string; line1: string; line2: string; company: string
  currency: string; codes: string
  /** A row's key stays with it for as long as it exists. `shippingOptionId` is the chosen row's key, a free shipping option's id, or '' for no choice. */
  shipping: { key: string; label: string; net: string }[]; shippingOptionId: string
  duty: { duty: string; salesTax: string; additional: string; excise: string; handling: string }
  businessId: 'valid' | 'invalid' | 'unavailable'
}

export const EMPTY_FORM: BasketFormState = {
  lines: [], customerId: '', customerType: 'private', vatNumber: '', eori: '',
  country: '', state: '', postcode: '', city: '', line1: '', line2: '', company: '',
  currency: 'GBP', codes: '',
  shipping: [{ key: 'row-1', label: 'Test shipping', net: '' }], shippingOptionId: 'row-1',
  duty: { duty: '', salesTax: '', additional: '', excise: '', handling: '' },
  businessId: 'invalid',
}

const given = (value: string) => value.trim() || null

const priced = (row: { net: string }) => row.net.trim() !== ''
/** The typed rows that have a price. The server numbers their options `test-1`, `test-2`, ... in this order. */
export const pricedShippingRows = (rows: BasketFormState['shipping']) =>
  rows.filter(priced).map((row) => ({ key: row.key, label: row.label.trim() || 'Test shipping', net: row.net.trim() }))

/** The id to ask for: found from the chosen row's key when the request is made, so that it follows the row. */
function requestedOption(form: BasketFormState): string | null {
  if (form.shippingOptionId.startsWith('free_shipping:')) return form.shippingOptionId
  const position = pricedShippingRows(form.shipping).findIndex((row) => row.key === form.shippingOptionId)
  return position === -1 ? null : `test-${position + 1}`
}

export const shippingRowNumber = (key: string) => Number(key.slice('row-'.length))

export function addShippingRow(form: BasketFormState): BasketFormState {
  const number = Math.max(0, ...form.shipping.map((row) => shippingRowNumber(row.key))) + 1
  return { ...form, shipping: [...form.shipping, { key: `row-${number}`, label: 'Test shipping', net: '' }] }
}

/** A chosen row that loses its price is chosen no longer. */
export function setShippingRow(form: BasketFormState, key: string, patch: { label?: string; net?: string }): BasketFormState {
  const shipping = form.shipping.map((row) => (row.key === key ? { ...row, ...patch } : row))
  const lost = form.shippingOptionId === key && form.shipping.some((row) => row.key === key && priced(row)) && !shipping.some((row) => row.key === key && priced(row))
  return { ...form, shipping, shippingOptionId: lost ? '' : form.shippingOptionId }
}

export function removeShippingRow(form: BasketFormState, key: string): BasketFormState {
  return { ...form, shipping: form.shipping.filter((row) => row.key !== key), shippingOptionId: form.shippingOptionId === key ? '' : form.shippingOptionId }
}

export type FormCustomer = { id: string; company: string | null; taxNumber: string | null; shippingAddress: AddressData | null; billingAddress: AddressData | null }

/** Every field that describes a customer is set or emptied, for Guest (`null`) too: nothing of the previous choice stays. */
export function applyCustomer(form: BasketFormState, customer: FormCustomer | null): BasketFormState {
  const address = customer?.shippingAddress ?? customer?.billingAddress
  return {
    ...form,
    customerId: customer?.id ?? '',
    company: customer?.company ?? '',
    vatNumber: customer?.taxNumber ?? '',
    eori: '', // none is held for a customer
    country: toIsoCountryCode(address?.country) ?? '',
    state: address?.county ?? '',
    postcode: address?.postcode ?? '',
    city: address?.city ?? '',
    line1: address?.line1 ?? '',
    line2: address?.line2 ?? '',
  }
}

export function buildRequest(form: BasketFormState, pricedAt: string): { input: QuoteInput; options: CartTestOptions } {
  const amounts = Object.entries(form.duty).map(([key, value]) => [key, value.trim() || '0'] as const)
  const dutyGiven = Object.values(form.duty).some((value) => value.trim() !== '')
  const duty = Object.fromEntries(amounts) as BasketFormState['duty']
  return {
    input: {
      lines: form.lines.map((line) => ({ productId: line.productId, quantity: Number(line.quantity) })),
      customer: form.customerId ? { kind: 'customer', customerId: form.customerId } : { kind: 'guest' },
      customerType: form.customerType,
      vatNumber: given(form.vatNumber),
      eori: given(form.eori),
      shipTo: form.country
        ? { country: form.country, state: given(form.state), postcode: given(form.postcode), city: given(form.city), line1: given(form.line1), line2: given(form.line2), company: given(form.company) }
        : null,
      billTo: null,
      currency: form.currency,
      codes: form.codes.split(/[\s,]+/).filter(Boolean),
      shippingOptionId: requestedOption(form),
      pricedAt,
    },
    options: {
      providers: 'test',
      testShipping: pricedShippingRows(form.shipping).map(({ label, net }) => ({ label, net })),
      testDuty: dutyGiven
        ? { state: amounts.some(([, value]) => Number(value) > 0) ? 'usable' : 'none', ...duty, unionHandling: '0', currency: form.currency }
        : null,
      testBusinessId: form.businessId,
    },
  }
}
