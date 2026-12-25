import type { ShippingOption, ShippingRequest } from '../../providers/types'
import { destinationCountry } from '../destination'
import { acceptedBusinessId, businessVatRemoved, discountedSubtotal, displayedSubtotal, subtotalRateUnknown } from '../displayed-subtotal'
import { freeShippingOption } from '../free-shipping'
import { toMoney } from '../money'
import { providerFailure } from '../provider-failure'
import { toQuoteCurrency, usableRate } from '../shop-rate'
import type { IncompleteReason, ProviderResult, QuoteFacts, QuoteInput, QuoteState, QuoteStep, QuoteTraceEntry } from '../types'
import { hasUnknownVirtual, unknownVirtualLines } from '../virtual'

/**
 * Step 4: shipping.
 *
 * A basket of virtual products only needs no shipping, as `WC_Cart::needs_shipping` says it: no option is offered or chosen (an id in the input is
 * ignored), no provider is asked, the shipping is 0 and nothing about shipping makes the quote incomplete (trace `shipping_not_needed`). Every line of
 * the input must be priced and known to be virtual. Otherwise a virtual line is only left out of the provider's request, as the shop's plugin does.
 *
 * A priced line whose product is not known to be virtual or not (`virtual` null) makes the quote `shipping_unavailable`, with the trace
 * `product_terms_unknown` and the line's product, whatever option is chosen: what is shipped, and with it the customs value and the VAT of a
 * voucher, would be a guess. A quote that a rule or coupon already rules out gets no second reason for it.
 *
 * The options are the free one of the destination (free-shipping.ts), first, and the provider's. None is chosen for the customer. A provider that
 * failed, answered nothing or gave an answer that cannot be read is `shipping_unavailable`, never a price of zero; choosing the free option does not
 * need the provider. An answer cannot be read when a price is not a plain amount of at most 2 decimals, an id is repeated, or an id has the form of
 * a free shipping method's, or its currency is neither the quote's nor the base currency. A price in the base currency is converted here, with the
 * facts' rate and surcharge (a provider holds no rate); without a rate it is no price (`no_exchange_rate`). A free-shipping setting that was not
 * gathered or cannot be read is `shipping_unavailable` too. The trace says which.
 *
 * A free-shipping minimum that decides while the subtotal lacks a VAT rate it needs (`subtotalRateUnknown`) is not judged: the free option is
 * listed as the subtotal without that VAT gives it, and the quote is `tax_rate_missing` (trace `free_shipping_minimum_not_judged`).
 * A request left unmade because a product's terms are not known is traced under `product_terms_unknown`: no provider was called.
 *
 * Without an address or without a priced line the step does nothing: the quote already has its reason. A country that is no known code is
 * `no_address`, with no option at all, free or not.
 */

const isPrice = (net: unknown) => typeof net === 'string' && /^\d+(\.\d{1,2})?$/.test(net) // text: a number is not a price
const isFreeShippingId = (id: string) => /^free_shipping:\d+$/.test(id) // the engine's own options; a provider never gives one

type Currencies = { quote: string; base: string | undefined; fx: ReturnType<typeof usableRate> }

type ProviderOptions = { options: ShippingOption[] | null; trace: QuoteTraceEntry[]; reasons?: IncompleteReason[] }

/**
 * The provider's options in the quote's currency, or null with the trace entry that says why its answer cannot be used (and the reason, where
 * it is more than `shipping_unavailable`).
 */
function providerOptions(answer: ProviderResult<ShippingOption[]> | undefined, currencies: Currencies): ProviderOptions {
  const unusable = (code: string, detail: QuoteTraceEntry['detail']) => ({ options: null, trace: [{ step: 4 as const, code, detail }] })
  if (!answer) return unusable('shipping_provider_not_gathered', {})
  if (!answer.ok) {
    if (answer.reason === 'not_requested') return unusable('shipping_provider_not_gathered', {}) // nothing was asked: no failure of the provider
    if (answer.code === 'product_terms_unknown') return unusable('product_terms_unknown', {}) // ours, from the gathering: the provider was not called
    return unusable('provider_failed', { provider: 'shipping', ...providerFailure(answer) })
  }
  const options = answer.value
  if (!Array.isArray(options) || !options.every((option) => typeof option === 'object' && option !== null)) {
    return unusable('shipping_provider_unreadable', { why: 'unreadable' })
  }
  if (options.length === 0) return unusable('shipping_provider_unreadable', { why: 'empty' })
  const ids = new Set(options.map((option) => option.id))
  const known = (currency: unknown) => currency === undefined || currency === currencies.quote || currency === currencies.base
  if (ids.size !== options.length || !options.every((option) => isPrice(option.net) && !isFreeShippingId(option.id) && known(option.currency))) {
    return unusable('shipping_provider_unreadable', { why: 'unreadable' })
  }
  const converts = (option: ShippingOption) => option.currency !== undefined && option.currency !== currencies.quote
  if (options.some(converts) && !currencies.fx) return { ...unusable('shipping_price_no_rate', {}), reasons: ['no_exchange_rate'] }
  return {
    options: options.map((option) => {
      const out: ShippingOption = converts(option) ? { ...option, net: toQuoteCurrency(option.net, currencies.fx!) } : { ...option }
      delete out.currency
      return out
    }),
    trace: [],
  }
}

