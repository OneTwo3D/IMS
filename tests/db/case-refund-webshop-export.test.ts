import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { config } from 'dotenv'

/**
 * A RETURN CASE'S PROPOSED FIGURE ON A WEBSHOP EXPORT ORDER WITH A GIFT CARD: which lines were gift cards is in the order's stamp
 * (`euVatRegimeBasis`), and the shipping's tax code is chosen with it, as the refund writer chooses it. Gated on RUN_DB_RETENTION_TESTS.
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1: tests/db/case-refund-webshop-export.test.ts would have been skipped.')
}

test('[db] shipping of an export order whose other untaxed line is a gift card is priced on the zero rate', { skip }, async (t) => {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  const { db } = await import('../../lib/db')
  const { overpaidWithVat, readProposalGross } = await import('../../lib/domain/returns/proposal-gross')
  const sfx = randomUUID().slice(0, 8)
  const zero = await db.taxRate.create({ data: { name: `EX-${sfx}`, rate: '0', usedFor: 'SALES', accountingTaxType: 'ZERORATEDOUTPUT', countryCode: 'ZZ', active: true } })
  const goods = await db.product.create({ data: { sku: `EX-G-${sfx}`, name: 'Goods' } })
  const card = await db.product.create({ data: { sku: `EX-C-${sfx}`, name: 'Card' } })
  const line = (productId: string, taxRateId: string | null) => ({ productId, description: 'Line', qty: 1, unitPriceForeign: 20, unitPriceBase: 20, totalForeign: 20, totalBase: 20, taxForeign: 0, taxBase: 0, taxRateId })
  const order = await db.salesOrder.create({
    data: {
      orderNumber: `EX-${sfx}`, status: 'SHIPPED', currency: 'GBP', fxRateToBase: 1, pricesIncludeVat: false, taxRatePercent: null,
      shippingAddress: { country: 'US' }, euVatRegimeBasis: { giftCardProductIds: [card.id] },
      // A penny of VAT that no line carries: an order with no VAT at all is answered before any tax code is read.
      subtotalForeign: 40, subtotalBase: 40, taxForeign: '0.01', taxBase: '0.01', totalForeign: '45.01', totalBase: '45.01', shippingForeign: 5, shippingBase: 5,
      lines: { create: [line(goods.id, zero.id), { ...line(card.id, null), giftCard: true }] },
    },
  })
  t.after(async () => {
    await db.salesOrderRefund.deleteMany({ where: { orderId: order.id } })
    await db.salesOrderLine.deleteMany({ where: { orderId: order.id } })
    await db.salesOrder.delete({ where: { id: order.id } })
    await db.product.deleteMany({ where: { id: { in: [goods.id, card.id] } } })
    await db.taxRate.delete({ where: { id: zero.id } })
  })
  const shipping = {
    orderId: order.id, currency: 'GBP', totalForeign: 5, totalBase: 5, discountForeign: 0,
    rows: [{ salesOrderLineId: null, kind: 'shipping', qty: 1, amountForeign: 5, amountBase: 5 }] as never, discountParts: [],
  }
  const gross = await db.$transaction((tx) => readProposalGross(tx, shipping, null, { takeUpRest: false }))
  assert.equal(gross, '5.00')

  // The same proposal against what is left to pay back, before and after a refund that has taken nearly all of it.
  const overpaid = () => db.$transaction((tx) => overpaidWithVat(tx, shipping, null))
  assert.equal(await overpaid(), null)
  await db.salesOrderRefund.create({ data: { orderId: order.id, creditNoteNumber: `EX-CN-${sfx}`, totalForeign: 45, totalBase: 45, totalsBasis: 'NET', reason: 'money', statedGrossForeign: 45 } })
  assert.match(String(await overpaid()), /pay back 4\.99 more/)
})
