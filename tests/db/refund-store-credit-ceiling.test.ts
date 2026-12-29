import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { config } from 'dotenv'

/**
 * STORE CREDIT COUNTS IN WHAT CAN BE REFUNDED, against a real Postgres, with the options an operator's refund runs under.
 * An order stores what was paid in money as its total, and its VAT on the whole of the goods, so an order of 60 paid 45 in money and 15 with
 * store credit holds total 45, VAT 10 and credit 15: its credit notes may come to 50 net, and only 45 of the 60 is money.
 * Gated on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1: tests/db/refund-store-credit-ceiling.test.ts would have been skipped.')
}

async function load() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
  const { db } = await import('../../lib/db')
  const { Prisma } = await import('../../app/generated/prisma/client')
  const { createSalesOrderRefund } = await import('../../lib/domain/sales/refund-service')
  const { refundSafeguards } = await import('../../lib/domain/sales/refund-target-balances')
  return { db, Prisma, createSalesOrderRefund, refundSafeguards }
}

type OrderSpec = {
  qty?: number; net?: string; currency?: string; fx?: number
  assessment?: 'ASSESSED' | 'REVIEW_REQUIRED' | null; shop?: boolean
}

/** Total 45, VAT 10 and store credit 15, one line of 50.00 net at 20 %. */
async function scenario(t: { after: (fn: () => Promise<void>) => void }) {
  const deps = await load()
  const { db, Prisma, createSalesOrderRefund, refundSafeguards } = deps
  const sfx = randomUUID().slice(0, 8)
  const orderIds: string[] = []
  const rate = await db.taxRate.create({ data: { name: `SC-${sfx}`, rate: '0.2', accountingTaxType: `SC-${sfx}`, countryCode: 'ZZ' }, select: { id: true, name: true } })
  t.after(async () => {
    for (const orderId of orderIds) {
      await db.wmsOperatorTask.deleteMany({ where: { orderId } }).catch(() => {})
      await db.payment.deleteMany({ where: { orderId } }).catch(() => {})
      await db.shoppingOrderLink.deleteMany({ where: { orderId } }).catch(() => {})
      await db.accountingSyncLog.deleteMany({ where: { referenceId: orderId } }).catch(() => {})
      await db.activityLog.deleteMany({ where: { entityId: orderId } }).catch(() => {})
      await db.salesOrderRefundLine.deleteMany({ where: { refund: { orderId } } }).catch(() => {})
      await db.salesOrderRefund.deleteMany({ where: { orderId } }).catch(() => {})
      await db.salesOrderLine.deleteMany({ where: { orderId } }).catch(() => {})
      await db.salesOrder.delete({ where: { id: orderId } }).catch(() => {})
    }
    await db.taxRate.delete({ where: { id: rate.id } }).catch(() => {})
  })

  const D = (v: string | number) => new Prisma.Decimal(v)
  const order = async (spec: OrderSpec = {}) => {
    const fx = spec.fx ?? 1
    const qty = spec.qty ?? 1
    const net = spec.net ?? '50'
    const base = (v: string | number) => D(v).div(fx).toDecimalPlaces(4)
    const created = await db.salesOrder.create({
      data: {
        orderNumber: `SC-${randomUUID().slice(0, 8)}`, status: 'SHIPPED', currency: spec.currency ?? 'GBP', fxRateToBase: D(fx), pricesIncludeVat: false,
        taxRateName: rate.name, taxRatePercent: D('0.2'),
        subtotalForeign: D(35), subtotalBase: base(35), taxForeign: D(10), taxBase: base(10), totalForeign: D(45), totalBase: base(45),
        storeCreditForeign: D(15), storeCreditAssessment: spec.assessment === undefined ? 'ASSESSED' : spec.assessment,
        lines: {
          create: [{
            description: 'Widget', qty: D(qty), unitPriceForeign: D(net).div(qty), unitPriceBase: base(net).div(qty),
            totalForeign: D(net), totalBase: base(net), taxForeign: D(10), taxBase: base(10), taxRateId: rate.id,
          }],
        },
        ...(spec.shop ? { shoppingLinks: { create: { connector: 'woocommerce', externalOrderId: `wc-${randomUUID()}` } } } : {}),
      },
      select: { id: true, lines: { select: { id: true } } },
    })
    orderIds.push(created.id)
    return { id: created.id, lineId: created.lines[0]!.id }
  }

  const refund = (o: { id: string; lineId: string }, qty: number) => createSalesOrderRefund(db, {
    orderId: o.id,
    // The stated money is a preview only: the server cuts each line from what it has left.
    lines: [{ lineId: o.lineId, productId: null, description: 'Widget', qty, totalForeign: 0, totalBase: 0, lineKind: 'sale' as const }],
    reason: 'store credit', creditNotePrefix: `CNSC${sfx}-`, ...refundSafeguards({ isInternal: false }),
  })
  const accept = async (o: { id: string; lineId: string }, qty: number) => {
    const result = await refund(o, qty)
    assert.equal(result.success, true, result.success ? '' : result.error)
  }
  const state = async (orderId: string) => {
    const rows = await db.salesOrderRefundLine.findMany({ where: { refund: { orderId, deletedAt: null } }, select: { totalForeign: true } })
    const order = await db.salesOrder.findUniqueOrThrow({ where: { id: orderId }, select: { refundStatus: true } })
    return { net: rows.reduce((sum, r) => sum.add(r.totalForeign), D(0)).toFixed(2), refundStatus: order.refundStatus }
  }
  const tasks = (orderId: string) => db.wmsOperatorTask.findMany({ where: { orderId, reason: 'SHOP_REFUND_DUE' }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], select: { queryText: true, payload: true } })
  return { ...deps, order, refund, accept, state, tasks }
}

