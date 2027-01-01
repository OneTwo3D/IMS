import type { AddressData } from '@/app/actions/customers'
import type { IncompleteReason, Quote, QuoteInput, QuoteTraceEntry, ReasonDetail } from '@/lib/domain/cart/quote/types'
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
  shipping_option_unknown: 'The chosen shipping option is not offered for this basket.',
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
  sale_price_kept: 'The sale price is kept: it is as low as or lower than the discount rule gives',
  exclusive_rule_passed_over: 'An exclusive discount rule is passed over: sale prices are as low as or lower than it gives',
  coupon_no_rate: 'No exchange rate for a coupon',
  coupon_unsupported: 'A code cannot be applied',
  coupon_applied: 'Coupon applied',
  coupon_spend_not_judged: 'A spend limit could not be judged without a VAT rate',
  credit_email_restricted: 'Store credit is limited to certain e-mail addresses',
  recorded_discounts: 'Discounts taken from a past order',
  recorded_discounts_missing: 'A past order holds no discount for a line',
  threshold_rate_missing: 'No exchange rate for the currency of the EU or Norway threshold',
  unit_value_compared: 'Norway is judged by the value of the dearest single item',
  export_duty_settings_missing: 'The duty settings for this destination are missing or cannot be read',
  shipping_not_needed: 'Nothing has to be shipped',
  shipping_provider_not_gathered: 'No shipping price was asked for',
  shipping_not_asked: 'No shipping price was asked for',
  shipping_provider_unreadable: 'The shipping answer cannot be read',
  product_terms_unknown: "The shop's categories or origins of a product, or whether it is virtual, are not known",
  shipping_price_no_rate: 'No exchange rate for the shipping prices',
  shipping_weight_missing: 'A product has no weight',
  provider_failed: 'A source did not answer',
  free_shipping_unreadable: 'The free shipping setting cannot be read',
  free_shipping_no_rate: 'No exchange rate for the free shipping minimum',
  free_shipping_minimum_not_judged: 'The free shipping minimum could not be judged',
  business_id_unverified: 'The business identifier is accepted but not verified',
  business_id_not_accepted: 'The business identifier is not accepted',
  duty_not_asked: 'No duty quote was asked for',
  virtual_lines_not_in_customs_value: 'Virtual products are left out of the value for customs and of duty',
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
  duty_settings_not_gathered: 'The duty settings are missing or cannot be read',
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

const SHIPPING_FAILURES: Record<string, string> = {
  test_unconfigured: 'No test shipping price was given.',
  unconfigured: 'Calcurates is not set up: no website key is stored, so no shipping price could be asked for.',
  timeout: 'Calcurates did not answer in time.',
  calcurates_no_address: 'Calcurates needs a country and a postcode to price shipping.',
  calcurates_weight_missing: 'A product in the basket has no weight, so shipping cannot be priced.',
  calcurates_bad_line: 'A line of the basket has no whole quantity, so shipping cannot be priced.',
  http_401: 'Calcurates refused the key.',
  http_403: 'Calcurates refused the key.',
  http_429: 'Calcurates refused the request: too many requests.',
  calcurates_unreadable: "Calcurates' answer could not be read.",
  budget_spent: "Today's allowance of Calcurates requests for test quotes is used up, or could not be counted.",
}
const shippingFailure = (code: string) => (Object.hasOwn(SHIPPING_FAILURES, code) ? SHIPPING_FAILURES[code]! : `Calcurates did not answer (${code}).`)

const DUTY_FAILURES: Record<string, string> = {
  test_unconfigured: 'No test duty quote was given.',
  unconfigured: 'Dutify is not set up: no API key is stored, so no duty could be asked for.',
  timeout: 'Dutify did not answer in time.',
  budget_spent: "Today's allowance of Dutify requests for test quotes is used up, or could not be counted.",
  dutify_auth: 'Dutify refused the key.',
  dutify_quota: "Dutify refused the request: the account's allowance of requests is used up.",
  dutify_rate_limited: 'Dutify refused the request: too many requests.',
  dutify_unreadable: "Dutify's answer could not be read.",
}
const dutyFailure = (code: string) => (Object.hasOwn(DUTY_FAILURES, code) ? DUTY_FAILURES[code]! : `Dutify did not answer (${code}).`)

