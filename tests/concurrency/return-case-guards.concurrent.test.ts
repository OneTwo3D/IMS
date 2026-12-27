/**
 * What must hold before return cases are switched on: a unit and a sum of money are claimed once, whether by a case, by two
 * cases or by a refund made beside them, also when both arrive at the same moment.
 */
import './scratch-database-setup'
import './no-warehouse-connected'

import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'

import { assertFinished, mockRequestEnvironment, withCaseRefunds, RUN, type CaseRefundWorld } from './return-case-refund-fixtures'

mockRequestEnvironment()
const skip = !RUN
const ROUNDS = 10
const one = { lines: [5], layers: [{ wh: 'A' as const, qty: 5, cost: 4 }] }
const n = (value: unknown) => Number(value ?? 0)
const goodwill = (value: number, salesOrderLineId?: string) => ({ amounts: [{ kind: 'GOODWILL' as const, agreedNet: value, salesOrderLineId }] })

/** A request somebody made: a RETURN case opened by support (units still to send, and amounts). */
const request = async (w: CaseRefundWorld, qty: number, extra: { amounts?: Array<{ kind: 'GOODWILL'; agreedNet: number; salesOrderLineId?: string | null }> } = {}) => {
  const service = await import('@/lib/domain/returns/service')
  const opened = await service.openReturnCase(
    { orderId: w.s.orderId, kind: 'RETURN', idempotencyKey: randomUUID(), lines: qty > 0 ? [{ salesOrderLineId: w.lines[0]!, qty }] : [], amounts: extra.amounts },
    'SUPPORT', new Date(), w.db,
  )
  return opened.id
}
/** An ordinary refund as the order page records it (not from a case). */
const ordinary = (w: CaseRefundWorld, qty: number) => w.s.request(qty, { inIms: true, noWarehouse: true })
const returnable = async (w: CaseRefundWorld) => (await (await import('@/lib/domain/returns/availability')).readReturnableLines(w.db as never, w.s.orderId))
  .map((line) => ({ unshipped: n(line.unshipped), shipped: n(line.shipped) }))[0]!
const caseNumber = async (w: CaseRefundWorld, id: string) => (await w.db.returnCase.findUniqueOrThrow({ where: { id }, select: { number: true } })).number
const claimedRefunds = async (w: CaseRefundWorld) => (await w.refunds()).flatMap((refund) => refund.lines).reduce((sum, line) => sum + n(line.qty), 0)

test('an undecided case holds its units against an ordinary refund; switched off it does not', { skip }, async () => {
  await withCaseRefunds(one, async (w) => {
    await w.batch()
    const caseId = await request(w, 3)
    const refused = await ordinary(w, 3)
    assert.equal(refused.success, false)
    assert.match(refused.success ? '' : refused.error, new RegExp(`Return case ${await caseNumber(w, caseId)} already claims[\\s\\S]*Approve the case and refund from it, or reject it`))
    assert.equal((await w.refunds()).length, 0)

    await w.db.setting.update({ where: { key: 'return_cases_enabled' }, data: { value: 'false' } })
    try {
      const made = await ordinary(w, 3)
      assert.equal(made.success, true, made.success ? '' : made.error)
    } finally {
      await w.db.setting.update({ where: { key: 'return_cases_enabled' }, data: { value: 'true' } })
    }
  })
})

test('a "not known" case nobody has decided holds nothing: it records goods that came, not a request', { skip }, async () => {
  await withCaseRefunds(one, async (w) => {
    await w.batch()
    const service = await import('@/lib/domain/returns/service')
    await service.openReturnCase({ orderId: w.s.orderId, kind: 'UNKNOWN', idempotencyKey: randomUUID(), lines: [{ salesOrderLineId: w.lines[0]!, qty: 5 }] }, 'SUPPORT', new Date(), w.db)
    const made = await ordinary(w, 5)
    assert.equal(made.success, true, made.success ? '' : made.error)
  })
})

