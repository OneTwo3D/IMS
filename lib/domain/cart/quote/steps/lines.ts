import { toDecimal } from '@/lib/domain/math/decimal'
import { webshopStatus } from '@/lib/products/lifecycle'
import { giftCardReading } from '../gift-card'
import { toExact, toMoney } from '../money'
import { toQuoteCurrency, usableRate } from '../shop-rate'
import type { ProductFact, QuoteInput, QuoteLine, QuoteState, QuoteStep, QuoteTraceEntry } from '../types'

/**
 * Step 1: lines and prices.
 *
 * What the stored prices hold (read on 2026-12-24 in lib/connectors/woocommerce/sync/product-sync.ts, the product and the variation import):
 * - `salesPriceBase` is the shop's `regular_price` and `salePriceBase` its `sale_price`. An empty `sale_price` clears the stored sale price.
 * - The reverse does not hold for the list price: when the shop empties `regular_price`, product-sync keeps the old stored `salesPriceBase` (the product update
 *   about line 1189, the variation update about line 2199), so such a product is still priced here at its old list price.
 * - A sale price counts only when it is below the list price, as in WooCommerce's `is_on_sale`; otherwise the line is at the list price and not on sale.
 * - The importer does not read the sale's start and end dates, so A SCHEDULED SALE IS NOT CLEARED AT IMPORT: a stored sale price is taken as active. An
 *   ended sale goes when the shop empties `sale_price` and the product is imported again; a sale scheduled for later is priced here before it starts.
 * - `sellable` is `webshopStatus(...).sold` (lib/products/lifecycle.ts: the shown status and the product's own are both ACTIVE or EOL) and active.
 *
 * A line that cannot be priced is left out of the quote, with its reason and a trace entry naming the product. It is never priced at zero.
 *
 * A PRICE OF 0 (a list price or sale price of 0, or an amount that rounds to 0 in the basket's currency) is refused as `zero_price` unless the
 * product is marked as sold free of charge (`Product.soldFree`). Only the price of the product is judged here: a rule or coupon may still take a
 * priced line to 0.
 */

const MAX_QUANTITY = 9999

const isQuantity = (value: number) => Number.isInteger(value) && value >= 1 && value <= MAX_QUANTITY

/** One entry per product in basket order; NaN marks a product with a bad quantity on any of its input lines, so it cannot be summed away. */
function mergeQuantities(lines: QuoteInput['lines']): Map<string, number> {
  const merged = new Map<string, number>()
  for (const { productId, quantity } of lines) {
    merged.set(productId, (merged.get(productId) ?? 0) + (isQuantity(quantity) ? quantity : Number.NaN))
  }
  return merged
}

/** The `why` words of a refused line. */
export type LineRefusal = 'quantity' | 'unknown_product' | 'variable_parent' | 'component' | 'not_sellable' | 'tax_inclusive_price' | 'no_price' | 'zero_price' | 'no_exchange_rate'

function refusal(product: ProductFact | undefined, quantity: number): LineRefusal | null {
  if (!isQuantity(quantity)) return 'quantity'
  if (!product) return 'unknown_product'
  if (product.type === 'VARIABLE') return 'variable_parent'
  // A part that is never sold on its own says so. Inside a kit it is sold with the kit, whose own status is what counts.
  if (webshopStatus(product).component) return 'component'
  if (!product.sellable) return 'not_sellable'
  if (product.salesPriceTaxInclusive) return 'tax_inclusive_price'
  if (product.salesPriceBase === null) return 'no_price' // a sale price alone is not enough: rule percentages need the regular price
  if ([product.salesPriceBase, product.salePriceBase].some((price) => price !== null && toDecimal(price).lt(0))) return 'no_price'
  return null
}

export const applyLines: QuoteStep = (state, input, facts) => {
  const products = new Map((facts.products ?? []).map((p) => [p.productId, p]))
  // No base currency in the facts: nothing counts as base, so a price needs a rate.
  const isBase = input.currency === facts.baseCurrency
  const fx = usableRate(facts)

  const lines: QuoteLine[] = []
  const reasons: QuoteState['reasons'] = []
  const refused: QuoteTraceEntry[] = []
  const details: QuoteState['details'] = []
  const refuse = (productId: string, why: LineRefusal, reason: 'product_unavailable' | 'no_exchange_rate') => {
    reasons.push(reason)
    // Each line of the basket that asked for the product: quantities are judged together.
    input.lines.forEach((line, index) => {
      if (line.productId === productId) details.push({ reason, line: index, productId, why })
    })
    refused.push({ step: 1, code: 'line_refused', detail: { productId, why } })
  }

  for (const [productId, quantity] of mergeQuantities(input.lines)) {
    const found = products.get(productId)
    const why = refusal(found, quantity)
    if (why !== null) {
      refuse(productId, why, 'product_unavailable')
      continue
    }
    const product = found! // refusal() has answered for a missing product and a missing list price
    const listPrice = product.salesPriceBase!
    if (!isBase && !fx) {
      refuse(productId, 'no_exchange_rate', 'no_exchange_rate')
      continue
    }
    const price = (amountBase: string) => (isBase ? toMoney(amountBase) : toQuoteCurrency(amountBase, fx!))
    const salePrice = product.salePriceBase !== null && toDecimal(product.salePriceBase).lt(toDecimal(listPrice)) ? product.salePriceBase : null
    const unitPrice = price(salePrice ?? listPrice)
    if (toDecimal(unitPrice).isZero() && !product.soldFree && !facts.zeroPriceAsSold) {
      refuse(productId, 'zero_price', 'product_unavailable')
      continue
    }
    lines.push({
      productId, sku: product.sku, description: product.name, quantity,
      unitPrice, priceSource: isBase ? 'base' : 'converted', onSale: salePrice !== null,
      regularUnitPrice: price(listPrice),
      ruleDiscount: '0.00', couponDiscount: '0.00', net: toExact(toDecimal(unitPrice).mul(quantity)), rulePriceChange: '0.00',
      taxRateId: null, taxRate: null, tax: null, // not known until the VAT step
      hsCodes: product.hsCodes, countryOfOrigin: product.countryOfOrigin, weightKg: product.weightKg,
      categoryIds: product.categoryIds, categoryIdsWithAncestors: product.categoryIdsWithAncestors, virtual: product.virtual,
      ...(giftCardReading(product).voucher && { voucher: true as const }),
    })
  }

  const converted: QuoteTraceEntry[] = !isBase && fx && lines.length > 0
    ? [{ step: 1, code: 'converted', detail: { rate: fx.rate, surchargePercent: fx.surchargePercent } }]
    : []
  return {
    ...state,
    // Quote currency units per unit of the base currency, as the price was converted: the plain rate, without the surcharge.
    fxRateToBase: isBase ? '1' : fx?.rate ?? null,
    lines: [...state.lines, ...lines],
    reasons: [...state.reasons, ...reasons],
    details: [...state.details, ...details],
    trace: [...state.trace, ...converted, ...refused],
  }
}
