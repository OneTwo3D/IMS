/**
 * The server actions of the case page's stop and money steps. The libraries behind them check no permission, so each action has
 * to check it itself, and the switch too. Prices are 10 a unit; the order carries 20 % VAT unless a test says otherwise.
 */
import './scratch-database-setup'
import './no-warehouse-connected'

import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'

import { FreshAuthRequiredError, freshAuthFailureResult } from '@/lib/auth/session-gates'
import { withCaseRefunds, RUN, type CaseRefundWorld } from './return-case-refund-fixtures'

const session = { user: { id: 'refund-actions-user', role: 'ADMIN' } }
/** True: signed in too long ago for a money step. */
let stale = false
mock.module('@/lib/auth/server', {
  namedExports: (() => {
    const need = async (permission?: string) => {
      const { hasPermission } = await import('@/lib/permissions')
      if (permission && !hasPermission(session.user.role, permission as never)) throw new Error(`Forbidden: ${permission}`)
      return session
    }
    const needFresh = async (permission?: string) => {
      await need(permission)
      if (stale) throw new FreshAuthRequiredError({ valid: false, reason: 'stale' } as never)
      return session
    }
    return { requirePermission: need, requireFreshPermission: needFresh, requireInternalUser: async () => session, requireRole: async () => session, requireAuth: async () => session, freshAuthFailureResult }
  })(),
})
mock.module('@/lib/auth', { namedExports: { auth: async () => session } })
mock.module('next/cache', { namedExports: { revalidatePath: () => {}, revalidateTag: () => {}, unstable_cache: (fn: unknown) => fn } })
mock.module('next/headers', { namedExports: { headers: async () => new Headers(), cookies: async () => ({ get: () => undefined, getAll: () => [], has: () => false }) } })

const skip = !RUN && 'set RUN_DB_CONCURRENCY_TESTS=1'
const actions = () => import('@/app/actions/return-cases')
const five = { lines: [5], layers: [{ wh: 'A' as const, qty: 5, cost: 4 }], vat: 0.2 }
const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London' }).format(new Date())
const none = { leaveOut: [] as string[], amounts: {} as Record<string, string>, payBeforeGoods: null as { reason: string } | null }

test.after(async () => {
  if (!RUN) return
  const { db } = await import('@/lib/db')
  await db.user.deleteMany({ where: { id: session.user.id } })
  await db.$disconnect()
})

const world = (name: string, body: (w: CaseRefundWorld) => Promise<void>, options: Parameters<typeof withCaseRefunds>[0] = five) =>
  test(name, { skip, timeout: 300_000 }, () => withCaseRefunds(options, async (w) => {
    session.user.role = 'ADMIN'
    await w.db.user.upsert({ where: { id: session.user.id }, create: { id: session.user.id, email: 'refund-actions@example.invalid', name: 'refund actions', passwordHash: 'x' }, update: {} })
    await body(w)
  }))

const propose = async (w: CaseRefundWorld, caseId: string, how: Partial<typeof none> = {}) => {
  const result = await (await actions()).proposeCaseRefundAction(caseId, { ...none, ...how })
  assert.ok(result.success, JSON.stringify(result))
  return result.proposal
}
const request = async (w: CaseRefundWorld, caseId: string, how: Partial<typeof none> = {}, key: string = randomUUID()) =>
  (await actions()).requestCaseRefundAction(caseId, { ...none, ...how, requestKey: key, version: (await propose(w, caseId, how)).version })
const page = async (caseId: string) => (await (await actions()).getReturnCasePage(caseId))!.case
const refundsOf = (w: CaseRefundWorld) => w.db.salesOrderRefund.findMany({ where: { orderId: w.s.orderId, deletedAt: null } })
const errorOf = (result: { success: boolean; error?: string }) => (result.success ? '' : result.error!)

/** A warehouse system is connected, so a stop has to be confirmed by a person. */
async function withWms(w: CaseRefundWorld, body: () => Promise<void>) {
  const connection = await w.db.wmsConnection.create({ data: { connector: 'mintsoft', label: `refund-actions-${randomUUID().slice(0, 8)}` } })
  try {
    await body()
  } finally {
    await w.db.wmsOrderPushLink.deleteMany({ where: { orderId: w.s.orderId } })
    await w.db.wmsConnection.delete({ where: { id: connection.id } })
  }
}