test('a case and an ordinary refund of the same units at the same moment: exactly one wins', { skip, timeout: 600_000 }, async () => {
  for (let round = 0; round < ROUNDS; round++) {
    await withCaseRefunds(one, async (w) => {
      await w.batch()
      const later = async <T>(ms: number, run: () => Promise<T>) => { await new Promise((resolve) => setTimeout(resolve, ms)); return run() }
      const [opened, refunded] = await Promise.allSettled([later(round % 2 ? 15 : 0, () => request(w, 4)), later(round % 2 ? 0 : 15, () => ordinary(w, 4))])
      assert.equal(refunded!.status, 'fulfilled')
      const refundWon = refunded!.status === 'fulfilled' && (refunded as PromiseFulfilledResult<{ success: boolean }>).value.success
      assert.equal(Number(opened!.status === 'fulfilled') + Number(refundWon), 1, `round ${round}`)
      assert.equal(await claimedRefunds(w), refundWon ? 4 : 0)
      assert.equal(await w.db.returnCase.count({ where: { orderId: w.s.orderId } }), refundWon ? 0 : 1)
    })
  }
})

test('one cap for the money of an order: items, goodwill and fees of all cases, and the refunds made', { skip }, async () => {
  await withCaseRefunds(one, async (w) => {
    await w.batch()
    const line = w.lines[0]!
    // 5 units of 10: 2 units and 31 of goodwill are more than the 50 the order sold.
    await assert.rejects(() => request(w, 2, goodwill(31)), /Only 50\.00 GBP without VAT is left to refund on the items of this order/)
    await assert.rejects(() => request(w, 2, goodwill(31, line)), /for one of the items or fees/)
    const first = await request(w, 2, goodwill(20))
    await assert.rejects(async () => request(w, 0, goodwill(11)), new RegExp(`Return case ${await caseNumber(w, first)} already claims part of it`))
    await assert.rejects(() => request(w, 3, goodwill(1)), /is left to refund on the items of this order/)
    assert.equal(await w.db.returnCase.count({ where: { orderId: w.s.orderId } }), 1)
    // Changing the amounts of a case is held to the same cap.
    const second = await request(w, 0, goodwill(10))
    const { setReturnCaseAmounts } = await import('@/lib/domain/returns/service')
    await assert.rejects(() => setReturnCaseAmounts(second, { amounts: [{ kind: 'GOODWILL', agreedNet: 11 }], actorId: null }, new Date(), w.db), /is left to refund/)
    assert.deepEqual((await w.db.returnCaseAmount.findMany({ where: { caseId: second } })).map((row) => n(row.agreedNet)), [10])
  })
})

test('an order refunded in full by amount shows no units left to claim', { skip }, async () => {
  await withCaseRefunds(one, async (w) => {
    await w.batch()
    await w.ship([5])
    await w.batch()
    const money = await w.open('CANCEL', 0, goodwill(50))
    assert.deepEqual(await returnable(w), { unshipped: 0, shipped: 5 })
    await w.request(money)
    assert.deepEqual(await returnable(w), { unshipped: 0, shipped: 0 })
    await assert.rejects(() => w.open('RETURN', 1), /already been refunded in full/)
  })
})

test('approval splits a line between "do not send" and "comes back", and can set the requested way aside', { skip }, async () => {
  await withCaseRefunds(one, async (w) => {
    await w.batch()
    await w.ship([3])
    const service = await import('@/lib/domain/returns/service')
    const asked = async (qty: number) => {
      const opened = await service.openReturnCase({ orderId: w.s.orderId, kind: 'RETURN', idempotencyKey: randomUUID(), lines: [{ salesOrderLineId: w.lines[0]!, qty, requestedRoute: 'RETURN' }] }, 'SUPPORT', new Date(), w.db)
      return { id: opened.id, line: (await w.db.returnCaseLine.findFirstOrThrow({ where: { caseId: opened.id }, select: { id: true } })).id }
    }
    const rows = async (caseId: string) => (await w.db.returnCaseLine.findMany({ where: { caseId }, orderBy: { route: 'asc' }, select: { route: true, approvedQty: true } })).map((row) => [row.route, n(row.approvedQty)])
    const split = await asked(3)
    await assert.rejects(() => service.approveReturnCase(split.id, { actorId: null, lines: [{ caseLineId: split.line, cancelQty: 3 }] }, new Date(), w.db), /only 2 unit\(s\) can be "do not send"/)
    await service.approveReturnCase(split.id, { actorId: null, lines: [{ caseLineId: split.line, approvedQty: 3, cancelQty: 1 }] }, new Date(), w.db)
    assert.deepEqual((await rows(split.id)).sort(), [['CANCEL', 1], ['RETURN', 2]])
    // One unit is left to come back and one to stop. Set aside, the requested way no longer decides: approval asks which.
    const cleared = await asked(1)
    await assert.rejects(() => service.approveReturnCase(cleared.id, { actorId: null, lines: [{ caseLineId: cleared.line, route: null }] }, new Date(), w.db), /some have shipped and some have not/)
    await service.approveReturnCase(cleared.id, { actorId: null, lines: [{ caseLineId: cleared.line }] }, new Date(), w.db)
    assert.deepEqual(await rows(cleared.id), [['RETURN', 1]])
  })
})

