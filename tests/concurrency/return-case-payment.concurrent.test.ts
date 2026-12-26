/**
 * Paying a case's refund by hand, and withdrawing a request, against a real database. Prices are 10 a unit and a unit costs 4, so the books a
 * finished order must show follow from the units sent and the money kept, whatever the order of the steps.
 */
import './scratch-database-setup'

import assert from 'node:assert/strict'
import test from 'node:test'

import { mockRequestEnvironment, withCaseRefunds, RUN, type CaseRefundWorld } from './return-case-refund-fixtures'

mockRequestEnvironment()
const skip = !RUN
const one = { lines: [5], layers: [{ wh: 'A' as const, qty: 5, cost: 4 }] }
const n = (value: unknown) => Number(value ?? 0)
const r2 = (value: number) => Math.round(value * 100) / 100 + 0 // (never -0)
const today = () => new Date().toISOString().slice(0, 10)
const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10)

const pay = async (w: CaseRefundWorld, caseId: string, refundId: string, how: { paidGross?: number; day?: string } = {}) =>
  (await import('@/lib/domain/returns/case-refund-payment')).markCaseRefundPaid({ caseId, refundId, day: today(), reference: 'bank 1', actorId: null, ...how })
const withdraw = async (w: CaseRefundWorld, caseId: string, refundId: string) =>
  (await import('@/lib/domain/returns/case-refund-withdraw')).withdrawCaseRefund({ caseId, refundId, actorId: null })
const theCase = (w: CaseRefundWorld, caseId: string) => w.db.returnCase.findUniqueOrThrow({ where: { id: caseId } })
const theOrder = (w: CaseRefundWorld) => w.db.salesOrder.findUniqueOrThrow({ where: { id: w.s.orderId } })

/** A refund requested and not paid makes the case late after the limit, in the database condition and in the row alike. */
async function assertLate(w: CaseRefundWorld, caseId: string, label: string) {
  const { lateReturnCaseWhere, caseWorkFacts, returnCaseContext } = await import('@/lib/domain/returns/list')
  for (const [days, late] of [[0, false], [10, true]] as const) {
    const context = await returnCaseContext(w.db as never, new Date(Date.now() + days * 86_400_000), 'Europe/London')
    // The refund due date is a rule of its own: moved out of the way.
    const cutoffs = { ...context.cutoffs, refundDueBefore: new Date(0) }
    assert.equal(await w.db.returnCase.count({ where: { AND: [{ id: caseId }, lateReturnCaseWhere(cutoffs)] } }), late ? 1 : 0, `${label} late after ${days} days`)
    const row = await w.db.returnCase.findUniqueOrThrow({ where: { id: caseId }, include: { lines: true, refunds: { where: { deletedAt: null } } } })
    const facts = caseWorkFacts(row)
    assert.equal(facts.unpaidRefundSince !== null, true, label)
    assert.equal(facts.unpaidRefundSince! < cutoffs.unpaidBefore, late, label)
  }
}

/**
 * What a finished order must show: `sent` units left stock at 4 each, `kept` money (order currency, at rate `fx`) stayed, the rest went back.
 * Sales are the invoice, what the batch and refund journals moved, and the credit notes. Figures are DR less CR in the base currency.
 */
async function assertFinished(w: CaseRefundWorld, expected: { sent: number; kept: number; fx?: number }, label: string) {
  const books = await w.finish()
  const credited = (await w.db.salesOrderRefund.findMany({ where: { orderId: w.s.orderId, deletedAt: null, creditNoteNumber: { not: null } }, select: { totalBase: true } }))
    .reduce((sum, row) => sum + n(row.totalBase), 0)
  const cost = 4 * expected.sent
  const fx = expected.fx ?? 1
  const net = async (batch: number, code: string) => r2(batch + await w.refundNet(code))
  assert.deepEqual(
    { allocated: await net(books.allocated, '1210'), unearned: await net(books.unearned, '2100'), sales: r2(await net(books.sales, '4000') + credited - 50 / fx), cogs: await net(books.cogs, '5000'), inventory: await net(books.inventory, '1200'), layers: books.layerChange, reserved: (await w.stock()).reserved },
    { allocated: 0, unearned: 0, sales: r2(-expected.kept / fx), cogs: cost, inventory: r2(-cost), layers: r2(-cost), reserved: 0 },
    label,
  )
}