/** Why something could not be worked out, told from the trace, one sentence each. */
export function silentSources(trace: QuoteTraceEntry[]): string[] {
  const unweighed = [...new Set(trace.filter((entry) => entry.code === 'shipping_weight_missing').map((entry) => String(entry.detail.sku)))]
  const sentences = trace.flatMap(({ code, detail }) => {
    if (detail.why === 'rules_unreadable') return ["The shop's discount rules did not answer (is the shop connected?)."]
    if (detail.why === 'maps_unreadable' || detail.why === 'product_terms_unknown' || code === 'product_terms_unknown') {
      return ["The shop's catalogue did not give what is needed: the shop is not connected or did not answer, a product is not linked to it, or the shop's helper plugin is older than 1.7.0 and does not tell whether a product is virtual or where it ships from."]
    }
    if (detail.why === 'customer_roles_unknown') return ["The customer's roles could not be read from the shop."]
    if (code === 'coupon_unsupported' && (detail.why === 'other' || detail.why === 'not_readable')) return ["A code could not be read or judged from the shop's coupons."]
    if (code === 'provider_failed' && detail.provider === 'shipping') {
      const named = detail.code === 'calcurates_weight_missing' && unweighed.length > 0 ? ` Without one: ${unweighed.join(', ')}.` : ''
      return [shippingFailure(String(detail.code)) + named]
    }
    if (code === 'shipping_provider_unreadable') return [detail.why === 'empty' ? 'Calcurates offered no shipping option for this basket and address.' : 'The shipping answer could not be read.']
    if (code === 'shipping_price_no_rate') return ["There is no exchange rate to turn the shipping prices into the quote's currency."]
    if (code === 'provider_failed' && detail.provider === 'duty') return [dutyFailure(String(detail.code))]
    if (code === 'provider_failed' && detail.provider === 'balances') return ["The shop's store-credit balances did not answer."]
    if (code === 'free_shipping_unreadable') return ['The free shipping setting of this system was not read, so it is not known whether free shipping is offered.']
    if (code === 'threshold_rate_missing') return [`There is no exchange rate for ${detail.currency ?? 'the currency'}, which the import threshold of this destination is judged in.`]
    if (code === 'export_duty_settings_missing') return ['The duty settings for exports are missing or cannot be read, so the delivery terms of this destination are not known.']
    return []
  })
  return [...new Set(sentences)]
}

const REJECTIONS: Record<string, string> = {
  not_found: 'the shop has no coupon or store credit of that code',
  expired: 'it has expired',
  minimum_spend: 'the basket is below its minimum spend',
  maximum_spend: 'the basket is above its maximum spend',
  not_applicable: 'it does not apply to the products in the basket',
  already_applied: 'the same code is already applied',
  individual_use: 'it cannot be combined with another coupon in the basket',
}
export const rejectionText = (reason: string) => textOf(REJECTIONS, reason)

/** What a reason's details point at: the codes, as their place in the list, and the parts of the address. */
function pointedAt(reason: string, details: ReasonDetail[]): string {
  const own = details.filter((detail) => detail.reason === reason)
  const codes = own.flatMap((detail) => ('code' in detail ? [`code ${detail.code + 1}`] : []))
  const parts = [...new Set(own.flatMap((detail) => ('missing' in detail ? detail.missing : [])))]
  return `${codes.length > 0 ? ` Affected: ${codes.join(', ')}.` : ''}${parts.length > 0 ? ` Missing in the address: ${parts.join(' or ')}.` : ''}`
}

/** A reason as a sentence; an unavailable product is named from the lines the trace says were left out. */
export function reasonSentence(reason: string, trace: QuoteTraceEntry[], labels: Record<string, string>, details: ReasonDetail[] = []): string {
  if (reason !== 'product_unavailable') return `${reasonText(reason)}${pointedAt(reason, details)}`
  const refused = trace.filter((entry) => entry.code === 'line_refused')
  const namesOf = (entries: QuoteTraceEntry[]) => [...new Set(entries.map((entry) => String(entry.detail.productId)))].map((id) => labels[id] ?? id).join(', ')
  const zero = namesOf(refused.filter((entry) => entry.detail.why === 'zero_price'))
  const free = zero ? ` A product with a price of 0 is refused unless it is marked as sold free of charge: ${zero}.` : ''
  const parts = namesOf(refused.filter((entry) => entry.detail.why === 'component'))
  const component = parts ? ` A Component is a part that is not sold on its own: ${parts}.` : ''
  return `${reasonText(reason)}${refused.length === 0 ? '' : ` Affected: ${namesOf(refused)}.`}${component}${free}`
}

