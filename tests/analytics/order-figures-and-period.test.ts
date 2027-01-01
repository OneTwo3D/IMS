import assert from 'node:assert/strict'
import { test } from 'node:test'

import { shopRefundInstant } from '@/lib/connectors/woocommerce/sync/refund-sync'
import { allocateRefund, isDeletedProductLine, isFeeLine, isGiftCardOnlyOrder, lineLabel, orderSplit, refundOrderFacts, splitRefund } from '@/lib/domain/sales/order-figures'
import { orderDate, orderDateClause, refundDate, refundDateClause } from '@/lib/domain/sales/order-period'

const goods = { productId: 'p1', sku: 'A', externalLineItemId: 1, wclcFeeKind: null, giftCard: null, totalBase: 100, taxBase: null }
const deleted = { productId: null, sku: 'wc-42', description: 'Old part', externalLineItemId: 2, wclcFeeKind: null, giftCard: null, totalBase: 50 }
const fee = { productId: null, sku: null, externalLineItemId: null, wclcFeeKind: null, giftCard: null, totalBase: 15 }
/** Goods 150 less a 15 order discount, 15 duty, 8 shipping, 20 % VAT on goods and shipping. */
const order = { totalBase: '186.6', taxBase: '28.6', shippingBase: 8, lines: [goods, deleted, fee], storeCreditForeign: 0, storeCreditAssessment: null }

test('a fee line is not a sale; a deleted shop product is', () => {
  assert.equal(isFeeLine(fee), true)
  assert.equal(isFeeLine(deleted), false)
  assert.equal(isDeletedProductLine(deleted), true)
  assert.equal(isDeletedProductLine(fee), false)
  // A shop line whose SKU matches no product reads the same way; a linked one and an unlinked gift card do not.
  assert.equal(isDeletedProductLine({ ...deleted, sku: 'SHOP-ABC' }), true)
  assert.equal(isDeletedProductLine(goods), false)
  assert.equal(isDeletedProductLine({ ...deleted, sku: 'SHOP-ABC', giftCard: true }), false)
  assert.deepEqual(lineLabel(deleted), { sku: '', name: 'Deleted product: Old part' })
})

test('an order splits into goods, shipping, duty and fees and VAT, which add back to its total', () => {
  const split = orderSplit(order)
  assert.equal(split.goods.toString(), '135')
  assert.equal(split.fees.toString(), '15')
  assert.equal(split.goods.add(split.shipping).add(split.fees).add(split.vat).toString(), '186.6')
  assert.equal(split.lineGoods.reduce((sum, value) => sum.add(value)).toString(), '135')
  assert.equal(split.lineGoods[2]!.toString(), '0')
})

test('store credit is a payment of the order only where the import assessed it', () => {
  // 120 of goods: 70 left to pay, 50 of credit in an order currency at 2 to the base, so 25 in base.
  const paid = { totalBase: 95, taxBase: 0, lines: [{ ...goods, totalBase: 120 }], storeCreditForeign: 50, fxRateToBase: 2 }
  assert.equal(orderSplit({ ...paid, storeCreditAssessment: 'ASSESSED' }).total.toString(), '120')
  for (const storeCreditAssessment of ['REVIEW_REQUIRED', null]) {
    const split = orderSplit({ ...paid, storeCreditAssessment })
    assert.equal(split.total.toString(), '95')
    assert.equal(split.goods.toString(), '95')
  }
  // Never run: a query that leaves the assessment out must not type-check.
  const unselected = () => {
    // @ts-expect-error -- `storeCreditAssessment` is required
    orderSplit(paid)
  }
  assert.ok(unselected)
})

test('refunds are taken to the basis asked for from stored figures only', () => {
  const facts = { totalBase: 120, taxBase: 20 }
  const line = { totalBase: 60, totalForeign: 60, productId: 'p1', salesOrderLineId: 'l1', lineKind: 'goods' }
  const net = splitRefund({ totalBase: 60, totalsBasis: 'NET', lines: [line] }, facts)
  assert.equal(net.goods.toString(), '60')
  const stated = splitRefund({ totalBase: 60, totalsBasis: 'GROSS', lines: [{ ...line, chargedTaxForeign: 10 }] }, facts)
  assert.equal(stated.goods.toString(), '50')
  const whole = splitRefund({ totalBase: 120, totalsBasis: 'GROSS', lines: [{ ...line, totalBase: 120 }] }, facts)
  assert.equal(whole.goods.toString(), '100')
  const unknown = splitRefund({ totalBase: 60, totalsBasis: 'GROSS', lines: [line] }, facts)
  assert.equal(unknown.goods.toString(), '0')
  assert.equal(unknown.unconverted.toString(), '60')
  const shipping = splitRefund({ totalBase: 8, totalsBasis: 'NET', lines: [{ totalBase: 8, lineKind: 'shipping' }] }, facts)
  assert.equal(shipping.shipping.toString(), '8')
  assert.equal(shipping.goods.toString(), '0')
})