test('scenario A: units not sent, paid by hand, the rest sent', { skip }, async () => {
  for (const [label, money] of [['GBP', {}], ['VAT 20%', { vat: 0.2 }], ['EUR', { currency: 'EUR', fx: 1.25 }]] as const) {
    for (const units of [2, 5]) {
      await withCaseRefunds({ ...one, ...money }, async (w) => {
        await w.batch()
        const caseId = await w.open('CANCEL', units)
        const made = await w.request(caseId)
        await w.post()
        await assertLate(w, caseId, label)
        await assert.rejects(() => pay(w, caseId, made.refundId, { day: day(1) }), /future/)
        await assert.rejects(() => pay(w, caseId, made.refundId, { day: day(-2) }), /before the day the refund was requested/)
        assert.deepEqual(await pay(w, caseId, made.refundId), { alreadyPaid: false })
        assert.deepEqual(await pay(w, caseId, made.refundId), { alreadyPaid: true })
        const [refund] = await w.refunds()
        assert.equal(refund!.paymentState, 'SETTLED')
        const stored = await w.db.salesOrderRefund.findUniqueOrThrow({ where: { id: made.refundId } })
        assert.ok(stored.creditNoteNumber)
        assert.equal(stored.settlementReference, 'bank 1')
        const found = await theCase(w, caseId)
        assert.deepEqual([found.stage, found.outcome], ['CLOSED', 'REFUNDED'])
        await assert.rejects(() => withdraw(w, caseId, made.refundId), /has been paid/)
        await assertFinished(w, { sent: 5 - units, kept: 50 - 10 * units, fx: 'fx' in money ? money.fx : 1 }, `${label} ${units}`)
      })
    }
  }
})

test('scenario B and C: returned units booked in, then paid; the sale of those units is taken back', { skip }, async () => {
  await withCaseRefunds(one, async (w) => {
    await w.batch(); await w.ship(); await w.batch()
    await w.openCase('UNKNOWN', [2]); await w.approve()
    await w.book(0, 2)
    await w.post()
    const made = await w.request(w.caseId)
    await w.post()
    await pay(w, w.caseId, made.refundId)
    assert.equal((await w.caseRow()).stage, 'CLOSED')
    // 2 units came back into stock at their cost: 3 stayed sent.
    await assertFinished(w, { sent: 3, kept: 30 }, 'returned')
  })
})

test('another amount than asked corrects the refund before anything is posted; a full refund can become partial, with and without a batch before', { skip }, async () => {
  for (const batched of [true, false]) {
    for (const vat of [0, 0.2]) {
      await withCaseRefunds({ ...one, vat }, async (w) => {
        if (batched) await w.batch()
        const caseId = await w.open('CANCEL', 5)
        const made = await w.request(caseId)
        assert.equal((await theOrder(w)).refundStatus, 'FULL')
        await w.post()
        await pay(w, caseId, made.refundId, { paidGross: 40 * (1 + vat) })
        const [refund] = await w.refunds()
        assert.equal(n(refund!.totalForeign), 40)
        assert.equal((await theOrder(w)).refundStatus, 'PARTIAL')
        await assertFinished(w, { sent: 0, kept: 10 }, `batched ${batched} vat ${vat}`)
      })
    }
  }
})

test('paying more than the lines sold is refused', { skip }, async () => {
  await withCaseRefunds(one, async (w) => {
    await w.batch()
    const caseId = await w.open('CANCEL', 5)
    const made = await w.request(caseId)
    await w.post()
    await assert.rejects(() => pay(w, caseId, made.refundId, { paidGross: 51 }), /past the order total|more than is left/)
    assert.equal((await w.refunds())[0]!.paymentState, 'WAITING')
  })
})