/** Every line of the input is priced, and the shop says each of them is virtual. */
function needsNoShipping(state: QuoteState, input: QuoteInput, facts: QuoteFacts): boolean {
  const virtual = new Set((facts.products ?? []).filter((product) => product.virtual === true).map((product) => product.productId))
  return state.lines.length === new Set(input.lines.map((line) => line.productId)).size && state.lines.every((line) => virtual.has(line.productId))
}

/** A discount the engine cannot reproduce: no quote of this basket can be complete, whatever shipping would cost. */
const cannotBeQuoted = (state: QuoteState) => state.reasons.includes('unsupported_rule') || state.reasons.includes('unsupported_coupon')

export const applyShipping: QuoteStep = (state, input, facts) => {
  if (!input.shipTo || state.lines.length === 0) return state
  if (destinationCountry(input.shipTo.country) === null) return { ...state, reasons: [...state.reasons, 'no_address'] }
  if (needsNoShipping(state, input, facts)) {
    return { ...state, shippingNotNeeded: true, totals: { ...state.totals, shippingNet: toMoney('0') }, trace: [...state.trace, { step: 4, code: 'shipping_not_needed', detail: {} }] }
  }
  const reasons: IncompleteReason[] = []
  const isBase = input.currency === facts.baseCurrency
  const fx = usableRate(facts)
  const { options: provided, trace: providerTrace, reasons: providerReasons } = providerOptions(facts.shipping, { quote: input.currency, base: facts.baseCurrency, fx })
  // The provider was not asked because a rule or coupon already rules a complete quote out: no price of its is missed.
  const notAsked = cannotBeQuoted(state) && (!facts.shipping || (!facts.shipping.ok && facts.shipping.reason === 'not_requested'))
  const trace: QuoteTraceEntry[] = notAsked ? [{ step: 4, code: 'shipping_not_asked', detail: { why: 'quote_incomplete' } }] : [...providerTrace]

  let free: ShippingOption | null = null
  let freeKnown = false // whether the free options on offer are all of them
  if (!facts.freeShipping?.ok) {
    reasons.push('shipping_unavailable')
    trace.push({ step: 4, code: 'free_shipping_unreadable', detail: { why: facts.freeShipping ? 'unreadable' : 'not_gathered' } })
  } else if (!isBase && !fx) {
    reasons.push('no_exchange_rate')
    trace.push({ step: 4, code: 'free_shipping_no_rate', detail: {} })
  } else {
    let minimumDecides = false
    free = freeShippingOption(facts.freeShipping, {
      country: input.shipTo.country,
      locale: input.locale ?? 'en',
      subtotalBeforeDiscounts: displayedSubtotal(state, input, facts),
      subtotalAfterDiscounts: discountedSubtotal(state, input, facts),
      couponGrants: state.freeShippingByCoupon,
      // Called only where the minimum decides.
      minAmountInQuoteCurrency: (gbp) => {
        minimumDecides = true
        return isBase ? toMoney(gbp) : toQuoteCurrency(gbp, fx!)
      },
    })
    if (minimumDecides && subtotalRateUnknown(state, input, facts)) {
      reasons.push('tax_rate_missing')
      trace.push({ step: 4, code: 'free_shipping_minimum_not_judged', detail: {} })
    } else {
      freeKnown = true
    }
  }

  if (hasUnknownVirtual(facts, state.lines) && !cannotBeQuoted(state)) {
    reasons.push('shipping_unavailable')
    // One entry per line, so one per product (the lines step makes one line of each), naming it; the gathering's entry without a name makes way.
    const unnamed = trace.findIndex((entry) => entry.code === 'product_terms_unknown')
    const named: QuoteTraceEntry[] = unknownVirtualLines(facts, state.lines).map((line) => ({ step: 4, code: 'product_terms_unknown', detail: { productId: line.productId, sku: line.sku } }))
    trace.splice(unnamed < 0 ? trace.length : unnamed, unnamed < 0 ? 0 : 1, ...named)
  }

  // Not named twice where the free option says it too.
  for (const reason of providerReasons ?? []) if (!reasons.includes(reason) && !state.reasons.includes(reason)) reasons.push(reason)

  const shippingOptions = [...(free ? [free] : []), ...(provided ?? [])]
  const chosen = shippingOptions.find((option) => option.id === input.shippingOptionId)
  const details: QuoteState['details'] = []
  if (!chosen && !notAsked) {
    const asked = input.shippingOptionId
    if (!provided) {
      reasons.push('shipping_unavailable')
      const blank = (['country', 'postcode'] as const).filter((part) => !input.shipTo![part]?.trim())
      if (facts.shipping && !facts.shipping.ok && facts.shipping.code === 'calcurates_no_address' && blank.length > 0) {
        details.push({ reason: 'shipping_unavailable', missing: blank })
      }
    } else if (asked && (freeKnown || !isFreeShippingId(asked))) {
      reasons.push('shipping_option_unknown') // stale or never offered: not the same as no choice
      details.push({ reason: 'shipping_option_unknown', optionId: asked })
    } else {
      reasons.push('shipping_not_chosen')
    }
  }
  const net = chosen ? toMoney(chosen.net) : null

  // Which lines have no weight, where that is why there is no price: the provider's code says only that one has none.
  if (facts.shipping && !facts.shipping.ok && facts.shipping.code === 'calcurates_weight_missing') {
    const virtual = new Set((facts.products ?? []).filter((product) => product.virtual === true).map((product) => product.productId))
    for (const line of state.lines) {
      if (virtual.has(line.productId) || Number(line.weightKg?.trim() || '0') > 0) continue
      trace.push({ step: 4, code: 'shipping_weight_missing', detail: { productId: line.productId, sku: line.sku } })
    }
  }

  return {
    ...state,
    shippingOptions,
    shippingNotAsked: notAsked,
    // taxRate and tax are set by the VAT step
    shipping: chosen ? { optionId: chosen.id, label: chosen.label, courierKey: chosen.courierKey, net: net!, taxRateId: null, taxRate: null, tax: null } : null,
    totals: net === null ? state.totals : { ...state.totals, shippingNet: net },
    reasons: [...state.reasons, ...reasons],
    details: [...state.details, ...details],
    trace: [...state.trace, ...trace],
  }
}

