/**
 * Money faults of return cases: what goodwill and units may claim together, a single part of a kit, an order with a discount, and
 * claims that have to stay payable. Prices are 10 a unit and a unit costs 4.
 */
import './scratch-database-setup'
import './no-warehouse-connected'

import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'

import { mockRequestEnvironment, withCaseRefunds, RUN, type CaseRefundWorld } from './return-case-refund-fixtures'

mockRequestEnvironment()
const skip = !RUN
const n = (value: unknown) => Number(value ?? 0)
const r2 = (value: number) => Math.round(value * 100) / 100
const five = { lines: [5], layers: [{ wh: 'A' as const, qty: 5, cost: 4 }] }
const two = { lines: [5, 5], layers: [{ wh: 'A' as const, qty: 10, cost: 4 }] }
const goodwill = (value: number) => ({ amounts: [{ kind: 'GOODWILL' as const, agreedNet: value }] })

const request = async (w: CaseRefundWorld, qty: number, extra: { amounts?: Array<{ kind: 'GOODWILL' | 'SHIPPING'; agreedNet: number; salesOrderLineId?: string | null }> } = {}) => {
  const service = await import('@/lib/domain/returns/service')
  return (await service.openReturnCase(
    { orderId: w.s.orderId, kind: 'RETURN', idempotencyKey: randomUUID(), lines: qty > 0 ? [{ salesOrderLineId: w.lines[0]!, qty }] : [], amounts: extra.amounts },
    'SUPPORT', new Date(), w.db,
  )).id
}
/** Requests the refund of a case, posts it, and says what it came to without VAT. */
const refundOf = async (w: CaseRefundWorld, caseId: string, how: Record<string, unknown> = {}) => {
  const made = await w.request(caseId, how)
  await w.post()
  return r2(n((await w.db.salesOrderRefund.findUniqueOrThrow({ where: { id: made.refundId }, select: { totalForeign: true } })).totalForeign))
}

test('goodwill without a line and units together stay within what the items were paid', { skip }, async () => {
  // 5 units of 10 with 25 off the order and 10 shipping: the items were paid 25.
  for (const first of ['goodwill', 'units'] as const) {
    await withCaseRefunds({ ...five, discount: 25, shipping: 10 }, async (w) => {
      await w.batch()
      const open = (which: 'goodwill' | 'units', value: number) => (which === 'units' ? w.open('CANCEL', value) : w.open('CANCEL', 0, goodwill(value)))
      const second = first === 'goodwill' ? 'units' : 'goodwill'
      await open(first, first === 'units' ? 3 : 20)
      await assert.rejects(() => open(second, second === 'units' ? 3 : 20), /left to refund on the items of this order/, first)
      assert.equal(await w.db.returnCase.count({ where: { orderId: w.s.orderId } }), 1)
    })
  }
  // Within the items' money both are accepted, and each gets what was approved, whichever is paid first.
  for (const first of ['goodwill', 'units'] as const) {
    await withCaseRefunds({ ...five, discount: 25, shipping: 10 }, async (w) => {
      await w.batch()
      const units = await w.open('CANCEL', 3)
      const money = await w.open('CANCEL', 0, goodwill(10))
      const got: Record<string, number> = {}
      for (const which of first === 'units' ? ['units', 'money'] : ['money', 'units']) got[which] = await refundOf(w, which === 'units' ? units : money)
      assert.deepEqual(got, { units: 15, money: 10 }, `${first} first`)
    })
  }
})

test('goodwill is spread over money no other case claims, so units claimed before it are paid in full', { skip }, async () => {
  await withCaseRefunds(two, async (w) => {
    await w.batch()
    const units = await w.open('CANCEL', 5)
    const money = await w.open('CANCEL', 0, goodwill(30))
    assert.equal(await refundOf(w, money), 30)
    assert.equal(await refundOf(w, units), 50)
  })
})

test('shipping claims of several cases together stay within the shipping', { skip }, async () => {
  await withCaseRefunds({ ...five, shipping: 10 }, async (w) => {
    await w.batch()
    const shipping = (value: number) => request(w, 0, { amounts: [{ kind: 'SHIPPING', agreedNet: value }] })
    await shipping(6)
    await assert.rejects(() => shipping(6), /Only 4\.00 GBP without VAT of the shipping is left to claim/)
    await shipping(4)
  })
})

test('claims that add up to the whole order can be requested once the unsent goods are sent', { skip }, async () => {
  await withCaseRefunds(five, async (w) => {
    await w.batch()
    const money = await w.open('CANCEL', 0, goodwill(50))
    await assert.rejects(() => w.request(money), /or request this refund after they have been sent/)
    await w.ship([5])
    await w.batch()
    assert.equal(await refundOf(w, money), 50)
  })
})