test('a withdrawn request leaves the books, the stock and the case as before, before and after a batch', { skip }, async () => {
  for (const batched of [true, false]) {
    for (const units of [2, 5]) {
      for (const posted of [true, false]) {
        const label = `batched ${batched} units ${units} posted ${posted}`
        await withCaseRefunds({ ...one, vat: 0.2 }, async (w) => {
          if (batched) await w.batch()
          const before = await theOrder(w)
          const caseId = await w.open('CANCEL', units)
          const made = await w.request(caseId)
          if (posted) await w.post()
          assert.deepEqual(await withdraw(w, caseId, made.refundId), { alreadyWithdrawn: false }, label)
          assert.deepEqual(await withdraw(w, caseId, made.refundId), { alreadyWithdrawn: true }, label)
          assert.equal((await w.refunds()).length, 0, label)
          assert.equal(await w.refundNet('1210'), 0, label)
          assert.equal((await w.stock()).reserved, 5, label)
          const after = await theOrder(w)
          assert.equal(after.refundStatus, 'NONE', label)
          assert.equal(after.status, 'ON_HOLD', label)
          assert.deepEqual([after.revenueDeferredDate, after.inventoryAllocatedDate], [before.revenueDeferredDate, before.inventoryAllocatedDate], label)
          assert.equal((await theCase(w, caseId)).stage, 'REFUND_DUE', label)

          await w.batch()
          const again = await w.request(caseId)
          await w.post()
          await pay(w, caseId, again.refundId)
          await assertFinished(w, { sent: 5 - units, kept: 50 - 10 * units }, label)
        })
      }
    }
  }
})

test('a step inside the withdrawal can refuse it, and then nothing has changed', { skip }, async () => {
  await withCaseRefunds(one, async (w) => {
    await w.batch()
    const caseId = await w.open('CANCEL', 2)
    const made = await w.request(caseId)
    const { withdrawCaseRefund } = await import('@/lib/domain/returns/case-refund-withdraw')
    await assert.rejects(() => withdrawCaseRefund({ caseId, refundId: made.refundId, actorId: null, beforeWithdraw: async () => ({ refuse: 'A payment attempt is still out.' }) }), /still out/)
    assert.equal((await w.refunds()).length, 1)
    assert.equal((await theCase(w, caseId)).stage, 'REFUND_DUE')
  })
})

test('a payment that stopped before its entries were queued is finished by the repeated call', { skip }, async () => {
  await withCaseRefunds(one, async (w) => {
    await w.batch()
    const caseId = await w.open('CANCEL', 2)
    const made = await w.request(caseId)
    await w.post()
    await pay(w, caseId, made.refundId)
    const { REFUND_SETTLED_NOT_QUEUED_WARNING, settleRefund } = await import('@/lib/domain/sales/refund-settlement')
    const { parseRefundHeldEntries } = await import('@/lib/domain/sales/refund-held-entries')
    const stored = await w.db.salesOrderRefund.findUniqueOrThrow({ where: { id: made.refundId } })
    // Put it back to the state between the two commits: recorded, nothing queued.
    await w.db.accountingSyncLog.deleteMany({ where: { referenceId: made.refundId, type: { in: ['CREDIT_NOTE', 'UNEARNED_REV_REVERSAL'] }, status: 'PENDING' } })
    await w.db.salesOrderRefund.update({ where: { id: made.refundId }, data: { accountingRetryRequired: true, accountingWarning: REFUND_SETTLED_NOT_QUEUED_WARNING, accountingRetrySyncs: parseRefundHeldEntries(stored.heldEntries)!.unearned as never } })
    assert.deepEqual(await settleRefund(made.refundId, 'BY_HAND', 20, today()), { ok: true, alreadySettled: true })
    assert.equal((await w.db.salesOrderRefund.findUniqueOrThrow({ where: { id: made.refundId } })).accountingRetryRequired, false)
    await assertFinished(w, { sent: 3, kept: 30 }, 'finished')
  })
})

test('an order refunded for all its units but not all its money, before the first batch, is not deferred; with the switch off it is, as before', { skip }, async () => {
  const { RETURN_CASES_SWITCH_KEY } = await import('@/lib/domain/returns/switch')
  for (const on of [true, false]) {
    await withCaseRefunds(one, async (w) => {
      await w.db.setting.update({ where: { key: RETURN_CASES_SWITCH_KEY }, data: { value: String(on) } })
      const made = await w.rig.createSalesOrderRefund(w.db, {
        orderId: w.s.orderId,
        lines: [{ lineId: w.lines[0]!, productId: w.s.productId, description: 'all, less a fee', qty: 5, totalBase: 40, totalForeign: 40 }],
        reason: 'Customer refund', creditNotePrefix: `KM${w.s.orderId.slice(-6)}-`, activeAccountingConnector: 'xero',
      })
      assert.equal(made.success, true, made.success ? '' : made.error)
      await w.batch()
      const order = await theOrder(w)
      assert.deepEqual([order.revenueDeferredDate !== null, n(order.unearnedRevenueAmount)], on ? [false, 0] : [true, 10], `switch ${on}`)
    })
  }
})