/**
 * What the shipping provider is asked, from the state after step 3. Null where there is nothing true to ask: no address or an unknown country, no lines, or a basket of
 * which a line was left out (rates for a part of it would be wrong), or nothing to
 * ship. Virtual lines are left out; `goodsNet` stays that of the whole basket (the shop's plugin sends no sum).
 *
 * `categoryIds` are the product's own categories (a variant: its parent's), not their parents: the shop's shipping plugin sends
 * `$product->get_category_ids()`. The VAT number goes only for an EU-27 business whose identifier is accepted, as on the shop, and it is that
 * identifier (VAT number or EORI), never another number from the input.
 */
export function buildShippingRequest(state: QuoteState, input: QuoteInput, facts: QuoteFacts): ShippingRequest | null {
  const { goodsNet } = state.totals
  if (!input.shipTo || destinationCountry(input.shipTo.country) === null || state.lines.length === 0 || goodsNet === undefined) return null
  if (state.reasons.includes('product_unavailable') || state.reasons.includes('no_exchange_rate') || cannotBeQuoted(state)) return null
  if (needsNoShipping(state, input, facts)) return null

  const products = new Map((facts.products ?? []).map((p) => [p.productId, p]))
  const lines: ShippingRequest['lines'] = []
  for (const line of state.lines) {
    const product = products.get(line.productId)
    if (!product) return null
    if (product.virtual === true) continue // the shop's plugin does not send it
    lines.push({
      productId: line.productId, sku: line.sku, quantity: line.quantity, unitPrice: line.unitPrice, net: line.net, weightKg: line.weightKg, categoryIds: line.categoryIds,
      lengthCm: product.lengthCm, widthCm: product.widthCm, heightCm: product.heightCm,
      shippingClass: product.shippingClass, originCodes: product.originCodes, backorder: product.isBackorder,
    })
  }
  const { state: region, postcode, city, line1, line2 } = input.shipTo
  const company = input.shipTo.company?.trim() ? input.shipTo.company : null
  return {
    // Field by field: whatever else the address carries does not go to the provider.
    shipTo: { country: destinationCountry(input.shipTo.country)!, state: region ?? null, postcode: postcode ?? null, city: city ?? null, line1: line1 ?? null, line2: line2 ?? null, company },
    currency: input.currency, customerType: input.customerType,
    vatNumberForRates: businessVatRemoved(input, facts) ? acceptedBusinessId(facts)!.value.trim() : null,
    companyName: company, pricedAt: input.pricedAt, lines, goodsNet,
  }
}
