import assert from 'node:assert/strict'

import type { Prisma } from '@/app/generated/prisma/client'
import type { BusinessIdFact } from '@/lib/domain/cart/quote/types'
import type { CartPatch } from '@/lib/domain/cart/basket/service'
import type { PaymentProvider } from '@/lib/domain/cart/providers/payment'
import type { DutyProvider } from '@/lib/domain/cart/providers/types'
import { completionShop } from './cart-completion-world'
import { couponFact, type DepsOptions } from './cart-checkout-fixtures'

/**
 * A SHOP THAT SELLS ACROSS BORDERS, from a basket to the queued invoice: `completionShop` with the rates, exchange rates, accounts and settings such a
 * sale needs. The engine, the start, the payment, the completion and the invoice queue are the real ones; faked are only the outside services (duty,
 * shipping, the check of a business number, the payment). The duty and EU fee settings are stored rows, read by the reader the live sources use.
 */

export const SHOP_IOSS_NUMBER = 'IM3720000000'
export const EORI = 'FR12345678900017'

/** Settings a cross-border sale needs beside those of `completionShop`. */
const SETTINGS: [string, string][] = [
  ['shop_ioss_number', SHOP_IOSS_NUMBER],
  ['cart_duty_ddp_countries', 'US'], ['cart_duty_transport_mode', 'courier'], ['cart_duty_preferential_rates', 'false'], ['cart_duty_include_handling', 'false'],
  ['cart_eu_fee_settings', '{}'], ['xero_sync_credit_note', 'draft'],
]

/** Foreign units for one pound: round numbers, so that a basket's figures can be said in its own currency. */
export const FX = { EUR: '1.25', NOK: '12.5', USD: '1.25' } as const

export type CrossBorderSpec = {
  currency: 'EUR' | 'NOK' | 'USD' | 'GBP'
  country: 'DE' | 'FR' | 'NO' | 'US'
  /** Goods: the price in pounds, and the product columns of each. */
  items: Array<{ price: string; quantity?: number; hsCode?: string; kit?: boolean; taxCategory?: 'EXEMPT' }>
  business?: boolean
  coupon?: { code: string; percent: string }
}

type DocumentLine = { Description: string; Quantity: number; UnitAmount: number; DiscountAmount?: number; TaxType: string; AccountCode: string }