/** Which discounts of the lines are unknown, because what gives them was not read or could not be used: 0.00 would be a guess. */
export const discountUnknown = (quote: Quote) => ({
  rule: quote.status === 'incomplete' && quote.reasons.includes('unsupported_rule'),
  coupon: quote.status === 'incomplete' && (quote.reasons.includes('unsupported_coupon') || quote.trace.some((entry) => entry.code === 'coupon_no_rate')),
})

/** Trace codes after which a duty or customs fee can be owed although none is listed. */
const FEE_UNKNOWN: Record<number, string[]> = {
  5: ['threshold_rate_missing', 'export_duty_settings_missing'],
  6: [
    'duty_not_asked', 'provider_failed', 'fee_settings_not_gathered', 'fee_setting_unusable', 'fee_rate_missing', 'pricing_instant_unreadable',
    'duty_settings_not_gathered', 'duty_setting_unusable', 'duty_not_gathered', 'duty_answer_unreadable', 'duty_regime_unpriced', 'vat_rate_missing',
  ],
}
export const feeUnknown = (quote: Quote) =>
  quote.status === 'incomplete' && quote.fees.length === 0 && quote.trace.some((entry) => FEE_UNKNOWN[entry.step]?.includes(entry.code) ?? false)

/** Detail keys of a trace entry that hold money in the quote's currency. */
const MONEY_DETAILS = ['amount', 'vatCredit']

export function detailText(key: string, value: string | number | boolean | null, currency: string, labels: Record<string, string>): string {
  if (value === null) return `${key}: not known`
  if (key === 'productId') return `product: ${labels[String(value)] ?? value}`
  if (MONEY_DETAILS.includes(key) && typeof value === 'string') return `${key}: ${money(value, currency)}`
  return `${key}: ${value}`
}

export const percent = (taxRate: string | null) => (taxRate === null ? 'not known' : `${Number((Number(taxRate) * 100).toFixed(4))}%`)

/** The VAT rows of the totals. Rows of one percentage are told apart by the name of their tax rate. */
export function taxRows(taxes: { taxRateId: string | null; rate: string; tax: string }[], names: Record<string, string>) {
  return taxes.map((tax, index) => {
    const same = taxes.filter((other) => percent(other.rate) === percent(tax.rate)).length > 1
    const name = (tax.taxRateId !== null && names[tax.taxRateId]) || `rate ${index + 1}`
    return { key: `tax-${index}-${tax.taxRateId}`, label: `VAT at ${percent(tax.rate)}${same ? ` (${name})` : ''}`, tax: tax.tax }
  })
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
  lines: { productId: string; label: string; name?: string; sku?: string; quantity: string }[]
  customerId: string; customerType: 'private' | 'business'; vatNumber: string; eori: string
  country: string; state: string; postcode: string; city: string; line1: string; line2: string; company: string
  currency: string; codes: string
  providers: CartTestOptions['providers'] // where shipping prices and duty come from: typed here, or asked from Calcurates and Dutify
  /** A row's key stays with it for as long as it exists. `shippingOptionId` is the chosen row's key, the id of an option a quote offered (free shipping, Calcurates), or '' for no choice. */
  shipping: { key: string; label: string; net: string }[]; shippingOptionId: string
  nextRow: number // the number of the next row's key: a key is never used again
  duty: { duty: string; salesTax: string; additional: string; unionHandling: string; excise: string; handling: string }
  businessId: 'valid' | 'invalid' | 'unavailable'
}

export const EMPTY_FORM: BasketFormState = {
  lines: [], customerId: '', customerType: 'private', vatNumber: '', eori: '',
  country: '', state: '', postcode: '', city: '', line1: '', line2: '', company: '',
  currency: 'GBP', codes: '', providers: 'test',
  shipping: [{ key: 'row-1', label: 'Test shipping', net: '' }], shippingOptionId: 'row-1', nextRow: 2,
  duty: { duty: '', salesTax: '', additional: '', unionHandling: '', excise: '', handling: '' },
  businessId: 'invalid',
}

const given = (value: string) => value.trim() || null

const priced = (row: { net: string }) => row.net.trim() !== ''
/** The typed rows that have a price. The server numbers their options `test-1`, `test-2`, ... in this order. */
export const pricedShippingRows = (rows: BasketFormState['shipping']) =>
  rows.filter(priced).map((row) => ({ key: row.key, label: row.label.trim() || 'Test shipping', net: row.net.trim() }))

const isFreeId = (id: string) => id.startsWith('free_shipping:')
/** An id a quote gave, not a typed row's key. */
const isQuotedId = (id: string) => isFreeId(id) || id.startsWith('calcurates:')

