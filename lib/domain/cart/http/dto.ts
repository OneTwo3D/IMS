import { z } from 'zod'

import { PATCH_KEYS } from '../basket/input'
import type { CartView } from '../basket/service'
import type { CheckoutView } from '../checkout/view'
import type { StartedCheckout } from '../checkout/start'
import type { Quote, QuoteAddress, QuoteFee, QuoteLine, QuoteTotals, ReasonDetail } from '../quote/types'
import { refusal } from './shop-route'

/**
 * WHAT CROSSES THE WIRE of the shop API's baskets and checkouts (docs/shop-api.md). Inbound, only the outer shape is checked here: which keys a body may have.
 * Each value is checked by the basket service, so that a fault has one source and one `why` code. Outbound, every field is picked by name on every
 * level: a field added to a basket or to the engine's quote later does not reach the shop by itself.
 */

export const SHOP_BODY_KEYS = {
  create: ['currency', 'customerId', 'channel'],
  patch: ['version', ...PATCH_KEYS],
  lines: ['version', 'lines'],
  quote: [],
  checkout: ['expectedTotal', 'expectedCurrency'],
  pay: ['returnUrl', 'hint'],
  complete: [],
} as const

/** The `parse` of a route: the body, or `body unknown_key` where it has a key that is not listed. The key is not repeated. */
export function bodyOf(keys: readonly string[]) {
  const schema = z.strictObject(Object.fromEntries(keys.map((key) => [key, z.unknown().optional()])))
  return (body: Record<string, unknown>): Record<string, unknown> => {
    if (!schema.safeParse(body).success) throw refusal('invalid', 'The request body is not accepted.', { faults: [{ field: 'body', why: 'unknown_key' }] })
    return body
  }
}

const addressDto = (address: QuoteAddress | null) =>
  address && {
    country: address.country, state: address.state, postcode: address.postcode, city: address.city, line1: address.line1, line2: address.line2,
    company: address.company,
  }

/** Without the customer id: the shop knows whose basket it asked for. */
export const cartDto = (cart: CartView) => ({
  id: cart.id, owner: cart.owner, channel: cart.channel, currency: cart.currency, customerType: cart.customerType, vatNumber: cart.vatNumber,
  eori: cart.eori, contact: { name: cart.contact.name, email: cart.contact.email, phone: cart.contact.phone },
  shipTo: addressDto(cart.shipTo), billTo: addressDto(cart.billTo), codes: [...cart.codes], shippingOptionId: cart.shippingOptionId,
  lines: cart.lines.map((line) => ({ productId: line.productId, quantity: line.quantity })),
  status: cart.status, version: cart.version, expiresAt: cart.expiresAt,
})

const lineDto = (line: QuoteLine) => ({
  productId: line.productId, sku: line.sku, description: line.description, quantity: line.quantity, unitPrice: line.unitPrice,
  priceSource: line.priceSource, onSale: line.onSale, regularUnitPrice: line.regularUnitPrice, ruleDiscount: line.ruleDiscount,
  couponDiscount: line.couponDiscount, net: line.net, rulePriceChange: line.rulePriceChange, taxRate: line.taxRate, tax: line.tax,
  hsCodes: [...line.hsCodes], countryOfOrigin: line.countryOfOrigin, weightKg: line.weightKg,
})

const feeDto = (fee: QuoteFee) => ({
  kind: fee.kind, label: fee.label, net: fee.net, taxable: fee.taxable, taxRate: fee.taxRate, tax: fee.tax,
  components: fee.components && { duty: fee.components.duty, tax: fee.components.tax, handling: fee.components.handling },
})

/** A detail has some of these, by its reason; what it does not have is not sent. */
function detailDto(detail: ReasonDetail) {
  const given: Partial<{ line: number; productId: string; code: number; why: string; missing: string[]; optionId: string }> = detail
  return {
    reason: detail.reason, line: given.line, productId: given.productId, code: given.code, why: given.why,
    missing: given.missing && [...given.missing], optionId: given.optionId,
  }
}

const totalsDto = (totals: QuoteTotals & { grandTotal: string }) => ({
  goodsSubtotal: totals.goodsSubtotal, ruleDiscountTotal: totals.ruleDiscountTotal, couponDiscountTotal: totals.couponDiscountTotal,
  goodsNet: totals.goodsNet, shippingNet: totals.shippingNet, feesNet: totals.feesNet,
  taxByRate: totals.taxByRate.map((entry) => ({ rate: entry.rate, tax: entry.tax })), taxTotal: totals.taxTotal, grandTotal: totals.grandTotal,
})

/**
 * The quote without its trace. An incomplete one has no totals, credit, amount due, fees or shipping: a program must not be able to add up a price
 * that is not one. The shipping options stay, so that one can be chosen.
 */
export function quoteDto(quote: Quote) {
  const { treatment } = quote
  const body = {
    engineVersion: quote.engineVersion, currency: quote.currency, pricedAt: quote.pricedAt, fxRateToBase: quote.fxRateToBase,
    lines: quote.lines.map(lineDto),
    shippingOptions: quote.shippingOptions.map((option) => ({ id: option.id, label: option.label, net: option.net, dutiesIncluded: option.dutiesIncluded, source: option.source })),
    treatment: treatment && {
      scheme: treatment.scheme, deliveryTerms: treatment.deliveryTerms, destination: treatment.destination, vatRemoved: treatment.vatRemoved,
      thresholdCurrency: treatment.thresholdCurrency, intrinsicValue: treatment.intrinsicValue, convertedValue: treatment.convertedValue,
    },
    rejectedCodes: quote.rejectedCodes.map((rejected) => ({ index: rejected.index, reason: rejected.reason })),
    businessIdUnverified: quote.businessIdUnverified,
  }
  if (quote.status === 'incomplete') return { status: quote.status, ...body, reasons: [...quote.reasons], details: quote.details.map(detailDto) }
  const { shipping } = quote
  return {
    status: quote.status, ...body, fees: quote.fees.map(feeDto),
    shipping: shipping && { optionId: shipping.optionId, label: shipping.label, net: shipping.net, taxRate: shipping.taxRate, tax: shipping.tax },
    totals: totalsDto(quote.totals),
    credit: { applied: quote.credit.applied.map((applied) => ({ index: applied.index, amount: applied.amount })), total: quote.credit.total },
    amountDue: quote.amountDue,
  }
}

/**
 * A checkout: nothing of what was frozen, of the payment or of its handling by staff. `resumed` is said by a start only, and `orderNumber` is null
 * until the order is made.
 */
export const checkoutDto = (checkout: StartedCheckout | CheckoutView, resumed?: boolean) => ({
  id: checkout.id, status: checkout.status, cartId: checkout.cartId, cartVersion: checkout.cartVersion, amountDue: checkout.amountDue,
  currency: checkout.currency, holdExpiresAt: checkout.holdExpiresAt, orderNumber: 'orderNumber' in checkout ? checkout.orderNumber : null, resumed,
})