export async function crossBorderShop(fx: Partial<Record<keyof typeof FX, string>> = {}) {
  const world = await completionShop()
  const { shop, item } = world
  const { db, basket, deps } = shop
  const { quote } = await import('@/lib/domain/cart/quote/gather-facts')
  const { cartToQuoteInput } = await import('@/lib/domain/cart/basket/service')
  const { startCheckout } = await import('@/lib/domain/cart/checkout/start')
  const { payCheckout } = await import('@/lib/domain/cart/checkout/pay')
  const { completeCheckout } = await import('@/lib/domain/cart/checkout/complete')
  const { readLiveFeeSettings } = await import('@/lib/domain/cart/quote/live-deps')
  const { buildSalesInvoicePayload } = await import('@/lib/connectors/xero/invoices')
  const { euSchemePostingRefusal, finalSchemeAndPolicyCheck } = await import('@/lib/connectors/xero/scheme-posting-check')
  const { retiredTaxCodesInPayload } = await import('@/lib/tax/retired-tax-code-guard')
  const { Prisma: client } = await import('@/app/generated/prisma/client')

  const before = await db.setting.findMany({ where: { key: { in: SETTINGS.map(([key]) => key) } } })
  for (const [key, value] of SETTINGS) await db.setting.upsert({ where: { key }, create: { key, value }, update: { value } })
  const [, , no] = shop.made.rates
  await db.taxRate.update({ where: { id: no! }, data: { rate: '0.2500', reportingCategory: 'VOEC', schemePostingTaxType: 'ZERORATEDOUTPUT', accountingTaxType: 'NOVOEC' } })
  const currencies: string[] = []
  const rates: string[] = []
  for (const [code, rate] of Object.entries({ ...FX, ...fx })) {
    if (!(await db.currency.findUnique({ where: { code } }))) {
      await db.currency.create({ data: { code, name: code, symbol: code } })
      currencies.push(code)
    }
    rates.push((await db.fxRate.create({ data: { fromCurrency: 'GBP', toCurrency: code, rate, fetchedAt: new Date(), source: 'manual', manualOverride: true }, select: { id: true } })).id)
  }
  let skus = 0

  /** The duty service's stand-in: a usable answer in the asked currency, and what it was asked. */
  const dutyAsked: Array<Parameters<DutyProvider['quote']>[0]> = []
  const duty: DutyProvider = {
    quote: async (request) => {
      dutyAsked.push(request)
      return { ok: true, value: { state: 'usable', duty: '10.00', salesTax: '0.00', additional: '0.00', excise: '0.00', handling: '0.00', unionHandling: '0.00', currency: request.currency } }
    },
  }

  async function quoteDeps(spec: CrossBorderSpec) {
    const options: DepsOptions = {
      businessId: { state: 'valid', identifier: { kind: 'eori', value: EORI } } as BusinessIdFact,
      coupons: spec.coupon ? [couponFact(0, 'percent', spec.coupon.percent)] : [],
    }
    return { ...deps(options), duty, dutyConfig: async () => (await readLiveFeeSettings()).dutyConfig, euFeeConfig: async () => (await readLiveFeeSettings()).euFeeConfig }
  }

  async function goods(spec: CrossBorderSpec) {
    const lines: { productId: string; quantity: number }[] = []
    for (const { price, quantity = 1, hsCode = '847790', kit, taxCategory } of spec.items) {
      const data = { hsCode, countryOfOrigin: 'GB', weight: '0.5', ...(taxCategory && { taxCategory }) }
      if (!kit) {
        lines.push({ productId: (await item(price, 100, data)).id, quantity })
        continue
      }
      const parts = [(await item('1.00')).id, (await item('2.00')).id]
      lines.push({ productId: await shop.kit(`kit${skus++}`, [[parts[0]!, '2'], [parts[1]!, '1']], { salesPriceBase: price, ...data }), quantity })
    }
    return lines
  }

  /** A basket of the case, priced and complete, with its owner. */
  async function priced(spec: CrossBorderSpec) {
    const lines = await goods(spec)
    const patch: CartPatch = {
      currency: spec.currency,
      shipTo: { country: spec.country, postcode: '10115', city: 'Town', line1: '1 Test Street', ...(spec.country === 'US' && { state: 'NY' }) },
      contact: { name: 'Ada Lovelace', email: world.email(), phone: null },
      ...(spec.business && { customerType: 'business' as const, eori: EORI }),
      ...(spec.coupon && { codes: [spec.coupon.code] }),
    }
    const cart = await basket(lines, patch)
    const sources = await quoteDeps(spec)
    const answer = await quote(cartToQuoteInput(cart.view, new Date()), sources)
    assert.equal(answer.status, 'complete', JSON.stringify(answer))
    assert.ok(answer.status === 'complete')
    return { cart, sources, quoted: answer }
  }

  const start = (made: Awaited<ReturnType<typeof priced>>) =>
    startCheckout({ cartId: made.cart.id, owner: made.cart.owner, expectedTotal: made.quoted.amountDue, expectedCurrency: made.quoted.currency, deps: made.sources, now: new Date() })

  /** What Xero would total for the document: every line of a cross-border sale is on a zero rate or on no tax, so the total is the sum of the lines. */
  function documentTotal(payload: unknown) {
    const sent = buildSalesInvoicePayload(payload as never, 'AUTHORISED', 'contact', new Set(), 'GBP', '860', () => 0) as { LineItems: DocumentLine[]; LineAmountTypes: string }
    assert.equal(sent.LineAmountTypes, 'Exclusive')
    let total = new client.Decimal(0)
    for (const line of sent.LineItems) {
      assert.ok(line.TaxType === 'ZERORATEDOUTPUT' || line.TaxType === 'NONE', `${line.Description} is on ${line.TaxType}`)
      total = total.add(new client.Decimal(line.Quantity).mul(line.UnitAmount).sub(line.DiscountAmount ?? 0).toDecimalPlaces(2, client.Decimal.ROUND_HALF_UP))
    }
    return { total: total.toFixed(2), lines: sent.LineItems }
  }

  const invoices = (orderId: string) => db.accountingSyncLog.findMany({ where: { referenceId: orderId, type: 'SALES_INVOICE' } })

  /** From the basket to the queued invoice, every step real. */
  async function sold(spec: CrossBorderSpec) {
    const made = await priced(spec)
    const started = await start(made)
    assert.ok(started.ok, JSON.stringify(started))
    const provider = world.provider() as unknown as PaymentProvider
    const paid = await payCheckout({ checkoutId: started.checkout.id, owner: made.cart.owner, returnUrl: null, now: new Date(), provider })
    assert.ok(paid.ok && paid.status === 'PAID', JSON.stringify(paid))
    const completed = await completeCheckout(started.checkout.id, new Date(), { provider })
    const checkout = await db.cartCheckout.findUniqueOrThrow({ where: { id: started.checkout.id } })
    assert.ok(completed.ok, JSON.stringify([completed, checkout.lastErrorCode]))
    assert.deepEqual([checkout.status, checkout.captureState, checkout.lastErrorCode], ['COMPLETED', 'captured', null])
    const order = await db.salesOrder.findUniqueOrThrow({ where: { id: completed.orderId }, include: { lines: true, shoppingLinks: true, payments: true } })
    assert.deepEqual(order.shoppingLinks, [], 'a webshop order has no shopping link')
    const queued = await invoices(order.id)
    assert.equal(queued.length, 1, 'one SALES_INVOICE')
    const payload = queued[0]!.payload as unknown as Prisma.JsonObject & { _euVatTreatment?: { route: string; regime: string | null; roundingAdjustment: string | null } }
    const document = documentTotal(payload)
    // What the poster asks before it sends.
    assert.equal(await euSchemePostingRefusal(payload as never), null)
    assert.deepEqual(await finalSchemeAndPolicyCheck(payload as never, 'create')({ method: 'PUT', path: 'Invoices' } as never), { ok: true })
    assert.deepEqual(await db.$transaction((tx) => retiredTaxCodesInPayload(tx, { type: 'SALES_INVOICE', payload: payload as never })), [])
    return { quoted: started.quote, order, payload, document, checkout }
  }

  type Sold = Awaited<ReturnType<typeof sold>>
  /** The quote's `grandTotal`, to the penny, in the order, its receipt and its queued invoice. */
  function totalsAgree({ quoted, order, payload, document, checkout }: Sold) {
    const total = quoted.totals.grandTotal
    assert.deepEqual([order.ledgerTotalPinned, payload.orderTotal, payload.orderTotalRequired], [true, Number(total), true])
    assert.deepEqual(
      [order.totalForeign.toFixed(2), order.taxForeign.toFixed(2), checkout.amountDue.toFixed(2), order.payments.map((payment) => payment.amount.toFixed(2)), document.total],
      [total, quoted.totals.taxTotal, total, [total], total],
    )
  }

  const feeKinds = (order: Sold['order']) => order.lines.flatMap((line) => (line.wclcFeeKind === null ? [] : [line.wclcFeeKind])).sort()

  async function cleanUp() {
    const orders = await world.orderIds()
    const refunds = (await db.salesOrderRefund.findMany({ where: { orderId: { in: orders } }, select: { id: true } })).map((r) => r.id)
    await db.accountingSyncLog.deleteMany({ where: { referenceId: { in: refunds } } })
    await db.salesOrderRefundLine.deleteMany({ where: { refundId: { in: refunds } } })
    await db.salesOrderRefund.deleteMany({ where: { id: { in: refunds } } })
    // The rates first: the shop's own clean-up removes the euro, which one of them names.
    await db.fxRate.deleteMany({ where: { id: { in: rates } } })
    await world.cleanUp()
    await db.currency.deleteMany({ where: { code: { in: currencies } } })
    await db.setting.deleteMany({ where: { key: { in: SETTINGS.map(([key]) => key) } } })
    if (before.length > 0) await db.setting.createMany({ data: before.map(({ key, value }) => ({ key, value })) })
  }

  return { world, shop, db, dutyAsked, priced, start, sold, totalsAgree, documentTotal, feeKinds, invoices, cleanUp }
}