world('each action is refused without its permission, and nothing changes', async (w) => {
  const a = await actions()
  await withWms(w, async () => {
    const caseId = await w.open('CANCEL', 2)
    const line = await w.db.returnCaseLine.findFirstOrThrow({ where: { caseId } })
    const stop = { lines: [{ caseLineId: line.id, units: '2', remaining: 2 }], requestId: randomUUID() }
    for (const role of ['FINANCE', 'READONLY', 'SUPPLIER']) {
      session.user.role = role
      await assert.rejects(a.confirmStoppedAction(caseId, stop), /Forbidden: sales\.process/, role)
    }
    session.user.role = 'WAREHOUSE'
    assert.deepEqual(await a.confirmStoppedAction(caseId, stop), { success: true, caseId })
    for (const role of ['WAREHOUSE', 'READONLY', 'SUPPLIER']) {
      session.user.role = role
      await assert.rejects(a.proposeCaseRefundAction(caseId, none), /Forbidden: sales\.refund/, role)
      await assert.rejects(a.requestCaseRefundAction(caseId, { ...none, requestKey: randomUUID(), version: 'x' }), /Forbidden: sales\.refund/, role)
      await assert.rejects(a.markCaseRefundPaidAction(caseId, { refundId: 'x', day: today(), reference: 'r', paidGross: '' }), /Forbidden: sales\.refund/, role)
      await assert.rejects(a.withdrawCaseRefundAction(caseId, { refundId: 'x' }), /Forbidden: sales\.refund/, role)
    }
    assert.equal((await refundsOf(w)).length, 0)
    session.user.role = 'FINANCE'
    assert.deepEqual(await request(w, caseId), { success: true, caseId })
  })
})

world('every action is refused while Returns (RMA) is switched off', async (w) => {
  const a = await actions()
  const caseId = await w.open('CANCEL', 2)
  const version = (await propose(w, caseId)).version
  const { RETURN_CASES_SWITCH_KEY } = await import('@/lib/domain/returns/switch')
  const line = await w.db.returnCaseLine.findFirstOrThrow({ where: { caseId } })
  const off = () => w.db.setting.update({ where: { key: RETURN_CASES_SWITCH_KEY }, data: { value: 'false' } })
  await off()
  const results = [
    await a.confirmStoppedAction(caseId, { lines: [{ caseLineId: line.id, units: '1', remaining: 2 }], requestId: randomUUID() }),
    await a.requestCaseRefundAction(caseId, { ...none, requestKey: randomUUID(), version }),
    await a.markCaseRefundPaidAction(caseId, { refundId: 'x', day: today(), reference: 'r', paidGross: '' }),
    await a.withdrawCaseRefundAction(caseId, { refundId: 'x' }),
  ]
  for (const result of results) assert.equal(!result.success && result.code, 'switched_off', JSON.stringify(result))
  assert.match(errorOf(await a.proposeCaseRefundAction(caseId, none)), /switched off/)
  assert.equal((await refundsOf(w)).length, 0)
})

world('some units of a line are confirmed as stopped, once however often it is asked, and only they are proposed', async (w) => {
  const a = await actions()
  await withWms(w, async () => {
    const caseId = await w.open('CANCEL', 3)
    assert.equal((await page(caseId)).toStop[0]!.units, 3)
    const line = await w.db.returnCaseLine.findFirstOrThrow({ where: { caseId } })
    const confirm = (units: string, requestId: string = randomUUID(), remaining = 3) => a.confirmStoppedAction(caseId, { lines: [{ caseLineId: line.id, units, remaining }], requestId })
    for (const bad of ['0', '4', '1.5', '-1', 'x']) assert.equal((await confirm(bad)).success, false, bad)
    const once = randomUUID()
    assert.deepEqual(await confirm('1', once), { success: true, caseId })
    assert.deepEqual(await confirm('1', once), { success: true, caseId })
    const after = await page(caseId)
    assert.equal(after.stage, 'STOPPING')
    assert.deepEqual([after.toStop[0]!.units, after.toStop[0]!.of, after.unstoppedUnits], [2, 3, 2])
    assert.deepEqual((await propose(w, caseId)).rows.map((row) => [row.kind, row.units, row.amount]), [['cancel', 1, '10.00']])
    assert.deepEqual(await confirm('2', randomUUID(), 2), { success: true, caseId })
    assert.equal((await page(caseId)).stage, 'REFUND_DUE')
    assert.deepEqual((await propose(w, caseId)).rows.map((row) => row.units), [3])
    assert.match(errorOf(await confirm('1')), /changed since the page was loaded/)
  })
})