test('[db] the whole line of an order partly paid with store credit is refunded, 50.00 net, and the order is fully refunded', { skip }, async (t) => {
  const s = await scenario(t)
  const o = await s.order()
  await s.accept(o, 1)
  assert.deepEqual(await s.state(o.id), { net: '50.00', refundStatus: 'FULL' })
})

test('[db] the money paid is only part of it: 35 net is partly refunded, and the rest then makes it full', { skip }, async (t) => {
  const s = await scenario(t)
  const o = await s.order({ qty: 10 })
  await s.accept(o, 7)
  assert.deepEqual(await s.state(o.id), { net: '35.00', refundStatus: 'PARTIAL' })
  await s.accept(o, 3)
  assert.deepEqual(await s.state(o.id), { net: '50.00', refundStatus: 'FULL' })
})

test('[db] 50.02 net is refused on an order whose credit notes may come to 50.00', { skip }, async (t) => {
  const s = await scenario(t)
  const o = await s.order({ net: '50.02' })
  const result = await s.refund(o, 1)
  assert.equal(result.success, false)
  assert.match(result.success ? '' : result.error, /exceed/i)
})

test('[db] the same order in EUR at 1.15', { skip }, async (t) => {
  const s = await scenario(t)
  const o = await s.order({ currency: 'EUR', fx: 1.15 })
  await s.accept(o, 1)
  assert.deepEqual(await s.state(o.id), { net: '50.00', refundStatus: 'FULL' })
})

for (const assessment of ['REVIEW_REQUIRED', null] as const) {
  test(`[db] store credit that is ${assessment === null ? 'never assessed' : 'held for review'} keeps the lower ceiling and the refusal says why`, { skip }, async (t) => {
    const s = await scenario(t)
    const o = await s.order({ qty: 10, assessment })
    const whole = await s.refund(o, 10)
    assert.equal(whole.success, false)
    assert.match(whole.success ? '' : whole.error, /store credit of 15\.00 GBP is not counted/)
    await s.accept(o, 7)
    assert.deepEqual(await s.state(o.id), { net: '35.00', refundStatus: 'FULL' })
  })
}

test('[db] the shop task asks for money up to what was paid and says the rest is store credit', { skip }, async (t) => {
  const s = await scenario(t)
  const o = await s.order({ qty: 10, shop: true })
  await s.accept(o, 7) // 42.00 gross, all money
  await s.accept(o, 1) // 6.00 gross: 3.00 money left, 3.00 store credit
  await s.accept(o, 2) // 12.00 gross: no money left
  const [first, second, third] = await s.tasks(o.id)
  const figures = (task: { payload: unknown }) => {
    const { grossForeign, moneyForeign, storeCreditForeign } = (task.payload as { shopRefund: Record<string, string | undefined> }).shopRefund
    return [grossForeign, moneyForeign, storeCreditForeign]
  }
  assert.deepEqual(figures(first!), ['42.00', undefined, undefined])
  assert.deepEqual(figures(second!), ['6.00', '3.00', '3.00'])
  assert.deepEqual(figures(third!), ['12.00', '0.00', '12.00'])
  assert.match(second!.queryText, /Do NOT pay more than 3\.00 GBP in money/)
  assert.match(third!.queryText, /Do NOT refund money/)
})