/** The id to ask for: found from the chosen row's key when the request is made, so that it follows the row. */
function requestedOption(form: BasketFormState): string | null {
  if (isFreeId(form.shippingOptionId)) return form.shippingOptionId
  if (form.providers === 'live') return form.shippingOptionId.startsWith('calcurates:') ? form.shippingOptionId : null
  const position = pricedShippingRows(form.shipping).findIndex((row) => row.key === form.shippingOptionId)
  return position === -1 ? null : `test-${position + 1}`
}

const rowNumber = (key: string) => Number(key.slice('row-'.length))

export function addShippingRow(form: BasketFormState): BasketFormState {
  const number = Math.max(form.nextRow, ...form.shipping.map((row) => rowNumber(row.key) + 1))
  return { ...form, nextRow: number + 1, shipping: [...form.shipping, { key: `row-${number}`, label: 'Test shipping', net: '' }] }
}

/** The choice stays while its row's price is being retyped: `leaveShippingPrice` and `dropUnpricedChoice` take it away. */
export function setShippingRow(form: BasketFormState, key: string, patch: { label?: string; net?: string }): BasketFormState {
  return { ...form, shipping: form.shipping.map((row) => (row.key === key ? { ...row, ...patch } : row)) }
}

const unpricedChosen = (form: BasketFormState) => form.shipping.some((row) => row.key === form.shippingOptionId && !priced(row))

/** A chosen row that is calculated without a price is chosen no longer. */
export const dropUnpricedChoice = (form: BasketFormState): BasketFormState => (unpricedChosen(form) ? { ...form, shippingOptionId: '' } : form)

/** The price field of a row is left: where it had a price when entered (`had`) and is now empty, the row is chosen no longer. */
export const leaveShippingPrice = (form: BasketFormState, key: string, had: boolean): BasketFormState =>
  had && form.shippingOptionId === key ? dropUnpricedChoice(form) : form

export function removeShippingRow(form: BasketFormState, key: string): BasketFormState {
  return { ...form, shipping: form.shipping.filter((row) => row.key !== key), shippingOptionId: form.shippingOptionId === key ? '' : form.shippingOptionId }
}

/** A chosen option that a new quote no longer offers is cleared; `offered` are the options the form lists from the quote. */
export function settleChoice(form: BasketFormState, offered: { id: string }[]): { form: BasketFormState; dropped: boolean } {
  const gone = isQuotedId(form.shippingOptionId) && !offered.some((option) => option.id === form.shippingOptionId)
  return gone ? { form: { ...form, shippingOptionId: '' }, dropped: true } : { form, dropped: false }
}

/** Trace codes of the shipping step after which Calcurates' options are not known. An answer that offers nothing (`why: 'empty'`) is known. */
const CALCURATES_SILENT = ({ code, detail }: QuoteTraceEntry) =>
  code === 'shipping_provider_not_gathered' || code === 'shipping_not_asked' || code === 'product_terms_unknown' || code === 'shipping_price_no_rate' ||
  (code === 'provider_failed' && detail.provider === 'shipping') || (code === 'shipping_provider_unreadable' && detail.why !== 'empty')

/** What the prices of the offered options depend on: an option priced for another basket, address or currency is not current. */
export const optionBasis = (form: BasketFormState): string => JSON.stringify([
  form.providers, form.currency, codesOf(form.codes), form.customerId, form.customerType, form.vatNumber, form.eori,
  form.country, form.state, form.postcode, form.city, form.line1, form.line2, form.company,
  form.lines.map((line) => [line.productId, line.quantity]),
].map((value) => (typeof value === 'string' ? value.trim() : value)))

export type ListedOption = { basis?: string; stale?: boolean } // stale: the last quote did not say that this is still offered

export const isOutdated = (option: ListedOption, form: BasketFormState) => option.stale === true || (option.basis !== undefined && option.basis !== optionBasis(form))

/**
 * The options the form lists after a quote, and the choice. Where the quote does not say what a source offers (it failed or was not asked, or
 * nothing has to be shipped), the source's earlier options and a choice of one of them stay: the next good answer settles it.
 */
