/** "Cancel with refund" in one step and store credit on a case refund, against a real database. */
import './scratch-database-setup'
import './no-warehouse-connected'

import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'

import type { CancelWithRefundInput, CancelWithRefundResult } from '@/lib/domain/returns/cancel-with-refund'
import type { CaseRefundStep, StoreCreditStep } from '@/lib/domain/returns/case-refund-steps'
import { assertFinished, mockRequestEnvironment, withCaseRefunds, RUN, type CaseRefundWorld, type OrderMoney } from './return-case-refund-fixtures'

mockRequestEnvironment()
const skip = !RUN
const one = { lines: [5], layers: [{ wh: 'A' as const, qty: 5, cost: 4 }] }
const n = (value: unknown) => Number(value ?? 0)
const r2 = (value: number) => Math.round(value * 100) / 100

const modules = async () => ({
  cancel: await import('@/lib/domain/returns/cancel-with-refund'),
  refund: await import('@/lib/domain/returns/case-refund'),
  rest: await import('@/lib/domain/returns/case-shop-payment-rest'),
  stop: await import('@/lib/domain/returns/return-stop'),
  payment: await import('@/lib/domain/returns/case-refund-payment'),
  service: await import('@/lib/domain/sales/refund-service'),
})

/** The webshop's steps: what they were told, and what they answer. */
function shop(how: { credit?: string | ((gross: string) => string); refuse?: string; refuseCredit?: string } = {}) {
  const calls = { before: [] as Array<Parameters<CaseRefundStep>[1]>, issued: [] as Array<Parameters<StoreCreditStep>[1]> }
  const beforeRefund: CaseRefundStep = async (tx, refund) => {
    calls.before.push(refund)
    // A write of the shop's own, to be undone with everything else.
    await tx.activityLog.create({ data: { entityType: 'SALES_ORDER', entityId: refund.orderId, action: 'test_shop_revoked', tag: 'sales', level: 'INFO', description: 'revoked' } })
    if (how.refuse) return { refuse: how.refuse }
    const credit = typeof how.credit === 'function' ? how.credit(refund.grossForeign) : how.credit
    return credit === undefined ? {} : { storeCreditGrossForeign: credit }
  }
  const issueStoreCredit: StoreCreditStep = async (_tx, credit) => {
    calls.issued.push(credit)
    if (how.refuseCredit) return { refuse: how.refuseCredit }
  }
  return { calls, beforeRefund, issueStoreCredit }
}

async function cancel(w: CaseRefundWorld, extra: Partial<CancelWithRefundInput> = {}): Promise<CancelWithRefundResult> {
  const m = await modules()
  return m.cancel.cancelWithRefund({ orderId: w.s.orderId, lines: 'all', source: 'SHOP_CANCEL', key: `cwr-${randomUUID()}`, actorId: null, ...extra })
}

const refunds = (w: CaseRefundWorld) => w.db.salesOrderRefund.findMany({
  where: { orderId: w.s.orderId, deletedAt: null }, orderBy: [{ storeCreditRefund: 'desc' }, { createdAt: 'asc' }],
  select: { id: true, paymentState: true, settledAt: true, storeCreditRefund: true, creditNoteNumber: true, totalForeign: true, totalBase: true, accountingRetryRequired: true, lines: { select: { qty: true, totalForeign: true, lineKind: true } } },
})

/** Nothing of an attempt is left: no case, no refund, no released stock, no task, nothing the shop wrote. */
async function nothingLeft(w: CaseRefundWorld, label = '') {
  const orderId = w.s.orderId
  assert.deepEqual({
    cases: await w.db.returnCase.count({ where: { orderId } }),
    refunds: await w.db.salesOrderRefund.count({ where: { orderId } }),
    tasks: await w.db.wmsOperatorTask.count({ where: { orderId } }),
    shop: await w.db.activityLog.count({ where: { entityId: orderId, action: 'test_shop_revoked' } }),
    outbox: await w.db.integrationOutbox.count({ where: { payloadJson: { path: ['orderId'], equals: orderId } } }),
    reserved: (await w.stock()).reserved,
    held: (await w.db.salesOrder.findUniqueOrThrow({ where: { id: orderId }, select: { returnHoldAt: true, refundStatus: true } })),
  }, { cases: 0, refunds: 0, tasks: 0, shop: 0, outbox: 0, reserved: 5, held: { returnHoldAt: null, refundStatus: 'NONE' } }, label)
}

/** Marks the case's money refund paid, as a person does. */
async function pay(w: CaseRefundWorld, caseId: string, refundId: string) {
  const m = await modules()
  // A second refund of an order waits for the first one's journal; the refund cron then retries it.
  await w.post()
  const waiting = await w.db.salesOrderRefund.findUniqueOrThrow({ where: { id: refundId }, select: { accountingRetryRequired: true } })
  if (waiting.accountingRetryRequired) {
    const { retryRefundAccounting } = await import('@/app/actions/sales')
    const retried = await retryRefundAccounting(refundId)
    assert.equal(retried.success, true, retried.error)
    await w.post()
  }
  await m.payment.markCaseRefundPaid({ caseId, refundId, day: new Date().toISOString().slice(0, 10), reference: 'BANK-1', actorId: null })
  await w.post()
}