world('one press or many make one refund, and figures that changed since they were shown are refused', async (w) => {
  const a = await actions()
  const caseId = await w.open('CANCEL', 2)
  const shown = await propose(w, caseId)
  assert.deepEqual([shown.total, shown.vatOnTop, shown.rows[0]!.max], ['20.00', true, '50.00'])
  const changed = await a.requestCaseRefundAction(caseId, { ...none, amounts: { [shown.rows[0]!.key]: '12.50' }, requestKey: randomUUID(), version: shown.version })
  assert.match(errorOf(changed), /changed since this was shown/)
  for (const typed of ['', 'twelve', '1,5', '-1', '1e3']) assert.equal((await a.proposeCaseRefundAction(caseId, { ...none, amounts: { [shown.rows[0]!.key]: typed } })).success, false, typed)
  assert.equal((await refundsOf(w)).length, 0)
  const key = randomUUID()
  const send = () => a.requestCaseRefundAction(caseId, { ...none, requestKey: key, version: shown.version })
  const both = await Promise.all([send(), send()])
  assert.ok(both.some((result) => result.success), JSON.stringify(both))
  // The answer was lost and the button is pressed again.
  assert.deepEqual(await send(), { success: true, caseId })
  assert.equal((await refundsOf(w)).length, 1)
  assert.equal(await w.db.activityLog.count({ where: { entityId: w.s.orderId, action: 'return_case_refund_requested' } }), 1)
  const [refund] = (await page(caseId)).refunds
  assert.deepEqual([refund!.paid, refund!.amount, refund!.net, refund!.late], [false, '24.00', '20.00', false])
})

world('returned goods are paid before they arrive only with a reason', async (w) => {
  const a = await actions()
  await w.batch(); await w.ship(); await w.batch()
  const caseId = await w.open('RETURN', 2)
  assert.equal((await page(caseId)).goodsAwaited, true)
  assert.match(errorOf(await a.proposeCaseRefundAction(caseId, none)), /not booked in/)
  const early = await propose(w, caseId, { payBeforeGoods: { reason: '' } })
  const send = (reason: string) => a.requestCaseRefundAction(caseId, { ...none, payBeforeGoods: { reason }, requestKey: randomUUID(), version: early.version })
  assert.match(errorOf(await send('  ')), /Say why/)
  assert.equal((await refundsOf(w)).length, 0)
  assert.deepEqual(await send('Goodwill after a delay'), { success: true, caseId })
  assert.equal((await page(caseId)).goodsAwaited, false)
})

world('a request is paid with another amount, and the closed case still says what was paid with VAT', async (w) => {
  const a = await actions()
  await w.batch()
  const caseId = await w.open('CANCEL', 2)
  assert.ok((await request(w, caseId)).success)
  await w.post()
  const refundId = (await refundsOf(w))[0]!.id
  const pay = (how: Partial<{ day: string; reference: string; paidGross: string }>) =>
    a.markCaseRefundPaidAction(caseId, { refundId, day: today(), reference: 'bank 7', paidGross: '', ...how })
  assert.match(errorOf(await pay({ day: '2099-01-01' })), /future/)
  assert.match(errorOf(await pay({ day: '2020-01-01' })), /before the day the refund was requested/)
  assert.match(errorOf(await pay({ reference: '   ' })), /reference/)
  assert.match(errorOf(await pay({ paidGross: '0' })), /more than 0/)
  assert.match(errorOf(await pay({ paidGross: '12,00' })), /number/)
  assert.deepEqual(await pay({ paidGross: '18.00' }), { success: true, caseId })
  assert.deepEqual(await pay({}), { success: true, caseId, warning: 'This payment was recorded already. Nothing was changed.' })
  const view = await page(caseId)
  assert.deepEqual([view.stage, view.outcome, view.shown.kind, view.shown.amount], ['CLOSED', 'REFUNDED', 'refunded', '18.00'])
  assert.deepEqual([view.refunds[0]!.paid, view.refunds[0]!.amount, view.refunds[0]!.reference], [true, '18.00', 'bank 7'])
  assert.match(view.customerText.en.texts.join(' '), /£18\.00/)
  const listed = (await a.getReturnCasesOf({ orderId: w.s.orderId })).cases[0]!
  assert.deepEqual([listed.amountKind, listed.amount], ['refunded', '18.00'])
})