export function afterQuote<T extends { id: string; source: string }>(form: BasketFormState, before: T[], quote: Quote) {
  const live = form.providers === 'live'
  const step4 = quote.trace.filter((entry) => entry.step === 4)
  const notJudged = step4.some((entry) => entry.code === 'shipping_not_needed') ||
    (quote.status === 'incomplete' && (quote.lines.length === 0 || quote.reasons.some((reason) => reason === 'no_address' || reason === 'no_lines')))
  const silent = {
    free_shipping: notJudged || step4.some((entry) => entry.code === 'free_shipping_unreadable' || entry.code === 'free_shipping_no_rate'),
    provider: live && (notJudged || step4.some(CALCURATES_SILENT)),
  }
  // Typed rows are listed by the form itself; free shipping and Calcurates' options are chosen by their own ids.
  const listed = quote.shippingOptions.filter((option) => option.source === 'free_shipping' || live)
  const basis = optionBasis(form)
  const kept_before = before.filter((option) => silent[option.source === 'free_shipping' ? 'free_shipping' : 'provider'] && !listed.some((now) => now.id === option.id))
  const offered = [...listed.map((option) => ({ ...option, basis })), ...kept_before.map((option) => ({ ...option, stale: true }))]
  const kept = silent[isFreeId(form.shippingOptionId) ? 'free_shipping' : 'provider']
  return { offered, settle: (current: BasketFormState) => (kept ? { form: current, dropped: false } : settleChoice(current, offered)) }
}

/** What Enter in the product search takes: the product of that SKU or barcode, or the only one found, else none. */
export function enterChoice<T extends { sku: string; barcode?: string | null }>(results: T[], query: string): T | null {
  const typed = query.trim().toLowerCase()
  const exact = results.filter((product) => product.sku.toLowerCase() === typed || product.barcode?.toLowerCase() === typed)
  if (exact.length === 1) return exact[0]!
  return results.length === 1 ? results[0]! : null
}

const codesOf = (codes: string) => codes.split('\n').map((code) => code.trim()).filter(Boolean)

/** Why the codes cannot be sent, or null. The code itself is not repeated. */
export function codesProblem(codes: string): string | null {
  const lines = codesOf(codes)
  if (lines.length > 20) return `At most 20 codes can be priced at once; there are ${lines.length}.`
  const long = lines.findIndex((code) => code.length > 100)
  return long === -1 ? null : `The code on line ${long + 1} is longer than the 100 characters a code can have.`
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

/** The request, without a time: the server prices at its own. */
export function buildRequest(form: BasketFormState): { input: Omit<QuoteInput, 'pricedAt'>; options: CartTestOptions } {
  const { unionHandling, ...typed } = form.duty
  const amounts = Object.entries(typed).map(([key, value]) => [key, value.trim() || '0'] as const)
  // With live providers the duty comes from Dutify: what was typed before is not sent.
  const dutyGiven = form.providers === 'test' && Object.values(form.duty).some((value) => value.trim() !== '')
  const duty = Object.fromEntries(amounts) as Omit<BasketFormState['duty'], 'unionHandling'>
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
      codes: codesOf(form.codes),
      shippingOptionId: requestedOption(form),
    },
    options: {
      providers: form.providers,
      ...(form.providers === 'test' ? { testShipping: pricedShippingRows(form.shipping).map(({ label, net }) => ({ label, net })) } : {}),
      testDuty: dutyGiven
        ? {
            state: amounts.some(([, value]) => Number(value) > 0) ? 'usable' : 'none', ...duty, currency: form.currency,
            // Part of the additional charges; with such charges and nothing typed, how much of them it is is not known.
            unionHandling: unionHandling.trim() || (Number(duty.additional) > 0 ? null : '0'),
          }
        : null,
      testBusinessId: form.businessId,
    },
  }
}

/** Whether the form no longer asks what `priced` asked. */
export const differsFromPriced = (priced: BasketFormState, form: BasketFormState) => JSON.stringify(buildRequest(priced)) !== JSON.stringify(buildRequest(form))

const SCHEMES: Record<string, string> = {
  domestic: 'UK sale', eu_ioss: 'EU sale under IOSS', eu_ddp: 'EU import above the IOSS threshold', eu_business: 'EU business sale without VAT',
  voec: 'Norway sale under VOEC', export: 'export',
}

/** One line on what a result is for: the destination, the customer type, the tax treatment, the delivery terms and the time. */
export function pricedSummary(priced: BasketFormState, quote: Quote): string {
  const { treatment } = quote
  return `Priced: ${[
    [priced.country, priced.postcode.trim()].filter(Boolean).join(' ') || 'no address',
    `${priced.customerType} customer`,
    treatment ? textOf(SCHEMES, treatment.scheme) : 'tax treatment not known',
    treatment ? (treatment.deliveryTerms ?? 'no delivery terms') : 'delivery terms not known',
    ...(priced.providers === 'live' ? ['shipping from Calcurates'] : []),
    `${quote.pricedAt.slice(0, 16).replace('T', ' ')} UTC`,
  ].join(', ')}`
}