const shopFigures = (task: { payload: unknown }) => {
  const { moneyForeign, storeCreditForeign } = (task.payload as { shopRefund: Record<string, string | undefined> }).shopRefund
  return [moneyForeign, storeCreditForeign]
}

test('[db] when one waiting refund is paid with more than was asked, the other open tasks ask for less money', { skip }, async (t) => {
  const s = await scenario(t)
  const { reviseShopRefundTask } = await import('../../lib/domain/sales/shop-refund-tasks')
  const o = await s.order({ qty: 10, shop: true })
  await s.accept(o, 7) // 42.00
  await s.accept(o, 1) // 6.00: 3.00 money, 3.00 credit
  const [first] = await s.db.salesOrderRefund.findMany({ where: { orderId: o.id }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], select: { id: true } })
  await s.db.salesOrderRefund.update({ where: { id: first!.id }, data: { paidGrossForeign: 45 } })
  await reviseShopRefundTask(s.db, { refundId: first!.id, postedCodes: null, paidGross: new s.Prisma.Decimal(45) })
  const [, second] = await s.tasks(o.id)
  assert.deepEqual(shopFigures(second!), ['0.00', '6.00'])
  assert.match(second!.queryText, /Do NOT refund money/)
})

test('[db] a refund IMS cannot price with VAT still says that part was store credit and the most money that can go back', { skip }, async (t) => {
  const s = await scenario(t)
  const { raiseShopRefundTask } = await import('../../lib/domain/sales/shop-refund-tasks')
  const o = await s.order({ shop: true })
  await raiseShopRefundTask(s.db, {
    orderId: o.id, orderNumber: 'SC-unpriced', refundId: `unpriced-${o.id}`, creditNoteNumber: null, currency: 'GBP',
    lines: [{ totalForeign: 40, qty: 1, accountingTaxType: 'NO-SUCH-CODE' }],
  })
  const [task] = await s.tasks(o.id)
  assert.match(task!.queryText, /store credit/)
  assert.match(task!.queryText, /no more than 45\.00 GBP in money/)
})

test('[db] money a later refund has already paid is taken off what an earlier open task asks for', { skip }, async (t) => {
  const s = await scenario(t)
  const { readOrderStoreCredit } = await import('../../lib/domain/sales/refund-money-split')
  const o = await s.order({ qty: 10, shop: true })
  await s.accept(o, 7) // 42.00, asked first, not paid yet: all money
  const [first] = await s.db.salesOrderRefund.findMany({ where: { orderId: o.id }, select: { id: true } })
  // The shop's own refund of 3 units (18.00), already paid there.
  const paid = await s.createSalesOrderRefund(s.db, {
    orderId: o.id, lines: [{ lineId: o.lineId, productId: null, description: 'Widget', qty: 3, totalForeign: 15, totalBase: 15, lineKind: 'sale' as const }],
    reason: 'shop', externalRefundId: Math.floor(Math.random() * 1_000_000_000) + 1, shopRefundAmountForeign: 18, creditNotePrefix: `CNSX${o.id.slice(-6)}-`, ...s.refundSafeguards({ isInternal: false }),
  })
  assert.equal(paid.success, true, paid.success ? '' : paid.error)
  assert.equal((await readOrderStoreCredit(s.db, o.id, first!.id))!.moneyLeft.toFixed(2), '27.00')
  const [task] = await s.tasks(o.id)
  assert.deepEqual(shopFigures(task!), ['27.00', '15.00'])
})

test('[db] a partly paid earlier refund still reserves all it asks for, so the open tasks never ask for more money than was paid', { skip }, async (t) => {
  const s = await scenario(t)
  const o = await s.order({ qty: 10, shop: true })
  await s.accept(o, 7) // 42.00
  const [first] = await s.db.salesOrderRefund.findMany({ where: { orderId: o.id }, select: { id: true } })
  await s.db.payment.create({ data: { orderId: o.id, refundId: first!.id, amount: 10, currency: 'GBP', paidAt: new Date() } })
  await s.accept(o, 3) // 18.00
  const [, second] = await s.tasks(o.id)
  assert.deepEqual(shopFigures(second!), ['3.00', '15.00'])
})

