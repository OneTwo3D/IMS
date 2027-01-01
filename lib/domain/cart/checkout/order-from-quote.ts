import { mapWcAddress } from '@/lib/connectors/woocommerce/sync/field-mapping'
import { deriveWarrantyStamp, orderHasWarrantyCoupon } from '@/lib/domain/accounting/warranty-coupons'
import { toDecimal, type Decimal } from '@/lib/domain/math/decimal'
import type { NewOrderLine, NewOrderWrite } from '@/lib/domain/sales/order-creation'
import { requireDecimal, sumExact, toMoney } from '../quote/money'
import type { CompleteQuote, Money, QuoteLine } from '../quote/types'
import { checkoutParties, toPennies } from './parties'
import { acceptedIdOf, orderIdentifiers } from './regime-input'
import type { FrozenInput } from './support'

export { checkoutParties, toPennies }

/**
 * THE SALES ORDER OF A PAID CHECKOUT, from its frozen quote and frozen input (docs/sales.md, "Webshop orders"). Pure: nothing is read and nothing
 * is priced again. The columns mean what they mean on an imported shop order.
 *
 * AMOUNTS. `totalForeign` is what was charged after store credit (`amountDue`); the lines, the shipping and `taxForeign` stay at full value. The
 * header figures are the quote's and are never added up again from the lines, so goods, shipping, fees and tax may add up to a penny more or less.
 * The order is PINNED (`ledgerTotalPinned`): its invoice carries its total and a rounding line where the ledger's per-line VAT comes out otherwise.
 */

const RATE_SCALE = 6 // unit prices
const AMOUNT_SCALE = 4 // amounts

type Taxed = { taxRateId: string | null; taxRate: string | null; tax: string | null }

/** The order's tax over the lines, fees and shipping: in whole pennies for each rate, adding up to the quote's `taxTotal`. */
function allocateTax(items: Taxed[], taxTotal: Money): Money[] {
  const groups = new Map<string, number[]>()
  items.forEach((item, i) => {
    const key = `${item.taxRateId}|${item.taxRate}`
    groups.set(key, [...(groups.get(key) ?? []), i])
  })
  const members = [...groups.values()]
  const taxOf = (i: number) => items[i]!.tax ?? '0'
  const totals = toPennies(members.map((group) => sumExact(group.map(taxOf))), taxTotal)
  const result: Money[] = items.map(() => '0.00')
  members.forEach((group, g) => toPennies(group.map(taxOf), totals[g]!).forEach((tax, j) => { result[group[j]!] = tax }))
  return result
}

/**
 * The unit price and discount of a goods line whose stored net is `net`. A price rule's change is part of the unit price, as the import stores it,
 * and so is a price a rule raised: the discount is never negative nor smaller than the coupons' part.
 */
function priceOf(line: QuoteLine, net: Decimal): { unitPrice: Decimal; discount: Decimal } {
  const couponDiscount = requireDecimal(line.couponDiscount)
  const listed = requireDecimal(line.unitPrice).mul(line.quantity)
  const priceChange = requireDecimal(line.rulePriceChange)
  if (priceChange.isZero() && listed.sub(net).gte(couponDiscount)) return { unitPrice: requireDecimal(line.unitPrice), discount: listed.sub(net) }
  const otherDiscount = requireDecimal(toMoney(requireDecimal(line.ruleDiscount).sub(priceChange)))
  const gross = net.add(couponDiscount).add(otherDiscount.gt(0) ? otherDiscount : 0)
  return { unitPrice: gross.div(line.quantity).toDecimalPlaces(RATE_SCALE), discount: gross.sub(net) }
}

/** The rate the order's header names: the shipping's, and without shipping the first goods line's. */
export function headerTaxRate(quote: CompleteQuote): { taxRateId: string | null; taxRate: string | null } {
  return quote.shipping ?? quote.lines[0]!
}

/** The coupon codes the order was priced with, lower case as the shop writes them: each entered code but the refused ones and the store credit. */
export function couponCodes(quote: CompleteQuote, input: FrozenInput): string[] {
  const others = new Set([...quote.rejectedCodes, ...quote.credit.applied].map((code) => code.index))
  return input.codes.flatMap((code, index) => (others.has(index) ? [] : [code.trim().toLowerCase()]))
}