/** While `run` runs, the database refuses a waiting refund of this order: the money half cannot be made. */
async function refusingWaitingRefunds<T>(w: CaseRefundWorld, run: () => Promise<T>): Promise<T> {
  await w.db.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION test_refuse_waiting() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW."orderId" = '${w.s.orderId}' AND NEW.payment_state = 'WAITING' THEN RAISE EXCEPTION 'test: no waiting refund'; END IF; RETURN NEW; END $$`)
  await w.db.$executeRawUnsafe('CREATE TRIGGER test_refuse_waiting BEFORE INSERT ON sales_order_refunds FOR EACH ROW EXECUTE FUNCTION test_refuse_waiting()')
  try {
    return await run()
  } finally {
    await w.db.$executeRawUnsafe('DROP TRIGGER test_refuse_waiting ON sales_order_refunds')
    await w.db.$executeRawUnsafe('DROP FUNCTION test_refuse_waiting()')
  }
}

/** A cancellation with 20.00 of store credit whose money half of 30.00 stays owed. */
async function owedMoneyHalf(w: CaseRefundWorld) {
  const s = shop({ credit: '20.00' })
  const key = `cwr-${randomUUID()}`
  const input = { key, beforeRefund: s.beforeRefund, issueStoreCredit: s.issueStoreCredit }
  const done = await refusingWaitingRefunds(w, () => cancel(w, input))
  return { done, input, s }
}

/** While `run` runs, the order is in the warehouse, so nothing of it can be cancelled without a confirmation. */
async function atWarehouse<T>(w: CaseRefundWorld, run: () => Promise<T>): Promise<T> {
  const connection = await w.db.wmsConnection.create({ data: { connector: 'mintsoft', label: `cwr-${randomUUID().slice(0, 8)}` } })
  try {
    await w.db.wmsOrderPushLink.create({ data: { orderId: w.s.orderId, connector: 'mintsoft', state: 'SYNCED', externalOrderId: `x-${randomUUID()}` } })
    return await run()
  } finally {
    await w.db.wmsOperatorTask.deleteMany({ where: { orderId: w.s.orderId } })
    await w.db.wmsOrderPushLink.deleteMany({ where: { orderId: w.s.orderId } })
    await w.db.wmsConnection.delete({ where: { id: connection.id } })
  }
}

const automatedCancel = async (w: CaseRefundWorld) => {
  const { cancelSalesOrderFulfillmentState } = await import('@/lib/domain/sales/allocation-service')
  await w.db.$transaction((tx) => cancelSalesOrderFulfillmentState(tx, { orderId: w.s.orderId, automated: true }))
}

const restTasks = (w: CaseRefundWorld) => w.db.wmsOperatorTask.findMany({
  where: { orderId: w.s.orderId, reason: 'REFUND_NOTE', connector: 'ims' }, select: { status: true, queryText: true },
})

/** The accounting and hand-over rows that name this order. */
const queued = async (w: CaseRefundWorld) => [
  await w.db.accountingSyncLog.count({ where: { OR: [{ referenceId: w.s.orderId }, { payload: { path: ['orderId'], equals: w.s.orderId } }] } }),
  await w.db.integrationOutbox.count({ where: { payloadJson: { path: ['orderId'], equals: w.s.orderId } } }),
]

const caseStage = async (w: CaseRefundWorld, id: string) => w.db.returnCase.findUniqueOrThrow({ where: { id }, select: { stage: true, outcome: true } })

test('the whole order: one case, one waiting refund, stock released; the same key answers again without any step', { skip }, async () => {
  await withCaseRefunds(one, async (w) => {
    await w.batch()
    const s = shop()
    const key = `cwr-${randomUUID()}`
    const done = await cancel(w, { key, beforeRefund: s.beforeRefund })
    assert.equal(done.warning, undefined)
    assert.deepEqual([done.stage, done.next, done.replayed, done.refundIds.length], ['REFUND_DUE', 'none', false, 1])
    const [refund] = await refunds(w)
    assert.deepEqual([refund!.id, refund!.paymentState, n(refund!.totalForeign), refund!.accountingRetryRequired], [done.refundIds[0], 'WAITING', 50, false])
    assert.deepEqual(s.calls.before.map((call) => [call.grossForeign, call.currency, call.lines.map((line) => [line.qty, line.amountForeign])]), [['50.00', 'GBP', [[5, 50]]]])
    assert.equal((await w.stock()).reserved, 0)

    const again = await cancel(w, { key, beforeRefund: s.beforeRefund })
    assert.deepEqual({ ...again }, { ...done, replayed: true })
    assert.equal(s.calls.before.length, 1)
    await assert.rejects(() => cancel(w, { key, lines: [{ salesOrderLineId: w.lines[0]!, qty: 1 }] }), /different request/)

    await pay(w, done.caseId, refund!.id)
    assert.equal((await caseStage(w, done.caseId)).stage, 'CLOSED')
    await assertFinished(w, { sent: 0, kept: 0 }, 'paid')
  })
})

test('the same key at once makes one; two keys on one order: one is refused and leaves nothing', { skip }, async () => {
  await withCaseRefunds(one, async (w) => {
    await w.batch()
    const key = `cwr-${randomUUID()}`
    const [a, b] = await Promise.all([cancel(w, { key }), cancel(w, { key })])
    assert.deepEqual([a.caseId, a.refundIds], [b.caseId, b.refundIds])
    assert.deepEqual([a.replayed, b.replayed].sort(), [false, true])
  })
  await withCaseRefunds(one, async (w) => {
    await w.batch()
    const both = await Promise.allSettled([cancel(w), cancel(w)])
    assert.deepEqual(both.map((entry) => entry.status).sort(), ['fulfilled', 'rejected'])
    assert.deepEqual([await w.db.returnCase.count({ where: { orderId: w.s.orderId } }), (await refunds(w)).length], [1, 1])
  })
})

test('a refusal of either step, or a step that throws, leaves nothing at all', { skip }, async () => {
  await withCaseRefunds(one, async (w) => {
    await w.batch()
    const before = shop({ refuse: 'the gift card was spent.' })
    await assert.rejects(() => cancel(w, { beforeRefund: before.beforeRefund }), /^ReturnCaseError: The shop refused: the gift card was spent\. Nothing was changed\.$/)
    await nothingLeft(w, 'before')

    const issue = shop({ credit: (gross) => gross, refuseCredit: 'no wallet' })
    await assert.rejects(() => cancel(w, { beforeRefund: issue.beforeRefund, issueStoreCredit: issue.issueStoreCredit }), /The shop refused: no wallet/)
    assert.equal(issue.calls.issued.length, 1, 'it was asked after the refund was written')
    await nothingLeft(w, 'credit')

    const part = shop({ credit: '10.00' })
    await assert.rejects(() => cancel(w, { beforeRefund: part.beforeRefund, issueStoreCredit: async () => { throw new Error('the shop broke') } }), /the shop broke/)
    await nothingLeft(w, 'thrown')

    for (const [credit, message] of [['50.01', /more than the refund/], ['1.005', /not an amount/], ['-1', /not an amount/]] as const) {
      const bad = shop({ credit })
      await assert.rejects(() => cancel(w, { beforeRefund: bad.beforeRefund, issueStoreCredit: bad.issueStoreCredit }), message)
      await nothingLeft(w, credit)
    }
    await assert.rejects(() => cancel(w, { beforeRefund: shop({ credit: '10.00' }).beforeRefund }), /no step gives it/)
    await nothingLeft(w, 'no step')
  })
})

test('store credit for the whole refund: one paid store credit refund with its own number, nothing waits', { skip }, async () => {
  await withCaseRefunds(one, async (w) => {
    await w.batch()
    const s = shop({ credit: (gross) => gross })
    const done = await cancel(w, { beforeRefund: s.beforeRefund, issueStoreCredit: s.issueStoreCredit })
    assert.equal(done.warning, undefined)
    const [refund] = await refunds(w)
    assert.deepEqual([done.refundIds.length, refund!.storeCreditRefund, refund!.paymentState, Boolean(refund!.settledAt), Boolean(refund!.creditNoteNumber)], [1, true, 'SETTLED', true, true])
    assert.ok(!refund!.creditNoteNumber!.startsWith('SC-'))
    assert.deepEqual(s.calls.issued.map((call) => [call.refundId, call.grossForeign]), [[refund!.id, '50.00']])
    assert.deepEqual([done.stage, (await caseStage(w, done.caseId)).outcome !== null], ['CLOSED', true])
    await assertFinished(w, { sent: 0, kept: 0 }, 'credit')
  })
})

const matrix: Array<[string, OrderMoney]> = [
  ['no VAT', {}],
  ['VAT 20 %', { vat: 0.2 }],
  ['VAT with a discount', { vat: 0.2, discount: 5 }],
  ['a discount split per rate over two rates', { vat: 0.2, discount: 5, splitDiscount: true }],
  ['reverse charge', { reverseCharge: true }],
  ['EUR', { vat: 0.2, currency: 'EUR', fx: 1.17 }],
  ['JPY', { vat: 0.1, currency: 'JPY', fx: 190 }],
  ['IOSS', { vat: 0.2, scheme: 'IOSS' }],
  ['EAS', { vat: 0.2, scheme: 'EAS' }],
]

for (const [label, money] of matrix) {
  test(`store credit with money, ${label}: two refunds that add up to the whole, the money half waiting`, { skip }, async () => {
    await withCaseRefunds({ ...one, ...money }, async (w) => {
      await w.batch()
      const digits = money.currency === 'JPY' ? 0 : 2
      const s = shop({ credit: (gross) => (Number(gross) / 3).toFixed(digits) })
      const done = await cancel(w, { beforeRefund: s.beforeRefund, issueStoreCredit: s.issueStoreCredit })
      assert.equal(done.warning, undefined)
      const [credit, cash, ...more] = await refunds(w)
      assert.equal(more.length, 0)
      assert.deepEqual(done.refundIds, [credit!.id, cash!.id])
      assert.deepEqual([credit!.storeCreditRefund, credit!.paymentState, cash!.storeCreditRefund, cash!.paymentState], [true, 'SETTLED', false, 'WAITING'])
      // The units are on the credit half; the money half is money only.
      const units = (refund: typeof credit) => refund!.lines.reduce((sum, line) => sum + n(line.qty), 0)
      assert.deepEqual([units(credit), units(cash)], [5, 0])
      assert.equal(s.calls.issued.length, 1)
      const { readRefundGrossForeign } = await import('@/lib/domain/sales/shop-refund-tasks')
      const order = await w.db.salesOrder.findUniqueOrThrow({ where: { id: w.s.orderId }, select: { totalForeign: true, accountingInvoiceId: true } })
      const gross = async (id: string) => Number((await readRefundGrossForeign(w.db, id, null))!.toFixed(digits))
      assert.equal(await gross(credit!.id), Number(s.calls.issued[0]!.grossForeign))
      assert.equal(r2((await gross(credit!.id)) + (await gross(cash!.id))), Number(s.calls.before[0]!.grossForeign))
      assert.equal(Number(s.calls.before[0]!.grossForeign), r2(n(order.totalForeign)))
      assert.equal(done.stage, 'REFUND_DUE')
      // No shop task, and the credit note of the credit half is never allocated or paid out.
      assert.equal(await w.db.wmsOperatorTask.count({ where: { orderId: w.s.orderId } }), 0)

      await pay(w, done.caseId, cash!.id)
      assert.equal((await caseStage(w, done.caseId)).stage, 'CLOSED')
      const invoiced = 50 - (money.discount ?? 0)
      assert.deepEqual((await refunds(w)).map((refund) => refund.accountingRetryRequired), [false, false], 'finished once the first journal posted')
      await assertFinished(w, { sent: 0, kept: 0, fx: money.fx, invoiced }, label)
    })
  })
}

test('the money half that cannot be made at once stays owed; the refund cron makes it, or the same key does', { skip }, async () => {
  for (const finisher of ['cron', 'replay'] as const) {
    await withCaseRefunds(one, async (w) => {
      await w.batch()
      const m = await modules()
      // The database refuses the second refund (a waiting one) of this order only.
      await w.db.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION test_refuse_waiting() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW."orderId" = '${w.s.orderId}' AND NEW.payment_state = 'WAITING' THEN RAISE EXCEPTION 'test: no waiting refund'; END IF; RETURN NEW; END $$`)
      await w.db.$executeRawUnsafe('CREATE TRIGGER test_refuse_waiting BEFORE INSERT ON sales_order_refunds FOR EACH ROW EXECUTE FUNCTION test_refuse_waiting()')
      const key = `cwr-${randomUUID()}`
      const s = shop({ credit: '20.00' })
      const input = { key, beforeRefund: s.beforeRefund, issueStoreCredit: s.issueStoreCredit }
      let done: CancelWithRefundResult
      try {
        done = await cancel(w, input)
      } finally {
        await w.db.$executeRawUnsafe('DROP TRIGGER test_refuse_waiting ON sales_order_refunds')
        await w.db.$executeRawUnsafe('DROP FUNCTION test_refuse_waiting()')
      }
      assert.match(done.warning ?? '', /rest is not made yet/)
      assert.deepEqual([done.refundIds.length, done.stage], [1, 'REFUND_DUE'])
      assert.equal((await m.rest.readOwedCaseRests(w.db, done.caseId)).length, 1)

      if (finisher === 'cron') await m.rest.finishCaseShopPayments(w.db)
      else {
        const again = await cancel(w, input)
        assert.deepEqual([again.replayed, again.refundIds.length, again.warning], [true, 2, undefined])
      }
      const [, cash] = await refunds(w)
      assert.deepEqual([n(cash!.totalForeign), cash!.paymentState], [30, 'WAITING'])
      assert.equal((await m.rest.readOwedCaseRests(w.db, done.caseId)).length, 0)
      assert.equal(s.calls.issued.length, 1)
    })
  }
})