test('a gift card sold is not goods; the order paid with a card is, in full', () => {
  const card = { ...goods, id: 'card', productId: 'gift', giftCard: true, totalBase: 25 }
  const bought = { ...goods, id: 'goods', totalBase: 100 }
  // Goods 100 and a card 25, less a 10 order discount (borne by the goods), 20 % VAT on the goods.
  const mixed = { totalBase: 133, taxBase: 18, shippingBase: 0, lines: [bought, card], storeCreditForeign: 0, storeCreditAssessment: null, fxRateToBase: 1 }
  const split = orderSplit(mixed)
  assert.equal(split.goods.toString(), '90')
  assert.equal(split.giftCards.toString(), '25')
  assert.equal(split.giftCardOnly, false)
  assert.deepEqual(split.lineGoods.map(String), ['90', '0'])
  assert.equal(split.goods.add(split.giftCards).add(split.vat).add(split.shipping).add(split.fees).toString(), split.total.toString())

  const alone = { totalBase: 25, taxBase: 0, shippingBase: 0, lines: [card, { ...fee, totalBase: 0 }], storeCreditForeign: 0, storeCreditAssessment: null }
  assert.equal(isGiftCardOnlyOrder(alone), true)
  assert.equal(orderSplit(alone).goods.toString(), '0')
  assert.equal(orderSplit(alone).giftCards.toString(), '25')

  // Refunding the whole mixed order, stated including VAT: the card goes back as it stands, the goods excluding VAT.
  const facts = refundOrderFacts(mixed)
  const line = (salesOrderLineId: string, totalBase: number) => ({ salesOrderLineId, totalBase, totalForeign: totalBase, productId: null, lineKind: 'sale' })
  const whole = splitRefund({ totalBase: 133, totalsBasis: 'GROSS', lines: [line('goods', 108), line('card', 25)] }, facts)
  assert.equal(whole.giftCards.toString(), '25')
  assert.equal(whole.goods.toString(), '90')
  const cardOnly = splitRefund({ totalBase: 25, totalsBasis: 'GROSS', lines: [line('card', 25)] }, facts)
  assert.equal(cardOnly.giftCards.toString(), '25')
  assert.equal(cardOnly.goods.toString(), '0')
  assert.equal(cardOnly.unconverted.toString(), '0')
})

test('the shop date wins, and the date IMS holds is used only without it', () => {
  const createdAt = new Date('2026-12-19T10:00:00Z')
  const shop = new Date('2026-03-01T10:00:00Z')
  assert.equal(orderDate({ externalCreatedAt: shop, createdAt }), shop)
  assert.equal(orderDate({ externalCreatedAt: null, createdAt }), createdAt)
  assert.equal(refundDate({ shopRefundedAt: shop, refundedAt: createdAt }), shop)
  assert.equal(refundDate({ shopRefundedAt: null, refundedAt: createdAt }), createdAt)
  const range = { gte: shop, lt: createdAt }
  assert.deepEqual(orderDateClause(range), { OR: [{ externalCreatedAt: range }, { externalCreatedAt: null, createdAt: range }] })
  assert.deepEqual(refundDateClause(range), { OR: [{ shopRefundedAt: range }, { shopRefundedAt: null, refundedAt: range }] })
})

test("the shop's refund time is read as UTC, and an absent or unreadable one is nothing", () => {
  assert.equal(shopRefundInstant({ date_created_gmt: '2026-12-01T23:30:00' })?.toISOString(), '2026-12-01T23:30:00.000Z')
  assert.equal(shopRefundInstant({ date_created_gmt: '' }), null)
  assert.equal(shopRefundInstant({ date_created_gmt: 'not a date' }), null)
})