test('goodwill on an item is allowed and carries that item\'s VAT', { skip }, async () => {
  await withCaseRefunds({ ...one, vat: 0.2 }, async (w) => {
    await w.batch()
    const money = await request(w, 0, goodwill(10, w.lines[0]!))
    const rows = await w.db.returnCaseLine.count({ where: { caseId: money } })
    const { approveReturnCase } = await import('@/lib/domain/returns/service')
    await approveReturnCase(money, { actorId: null }, new Date(), w.db)
    await w.request(money)
    const lines = await w.db.salesOrderRefundLine.findMany({ where: { refund: { orderId: w.s.orderId } }, select: { salesOrderLineId: true, totalForeign: true, postedTaxRate: true } })
    assert.deepEqual([rows, lines.map((line) => [line.salesOrderLineId, n(line.totalForeign), n(line.postedTaxRate)])], [0, [[w.lines[0], 10, 0.2]]])
  })
})

test('a short payment after the last goods left, before the nightly batch, releases only its own part; a waiting refund is not a credit note', { skip }, async () => {
  await withCaseRefunds(one, async (w) => {
    await w.batch()
    const caseId = await w.open('CANCEL', 2)
    const made = await w.request(caseId)
    await w.post()
    const customer = await w.db.customer.create({ data: { firstName: 'Time', lastName: randomUUID() }, select: { id: true } })
    await w.db.salesOrder.update({ where: { id: w.s.orderId }, data: { customerId: customer.id } })
    const { loadTimeline } = await import('@/lib/domain/crm/timeline')
    const refundKinds = async () => (await loadTimeline(w.db as never, [customer.id])).events.filter((event) => event.kind === 'CREDIT_NOTE' || event.kind === 'REFUND_REQUESTED').map((event) => event.kind)
    assert.deepEqual(await refundKinds(), ['REFUND_REQUESTED'])
    await w.ship([3])
    const { markCaseRefundPaid } = await import('@/lib/domain/returns/case-refund-payment')
    await markCaseRefundPaid({ caseId, refundId: made.refundId, day: new Date().toISOString().slice(0, 10), reference: 'bank', actorId: null, paidGross: 15 })
    await w.post()
    assert.equal(await w.refundNet('2100'), 15)
    await w.batch()
    await assertFinished(w, { sent: 3, kept: 35 }, 'paid short before the batch')
    assert.deepEqual(await refundKinds(), ['CREDIT_NOTE'])
    await w.db.salesOrder.update({ where: { id: w.s.orderId }, data: { customerId: null } })
    await w.db.customer.delete({ where: { id: customer.id } })
  })
})

test('a stop stores only the units confirmed: with less room on the line the case goes on, and room that comes back asks again', { skip }, async () => {
  await withCaseRefunds(one, async (w) => {
    await w.batch()
    // A warehouse system: nothing confirms itself.
    const connection = await w.db.wmsConnection.create({ data: { connector: 'mintsoft', label: `stop-${randomUUID()}`, active: true } })
    try {
      const caseId = await w.open('CANCEL', 3)
      const line = await w.db.returnCaseLine.findFirstOrThrow({ where: { caseId }, select: { id: true, salesOrderLineId: true } })
      // A refund that happened elsewhere takes 4 of the 5 units.
      const outside = await w.db.salesOrderRefund.create({
        data: { orderId: w.s.orderId, totalForeign: '40', totalBase: '40', totalsBasis: 'NET', lines: { create: [{ salesOrderLineId: line.salesOrderLineId, description: 'w', qty: '4', unitPriceBase: '10', totalBase: '40' }] } },
      })
      const { confirmStopped } = await import('@/lib/domain/returns/return-stop')
      const { restageReturnCase } = await import('@/lib/domain/returns/stage')
      const state = async () => ({
        stopped: n((await w.db.returnCaseLine.findUniqueOrThrow({ where: { id: line.id } })).stoppedQty),
        stage: (await w.db.returnCase.findUniqueOrThrow({ where: { id: caseId } })).stage,
      })
      await confirmStopped({ caseId, lines: [{ caseLineId: line.id, shown: 1, units: 1 }], actorId: null }, new Date(), w.db)
      const confirmed = await state()
      assert.equal(confirmed.stopped, 1)
      assert.notEqual(confirmed.stage, 'STOPPING')
      await w.db.salesOrderRefund.update({ where: { id: outside.id }, data: { deletedAt: new Date() } })
      await w.db.$transaction((tx) => restageReturnCase(tx, caseId, { code: 'refund_deleted', now: new Date() }))
      assert.deepEqual(await state(), { stopped: 1, stage: 'STOPPING' })
      await confirmStopped({ caseId, lines: [{ caseLineId: line.id, shown: 2, units: 2 }], actorId: null }, new Date(), w.db)
      assert.equal((await state()).stopped, 3)
    } finally {
      await w.db.wmsConnection.delete({ where: { id: connection.id } })
    }
  })
})