test('a money half a person drops closes the case', { skip }, async () => {
  await withCaseRefunds(one, async (w) => {
    await w.batch()
    const m = await modules()
    await w.db.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION test_refuse_waiting() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW."orderId" = '${w.s.orderId}' AND NEW.payment_state = 'WAITING' THEN RAISE EXCEPTION 'test: no waiting refund'; END IF; RETURN NEW; END $$`)
    await w.db.$executeRawUnsafe('CREATE TRIGGER test_refuse_waiting BEFORE INSERT ON sales_order_refunds FOR EACH ROW EXECUTE FUNCTION test_refuse_waiting()')
    const s = shop({ credit: '20.00' })
    let done: CancelWithRefundResult
    try {
      done = await cancel(w, { beforeRefund: s.beforeRefund, issueStoreCredit: s.issueStoreCredit })
    } finally {
      await w.db.$executeRawUnsafe('DROP TRIGGER test_refuse_waiting ON sales_order_refunds')
      await w.db.$executeRawUnsafe('DROP FUNCTION test_refuse_waiting()')
    }
    const [intent] = await m.rest.readOwedCaseRests(w.db, done.caseId)
    assert.equal(await m.rest.dropOwedCaseRest({ caseId: done.caseId, ref: intent!.ref, actorId: null }), 'dropped')
    assert.equal(await m.rest.dropOwedCaseRest({ caseId: done.caseId, ref: intent!.ref, actorId: null }), 'already')
    assert.equal((await caseStage(w, done.caseId)).stage, 'CLOSED')
  })
})

test('a WooCommerce order takes no store credit from IMS, in either writer; money is unchanged', { skip }, async () => {
  await withCaseRefunds(one, async (w) => {
    await w.batch()
    const m = await modules()
    const ref = randomUUID().slice(0, 12)
    await w.db.shoppingOrderLink.create({ data: { orderId: w.s.orderId, connector: 'woocommerce', externalOrderId: ref, externalOrderNumber: ref } })
    try {
      const s = shop({ credit: '10.00' })
      await assert.rejects(() => cancel(w, { beforeRefund: s.beforeRefund, issueStoreCredit: s.issueStoreCredit }), /given in WooCommerce/)
      assert.equal(s.calls.issued.length, 0)
      await nothingLeft(w)
      const written = await m.service.createSalesOrderRefund(w.db, { orderId: w.s.orderId, lines: [{ lineId: w.lines[0]!, productId: w.s.productId, description: 'sh', qty: 1, totalBase: 10, totalForeign: 10 }], reason: 'x', creditNotePrefix: 'X-', paidByStoreCredit: true })
      assert.deepEqual(written, { success: false, error: 'Store credit for a WooCommerce order is given in WooCommerce, not in IMS.' })
      await cancel(w)
      assert.equal(await w.db.wmsOperatorTask.count({ where: { orderId: w.s.orderId, reason: 'SHOP_REFUND_DUE' } }), 1)
    } finally {
      await w.db.wmsOperatorTask.deleteMany({ where: { orderId: w.s.orderId } })
    }
  })
})

test('units that may be at the warehouse: the case waits; the refund is then requested with the same steps', { skip }, async () => {
  await withCaseRefunds(one, async (w) => {
    await w.batch()
    const m = await modules()
    const connection = await w.db.wmsConnection.create({ data: { connector: 'mintsoft', label: `cwr-${randomUUID().slice(0, 8)}` } })
    try {
      await w.db.wmsOrderPushLink.create({ data: { orderId: w.s.orderId, connector: 'mintsoft', state: 'SYNCED', externalOrderId: `x-${randomUUID()}` } })
      const s = shop({ credit: '20.00' })
      const done = await cancel(w, { beforeRefund: s.beforeRefund, issueStoreCredit: s.issueStoreCredit })
      assert.deepEqual([done.stage, done.next, done.refundIds, s.calls.before.length], ['STOPPING', 'confirm_stop', [], 0])
      await m.stop.confirmStopped({ caseId: done.caseId, actorId: null }, new Date())

      const key = randomUUID()
      const refusing = shop({ refuse: 'not now' })
      await assert.rejects(() => m.refund.requestCaseRefund({ caseId: done.caseId, idempotencyKey: key, actorId: null, beforeRefund: refusing.beforeRefund }), /The shop refused: not now/)
      assert.equal((await refunds(w)).length, 0)
      const made = await m.refund.requestCaseRefund({ caseId: done.caseId, idempotencyKey: key, actorId: null, beforeRefund: s.beforeRefund, issueStoreCredit: s.issueStoreCredit })
      assert.equal(made.warning, undefined)
      const [credit, cash] = await refunds(w)
      assert.deepEqual([made.refundId, n(credit!.totalForeign), n(cash!.totalForeign), cash!.paymentState], [credit!.id, 20, 30, 'WAITING'])
      const again = await m.refund.requestCaseRefund({ caseId: done.caseId, idempotencyKey: key, actorId: null, beforeRefund: s.beforeRefund, issueStoreCredit: s.issueStoreCredit })
      assert.deepEqual([again.refundId, again.replayed, s.calls.before.length, s.calls.issued.length], [credit!.id, true, 1, 1])
    } finally {
      await w.db.wmsOperatorTask.deleteMany({ where: { orderId: w.s.orderId } })
      await w.db.wmsOrderPushLink.deleteMany({ where: { orderId: w.s.orderId } })
      await w.db.wmsConnection.delete({ where: { id: connection.id } })
    }
  })
})

test('never charged: the whole order says to cancel it; part of it comes off for nothing; an amount is refused', { skip }, async () => {
  const unpaid = async (w: CaseRefundWorld) => w.db.salesOrder.update({ where: { id: w.s.orderId }, data: { paidAt: null, accountingInvoiceId: null, invoiceNumber: null, status: 'PENDING_PAYMENT' } })
  await withCaseRefunds(one, async (w) => {
    await unpaid(w)
    const s = shop()
    await assert.rejects(() => cancel(w, { lines: [{ salesOrderLineId: w.lines[0]!, qty: 2 }], amounts: [{ kind: 'GOODWILL', agreedNet: 5 }] }), /not paid/)
    assert.equal(await w.db.returnCase.count({ where: { orderId: w.s.orderId } }), 0)
    const key = `cwr-${randomUUID()}`
    const done = await cancel(w, { key, beforeRefund: s.beforeRefund })
    assert.deepEqual([done.next, done.refundIds, s.calls.before.length], ['cancel_order', [], 0])
    assert.equal((await w.db.salesOrder.findUniqueOrThrow({ where: { id: w.s.orderId } })).status, 'ON_HOLD', 'the order is not cancelled here')
    assert.deepEqual({ ...(await cancel(w, { key })) }, { ...done, replayed: true })
  })
  await withCaseRefunds(one, async (w) => {
    await unpaid(w)
    const s = shop()
    const done = await cancel(w, { lines: [{ salesOrderLineId: w.lines[0]!, qty: 2 }], beforeRefund: s.beforeRefund })
    assert.deepEqual([done.next, done.refundIds.length, s.calls.before[0]!.grossForeign], ['none', 1, '0.00'])
    const [refund] = await refunds(w)
    assert.deepEqual([n(refund!.totalForeign), refund!.paymentState, refund!.lines.reduce((sum, line) => sum + n(line.qty), 0)], [0, null, 2])
    assert.equal(done.stage, 'CLOSED')
    assert.equal((await w.stock()).reserved, 3)
  })
})

test('an order of total 0: settled at once, units released', { skip }, async () => {
  await withCaseRefunds(one, async (w) => {
    await w.db.salesOrderLine.updateMany({ where: { orderId: w.s.orderId }, data: { unitPriceForeign: 0, unitPriceBase: 0, totalForeign: 0, totalBase: 0 } })
    await w.db.salesOrder.update({ where: { id: w.s.orderId }, data: { subtotalForeign: 0, subtotalBase: 0, totalForeign: 0, totalBase: 0 } })
    const done = await cancel(w)
    assert.deepEqual([done.stage, done.next, done.refundIds.length], ['CLOSED', 'none', 1])
    const [refund] = await refunds(w)
    assert.deepEqual([n(refund!.totalForeign), refund!.paymentState], [0, null])
    assert.equal((await w.stock()).reserved, 0)
  })
})

test('with the switch off nothing is made, and a repeat of what was made is still answered', { skip }, async () => {
  await withCaseRefunds(one, async (w) => {
    await w.batch()
    const { RETURN_CASES_SWITCH_KEY } = await import('@/lib/domain/returns/switch')
    const set = (value: string) => w.db.setting.update({ where: { key: RETURN_CASES_SWITCH_KEY }, data: { value } })
    await set('false')
    await assert.rejects(() => cancel(w), /switched off/)
    await nothingLeft(w)
    await set('true')
    const key = `cwr-${randomUUID()}`
    const done = await cancel(w, { key })
    await set('false')
    assert.deepEqual({ ...(await cancel(w, { key })) }, { ...done, replayed: true })
  })
})

test('against an ordinary refund, a dispatch and the order\'s cancellation at once: never both on the same units', { skip }, async () => {
  const rivals: Array<[string, (w: CaseRefundWorld) => Promise<unknown>]> = [
    ['refund', async (w) => {
      const { createRefund } = await import('@/app/actions/sales')
      return createRefund(w.s.orderId, [{ lineId: w.lines[0]!, productId: w.s.productId, description: 'sh', qty: 5, totalBase: 50, totalForeign: 50 }], 'x')
    }],
    ['dispatch', async (w) => w.ship()],
    ['cancel', async (w) => {
      const { cancelSalesOrderFulfillmentState } = await import('@/lib/domain/sales/allocation-service')
      return w.db.$transaction((tx) => cancelSalesOrderFulfillmentState(tx, { orderId: w.s.orderId, automated: true }))
    }],
  ]
  for (const [label, rival] of rivals) {
    for (let round = 0; round < 3; round++) {
      await withCaseRefunds(one, async (w) => {
        await w.batch()
        const [mine] = await Promise.allSettled([cancel(w), rival(w)])
        const made = await refunds(w)
        const units = made.reduce((sum, refund) => sum + refund.lines.reduce((total, line) => total + n(line.qty), 0), 0)
        assert.ok(units <= 5, `${label}: ${units} units refunded`)
        assert.ok(made.reduce((sum, refund) => sum + n(refund.totalForeign), 0) <= 50, `${label}: money`)
        const cases = await w.db.returnCase.count({ where: { orderId: w.s.orderId } })
        assert.equal(cases, mine.status === 'fulfilled' ? 1 : 0, `${label}: ${mine.status === 'rejected' ? String(mine.reason) : ''}`)
      })
    }
  }
})

test('a case stopped at the warehouse for the shop is not refunded without the shop\'s steps, unless a person confirms it', { skip }, async () => {
  await withCaseRefunds(one, async (w) => {
    await w.batch()
    const m = await modules()
    await atWarehouse(w, async () => {
      const s = shop({ credit: '20.00' })
      const input = { key: `cwr-${randomUUID()}`, beforeRefund: s.beforeRefund, issueStoreCredit: s.issueStoreCredit }
      const done = await cancel(w, input)
      assert.equal(done.next, 'confirm_stop')
      await m.stop.confirmStopped({ caseId: done.caseId, actorId: null }, new Date())
      const again = await cancel(w, input)
      assert.deepEqual([again.next, again.stage, again.refundIds], ['request_refund', 'REFUND_DUE', []])

      const { readReturnCaseDetail } = await import('@/lib/domain/returns/detail')
      const { returnCaseContext } = await import('@/lib/domain/returns/list')
      const shown = async () => (await readReturnCaseDetail(w.db, done.caseId, await returnCaseContext(w.db, new Date(), 'Europe/London')))!
      assert.equal((await shown()).shopMakesRefund, true)

      const key = randomUUID()
      await assert.rejects(() => m.refund.requestCaseRefund({ caseId: done.caseId, idempotencyKey: key, actorId: 'staff-1' }), /The webshop makes this refund/)
      await assert.rejects(() => m.refund.requestCaseRefund({ caseId: done.caseId, idempotencyKey: key, actorId: null, withoutShopSteps: true }), /person/)
      assert.equal((await refunds(w)).length, 0)
      const made = await m.refund.requestCaseRefund({ caseId: done.caseId, idempotencyKey: key, actorId: 'staff-1', withoutShopSteps: true })
      const [refund] = await refunds(w)
      assert.deepEqual([made.refundId, n(refund!.totalForeign), refund!.storeCreditRefund], [refund!.id, 50, false])
      const events = await w.db.returnCaseEvent.findMany({ where: { caseId: done.caseId, code: 'refund_without_shop_steps' }, select: { actorId: true, data: true } })
      assert.deepEqual(events.map((event) => [event.actorId, (event.data as { refundId: string }).refundId]), [['staff-1', refund!.id]])
      // A repeat of the confirmed request is answered.
      assert.equal((await m.refund.requestCaseRefund({ caseId: done.caseId, idempotencyKey: key, actorId: 'staff-1', withoutShopSteps: true })).replayed, true)
    })
  })
})

test('a stopped case whose cancellation had no step is refunded from the case as before', { skip }, async () => {
  await withCaseRefunds(one, async (w) => {
    await w.batch()
    const m = await modules()
    await atWarehouse(w, async () => {
      const done = await cancel(w)
      await m.stop.confirmStopped({ caseId: done.caseId, actorId: null }, new Date())
      await m.refund.requestCaseRefund({ caseId: done.caseId, idempotencyKey: randomUUID(), actorId: null })
      assert.equal((await refunds(w)).length, 1)
    })
  })
})

test('a money half still owed says rest_owed; an automated cancel is not refused and leaves a task that names the order and the amount', { skip }, async () => {
  await withCaseRefunds(one, async (w) => {
    await w.batch()
    const m = await modules()
    try {
      const { done } = await owedMoneyHalf(w)
      assert.equal(done.next, 'rest_owed')
      await automatedCancel(w)
      const order = await w.db.salesOrder.findUniqueOrThrow({ where: { id: w.s.orderId }, select: { status: true, orderNumber: true } })
      assert.equal(order.status, 'CANCELLED')
      const tasks = await restTasks(w)
      assert.equal(tasks.length, 1)
      assert.match(tasks[0]!.queryText, new RegExp(order.orderNumber ?? w.s.orderId))
      assert.match(tasks[0]!.queryText, /30\.00 GBP including VAT/)
      assert.match(tasks[0]!.queryText, /Do not pay the rest/)
      assert.equal(tasks[0]!.status, 'OPEN')
      // The cron's refusal points at the task on the order, which exists; it is raised once.
      assert.match(await m.rest.requestOwedCaseRest(w.db, done.caseId) ?? '', /under Sync > Exceptions, the task says how/)
      assert.equal((await restTasks(w)).length, 1)
      const [intent] = await m.rest.readOwedCaseRests(w.db, done.caseId)
      await m.rest.dropOwedCaseRest({ caseId: done.caseId, ref: intent!.ref, actorId: null })
      assert.equal((await restTasks(w))[0]!.status, 'DONE')
    } finally {
      await w.db.wmsOperatorTask.deleteMany({ where: { orderId: w.s.orderId } })
    }
  })
  // Without an owed rest a cancel raises nothing; an order cancelled some other way gets its task from the next attempt.
  await withCaseRefunds(one, async (w) => {
    await w.batch()
    const m = await modules()
    try {
      const { done } = await owedMoneyHalf(w)
      await w.db.salesOrder.update({ where: { id: w.s.orderId }, data: { status: 'CANCELLED' } })
      assert.equal((await restTasks(w)).length, 0)
      await m.rest.requestOwedCaseRest(w.db, done.caseId)
      assert.equal((await restTasks(w)).length, 1)
    } finally {
      await w.db.wmsOperatorTask.deleteMany({ where: { orderId: w.s.orderId } })
    }
  })
})

test('a rest held back only by the first refund\'s accounting waits, and counts as failed after two days', { skip }, async () => {
  await withCaseRefunds(one, async (w) => {
    await w.batch()
    const m = await modules()
    const { done } = await owedMoneyHalf(w)
    await w.db.salesOrderRefund.updateMany({ where: { orderId: w.s.orderId }, data: { accountingRetryRequired: true } })
    const waiting = await m.rest.requestOwedCaseRestOutcome(w.db, done.caseId)
    assert.equal(waiting.waiting, true)
    assert.match(waiting.problem ?? '', /waits for the accounting of the earlier refund/)
    // The refund cron counts it apart from what failed (only `failed` makes the run a failed one).
    assert.ok((await m.rest.finishCaseShopPayments(w.db)).waiting >= 1)
    await w.db.returnCaseEvent.updateMany({ where: { caseId: done.caseId, code: 'shop_payment_rest' }, data: { at: new Date(Date.now() - 49 * 3_600_000) } })
    assert.equal((await m.rest.requestOwedCaseRestOutcome(w.db, done.caseId)).waiting, false)
  })
})

test('an unexpected fault gives a fixed sentence, never the database\'s own text', { skip }, async () => {
  await withCaseRefunds(one, async (w) => {
    await w.batch()
    const { done } = await owedMoneyHalf(w)
    assert.match(done.warning ?? '', /rest is not made yet/)
    assert.doesNotMatch(done.warning ?? '', /test:|Invalid|prisma|invocation/i)
  })
  await withCaseRefunds(one, async (w) => {
    await w.batch()
    await w.db.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION test_break_case() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW."orderId" = '${w.s.orderId}' THEN RAISE EXCEPTION 'test: broken'; END IF; RETURN NEW; END $$`)
    await w.db.$executeRawUnsafe('CREATE TRIGGER test_break_case BEFORE INSERT ON return_cases FOR EACH ROW EXECUTE FUNCTION test_break_case()')
    try {
      await assert.rejects(() => cancel(w), (error: Error) => error.message === 'Something went wrong in IMS. Nothing was changed: try again.')
      await nothingLeft(w)
    } finally {
      await w.db.$executeRawUnsafe('DROP TRIGGER test_break_case ON return_cases')
      await w.db.$executeRawUnsafe('DROP FUNCTION test_break_case()')
    }
  })
})