test('a refund of the whole order takes each line its own VAT, and shares out nothing it cannot', () => {
  // 100 + 20 VAT, 20 zero-rated and 10 of zero-rated shipping.
  const lines = [{ ...goods, id: 'a', taxBase: 20 }, { ...goods, id: 'b', totalBase: 20, taxBase: 0 }]
  const order = { totalBase: 150, taxBase: 20, shippingBase: 10, fxRateToBase: 1, lines, storeCreditForeign: 0, storeCreditAssessment: null }
  const line = (salesOrderLineId: string | null, totalBase: number, lineKind = 'sale') => ({ salesOrderLineId, totalBase, productId: salesOrderLineId ? 'p1' : null, lineKind })
  const refund = { totalBase: 150, totalsBasis: 'GROSS', lines: [line('a', 120), line('b', 20), line(null, 10, 'shipping')] }
  const own = allocateRefund(refund, refundOrderFacts(order))
  assert.deepEqual(own.lines.map((share) => [share.amount.toString(), share.unconverted.toString()]), [['100', '0'], ['20', '0'], ['10', '0']])
  // The same from excluding to including VAT.
  const gross = allocateRefund({ totalBase: 130, totalsBasis: 'NET', lines: [line('a', 100), line('b', 20), line(null, 10, 'shipping')] }, refundOrderFacts(order), 'GROSS')
  assert.deepEqual(gross.lines.map((share) => share.amount.toString()), ['120', '20', '10'])

  // One line of unknown VAT is what is left of the order.
  const one = allocateRefund({ ...refund, lines: [line('a', 120), line('b', 20), line(null, 10, 'sale')] }, refundOrderFacts(order))
  assert.deepEqual(one.lines.map((share) => share.amount.toString()), ['100', '20', '10'])

  // Two lines of unknown VAT, both goods: neither has a share, and together they are exact.
  const goodsOnly = { ...order, totalBase: 140, shippingBase: 0, lines: lines.map((l) => ({ ...l, taxBase: null })) }
  const two = { totalBase: 140, totalsBasis: 'GROSS', lines: [line('a', 120), line('b', 20)] }
  const unknown = allocateRefund(two, refundOrderFacts(goodsOnly))
  assert.deepEqual(unknown.lines.map((share) => [share.amount.toString(), share.unconverted.toString()]), [['0', '120'], ['0', '20']])
  const split = splitRefund(two, refundOrderFacts(goodsOnly))
  assert.equal(split.goods.toString(), '120')
  assert.equal(split.unconverted.toString(), '0')

  // Goods and shipping both unknown: nothing says how much of the credit is goods.
  const blind = splitRefund(refund, refundOrderFacts({ ...order, lines: lines.map((l) => ({ ...l, taxBase: null })) }))
  assert.equal(blind.goods.toString(), '0')
  assert.equal(blind.unconverted.toString(), '150')

  // Stored rates that do not add back to the order total are not used.
  const off = allocateRefund(two, refundOrderFacts({ ...goodsOnly, lines: [{ ...lines[0]!, taxBase: 5 }, { ...lines[1]!, taxBase: 0 }] }))
  assert.deepEqual(off.lines.map((share) => share.unconverted.toString()), ['120', '20'])
})

test('a refund of the whole order at one rate is shared out by value, as before', () => {
  const order = { totalBase: 180, taxBase: 30, shippingBase: 0, fxRateToBase: 1, storeCreditForeign: 0, storeCreditAssessment: null, lines: [{ ...goods, id: 'a', taxBase: 20 }, { ...goods, id: 'b', totalBase: 50, taxBase: 10 }] }
  const line = (totalBase: number) => ({ productId: 'p1', salesOrderLineId: null, totalBase, lineKind: 'sale' })
  const whole = allocateRefund({ totalBase: 180, totalsBasis: 'GROSS', lines: [line(120), line(60)] }, refundOrderFacts(order))
  assert.deepEqual(whole.lines.map((share) => share.amount.toString()), ['100', '50'])
})

test('a full refund of an order partly paid with store credit is converted: the credit is part of what was sold', () => {
  const order = { totalBase: 70, taxBase: 20, shippingBase: 0, fxRateToBase: 1, lines: [{ ...goods, id: 'goods', totalBase: 100 }], storeCreditForeign: 50, storeCreditAssessment: 'ASSESSED' }
  const refund = { totalBase: 120, totalsBasis: 'GROSS', lines: [{ salesOrderLineId: 'goods', totalBase: 120, productId: null, lineKind: 'sale' }] }
  const split = splitRefund(refund, refundOrderFacts(order))
  assert.equal(split.goods.toString(), '100')
  assert.equal(split.unconverted.toString(), '0')
  // Credit that does not count (never assessed) is not part of the order, so the same refund is not the whole of it.
  const unassessed = splitRefund(refund, refundOrderFacts({ ...order, storeCreditAssessment: null }))
  assert.equal(unassessed.unconverted.toString(), '120')
})