export function orderWriteFromQuote(args: {
  quote: CompleteQuote
  input: FrozenInput
  orderNumber: string
  baseCurrency: string
  paidAt: Date | null
  taxRateName: string | null // of `headerTaxRate`
  warrantyCouponCodes: ReadonlyArray<string> // the configured ones (`readWarrantySettings`)
  tickedSince: ReadonlySet<string> // products of lines quoted as goods that are ticked as a gift card by now
}): NewOrderWrite {
  const { quote, input, orderNumber, baseCurrency, paidAt, taxRateName } = args
  const codes = couponCodes(quote, input)
  const warranty = orderHasWarrantyCoupon(codes, args.warrantyCouponCodes)
  const rate = quote.currency === baseCurrency ? toDecimal(1) : requireDecimal(quote.fxRateToBase!)
  const base = (foreign: Decimal | string, scale = AMOUNT_SCALE) => toDecimal(foreign).div(rate).toDecimalPlaces(scale).toFixed()

  const nets = toPennies(quote.lines.map((line) => line.net), quote.totals.goodsNet)
  const taxes = allocateTax([...quote.lines, ...quote.fees, ...(quote.shipping ? [quote.shipping] : [])], quote.totals.taxTotal)

  const line = (values: {
    productId: string | null; sku: string; description: string; wclcFeeKind?: string; giftCard?: boolean
    quantity: number; unitPrice: Decimal; discount: Decimal; couponDiscount: string; net: string; tax: string; taxRateId: string | null
  }): NewOrderLine => ({
    productId: values.productId,
    sku: values.sku,
    description: values.description,
    ...(values.wclcFeeKind ? { wclcFeeKind: values.wclcFeeKind } : {}),
    ...(values.giftCard === undefined ? {} : { giftCard: values.giftCard }),
    qty: values.quantity,
    unitPriceForeign: values.unitPrice.toFixed(),
    unitPriceBase: base(values.unitPrice, RATE_SCALE),
    discountAmount: values.discount.toFixed(),
    discountStr: values.discount.gt(0) ? values.discount.toFixed(2) : null,
    couponDiscountAmount: values.couponDiscount,
    warrantyReplacement: deriveWarrantyStamp({
      orderHasWarrantyCoupon: warranty, isFeeLine: values.productId === null, qty: values.quantity, unitPriceForeign: values.unitPrice.toNumber(), discountAmount: values.discount.toNumber(),
    }),
    taxRateId: values.taxRateId,
    taxForeign: values.tax,
    taxBase: base(values.tax),
    totalForeign: values.net,
    totalBase: base(values.net),
  })

  const goods = quote.lines.map((quoted, i) => line({
    productId: quoted.productId, sku: quoted.sku, description: quoted.description, quantity: quoted.quantity,
    ...priceOf(quoted, requireDecimal(nets[i]!)),
    couponDiscount: quoted.couponDiscount, net: nets[i]!, tax: taxes[i]!, taxRateId: quoted.taxRateId,
    // WHETHER THE LINE IS A GIFT CARD was decided when the checkout started, and is the quote's one mark: a card goes on the gift card liability account with No VAT, and the reports leave it
    // out of sales. What the product says by now never overrules it (`giftCardDecided`). A line of goods says nothing, never an unasked no; where its product has been ticked since, it says
    // no, as it was sold, so that nothing later takes the product's mark for it.
    ...(quoted.voucher ? { giftCard: true } : args.tickedSince.has(quoted.productId) ? { giftCard: false } : {}),
  }))
  const fees = quote.fees.map((fee, i) => line({
    productId: null, sku: '', description: fee.label, wclcFeeKind: fee.kind, quantity: 1, unitPrice: requireDecimal(fee.net), discount: toDecimal(0),
    couponDiscount: '0', net: fee.net, tax: taxes[quote.lines.length + i]!, taxRateId: fee.taxRateId,
  }))

  const subtotal = sumExact([...nets, ...quote.fees.map((fee) => fee.net)])
  const shipping = quote.shipping?.net ?? '0.00'
  const headerRate = headerTaxRate(quote).taxRate
  const parties = checkoutParties(input)
  const identifiers = orderIdentifiers(input, quote.treatment ? acceptedIdOf(input, quote.treatment) : null, quote.businessIdUnverified)
  const duty = quote.fees.find((fee) => fee.kind === 'duty_fee')?.components

  return {
    orderNumber,
    externalOrderNumber: null,
    customerId: input.customer.kind === 'customer' ? input.customer.customerId : null,
    taxRateName,
    allowMissingTaxRate: false,
    queueInvoice: false,
    giftCardDecided: true,
    lines: [...goods, ...fees],
    data: {
      status: paidAt ? 'PROCESSING' : 'PENDING_PAYMENT',
      // What was paid is what the invoice totals: VAT is rounded once on the order and once a line in the ledger, and no setting may decide whether that penny is made good.
      ledgerTotalPinned: true,
      currency: quote.currency,
      fxRateToBase: rate.toFixed(),
      customerName: parties.customerName,
      customerEmail: input.contact.email,
      customerVatNumber: identifiers.customerVatNumber,
      customerEori: identifiers.customerEori,
      ...(duty ? { wclcDutyComponent: duty.duty, wclcTaxComponent: duty.tax, wclcHandlingComponent: duty.handling } : {}),
      ...(parties.hasBilling ? { billingAddress: mapWcAddress(parties.billing) } : {}),
      ...(parties.hasShipping ? { shippingAddress: mapWcAddress(parties.shipping) } : {}),
      subtotalForeign: subtotal,
      subtotalBase: base(subtotal),
      shippingService: quote.shipping?.label ?? null,
      courierKey: quote.shipping?.courierKey ?? null,
      shippingMethodId: quote.shipping?.optionId ?? null,
      shippingForeign: shipping,
      shippingBase: base(shipping),
      taxRatePercent: headerRate !== null && requireDecimal(headerRate).gt(0) ? headerRate : null,
      taxForeign: quote.totals.taxTotal,
      taxBase: base(quote.totals.taxTotal),
      pricesIncludeVat: false,
      totalForeign: quote.amountDue,
      totalBase: base(quote.amountDue),
      discountStr: codes.length > 0 ? codes.join(', ') : null,
      discountAmount: 0, // every discount is on its line
      discountModel: 'LINE_ALLOCATED',
      storeCreditForeign: quote.credit.total,
      storeCreditAssessment: 'ASSESSED',
    },
  }
}