world('a request is withdrawn, the units are owed again and a second withdrawal changes nothing', async (w) => {
  const a = await actions()
  await w.batch()
  const caseId = await w.open('CANCEL', 2)
  assert.ok((await request(w, caseId)).success)
  const refundId = (await refundsOf(w))[0]!.id
  const first = await a.withdrawCaseRefundAction(caseId, { refundId })
  assert.ok(first.success, JSON.stringify(first))
  assert.ok((await a.withdrawCaseRefundAction(caseId, { refundId })).success)
  const view = await page(caseId)
  assert.deepEqual([view.refunds.length, view.stage, view.refundable], [0, 'REFUND_DUE', true])
  assert.equal(await w.db.activityLog.count({ where: { entityId: w.s.orderId, action: 'refund_request_withdrawn' } }), 1)
})

world('a confirmation made from a page that no longer shows what is left is refused, one after the other or at once', async (w) => {
  const a = await actions()
  await withWms(w, async () => {
    for (const together of [false, true]) {
      const caseId = await w.open('CANCEL', 2)
      const line = await w.db.returnCaseLine.findFirstOrThrow({ where: { caseId } })
      const send = () => a.confirmStoppedAction(caseId, { lines: [{ caseLineId: line.id, units: '1', remaining: 2 }], requestId: randomUUID() })
      const both = together ? await Promise.all([send(), send()]) : [await send(), await send()]
      assert.equal(both.filter((result) => result.success).length, 1, JSON.stringify(both))
      assert.match(both.map(errorOf).join(''), /Reload the page|reload the page/, `together: ${together}`)
      assert.equal(Number((await w.db.returnCaseLine.findUniqueOrThrow({ where: { id: line.id } })).stoppedQty), 1)
    }
  })
})

world('a retry key used again for other units is refused', async (w) => {
  const a = await actions()
  await withWms(w, async () => {
    const caseId = await w.open('CANCEL', 4)
    const line = await w.db.returnCaseLine.findFirstOrThrow({ where: { caseId } })
    const requestId = randomUUID()
    const send = (units: string) => a.confirmStoppedAction(caseId, { lines: [{ caseLineId: line.id, units, remaining: 4 }], requestId })
    assert.ok((await send('1')).success)
    const other = await send('3')
    assert.equal(!other.success && other.code, 'idempotency_conflict', JSON.stringify(other))
    assert.ok((await send('1')).success)
    assert.equal(Number((await w.db.returnCaseLine.findUniqueOrThrow({ where: { id: line.id } })).stoppedQty), 1)
  })
})

for (const [name, options] of [
  ['one line', five],
  ['two lines and an order discount', { lines: [3, 2], layers: [{ wh: 'A' as const, qty: 10, cost: 4 }], vat: 0.2, discount: 7 }],
] as Array<[string, Parameters<typeof withCaseRefunds>[0]]>) {
  world(`whatever is left out, the rows shown add up to the total (${name})`, async (w) => {
    const a = await actions()
    const caseId = await w.open('CANCEL', 1, { amounts: [{ kind: 'GOODWILL', agreedNet: 5 }, { kind: 'GOODWILL', agreedNet: 1.5, salesOrderLineId: w.lines[0]! }] })
    const all = await propose(w, caseId)
    const keys = [...new Set(all.rows.map((row) => row.leaveKey))]
    assert.equal(keys.length, 3)
    for (let set = 0; set < 2 ** keys.length; set++) {
      const leaveOut = keys.filter((_, index) => set & (1 << index))
      const result = await a.proposeCaseRefundAction(caseId, { ...none, leaveOut })
      if (leaveOut.length === keys.length) {
        assert.equal(result.success, false)
        continue
      }
      assert.ok(result.success, JSON.stringify(result))
      const { rows, discount, total } = result.proposal
      assert.ok(rows.every((row) => !leaveOut.includes(row.leaveKey)), `left out ${leaveOut.join()}: ${JSON.stringify(rows)}`)
      assert.equal((rows.reduce((sum, row) => sum + Number(row.amount), 0) - Number(discount ?? 0)).toFixed(2), total, leaveOut.join())
    }
  }, options)
}