/** A person confirms that a parked WooCommerce refund of `amount` is the payment of the refund `refundId`. */
async function confirmParked(s: Awaited<ReturnType<typeof scenario>>, orderId: string, refundId: string, amount: number) {
  const { confirmShopRefundSettlement } = await import('../../lib/domain/sales/shop-refund-tasks')
  const result = await s.db.$transaction((tx) => confirmShopRefundSettlement(tx, {
    orderId, orderCurrency: 'GBP', imsRefundId: refundId, wcRefundId: Math.floor(Math.random() * 1_000_000_000) + 1,
    amountForeign: new s.Prisma.Decimal(amount), userId: 'test',
  }))
  assert.equal(result.ok, true, result.ok ? '' : result.error)
}
const refundsOf = (s: Awaited<ReturnType<typeof scenario>>, orderId: string) =>
  s.db.salesOrderRefund.findMany({ where: { orderId }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], select: { id: true, paidGrossForeign: true } })

test('[db] the money share confirmed for a parked shop refund is what counts as paid: an earlier open refund still asks for money only', { skip }, async (t) => {
  const s = await scenario(t)
  const { readOrderStoreCredit } = await import('../../lib/domain/sales/refund-money-split')
  const o = await s.order({ qty: 10, shop: true })
  await s.accept(o, 5) // A: 30.00, all money
  await s.accept(o, 5) // B: 30.00: 15.00 money, 15.00 store credit
  const [a, b] = await refundsOf(s, o.id)
  assert.deepEqual(shopFigures((await s.tasks(o.id))[1]!), ['15.00', '15.00'])
  await confirmParked(s, o.id, b!.id, 15)
  assert.deepEqual(shopFigures((await s.tasks(o.id))[0]!), [undefined, undefined])
  assert.equal((await readOrderStoreCredit(s.db, o.id, a!.id))!.moneyLeft.toFixed(2), '30.00')
})

test('[db] after the money share is confirmed, a payment on another refund is judged against that money, not the whole credit note', { skip }, async (t) => {
  const s = await scenario(t)
  const { readRefundMoneyPaidBack } = await import('../../lib/domain/sales/refund-money-split')
  const o = await s.order({ qty: 10, shop: true })
  await s.accept(o, 5) // A: 30.00
  await s.accept(o, 4) // B: 24.00: 15.00 money, 9.00 store credit
  const [a, b] = await refundsOf(s, o.id)
  await confirmParked(s, o.id, b!.id, 15)
  // What recording a payment of 25.00 on A checks against the 45.00 paid for the order.
  assert.equal((await readRefundMoneyPaidBack(s.db, o.id, { refundId: a!.id, amount: 25 })).toFixed(2), '40.00')
})

test('[db] confirming a shop refund where no store credit counts records no paid amount', { skip }, async (t) => {
  const s = await scenario(t)
  const o = await s.order({ qty: 10, shop: true, assessment: 'REVIEW_REQUIRED' })
  await s.accept(o, 5)
  const [a] = await refundsOf(s, o.id)
  await confirmParked(s, o.id, a!.id, 30)
  assert.equal((await refundsOf(s, o.id))[0]!.paidGrossForeign, null)
})

test('[db] a shop refund that states no amount is parked where store credit counts, and recorded as before where it does not', { skip }, async (t) => {
  const s = await scenario(t)
  const noAmount = (o: { id: string; lineId: string }) => s.createSalesOrderRefund(s.db, {
    orderId: o.id, lines: [{ lineId: o.lineId, productId: null, description: 'Widget', qty: 3, totalForeign: 15, totalBase: 15, lineKind: 'sale' as const }],
    reason: 'shop', externalRefundId: Math.floor(Math.random() * 1_000_000_000) + 1, creditNotePrefix: `CNSN${o.id.slice(-6)}-`, ...s.refundSafeguards({ isInternal: false }),
  })
  const refused = await noAmount(await s.order({ qty: 10 }))
  assert.equal(refused.success, false)
  assert.equal(refused.success ? undefined : refused.quarantine, true)
  assert.match(refused.success ? '' : refused.error, /states no amount/)
  const before = await noAmount(await s.order({ qty: 10, assessment: 'REVIEW_REQUIRED' }))
  assert.equal(before.success, true, before.success ? '' : before.error)
})