test('only a clash of the case number or of the key is tried again', { skip }, async () => {
  for (const [constraint, column, succeeds] of [['return_cases_number_key', 'number', true], ['return_cases_idempotencyKey_key', 'idempotencyKey', true], ['return_cases_externalRequestKey_key', 'externalRequestKey', false]] as const) {
    await withCaseRefunds(one, async (w) => {
      await w.batch()
      // Raised once: a sequence keeps its count when the transaction is taken back.
      await w.db.$executeRawUnsafe('CREATE SEQUENCE test_clash_once')
      await w.db.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION test_clash() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW."orderId" = '${w.s.orderId}' AND nextval('test_clash_once') = 1 THEN RAISE unique_violation USING MESSAGE = 'duplicate key value violates unique constraint "${constraint}"', DETAIL = 'Key ("${column}")=(x) already exists.', CONSTRAINT = '${constraint}', TABLE = 'return_cases'; END IF; RETURN NEW; END $$`)
      await w.db.$executeRawUnsafe('CREATE TRIGGER test_clash BEFORE INSERT ON return_cases FOR EACH ROW EXECUTE FUNCTION test_clash()')
      try {
        if (succeeds) assert.equal((await cancel(w)).refundIds.length, 1, constraint)
        else await assert.rejects(() => cancel(w), /Something went wrong/, constraint)
        const tried = await w.db.$queryRawUnsafe<Array<{ last_value: bigint }>>('SELECT last_value FROM test_clash_once')
        assert.equal(Number(tried[0]!.last_value), succeeds ? 2 : 1, constraint)
      } finally {
        await w.db.$executeRawUnsafe('DROP TRIGGER test_clash ON return_cases')
        await w.db.$executeRawUnsafe('DROP FUNCTION test_clash()')
        await w.db.$executeRawUnsafe('DROP SEQUENCE test_clash_once')
      }
    })
  }
})

test('the refund writer refusing after the shop\'s step wrote leaves nothing at all, and nothing is queued', { skip }, async () => {
  await withCaseRefunds(one, async (w) => {
    await w.batch()
    const before = await queued(w)
    const s = shop()
    await assert.rejects(() => cancel(w, {
      beforeRefund: async (tx, refund) => {
        await s.beforeRefund(tx, refund)
        await tx.salesOrder.update({ where: { id: refund.orderId }, data: { status: 'CANCELLED' } })
      },
    }), /order is cancelled, so IMS cannot refund it/)
    assert.equal((await w.db.salesOrder.findUniqueOrThrow({ where: { id: w.s.orderId } })).status === 'CANCELLED', false)
    await nothingLeft(w)
    assert.deepEqual(await queued(w), before)
  })
})

test('store credit that cannot be split exactly is refused and leaves nothing', { skip }, async () => {
  await withCaseRefunds({ ...one, vat: 0.2 }, async (w) => {
    await w.batch()
    const s = shop({ credit: '20.00' })
    const rates = () => w.db.taxRate.findMany({ where: { name: { startsWith: 'case VAT ' } }, orderBy: { name: 'asc' }, select: { id: true, rate: true } })
    const before = await queued(w)
    // The step changes the rate the two halves are priced at, so they can no longer come to the credit named.
    await assert.rejects(() => cancel(w, {
      issueStoreCredit: s.issueStoreCredit,
      beforeRefund: async (tx, refund) => {
        const line = await tx.salesOrderLine.findFirstOrThrow({ where: { orderId: refund.orderId }, select: { taxRateId: true } })
        await tx.taxRate.update({ where: { id: line.taxRateId! }, data: { rate: '0.3' } })
        return s.beforeRefund(tx, refund)
      },
    }), /cannot be split exactly/)
    await nothingLeft(w)
    assert.deepEqual(await queued(w), before)
    assert.ok((await rates()).every((rate) => n(rate.rate) !== 0.3))
  })
})

test('a refund that would cover the whole order while units are still to be sent is refused', { skip }, async () => {
  await withCaseRefunds(one, async (w) => {
    await w.batch()
    await assert.rejects(() => cancel(w, { lines: [{ salesOrderLineId: w.lines[0]!, qty: 1 }], amounts: [{ kind: 'GOODWILL', agreedNet: 40 }] }), /goods are still to be sent/)
    await nothingLeft(w)
  })
})

test('store credit and money over two lines at two VAT rates with a discount split per rate', { skip }, async () => {
  const money: OrderMoney = { vat: 0.2, secondRate: 0.05, discount: 8, splitDiscount: true }
  await withCaseRefunds({ lines: [5, 3], layers: [{ wh: 'A' as const, qty: 8, cost: 4 }], ...money }, async (w) => {
    await w.batch()
    const s = shop({ credit: '31.11' })
    const done = await cancel(w, { beforeRefund: s.beforeRefund, issueStoreCredit: s.issueStoreCredit })
    assert.equal(done.warning, undefined)
    const [credit, cash] = await refunds(w)
    const { readRefundGrossForeign } = await import('@/lib/domain/sales/shop-refund-tasks')
    const gross = async (id: string) => Number((await readRefundGrossForeign(w.db, id, null))!.toFixed(2))
    const order = await w.db.salesOrder.findUniqueOrThrow({ where: { id: w.s.orderId }, select: { totalForeign: true } })
    assert.deepEqual([await gross(credit!.id), r2(await gross(credit!.id) + await gross(cash!.id))], [31.11, r2(n(order.totalForeign))])
    await pay(w, done.caseId, cash!.id)
    await assertFinished(w, { sent: 0, kept: 0, invoiced: 72 }, 'mixed')
  })
})

test('shipping is part of the store credit split, and what \'all\' does not cover is returned', { skip }, async () => {
  await withCaseRefunds({ ...one, vat: 0.2, shipping: 6, feeLine: 'EU_FEE' }, async (w) => {
    await w.batch()
    const without = await cancel(w)
    // A fee mirrored as an order line is taken with the units; shipping is not.
    assert.equal(without.notCovered, '6.00')
    assert.equal(n((await refunds(w))[0]!.totalForeign), 54)
  })
  await withCaseRefunds({ ...one, vat: 0.2, shipping: 6 }, async (w) => {
    await w.batch()
    const s = shop({ credit: '10.00' })
    const done = await cancel(w, { amounts: [{ kind: 'SHIPPING', agreedNet: 6 }], beforeRefund: s.beforeRefund, issueStoreCredit: s.issueStoreCredit })
    assert.deepEqual([done.warning, done.notCovered], [undefined, undefined])
    assert.equal(s.calls.before[0]!.grossForeign, '67.20')
    const [credit, cash] = await refunds(w)
    assert.equal(r2(n(credit!.totalForeign) + n(cash!.totalForeign)), 56)
    assert.ok(credit!.lines.some((line) => line.lineKind === 'shipping') && cash!.lines.some((line) => line.lineKind === 'shipping'))
    await pay(w, done.caseId, cash!.id)
    await assertFinished(w, { sent: 0, kept: 0, invoiced: 56 }, 'shipping')
  })
})

test('an owed money half is claimed money: another goodwill cannot take it', { skip }, async () => {
  await withCaseRefunds(one, async (w) => {
    await w.batch()
    await owedMoneyHalf(w)
    const service = await import('@/lib/domain/returns/service')
    await assert.rejects(() => service.openReturnCase({
      orderId: w.s.orderId, kind: 'REFUND_ONLY', idempotencyKey: randomUUID(), lines: [], amounts: [{ kind: 'GOODWILL', agreedNet: 10 }], actorId: null,
    }, 'SUPPORT', new Date()), /already claims part of it/)
  })
})

test('against a WooCommerce refund of the whole order at once: never both', { skip }, async () => {
  for (let round = 0; round < 3; round++) {
    await withCaseRefunds(one, async (w) => {
      await w.batch()
      const ref = randomUUID().slice(0, 12)
      await w.db.shoppingOrderLink.create({ data: { orderId: w.s.orderId, connector: 'woocommerce', externalOrderId: ref, externalOrderNumber: ref } })
      const { createRefund } = await import('@/app/actions/sales')
      const { INTERNAL_ACTION_BYPASS } = await import('@/lib/internal-action-bypass')
      try {
        await Promise.allSettled([
          cancel(w),
          createRefund(w.s.orderId, [{ lineId: w.lines[0]!, productId: w.s.productId, description: 'sh', qty: 5, totalBase: 50, totalForeign: 50 }], 'shop', undefined,
            { internalBypassToken: INTERNAL_ACTION_BYPASS, externalRefundId: 700_000 + Math.floor(Math.random() * 200_000) }),
        ])
        const made = await refunds(w)
        assert.ok(made.reduce((sum, refund) => sum + refund.lines.reduce((total, line) => total + n(line.qty), 0), 0) <= 5, 'units')
        assert.ok(made.reduce((sum, refund) => sum + n(refund.totalForeign), 0) <= 50, 'money')
        assert.equal(made.length >= 1, true)
      } finally {
        await w.db.wmsOperatorTask.deleteMany({ where: { orderId: w.s.orderId } })
      }
    })
  }
})

test('an owed money half asked for twice at once is made once, and the loser warns of nothing', { skip }, async () => {
  await withCaseRefunds(one, async (w) => {
    await w.batch()
    const m = await modules()
    const { done } = await owedMoneyHalf(w)
    const both = await Promise.all([m.rest.requestOwedCaseRest(w.db, done.caseId), m.rest.requestOwedCaseRest(w.db, done.caseId)])
    assert.deepEqual(both, [undefined, undefined])
    assert.equal((await refunds(w)).length, 2)
  })
})

const withdraw = async (w: CaseRefundWorld, caseId: string, refundId: string, beforeWithdraw?: () => Promise<void>) => {
  const { withdrawCaseRefund } = await import('@/lib/domain/returns/case-refund-withdraw')
  // A withdrawal waits for the refund's stock entry to be queued (a second refund of an order, for the first one's journal).
  await w.post()
  if ((await w.db.salesOrderRefund.findUniqueOrThrow({ where: { id: refundId }, select: { accountingRetryRequired: true } })).accountingRetryRequired) {
    const { retryRefundAccounting } = await import('@/app/actions/sales')
    const retried = await retryRefundAccounting(refundId)
    assert.equal(retried.success, true, retried.error)
    await w.post()
  }
  await withdrawCaseRefund({ caseId, refundId, actorId: null, ...(beforeWithdraw ? { beforeWithdraw } : {}) })
}

async function shownCase(w: CaseRefundWorld, caseId: string) {
  const { readReturnCaseDetail } = await import('@/lib/domain/returns/detail')
  const { listReturnCasesOf, returnCaseContext } = await import('@/lib/domain/returns/list')
  const context = await returnCaseContext(w.db, new Date(), 'Europe/London')
  const detail = (await readReturnCaseDetail(w.db, caseId, context))!
  const listed = (await listReturnCasesOf(w.db, { orderId: w.s.orderId }, context)).rows.find((row) => row.id === caseId)!
  return { detail, listed }
}

test('a refund a person withdrew is answered as such, and the shop\'s step does not run for it again', { skip }, async () => {
  await withCaseRefunds(one, async (w) => {
    await w.batch()
    const m = await modules()
    const s = shop()
    const input = { key: `cwr-${randomUUID()}`, beforeRefund: s.beforeRefund, issueStoreCredit: s.issueStoreCredit }
    const done = await cancel(w, input)
    await withdraw(w, done.caseId, done.refundIds[0]!)
    const again = await cancel(w, input)
    assert.deepEqual([again.next, again.refundIds], ['refund_withdrawn', []])
    const view = await shownCase(w, done.caseId)
    assert.equal(view.detail.shopRefundWithdrawn, true)
    assert.match(view.detail.nextStep.text, /withdrawn/)
    assert.equal(view.listed.nextStep.text, view.detail.nextStep.text)

    await assert.rejects(
      () => m.refund.requestCaseRefund({ caseId: done.caseId, idempotencyKey: randomUUID(), actorId: null, beforeRefund: s.beforeRefund, issueStoreCredit: s.issueStoreCredit }),
      /A person withdrew a refund of this case/,
    )
    assert.equal(s.calls.before.length, 1)
    assert.equal((await refunds(w)).length, 0)
    // Staff request it again from the case page.
    await m.refund.requestCaseRefund({ caseId: done.caseId, idempotencyKey: randomUUID(), actorId: 'staff-1', withoutShopSteps: true })
    assert.equal((await refunds(w)).length, 1)
    assert.equal((await cancel(w, input)).next, 'none')
  })
})

test('a money half a person withdrew is answered as withdrawn, beside the store credit that stands', { skip }, async () => {
  await withCaseRefunds(one, async (w) => {
    await w.batch()
    const s = shop({ credit: '20.00' })
    const input = { key: `cwr-${randomUUID()}`, beforeRefund: s.beforeRefund, issueStoreCredit: s.issueStoreCredit }
    const done = await cancel(w, input)
    const [, cash] = await refunds(w)
    await withdraw(w, done.caseId, cash!.id)
    const again = await cancel(w, input)
    assert.deepEqual([again.next, again.refundIds.length], ['refund_withdrawn', 1])
    assert.equal(s.calls.before.length, 1)
  })
})

test('a withdrawal the shop itself made leaves the shop to ask again', { skip }, async () => {
  await withCaseRefunds(one, async (w) => {
    await w.batch()
    const m = await modules()
    const s = shop()
    const input = { key: `cwr-${randomUUID()}`, beforeRefund: s.beforeRefund, issueStoreCredit: s.issueStoreCredit }
    const done = await cancel(w, input)
    await withdraw(w, done.caseId, done.refundIds[0]!, async () => {})
    assert.equal((await cancel(w, input)).next, 'request_refund')
    await m.refund.requestCaseRefund({ caseId: done.caseId, idempotencyKey: randomUUID(), actorId: null, beforeRefund: s.beforeRefund, issueStoreCredit: s.issueStoreCredit })
    assert.equal(s.calls.before.length, 2)
  })
})

test('a shop case is not refunded with a store credit step alone', { skip }, async () => {
  await withCaseRefunds(one, async (w) => {
    await w.batch()
    const m = await modules()
    await atWarehouse(w, async () => {
      const s = shop()
      const done = await cancel(w, { beforeRefund: s.beforeRefund, issueStoreCredit: s.issueStoreCredit })
      await m.stop.confirmStopped({ caseId: done.caseId, actorId: null }, new Date())
      const view = await shownCase(w, done.caseId)
      assert.deepEqual([view.detail.nextStep.text, view.listed.nextStep.text], ['The webshop makes this refund', 'The webshop makes this refund'])
      await assert.rejects(
        () => m.refund.requestCaseRefund({ caseId: done.caseId, idempotencyKey: randomUUID(), actorId: 'staff-1', withoutShopSteps: true, issueStoreCredit: s.issueStoreCredit }),
        /The webshop makes this refund/,
      )
      assert.equal((await refunds(w)).length, 0)
    })
  })
})

test('an owed rest that is requested after all closes its task; with the switch off no task is raised', { skip }, async () => {
  await withCaseRefunds(one, async (w) => {
    await w.batch()
    const m = await modules()
    const { raiseOwedRestTasks } = await import('@/lib/domain/returns/owed-rest-task')
    const { RETURN_CASES_SWITCH_KEY } = await import('@/lib/domain/returns/switch')
    const set = (value: string) => w.db.setting.update({ where: { key: RETURN_CASES_SWITCH_KEY }, data: { value } })
    try {
      const { done } = await owedMoneyHalf(w)
      await set('false')
      await w.db.$transaction((tx) => raiseOwedRestTasks(tx, w.s.orderId))
      assert.deepEqual(await restTasks(w), [])
      await set('true')
      await w.db.$transaction((tx) => raiseOwedRestTasks(tx, w.s.orderId))
      assert.deepEqual((await restTasks(w)).map((task) => task.status), ['OPEN'])
      assert.equal(await m.rest.requestOwedCaseRest(w.db, done.caseId), undefined)
      assert.deepEqual((await restTasks(w)).map((task) => task.status), ['DONE'])
    } finally {
      await set('true')
      await w.db.wmsOperatorTask.deleteMany({ where: { orderId: w.s.orderId } })
    }
  })
})