// A kit line: one kit is part A once and part B twice, and sells for 10.
const kits = (count: number) => ({ lines: [count], layers: [{ wh: 'A' as const, qty: count, cost: 4 }], kit: true })

/** All the kits sent and booked in the books, with the two part ids and ways to claim and approve single parts. */
async function sentKits(w: CaseRefundWorld, count: number) {
  await w.batch()
  await w.ship([count])
  await w.batch()
  const service = await import('@/lib/domain/returns/service')
  const line = await w.db.salesOrderLine.findUniqueOrThrow({ where: { id: w.lines[0]! }, select: { productId: true } })
  const parts = (await w.db.productComponent.findMany({ where: { productId: line.productId! }, orderBy: { qty: 'asc' }, select: { componentId: true } })).map((row) => row.componentId)
  const open = async (part: number, qty: number) => (await service.openReturnCase(
    { orderId: w.s.orderId, kind: 'RETURN', idempotencyKey: randomUUID(), lines: [{ salesOrderLineId: w.lines[0]!, qty, componentProductId: parts[part]! }] },
    'SUPPORT', new Date(), w.db,
  )).id
  const approve = async (caseId: string, agreedNet?: number) => {
    const row = await w.db.returnCaseLine.findFirstOrThrow({ where: { caseId }, select: { id: true } })
    await service.approveReturnCase(caseId, { actorId: null, lines: [{ caseLineId: row.id, route: 'RETURN', ...(agreedNet === undefined ? {} : { agreedNet }) }] }, new Date(), w.db)
  }
  return { open, approve }
}
const early = { payBeforeGoods: { reason: 'agreed' } }
const stageOf = async (w: CaseRefundWorld, caseId: string) => (await w.db.returnCase.findUniqueOrThrow({ where: { id: caseId }, select: { stage: true } })).stage

test('a single part of a kit is approved only with an amount, and is paid that amount, not the price of a kit', { skip }, async () => {
  await withCaseRefunds(kits(1), async (w) => {
    const { open, approve } = await sentKits(w, 1)
    const first = await open(0, 1)
    await assert.rejects(() => approve(first), /amount to pay for the single part/)
    await approve(first, 4)
    // The second part of the same kit is still paid, at its own agreed amount.
    const second = await open(1, 2)
    await approve(second, 6)
    assert.equal(await refundOf(w, first, early), 4)
    assert.equal(await refundOf(w, second, early), 6)
  })
})

test('claims of single parts count as the kits they break, not as one kit each, for a refund made on the order', { skip }, async () => {
  await withCaseRefunds(kits(2), async (w) => {
    const { open, approve } = await sentKits(w, 2)
    for (const part of [0, 1]) await approve(await open(part, 1), 2)
    // One kit is broken into; the other and 16 of the money are free.
    const { accountingSettings } = await import('./shop-refund-fixtures')
    const made = await w.rig.createSalesOrderRefund(w.db, {
      orderId: w.s.orderId, lines: [{ lineId: w.lines[0]!, productId: w.s.productId, description: 'kit', qty: 1, totalBase: 10 }], reason: 'Customer refund',
      creditNotePrefix: `P${randomUUID().slice(0, 6)}-`, deriveSaleLineNetsFromStoredBalance: true, accountingSettings, activeAccountingConnector: 'xero',
    })
    assert.equal(made.success, true, made.success ? '' : made.error)
    assert.equal((await w.refunds()).length, 1)
  })
})

test('parts paid back do not count as kits: the other whole kit is still paid in full', { skip }, async () => {
  await withCaseRefunds(kits(2), async (w) => {
    const { open, approve } = await sentKits(w, 2)
    const part = await open(1, 2)
    await approve(part, 6)
    assert.equal(await refundOf(w, part, early), 6)
    const whole = await w.open('RETURN', 1)
    assert.equal(await refundOf(w, whole, early), 10)
  })
})

test('an undecided claim of a single part claims no money, so goodwill up to the order is still open', { skip }, async () => {
  await withCaseRefunds(kits(1), async (w) => {
    const { open } = await sentKits(w, 1)
    await open(0, 1)
    await w.open('CANCEL', 0, goodwill(10))
    assert.equal(await w.db.returnCase.count({ where: { orderId: w.s.orderId } }), 2)
  })
})