/** The order of 60 with a shipping charge: goods 40.00 and shipping 10.00 before VAT, the goods refunded first where asked. */
async function withShipping(s: Awaited<ReturnType<typeof scenario>>, spec: OrderSpec = {}) {
  const fx = spec.fx ?? 1
  const o = await s.order({ ...spec, net: '40' })
  await s.db.salesOrder.update({ where: { id: o.id }, data: { subtotalForeign: 25, subtotalBase: new s.Prisma.Decimal(25).div(fx).toDecimalPlaces(4), shippingForeign: 10, shippingBase: new s.Prisma.Decimal(10).div(fx).toDecimalPlaces(4) } })
  return o
}
async function offered(s: Awaited<ReturnType<typeof scenario>>, orderId: string) {
  const { refundLeftToOffer } = await import('../../lib/domain/sales/refund-left-to-offer')
  const order = await s.db.salesOrder.findUniqueOrThrow({ where: { id: orderId }, include: { lines: true, refunds: { where: { deletedAt: null }, include: { lines: true } } } })
  return refundLeftToOffer(order, order.refunds)
}
const shippingRefund = (s: Awaited<ReturnType<typeof scenario>>, orderId: string, net: number, fx = 1) => s.createSalesOrderRefund(s.db, {
  orderId, lines: [{ lineId: null, productId: null, description: 'Shipping', qty: 0, totalForeign: net, totalBase: Math.round((net / fx) * 10000) / 10000, lineKind: 'shipping' as const }],
  reason: 'shipping', creditNotePrefix: `CNSH${orderId.slice(-6)}-`, ...s.refundSafeguards({ isInternal: false }),
})

for (const [currency, fx] of [['GBP', 1], ['EUR', 1.15]] as const) {
  test(`[db] store credit: the shipping offered on a ${currency} order is accepted by the writer to the last penny, and a penny more is not`, { skip }, async (t) => {
    const s = await scenario(t)
    const o = await withShipping(s, { currency, fx })
    await s.accept(o, 1) // the goods, 40.00
    const { shipping } = await offered(s, o.id)
    assert.equal(shipping, 10)
    const more = await shippingRefund(s, o.id, shipping + 0.01, fx)
    assert.equal(more.success, false)
    const exact = await shippingRefund(s, o.id, shipping, fx)
    assert.equal(exact.success, true, exact.success ? '' : exact.error)
    assert.deepEqual(await s.state(o.id), { net: '50.00', refundStatus: 'FULL' })
  })
}

test('[db] an order marked fully refunded at the old ceiling offers what is left, and the refund goes through', { skip }, async (t) => {
  const s = await scenario(t)
  const o = await withShipping(s, { qty: 8 })
  await s.accept(o, 7) // 35.00, all the old ceiling allowed
  await s.db.salesOrder.update({ where: { id: o.id }, data: { refundStatus: 'FULL' } })
  assert.deepEqual(await offered(s, o.id), { shipping: 10, amountLeft: 15 })
  await s.accept(o, 1)
  const shipped = await shippingRefund(s, o.id, 10)
  assert.equal(shipped.success, true, shipped.success ? '' : shipped.error)
  assert.deepEqual(await s.state(o.id), { net: '50.00', refundStatus: 'FULL' })
  assert.deepEqual(await offered(s, o.id), { shipping: 0, amountLeft: 0 })
})

test('[db] store credit that is not assessed: no shipping is offered past the lower ceiling, and the writer refuses it', { skip }, async (t) => {
  const s = await scenario(t)
  const o = await withShipping(s, { assessment: 'REVIEW_REQUIRED' })
  const whole = await s.refund(o, 1) // 40.00 is past the 35.00 net this order may be credited
  assert.equal(whole.success, false)
  assert.deepEqual(await offered(s, o.id), { shipping: 10, amountLeft: 0 })
  const exact = await shippingRefund(s, o.id, 10)
  assert.equal(exact.success, true, exact.success ? '' : exact.error)
  assert.deepEqual(await offered(s, o.id), { shipping: 0, amountLeft: 0 })
})