/** A refund as the order page makes it: the server cuts the line amounts and takes the order discount off (app/actions/sales.ts). */
const fromOrderPage = async (w: CaseRefundWorld, qty: number) => {
  const { accountingSettings } = await import('./shop-refund-fixtures')
  return w.rig.createSalesOrderRefund(w.db, {
    orderId: w.s.orderId, lines: [{ lineId: w.lines[0]!, productId: w.s.productId, description: 'page', qty, totalBase: qty * 10 }], reason: 'Customer refund',
    creditNotePrefix: `P${randomUUID().slice(0, 6)}-`, deriveSaleLineNetsFromStoredBalance: true, accountingSettings, activeAccountingConnector: 'xero',
  })
}

test('on a discounted order a claim counts at what was paid: the rest can be refunded, more cannot', { skip }, async () => {
  // 5 units of 10 with 25 off the order: 25 paid, 5 a unit.
  await withCaseRefunds({ ...one, discount: 25 }, async (w) => {
    await w.batch()
    await request(w, 3)
    const made = await fromOrderPage(w, 2)
    assert.equal(made.success, true, made.success ? '' : made.error)
    assert.equal((await w.refunds()).length, 1)
  })
  // Goodwill of 20 is money as paid: 5 of the 25 are left, and 2 units come to 10.
  await withCaseRefunds({ ...one, discount: 25 }, async (w) => {
    await w.batch()
    await request(w, 0, goodwill(20))
    const refused = await fromOrderPage(w, 2)
    assert.equal(refused.success, false)
    assert.match(refused.success ? '' : refused.error, /already claims some of these units or this money/)
    assert.equal((await w.refunds()).length, 0)
  })
  // 3 units (15) and goodwill 6 claim 21 of 25: 1 unit (5) is free as a unit, not as money.
  await withCaseRefunds({ ...one, discount: 25 }, async (w) => {
    await w.batch()
    await request(w, 3)
    await request(w, 0, goodwill(6))
    const refused = await fromOrderPage(w, 1)
    assert.equal(refused.success, false)
    assert.equal((await w.refunds()).length, 0)
  })
})

test('the order discount is taken off the items only, not off the shipping', { skip }, async () => {
  // Items 50 less 25, shipping 10: 3 units are 15 of the 25 paid for the items, so 10 is left for goodwill (the shipping's 10 is not).
  await withCaseRefunds({ ...one, discount: 25, shipping: 10 }, async (w) => {
    await w.batch()
    await request(w, 3)
    await assert.rejects(() => request(w, 0, goodwill(10.5)), /is left to refund on the items of this order/)
    await request(w, 0, goodwill(10))
  })
})

test('a VAT rate changed between showing and requesting refuses what was shown', { skip }, async () => {
  await withCaseRefunds({ ...one, vat: 0.2 }, async (w) => {
    await w.batch()
    const caseId = await request(w, 0, goodwill(10))
    const { approveReturnCase } = await import('@/lib/domain/returns/service')
    await approveReturnCase(caseId, { actorId: null }, new Date(), w.db)
    const { previewCaseRefund, proposalVersion, CHANGED_SINCE_SHOWN } = await import('@/lib/domain/returns/case-refund')
    const shown = await previewCaseRefund(caseId)
    const { taxRateId } = await w.db.salesOrderLine.findUniqueOrThrow({ where: { id: w.lines[0]! }, select: { taxRateId: true } })
    await w.db.taxRate.update({ where: { id: taxRateId! }, data: { rate: 0.25 } })
    const now = await previewCaseRefund(caseId)
    assert.deepEqual([shown.totalForeign, shown.grossForeign, now.totalForeign, now.grossForeign], [10, '12.00', 10, '12.50'])
    assert.notEqual(proposalVersion(shown), proposalVersion(now))
    await assert.rejects(() => w.request(caseId, { expected: proposalVersion(shown) }), new RegExp(CHANGED_SINCE_SHOWN.replace(/\./g, '\\.')))
    assert.equal((await w.refunds()).length, 0)
    // Back at the rate that was shown, the same request goes through.
    await w.db.taxRate.update({ where: { id: taxRateId! }, data: { rate: 0.2 } })
    await w.request(caseId, { expected: proposalVersion(shown) })
    assert.equal((await w.refunds()).length, 1)
  })
})