world('goodwill left out is not refunded, stays payable later, and a choice with no row is refused', async (w) => {
  const a = await actions()
  await w.batch()
  const caseId = await w.open('CANCEL', 1, { amounts: [{ kind: 'GOODWILL', agreedNet: 5 }] })
  const all = await propose(w, caseId)
  const goodwill = all.rows.find((row) => row.kind === 'goodwill')!
  assert.notEqual(goodwill.key, goodwill.leaveKey)
  for (const bad of [{ leaveOut: [goodwill.key] }, { leaveOut: ['amount:nothing'] }, { amounts: { [goodwill.leaveKey]: '1' } }, { amounts: { 'line:nothing': '1' } }]) {
    assert.match(errorOf(await a.proposeCaseRefundAction(caseId, { ...none, ...bad })), /out of date/, JSON.stringify(bad))
  }
  assert.ok((await request(w, caseId, { leaveOut: [goodwill.leaveKey] })).success)
  assert.deepEqual((await refundsOf(w)).map((refund) => Number(refund.totalForeign)), [10])
  const later = await propose(w, caseId)
  assert.deepEqual(later.rows.map((row) => [row.kind, row.amount]), [['goodwill', '5.00']])
  assert.ok((await request(w, caseId)).success)
  assert.deepEqual((await refundsOf(w)).map((refund) => Number(refund.totalForeign)).sort((x, y) => x - y), [5, 10])
})

world('the reason for paying early is part of what a retry key stands for', async (w) => {
  const a = await actions()
  await w.batch(); await w.ship(); await w.batch()
  const caseId = await w.open('RETURN', 1)
  const version = (await propose(w, caseId, { payBeforeGoods: { reason: '' } })).version
  const key = randomUUID()
  const send = (reason: string) => a.requestCaseRefundAction(caseId, { ...none, payBeforeGoods: { reason }, requestKey: key, version })
  assert.ok((await send('Late delivery')).success)
  const other = await send('Damaged')
  assert.equal(!other.success && other.code, 'idempotency_conflict', JSON.stringify(other))
  assert.ok((await send('Late delivery')).success)
})

world('the figure with VAT does not move when the tax table is edited after the request', async (w) => {
  const a = await actions()
  await w.batch()
  const caseId = await w.open('CANCEL', 2)
  assert.ok((await request(w, caseId)).success)
  const rateId = (await w.db.salesOrderLine.findFirstOrThrow({ where: { orderId: w.s.orderId } })).taxRateId!
  const rate = await w.db.taxRate.findUniqueOrThrow({ where: { id: rateId } })
  const shown = async (label: string, kind: 'due' | 'refunded') => {
    const view = await page(caseId)
    const listed = (await a.getReturnCasesOf({ orderId: w.s.orderId })).cases[0]!
    assert.deepEqual([view.refunds[0]!.amount, view.shown.amount, listed.amountKind, listed.amount], ['24.00', '24.00', kind, '24.00'], label)
    if (kind === 'refunded') assert.match(view.customerText.en.texts.join(' '), /£24\.00/, label)
  }
  await w.db.taxRate.update({ where: { id: rateId }, data: { rate: '0.1000' } })
  await shown('rate edited while waiting', 'due')
  await w.db.taxRate.update({ where: { id: rateId }, data: { rate: rate.rate } })
  await w.post()
  // What was asked is what was paid: the payment corrects nothing.
  assert.ok((await a.markCaseRefundPaidAction(caseId, { refundId: (await refundsOf(w))[0]!.id, day: today(), reference: 'r', paidGross: '24.00' })).success)
  assert.equal(Number((await refundsOf(w))[0]!.totalForeign), 20)
  await w.db.taxRate.update({ where: { id: rateId }, data: { rate: '0.1000' } })
  await shown('rate edited', 'refunded')
  await w.db.taxRate.update({ where: { id: rateId }, data: { accountingTaxType: `${rate.accountingTaxType}_N` } })
  await shown('code remapped', 'refunded')
  await w.db.taxRate.update({ where: { id: rateId }, data: { rate: rate.rate, accountingTaxType: rate.accountingTaxType } })
})

for (const [name, money] of [
  ['VAT and a discount', { vat: 0.2, discount: 7 }],
  ['another currency', { vat: 0.21, currency: 'EUR', fx: 1.17 }],
  ['no VAT', { vat: 0 }],
] as const) {
  world(`the figure with VAT shown before the request is the one asked for (${name})`, async (w) => {
    const caseId = await w.open('CANCEL', 1, { amounts: [{ kind: 'GOODWILL', agreedNet: 1.11 }] })
    const shown = await propose(w, caseId)
    assert.equal(shown.vatOnTop, money.vat > 0)
    assert.ok((await request(w, caseId)).success)
    assert.equal((await page(caseId)).refunds[0]!.amount, shown.totalWithVat)
  }, { ...five, ...money })
}

