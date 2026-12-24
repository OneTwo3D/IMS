import type { ShippingOption, ShippingRequest } from '../../providers/types'
import { destinationCountry } from '../destination'
import { acceptedBusinessId, businessVatRemoved, discountedSubtotal, displayedSubtotal } from '../displayed-subtotal'
import { freeShippingOption } from '../free-shipping'
import { toMoney } from '../money'
import { toQuoteCurrency, usableRate } from '../shop-rate'
import type { IncompleteReason, ProviderResult, QuoteFacts, QuoteInput, QuoteState, QuoteStep, QuoteTraceEntry } from '../types'

/**
 * Step 4: shipping.
 *
 * The options are the free one of the destination (free-shipping.ts), first, and the provider's. None is chosen for the customer. A provider that
 * failed, answered nothing or gave a price that cannot be read is `shipping_unavailable`, never a price of zero; choosing the free option does not
 * need the provider. A free-shipping setting that was not gathered or cannot be read is `shipping_unavailable` too.
 *
 * Without an address or without a priced line the step does nothing: the quote already has its reason. A country that is no known code is
 * `no_address`, with no option at all, free or not.
 */

const isPrice = (net: string) => /^\d+(\.\d+)?$/.test(net)

/** The provider's options, or null where its answer cannot be used. */
function providerOptions(answer: ProviderResult<ShippingOption[]> | undefined): ShippingOption[] | null {
  if (!answer?.ok || answer.value.length === 0 || !answer.value.every((option) => isPrice(option.net))) return null
  return answer.value
}

export const applyShipping: QuoteStep = (state, input, facts) => {
  if (!input.shipTo || state.lines.length === 0) return state
  if (destinationCountry(input.shipTo.country) === null) return { ...state, reasons: [...state.reasons, 'no_address'] }
  const reasons: IncompleteReason[] = []
  const trace: QuoteTraceEntry[] = []

  const provided = providerOptions(facts.shipping)
  if (facts.shipping?.ok === false) {
    const { reason, code } = facts.shipping
    trace.push({ step: 4, code: 'shipping_provider_failed', detail: { reason, code: /^[a-z0-9_]{1,60}$/.test(code) ? code : 'other' } })
  }

  let free: ShippingOption | null = null
  const isBase = input.currency === facts.baseCurrency
  const fx = usableRate(facts)
  if (!facts.freeShipping?.ok) reasons.push('shipping_unavailable')
  else if (!isBase && !fx) reasons.push('no_exchange_rate')
  else {
    free = freeShippingOption(facts.freeShipping, {
      country: input.shipTo.country,
      locale: input.locale ?? 'en',
      subtotalBeforeDiscounts: displayedSubtotal(state, input, facts),
      subtotalAfterDiscounts: discountedSubtotal(state, input, facts),
      couponGrants: state.freeShippingByCoupon,
      minAmountInQuoteCurrency: (gbp) => (isBase ? toMoney(gbp) : toQuoteCurrency(gbp, fx!)),
    })
  }

  const shippingOptions = [...(free ? [free] : []), ...(provided ?? [])]
  const chosen = shippingOptions.find((option) => option.id === input.shippingOptionId)
  if (!chosen) reasons.push(provided ? 'shipping_not_chosen' : 'shipping_unavailable')
  const net = chosen ? toMoney(chosen.net) : null

  return {
    ...state,
    shippingOptions,
    // taxRate and tax are set by the VAT step
    shipping: chosen ? { optionId: chosen.id, label: chosen.label, courierKey: chosen.courierKey, net: net!, taxRateId: null, taxRate: '0', tax: '0' } : null,
    totals: net === null ? state.totals : { ...state.totals, shippingNet: net },
    reasons: [...state.reasons, ...reasons],
    trace: [...state.trace, ...trace],
  }
}

/**
 * What the shipping provider is asked, from the state after step 3. Null where there is nothing true to ask: no address or an unknown country, no lines, or a basket of
 * which a line was left out (rates for a part of it would be wrong).
 *
 * `categoryIds` are the product's own categories (a variant: its parent's), not their parents: the shop's shipping plugin sends
 * `$product->get_category_ids()`. The VAT number goes only for an EU-27 business whose identifier is accepted, as on the shop, and it is that
 * identifier (VAT number or EORI), never another number from the input.
 */
export function buildShippingRequest(state: QuoteState, input: QuoteInput, facts: QuoteFacts): ShippingRequest | null {
  const { goodsNet } = state.totals
  if (!input.shipTo || destinationCountry(input.shipTo.country) === null || state.lines.length === 0 || goodsNet === undefined) return null
  if (state.reasons.includes('product_unavailable') || state.reasons.includes('no_exchange_rate')) return null

  const products = new Map((facts.products ?? []).map((p) => [p.productId, p]))
  const lines: ShippingRequest['lines'] = []
  for (const line of state.lines) {
    const product = products.get(line.productId)
    if (!product) return null
    lines.push({
      productId: line.productId, sku: line.sku, quantity: line.quantity, unitPrice: line.unitPrice, net: line.net, weightKg: line.weightKg, categoryIds: line.categoryIds,
      lengthCm: product.lengthCm, widthCm: product.widthCm, heightCm: product.heightCm,
      shippingClass: product.shippingClass, originCode: product.originCode, backorder: product.isBackorder,
    })
  }
  return {
    shipTo: input.shipTo, currency: input.currency, customerType: input.customerType,
    vatNumberForRates: businessVatRemoved(input, facts) ? acceptedBusinessId(facts)!.value.trim() : null,
    companyName: input.shipTo.company ?? null, pricedAt: input.pricedAt, lines, goodsNet,
  }
}