test('case refunds with VAT are rounded together: 8.42, 8.42, 8.42 and 24.74 ask 60.00 in all', { skip }, async () => {
  await withCaseRefunds({ ...one, vat: 0.2 }, async (w) => {
    await w.batch()
    // All of it sent: the last of the four gives back the rest of the order.
    await w.ship([5])
    await w.batch()
    const { approveReturnCase } = await import('@/lib/domain/returns/service')
    const { previewCaseRefund } = await import('@/lib/domain/returns/case-refund')
    const { readCaseRefundGross } = await import('@/lib/domain/sales/shop-refund-tasks')
    const ids: string[] = []
    for (const value of [8.42, 8.42, 8.42, 24.74]) {
      const id = await request(w, 0, goodwill(value))
      await approveReturnCase(id, { actorId: null }, new Date(), w.db)
      ids.push(id)
    }
    const shown: Array<string | null> = []
    const made: string[] = []
    for (const id of ids) {
      shown.push((await previewCaseRefund(id)).grossForeign)
      made.push((await w.request(id)).refundId)
      await w.post()
    }
    const asked = await readCaseRefundGross(w.db as never, made)
    const figures = made.map((id) => asked.get(id)!.toFixed(2))
    assert.deepEqual(figures, ['10.10', '10.11', '10.10', '29.69'])
    assert.deepEqual(shown, figures)
  })
})

const approveWith = async (w: CaseRefundWorld, input: { lines?: Array<{ caseLineId: string; approvedQty?: number; agreedNet?: number }>; amounts?: Array<{ kind: 'GOODWILL'; agreedNet: number }> }) =>
  w.service.approveReturnCase(w.caseId, { actorId: null, ...input }, new Date())
const undecided = async (w: CaseRefundWorld) => {
  const found = await w.db.returnCase.findUniqueOrThrow({ where: { id: w.caseId }, include: { lines: true, amounts: true } })
  return [found.decidedAt, found.amounts.length, ...found.lines.map((line) => line.agreedNet)]
}

test('goods booked in do not let stated money past the order: goodwill and agreed amounts are still capped', { skip }, async () => {
  await withCaseRefunds(one, async (w) => {
    await w.batch()
    await w.ship([5])
    await w.batch()
    await w.openCase('UNKNOWN', [3])
    await w.book(0, 3)
    // 3 units booked are 30 of the 50.
    await assert.rejects(() => approveWith(w, { amounts: [{ kind: 'GOODWILL', agreedNet: 21 }] }), /is left to refund/)
    await assert.rejects(() => approveWith(w, { lines: [{ caseLineId: w.caseLines[0]!, agreedNet: 51 }] }), /is left to refund/)
    assert.deepEqual(await undecided(w), [null, 0, null])
    await approveWith(w, { amounts: [{ kind: 'GOODWILL', agreedNet: 20 }] })
    assert.notEqual((await undecided(w))[0], null)
  })
})

test('goods booked in are approved without stated money even where other money leaves no room; an unbooked line beside them is checked', { skip }, async () => {
  await withCaseRefunds({ lines: [5, 5], layers: [{ wh: 'A' as const, qty: 10, cost: 4 }] }, async (w) => {
    await w.batch()
    await w.ship([5, 5])
    await w.batch()
    await w.openCase('UNKNOWN', [2, 2])
    await w.book(0, 2)
    // Another case states 90 of the 100.
    await request(w, 0, goodwill(90))
    await assert.rejects(() => approveWith(w, {}), /is left to refund/)
    assert.deepEqual(await undecided(w), [null, 0, null, null])
    await approveWith(w, { lines: [{ caseLineId: w.caseLines[1]!, approvedQty: 0 }] })
    assert.notEqual((await undecided(w))[0], null)
  })
})