world('three refunds of one unit of a line of three add up to the line with VAT', async (w) => {
  const line = w.lines[0]!
  await w.db.salesOrderLine.update({ where: { id: line }, data: { totalForeign: '8.325', totalBase: '8.325', taxForeign: '1.665', taxBase: '1.665' } })
  await w.db.salesOrder.update({ where: { id: w.s.orderId }, data: { subtotalForeign: '8.325', subtotalBase: '8.325', taxForeign: '1.665', taxBase: '1.665', totalForeign: '9.99', totalBase: '9.99' } })
  await w.batch()
  const asked: string[] = []
  for (let unit = 0; unit < 3; unit++) {
    const caseId = await w.open('CANCEL', 1)
    const shown = await propose(w, caseId)
    const done = await request(w, caseId)
    assert.ok(done.success, `unit ${unit + 1}: ${JSON.stringify(done)} ${JSON.stringify(shown)}`)
    const amount = (await page(caseId)).refunds[0]!.amount!
    assert.equal(amount, shown.totalWithVat)
    asked.push(amount)
    // Paid and posted before the next one: the refund service takes no second refund while one is unresolved.
    await w.post()
    assert.ok((await (await actions()).markCaseRefundPaidAction(caseId, { refundId: (await page(caseId)).refunds[0]!.id, day: today(), reference: 'r', paidGross: '' })).success)
    await w.post()
  }
  assert.equal(asked.reduce((sum, each) => sum + Number(each), 0).toFixed(2), '9.99', asked.join())
}, { lines: [3], layers: [{ wh: 'A', qty: 5, cost: 4 }], vat: 0.2 })

world('a request is not offered while only the stop is missing, and VAT is mentioned only for rows that have it', async (w) => {
  const a = await actions()
  await withWms(w, async () => {
    const caseId = await w.open('CANCEL', 1)
    assert.equal((await page(caseId)).stopBlocksRefund, true)
    const line = await w.db.returnCaseLine.findFirstOrThrow({ where: { caseId } })
    assert.ok((await a.confirmStoppedAction(caseId, { lines: [{ caseLineId: line.id, units: '1', remaining: 1 }], requestId: randomUUID() })).success)
    assert.equal((await page(caseId)).stopBlocksRefund, false)
    const zero = await w.db.taxRate.create({ data: { name: `zero ${randomUUID()}`, rate: '0.0000', usedFor: 'SALES', accountingTaxType: `ZR_${randomUUID().slice(0, 8)}`, active: true } })
    await w.db.salesOrderLine.update({ where: { id: w.lines[0]! }, data: { taxRateId: zero.id, taxForeign: 0, taxBase: 0 } })
    const shown = await propose(w, caseId)
    assert.deepEqual([shown.vatOnTop, shown.total, shown.totalWithVat], [false, '10.00', '10.00'])
    await w.db.taxRate.update({ where: { id: zero.id }, data: { active: false } })
  })
}, { lines: [3, 2], layers: [{ wh: 'A', qty: 10, cost: 4 }], vat: 0.2 })

world('requesting, paying and withdrawing need a recent sign-in, and a stale one changes nothing', async (w) => {
  const a = await actions()
  await w.batch()
  const caseId = await w.open('CANCEL', 2)
  const version = (await propose(w, caseId)).version
  const key = randomUUID()
  const send = () => a.requestCaseRefundAction(caseId, { ...none, requestKey: key, version })
  const state = async () => JSON.stringify([await refundsOf(w), await w.db.returnCaseEvent.count({ where: { caseId } }), await w.db.activityLog.count({ where: { entityId: w.s.orderId } })])
  const refused = async (call: () => Promise<unknown>) => {
    const before = await state()
    stale = true
    try {
      const result = await call() as { success: boolean; code?: string }
      assert.deepEqual([result.success, result.code], [false, 'fresh_auth_required'], JSON.stringify(result))
    } finally {
      stale = false
    }
    assert.equal(await state(), before)
  }
  await refused(send)
  // Looking needs no recent sign-in.
  stale = true
  await propose(w, caseId)
  stale = false
  // Signed in again: the same key makes the refund.
  assert.deepEqual(await send(), { success: true, caseId })
  const refundId = (await refundsOf(w))[0]!.id
  await refused(() => a.markCaseRefundPaidAction(caseId, { refundId, day: today(), reference: 'r', paidGross: '' }))
  await refused(() => a.withdrawCaseRefundAction(caseId, { refundId }))
})