test('agreed amounts on a discounted order are paid to the penny, and the claims after them in full', { skip }, async () => {
  // 5 units of 10 with 25 off: 2 units agreed at 8, then 3 units at half price.
  await withCaseRefunds({ ...five, discount: 25, vat: 0.2 }, async (w) => {
    await w.batch()
    const service = await import('@/lib/domain/returns/service')
    const agreed = await request(w, 2)
    const line = await w.db.returnCaseLine.findFirstOrThrow({ where: { caseId: agreed }, select: { id: true } })
    await service.approveReturnCase(agreed, { actorId: null, lines: [{ caseLineId: line.id, route: 'CANCEL', agreedNet: 8 }] }, new Date(), w.db)
    assert.equal(await refundOf(w, agreed), 8)
    assert.equal(await refundOf(w, await w.open('CANCEL', 3)), 15)
  })
})

test('"the rest follows" carries the rest of the order discount with it: sales, discount and VAT come out as one refund would', { skip }, async () => {
  for (const vat of [0, 0.2]) {
    await withCaseRefunds({ ...five, discount: 25, vat }, async (w) => {
      await w.batch()
      // 4 units: 40 at their price, 20 off. The shop pays 12 of the 20 net.
      const caseId = await w.open('CANCEL', 4)
      const { refundId } = await w.request(caseId)
      await w.post()
      const { markCaseRefundPaid } = await import('@/lib/domain/returns/case-refund-payment')
      const orderNumber = Number.parseInt(randomUUID().replace(/\D/g, '').padEnd(8, '1').slice(0, 8), 10)
      await w.db.shoppingOrderLink.create({ data: { orderId: w.s.orderId, connector: 'woocommerce', externalOrderId: String(orderNumber) } })
      const { syncWcRefund } = await import('@/lib/connectors/woocommerce/sync/refund-sync')
      const at = `${new Date().toISOString().slice(0, 10)}T10:00:00`
      const gross = r2(12 * (1 + vat))
      try {
        await syncWcRefund(orderNumber, { id: 1_000_000 + Math.floor(Math.random() * 900_000_000), parent_id: 1, date_created: at, date_created_gmt: at, amount: gross.toFixed(2), reason: '', refunded_by: 1, refunded_payment: true, meta_data: [], line_items: [], shipping_lines: [], fee_lines: [] } as never, { db: w.db as never })
        const { readCaseShopPayments } = await import('@/lib/domain/returns/case-shop-payment-view')
        const [payment] = await readCaseShopPayments(w.db as never, w.s.orderId, caseId)
        const { answerCaseShopPayment } = await import('@/lib/domain/returns/case-shop-payment')
        await answerCaseShopPayment(w.db as never, { actorId: null, caseId, parkId: payment!.parkId, refundId, answer: 'REST_FOLLOWS' })
        await w.post()
      } finally {
        await w.db.shoppingSyncLog.deleteMany({ where: { entityId: w.s.orderId } })
      }
      const refunds = await w.refunds()
      const figures = refunds.map((refund) => {
        const of = (kind: string) => r2(refund.lines.filter((row) => row.lineKind === kind).reduce((sum, row) => sum + n(row.totalForeign), 0))
        return { sale: of('sale'), discount: of('discount'), total: r2(n(refund.totalForeign)) }
      })
      assert.deepEqual(figures, [{ sale: 24, discount: -12, total: 12 }, { sale: 16, discount: -8, total: 8 }], `vat ${vat}`)
      const rest = refunds[1]!
      await markCaseRefundPaid({ caseId, refundId: rest.id, day: new Date().toISOString().slice(0, 10), reference: 'bank 2', actorId: null, paidIn: 'BANK' })
      await w.post()
      const paid = await w.db.salesOrderRefund.findMany({ where: { orderId: w.s.orderId, deletedAt: null }, select: { paidGrossForeign: true } })
      assert.equal(r2(paid.reduce((sum, row) => sum + n(row.paidGrossForeign), 0)), r2(20 * (1 + vat)))
      // Its credit note: sales at the items' price and the discount account for its share, both at the order's VAT.
      const note = await w.db.accountingSyncLog.findFirstOrThrow({ where: { referenceId: rest.id, type: 'CREDIT_NOTE' }, select: { payload: true } })
      assert.deepEqual(
        (note.payload as { lines: Array<{ accountCode: string; unitAmount: number; taxRatePosted: number }> }).lines.map((row) => [row.accountCode, row.unitAmount, row.taxRatePosted]),
        [['4000', 16, vat], ['4020', -8, vat]],
      )
      // The last unit, with the discount that is left for it.
      assert.equal(await refundOf(w, await w.open('CANCEL', 1)), 5)
    })
  }
})
