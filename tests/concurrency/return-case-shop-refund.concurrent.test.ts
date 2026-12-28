/**
 * A WooCommerce refund and the refund a return case asked for, against a real database: linked by IMS when nothing else could be meant,
 * asked on the case otherwise, and booked once whatever stops or races. Prices are 10 a unit and a unit costs 4. No shop is contacted.
 */
import './scratch-database-setup'
import './no-warehouse-connected'

import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'

import { assertFinished, mockRequestEnvironment, withCaseRefunds, withScheme, RUN, type CaseRefundWorld, type OrderMoney } from './return-case-refund-fixtures'

mockRequestEnvironment()
const skip = !RUN
const one = { lines: [5], layers: [{ wh: 'A' as const, qty: 5, cost: 4 }] }
const n = (value: unknown) => Number(value ?? 0)
const today = () => new Date().toISOString().slice(0, 10)
const ROUNDS = 10

type Shop = { orderId: number; deliver: (refund: unknown, deps?: Record<string, unknown>) => Promise<{ outcome: string; error?: string }> }

/** The order as one of the shop's. Removes its link and parked rows afterwards. */
async function withShop(w: CaseRefundWorld, body: (shop: Shop) => Promise<void>) {
  const orderId = Number.parseInt(randomUUID().replace(/\D/g, '').padEnd(8, '1').slice(0, 8), 10)
  await w.db.shoppingOrderLink.create({ data: { orderId: w.s.orderId, connector: 'woocommerce', externalOrderId: String(orderId) } })
  await w.db.warehouse.updateMany({ where: { id: { in: [w.warehouses.A, w.warehouses.B] } }, data: { syncToStore: true } })
  const { syncWcRefund } = await import('@/lib/connectors/woocommerce/sync/refund-sync')
  try {
    await body({ orderId, deliver: (refund, deps = {}) => syncWcRefund(orderId, refund as never, { db: w.db as never, ...deps }) as never })
  } finally {
    await w.db.shoppingSyncLog.deleteMany({ where: { entityId: w.s.orderId } })
  }
}

const wcId = () => 1_000_000 + Math.floor(Math.random() * 900_000_000)
function shopRefund(id: number, amount: number, extra: Record<string, unknown> = {}) {
  const at = `${today()}T10:00:00`
  return { id, parent_id: 1, date_created: at, date_created_gmt: at, amount: amount.toFixed(2), reason: '', refunded_by: 1, refunded_payment: true, meta_data: [], line_items: [], shipping_lines: [], fee_lines: [], ...extra }
}

const requested = async (w: CaseRefundWorld, units = 2) => {
  const caseId = await w.open('CANCEL', units)
  const made = await w.request(caseId)
  await w.post()
  return { caseId, refundId: made.refundId }
}
const refundRow = (w: CaseRefundWorld, id: string) => w.db.salesOrderRefund.findUniqueOrThrow({ where: { id } })
const liveRefunds = (w: CaseRefundWorld) => w.db.salesOrderRefund.findMany({ where: { orderId: w.s.orderId, deletedAt: null }, orderBy: { createdAt: 'asc' } })
const parks = (w: CaseRefundWorld) => w.db.shoppingSyncLog.findMany({ where: { entityId: w.s.orderId, status: 'QUARANTINED' }, orderBy: { createdAt: 'asc' } })
const openTasks = (w: CaseRefundWorld) => w.db.wmsOperatorTask.count({ where: { orderId: w.s.orderId, reason: 'SHOP_REFUND_DUE', status: 'OPEN' } })
const activity = (w: CaseRefundWorld, action: string) => w.db.activityLog.count({ where: { entityId: w.s.orderId, action } })
const creditNotes = (w: CaseRefundWorld, refundId: string) => w.db.accountingSyncLog.count({ where: { referenceId: refundId, type: 'CREDIT_NOTE', status: { notIn: ['CANCELLED', 'FAILED'] } } })

/** Every entry of a refund, without the ids and texts that differ from one order to another. */
async function ledger(w: CaseRefundWorld, refundId: string) {
  const rows = await w.db.accountingSyncLog.findMany({ where: { referenceId: refundId, status: { notIn: ['CANCELLED', 'FAILED'] } }, select: { type: true, payload: true } })
  const strip = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(strip).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
    if (value === null || typeof value !== 'object') return value
    return Object.fromEntries(Object.entries(value).filter(([key]) => !/id$|ids$|number|reference|narration|description|contact|name|key|sku|code$|taxType/i.test(key) || key === 'accountCode')
      .sort(([a], [b]) => a.localeCompare(b)).map(([key, inner]) => [key, strip(inner)]))
  }
  return rows.map((row) => JSON.stringify([row.type, strip(row.payload)])).sort()
}

const readPayments = async (w: CaseRefundWorld, caseId: string) =>
  (await import('@/lib/domain/returns/case-shop-payment-view')).readCaseShopPayments(w.db as never, w.s.orderId, caseId)
const answer = async (w: CaseRefundWorld, input: { caseId: string; parkId: string; refundId?: string; answer: 'PAID_THIS' | 'REST_FOLLOWS' | 'ONLY_THIS' | 'REST_PAID' | 'SEPARATE' }, deps: { queue?: () => Promise<string | undefined>; beforeImport?: () => Promise<void> } = {}) =>
  (await import('@/lib/domain/returns/case-shop-payment')).answerCaseShopPayment(w.db as never, { actorId: null, ...input }, deps)
const markPaid = async (w: CaseRefundWorld, caseId: string, refundId: string, how: { paidIn?: 'BANK' | 'SHOP'; paidGross?: number } = {}) =>
  (await import('@/lib/domain/returns/case-refund-payment')).markCaseRefundPaid({ caseId, refundId, day: today(), reference: 'bank 1', actorId: null, ...how })

/** A real user: what a person confirms is written with their name. */
async function withUser(w: CaseRefundWorld, body: (userId: string) => Promise<void>) {
  const user = await w.db.user.create({ data: { email: `shop-${randomUUID().slice(0, 8)}@example.test`, name: 'Confirmer', role: 'ADMIN', active: true, passwordHash: 'x' }, select: { id: true } })
  try {
    await body(user.id)
  } finally {
    await w.db.activityLog.deleteMany({ where: { userId: user.id } })
    await w.db.user.deleteMany({ where: { id: user.id } })
  }
}

/** A database that refuses one activity row of one order: the whole transaction that writes it stops there. */
async function whileActivityFails(w: CaseRefundWorld, action: string, body: () => Promise<void>) {
  const name = `stop_${randomUUID().replaceAll('-', '').slice(0, 16)}`
  await w.db.$executeRawUnsafe(`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'stopped here'; END $$`)
  await w.db.$executeRawUnsafe(`CREATE TRIGGER ${name} BEFORE INSERT ON activity_logs FOR EACH ROW WHEN (NEW."entityId" = '${w.s.orderId}' AND NEW.action = '${action}') EXECUTE FUNCTION ${name}()`)
  try {
    await body()
  } finally {
    await w.db.$executeRawUnsafe(`DROP TRIGGER ${name} ON activity_logs`)
    await w.db.$executeRawUnsafe(`DROP FUNCTION ${name}()`)
  }
}
const stopQueue = async (): Promise<string | undefined> => { throw new Error('stopped before the queue') }

const MONEY: Array<[string, OrderMoney, number]> = [['GBP zero rated', {}, 20], ['GBP VAT 20%', { vat: 0.2 }, 24], ['EUR VAT 20%', { vat: 0.2, currency: 'EUR', fx: 1.25 }, 24]]

test('one waiting refund and the same amount: linked and recorded by IMS, with the entries a payment by hand makes; a penny off is not', { skip }, async () => {
  for (const [label, money, gross] of MONEY) {
    let byHand: string[] = []
    await withCaseRefunds({ ...one, ...money }, async (w) => {
      await w.batch()
      const { caseId, refundId } = await requested(w)
      await markPaid(w, caseId, refundId, { paidIn: 'SHOP' })
      byHand = await ledger(w, refundId)
      assert.equal((await refundRow(w, refundId)).paidGrossForeign?.toNumber(), gross, label)
    })
    await withCaseRefunds({ ...one, ...money }, (w) => withShop(w, async (shop) => {
      await w.batch()
      const { caseId, refundId } = await requested(w)
      for (const off of [-0.01, 0.01]) {
        const id = wcId()
        assert.equal((await shop.deliver(shopRefund(id, gross + off))).outcome, 'quarantined-refusal', `${label} ${off}`)
        assert.equal((await refundRow(w, refundId)).paymentState, 'WAITING')
        assert.equal((await refundRow(w, refundId)).externalRefundId, null)
      }
      await w.db.shoppingSyncLog.deleteMany({ where: { entityId: w.s.orderId } })
      const id = wcId()
      assert.equal((await shop.deliver(shopRefund(id, gross))).outcome, 'applied', label)
      assert.equal((await shop.deliver(shopRefund(id, gross))).outcome, 'already-applied', label)
      const refund = await refundRow(w, refundId)
      assert.deepEqual([refund.paymentState, refund.externalRefundId, refund.paidGrossForeign?.toNumber()], ['SETTLED', id, gross], label)
      assert.equal((await liveRefunds(w)).length, 1, label)
      assert.equal(await creditNotes(w, refundId), 1, label)
      assert.equal(await openTasks(w), 0, label)
      assert.equal(await activity(w, 'wc_refund_linked_by_ims'), 1, label)
      assert.deepEqual(await ledger(w, refundId), byHand, label)
      assert.equal((await w.db.returnCase.findUniqueOrThrow({ where: { id: caseId } })).stage, 'CLOSED', label)
      await assertFinished(w, { sent: 3, kept: 30, fx: money.fx ?? 1 }, label)
    }))
  }
})

test('the same shop refund delivered twice at once is booked once', { skip }, async () => {
  for (let round = 0; round < ROUNDS; round++) {
    await withCaseRefunds(one, (w) => withShop(w, async (shop) => {
      await w.batch()
      const { refundId } = await requested(w)
      const payload = shopRefund(wcId(), 20)
      const results = await Promise.all([shop.deliver(payload), shop.deliver(payload)])
      assert.deepEqual(results.map((result) => result.outcome).sort(), ['already-applied', 'applied'], `${round} ${JSON.stringify(results)}`)
      assert.equal((await liveRefunds(w)).length, 1)
      assert.equal(await creditNotes(w, refundId), 1)
      assert.equal(await activity(w, 'wc_refund_linked_by_ims'), 1)
      assert.equal((await parks(w)).length, 0)
    }))
  }
})

test('two shop refunds of the same amount for one waiting refund: one is linked, the other is asked about', { skip }, async () => {
  for (let round = 0; round < ROUNDS; round++) {
    await withCaseRefunds(one, (w) => withShop(w, async (shop) => {
      await w.batch()
      const { caseId, refundId } = await requested(w)
      const results = await Promise.all([shop.deliver(shopRefund(wcId(), 20)), shop.deliver(shopRefund(wcId(), 20))])
      assert.deepEqual(results.map((result) => result.outcome).sort(), ['applied', 'quarantined-refusal'], `${round} ${JSON.stringify(results)}`)
      assert.equal((await liveRefunds(w)).length, 1)
      assert.equal(await creditNotes(w, refundId), 1)
      const [payment] = await readPayments(w, caseId)
      assert.deepEqual([payment!.paid, payment!.choices.length], ['20.00', 0], 'only "a separate refund" is left to answer')
    }))
  }
})

test('the import racing "Mark as paid", "Withdraw" and a second request never books twice and never links a withdrawn refund', { skip }, async () => {
  const { withdrawCaseRefund } = await import('@/lib/domain/returns/case-refund-withdraw')
  for (let round = 0; round < ROUNDS; round++) {
    for (const rival of ['paid-shop', 'paid-bank', 'withdraw', 'second request'] as const) {
      await withCaseRefunds(one, (w) => withShop(w, async (shop) => {
        await w.batch()
        const { caseId, refundId } = await requested(w)
        const secondCase = rival === 'second request' ? await w.open('CANCEL', 2) : ''
        const id = wcId()
        const act = () => rival === 'withdraw' ? withdrawCaseRefund({ caseId, refundId, actorId: null })
          : rival === 'second request' ? w.request(secondCase)
            : markPaid(w, caseId, refundId, { paidIn: rival === 'paid-bank' ? 'BANK' : 'SHOP' })
        const [delivered, other] = await Promise.allSettled([shop.deliver(shopRefund(id, 20)), act()])
        const label = `${round} ${rival} ${JSON.stringify([delivered, other])}`
        if (delivered.status === 'fulfilled' && delivered.value.outcome === 'retryable-failure') {
          await w.post()
          const again = await shop.deliver(shopRefund(id, 20))
          assert.notEqual(again.outcome, 'retryable-failure', `${label} ${JSON.stringify(again)}`)
        }
        const all = await w.db.salesOrderRefund.findMany({ where: { orderId: w.s.orderId } })
        const mine = all.find((row) => row.id === refundId)!
        assert.equal(all.filter((row) => row.externalRefundId === id).length <= 1, true, label)
        for (const row of all) assert.equal((await creditNotes(w, row.id)) <= 1, true, label)
        if (mine.deletedAt) assert.equal(mine.externalRefundId, null, label)
        if (rival === 'paid-shop' || rival === 'paid-bank') {
          assert.equal(mine.paymentState, 'SETTLED', label)
          assert.equal(await creditNotes(w, refundId), 1, label)
          // Linked to this refund, or (paid by bank first) a refund of its own.
          assert.equal(all.some((row) => row.externalRefundId === id) || (await parks(w)).length === 1, true, label)
          if (rival === 'paid-shop') assert.equal(all.length, 1, label)
        }
        if (rival === 'second request' && other.status === 'fulfilled') {
          assert.equal(mine.externalRefundId === id ? mine.paymentState === 'SETTLED' : mine.paymentState === 'WAITING' && (await parks(w)).length === 1, true, label)
        }
      }))
    }
  }
})

test('two answers, or an answer and the parked row, at once: applied once', { skip }, async () => {
  const { confirmParkedRefundSettlement } = await import('@/lib/domain/sales/shop-refund-confirm')
  const { RETURN_CASES_SWITCH_KEY } = await import('@/lib/domain/returns/switch')
  for (let round = 0; round < ROUNDS; round++) {
    await withCaseRefunds(one, (w) => withUser(w, (person) => withShop(w, async (shop) => {
      await w.batch()
      const { caseId, refundId } = await requested(w)
      // Parked while the switch was off, so that both ways of answering apply to an equal amount.
      await w.db.setting.update({ where: { key: RETURN_CASES_SWITCH_KEY }, data: { value: 'false' } })
      const id = wcId()
      assert.equal((await shop.deliver(shopRefund(id, 20))).outcome, 'quarantined-refusal')
      await w.db.setting.update({ where: { key: RETURN_CASES_SWITCH_KEY }, data: { value: 'true' } })
      const [park] = await parks(w)
      await w.db.shoppingSyncLog.update({ where: { id: park!.id }, data: { errorMessage: `${park!.errorMessage} Answer it on the return case page.` } })
      await w.db.accountingSyncLog.updateMany({ where: { status: 'PENDING' }, data: { status: 'SYNCED' } })
      const results = await Promise.allSettled([
        answer(w, { caseId, parkId: park!.id, refundId, answer: 'PAID_THIS' }),
        confirmParkedRefundSettlement(w.db as never, { parkId: park!.id, imsRefundId: refundId, userId: person }),
        shop.deliver(shopRefund(id, 20)),
      ])
      const label = `${round} ${JSON.stringify(results)}`
      const refund = await refundRow(w, refundId)
      assert.deepEqual([refund.paymentState, refund.externalRefundId], ['SETTLED', id], label)
      assert.equal((await liveRefunds(w)).length, 1, label)
      assert.equal(await creditNotes(w, refundId), 1, label)
      assert.equal(await activity(w, 'wc_refund_confirmed_settles_ims_refund'), 1, label)
      assert.equal((await parks(w)).length, 0, label)
      assert.equal(await openTasks(w), 0, label)
      await assertFinished(w, { sent: 3, kept: 30 }, label)
    })))
  }
})

test('an automatic link that stops part way leaves nothing, or is finished by the next delivery and by the cron', { skip }, async () => {
  const { finishCaseShopPayments } = await import('@/lib/domain/returns/case-shop-payment-rest')
  await withCaseRefunds(one, (w) => withShop(w, async (shop) => {
    await w.batch()
    const { refundId } = await requested(w)
    const payload = shopRefund(wcId(), 20)
    await whileActivityFails(w, 'wc_refund_linked_by_ims', async () => {
      await shop.deliver(payload).catch(() => undefined)
      const refund = await refundRow(w, refundId)
      assert.deepEqual([refund.paymentState, refund.externalRefundId, await creditNotes(w, refundId), await openTasks(w)], ['WAITING', null, 0, 1], 'nothing of it stayed')
    })
    await w.db.shoppingSyncLog.deleteMany({ where: { entityId: w.s.orderId } })
    assert.equal((await shop.deliver(payload)).outcome, 'applied')
    await assertFinished(w, { sent: 3, kept: 30 }, 'after a stop inside')
  }))
  for (const finisher of ['delivery', 'cron'] as const) {
    await withCaseRefunds(one, (w) => withShop(w, async (shop) => {
      await w.batch()
      const { refundId } = await requested(w)
      const payload = shopRefund(wcId(), 20)
      await shop.deliver(payload, { queueSettledRefund: stopQueue }).catch(() => undefined)
      const stopped = await refundRow(w, refundId)
      assert.deepEqual([stopped.paymentState, stopped.externalRefundId !== null, stopped.accountingRetryRequired, await creditNotes(w, refundId)], ['SETTLED', true, true, 0], finisher)
      if (finisher === 'delivery') assert.equal((await shop.deliver(payload)).outcome, 'already-applied')
      else assert.equal((await finishCaseShopPayments(w.db as never)).queued >= 1, true)
      assert.equal(await creditNotes(w, refundId), 1, finisher)
      assert.equal((await refundRow(w, refundId)).accountingRetryRequired, false, finisher)
      await assertFinished(w, { sent: 3, kept: 30 }, finisher)
    }))
  }
})

test('a person\'s answer and confirmation that stop part way leave nothing, or are finished by asking again', { skip }, async () => {
  const { confirmParkedRefundSettlement } = await import('@/lib/domain/sales/shop-refund-confirm')
  for (const way of ['answer', 'confirm'] as const) {
    await withCaseRefunds(one, (w) => withUser(w, (person) => withShop(w, async (shop) => {
      await w.batch()
      const { caseId, refundId } = await requested(w)
      const id = wcId()
      // Two waiting refunds make a person's question; the second is withdrawn so that only the first is left.
      const otherCase = await w.open('CANCEL', 2)
      const second = await w.request(otherCase)
      assert.equal((await shop.deliver(shopRefund(id, 20))).outcome, 'quarantined-refusal')
      await (await import('@/lib/domain/returns/case-refund-withdraw')).withdrawCaseRefund({ caseId: otherCase, refundId: second.refundId, actorId: null })
      await w.post()
      const [park] = await parks(w)
      const run = (queue?: () => Promise<string | undefined>) => way === 'answer'
        ? answer(w, { caseId, parkId: park!.id, refundId, answer: 'PAID_THIS' }, queue ? { queue } : {})
        : confirmParkedRefundSettlement(w.db as never, { parkId: park!.id, imsRefundId: refundId, userId: person, ...(queue ? { queue } : {}) } as never)
      await whileActivityFails(w, 'wc_refund_confirmed_settles_ims_refund', async () => {
        await run().catch(() => undefined)
        const refund = await refundRow(w, refundId)
        assert.deepEqual([refund.paymentState, refund.externalRefundId, await creditNotes(w, refundId), (await parks(w)).length], ['WAITING', null, 0, 1], `${way}: nothing of it stayed`)
      })
      const tried = await run(stopQueue).catch((error: Error) => error.message)
      assert.match(String(tried), /stopped before the queue/, way)
      const stopped = await refundRow(w, refundId)
      assert.deepEqual([stopped.paymentState, stopped.externalRefundId, stopped.accountingRetryRequired], ['SETTLED', id, true], way)
      await run()
      await run()
      assert.equal(await creditNotes(w, refundId), 1, way)
      assert.equal((await refundRow(w, refundId)).accountingRetryRequired, false, way)
      assert.equal((await parks(w)).length, 0, way)
    })))
  }
})

test('another amount: the case asks; "that is right", "the rest follows" and "a separate refund" each apply once', { skip }, async () => {
  for (const vat of [0, 0.2]) {
    const paid = 15 * (1 + vat)
    let byHand: string[] = []
    await withCaseRefunds({ ...one, vat }, async (w) => {
      await w.batch()
      const { caseId, refundId } = await requested(w)
      await markPaid(w, caseId, refundId, { paidIn: 'SHOP', paidGross: paid })
      byHand = await ledger(w, refundId)
    })
    for (const choice of ['PAID_THIS', 'REST_FOLLOWS', 'SEPARATE'] as const) {
      const label = `${choice} vat ${vat}`
      await withCaseRefunds({ ...one, vat }, (w) => withShop(w, async (shop) => {
        await w.batch()
        const { caseId, refundId } = await requested(w)
        const id = wcId()
        assert.equal((await shop.deliver(shopRefund(id, paid))).outcome, 'quarantined-refusal', label)
        assert.equal((await shop.deliver(shopRefund(id, paid))).outcome, 'handled-unapplied-resolvable', label)
        assert.equal((await liveRefunds(w)).length, 1, label)
        assert.equal(await creditNotes(w, refundId), 0, label)
        const [payment] = await readPayments(w, caseId)
        assert.deepEqual(
          [payment!.paid, payment!.choices.map((each) => [each.asked, each.canPay, each.restFollows])],
          [paid.toFixed(2), [[(20 * (1 + vat)).toFixed(2), true, (5 * (1 + vat)).toFixed(2)]]], label,
        )
        const give = () => answer(w, { caseId, parkId: payment!.parkId, refundId, answer: choice })
        assert.equal((await give()).alreadyAnswered, false, label)
        assert.equal((await give()).alreadyAnswered, true, label)
        assert.equal((await parks(w)).length, 0, label)
        assert.equal((await readPayments(w, caseId)).length, 0, label)
        const rows = await liveRefunds(w)
        if (choice === 'PAID_THIS') {
          assert.equal(rows.length, 1, label)
          assert.deepEqual(await ledger(w, refundId), byHand, label)
          await assertFinished(w, { sent: 3, kept: 35 }, label)
        } else if (choice === 'REST_FOLLOWS') {
          assert.equal(rows.length, 2, label)
          const rest = rows.find((row) => row.id !== refundId)!
          assert.deepEqual([rest.paymentState, n(rest.totalForeign), rest.returnCaseId], ['WAITING', 5, caseId], label)
          await w.post()
          await markPaid(w, caseId, rest.id, { paidIn: 'BANK' })
          await assertFinished(w, { sent: 3, kept: 30 }, label)
        } else {
          assert.equal(rows.length, 2, label)
          const separate = rows.find((row) => row.id !== refundId)!
          assert.deepEqual([separate.externalRefundId, separate.returnCaseId], [id, null], label)
          assert.equal((await refundRow(w, refundId)).paymentState, 'WAITING', label)
          assert.equal(await openTasks(w), 1, label)
        }
      }))
    }
  }
})

test('more than asked is taken up to what the order can still refund, and refused beyond it with the parked row left', { skip }, async () => {
  await withCaseRefunds(one, (w) => withShop(w, async (shop) => {
    await w.batch()
    const { caseId, refundId } = await requested(w)
    const id = wcId()
    await shop.deliver(shopRefund(id, 51))
    const [payment] = await readPayments(w, caseId)
    assert.equal(payment!.choices[0]!.restFollows, null)
    await assert.rejects(() => answer(w, { caseId, parkId: payment!.parkId, refundId, answer: 'REST_FOLLOWS' }), /only when less was paid/)
    await assert.rejects(() => answer(w, { caseId, parkId: payment!.parkId, refundId, answer: 'PAID_THIS' }), /order total|more than is left/)
    assert.equal((await parks(w)).length, 1)
    assert.equal((await refundRow(w, refundId)).paymentState, 'WAITING')
    const more = wcId()
    await w.db.shoppingSyncLog.deleteMany({ where: { entityId: w.s.orderId } })
    await shop.deliver(shopRefund(more, 24))
    const [again] = await readPayments(w, caseId)
    await answer(w, { caseId, parkId: again!.parkId, refundId, answer: 'PAID_THIS' })
    assert.equal(n((await refundRow(w, refundId)).totalForeign), 24)
    await assertFinished(w, { sent: 3, kept: 26 }, 'more than asked')
  }))
})

test('two waiting refunds: the person picks one; a parked row of another order cannot be answered from this case', { skip }, async () => {
  await withCaseRefunds(one, (w) => withShop(w, async (shop) => {
    await w.batch()
    const first = await requested(w)
    const otherCase = await w.open('CANCEL', 2)
    const second = await w.request(otherCase)
    await w.post()
    const id = wcId()
    assert.equal((await shop.deliver(shopRefund(id, 20))).outcome, 'quarantined-refusal')
    const [payment] = await readPayments(w, first.caseId)
    await assert.rejects(() => answer(w, { caseId: first.caseId, parkId: payment!.parkId, answer: 'PAID_THIS' }), /Choose the refund/)
    await assert.rejects(() => answer(w, { caseId: first.caseId, parkId: payment!.parkId, refundId: second.refundId, answer: 'PAID_THIS' }), /no longer waiting/)

    const [park] = await parks(w)
    const elsewhere = await w.db.shoppingSyncLog.create({
      data: { direction: park!.direction, status: 'QUARANTINED', entityType: 'SalesOrder', entityId: `other-${randomUUID()}`, externalId: String(wcId()), errorMessage: park!.errorMessage, payload: park!.payload as never },
    })
    try {
      for (const choice of ['PAID_THIS', 'REST_FOLLOWS', 'SEPARATE'] as const) {
        await assert.rejects(() => answer(w, { caseId: first.caseId, parkId: elsewhere.id, refundId: first.refundId, answer: choice }), /no longer waiting for an answer/, choice)
      }
      assert.equal((await w.db.shoppingSyncLog.findUniqueOrThrow({ where: { id: elsewhere.id } })).status, 'QUARANTINED')
      assert.equal((await refundRow(w, first.refundId)).externalRefundId, null)
    } finally {
      await w.db.shoppingSyncLog.delete({ where: { id: elsewhere.id } })
    }

    await answer(w, { caseId: first.caseId, parkId: payment!.parkId, refundId: first.refundId, answer: 'PAID_THIS' })
    assert.equal((await refundRow(w, first.refundId)).externalRefundId, id)
    assert.equal((await refundRow(w, second.refundId)).paymentState, 'WAITING')
  }))
})

test('paid by bank: the task closes and a later shop refund is its own; refunded in the shop: it is linked and nothing is booked again', { skip }, async () => {
  for (const paidIn of ['BANK', 'SHOP'] as const) {
    await withCaseRefunds(one, (w) => withShop(w, async (shop) => {
      await w.batch()
      const { caseId, refundId } = await requested(w)
      await markPaid(w, caseId, refundId, { paidIn })
      assert.equal(await openTasks(w), paidIn === 'BANK' ? 0 : 1, paidIn)
      const before = await ledger(w, refundId)
      const id = wcId()
      // Paid from the bank, a shop refund of the very amount may be that payment or a second one: a person says.
      assert.equal((await shop.deliver(shopRefund(id, 20))).outcome, paidIn === 'BANK' ? 'quarantined-refusal' : 'applied', paidIn)
      const rows = await liveRefunds(w)
      if (paidIn === 'BANK') {
        assert.equal(rows.length, 1)
        const [payment] = await readPayments(w, caseId)
        assert.deepEqual(payment!.choices.map((choice) => [choice.refundId, choice.canPay]), [[refundId, true]])
        await answer(w, { caseId, parkId: payment!.parkId, refundId, answer: 'PAID_THIS' })
        assert.equal((await liveRefunds(w)).length, 1)
        assert.equal((await refundRow(w, refundId)).externalRefundId, id)
        assert.deepEqual(await ledger(w, refundId), before, 'nothing is booked a second time')
      } else {
        assert.equal(rows.length, 1)
        assert.equal((await refundRow(w, refundId)).externalRefundId, id)
        assert.equal(await openTasks(w), 0)
        assert.deepEqual(await ledger(w, refundId), before)
        await assertFinished(w, { sent: 3, kept: 30 }, paidIn)
      }
    }))
  }
})

test('a withdrawn request is never linked; a shop refund before the request is imported on its own and the case asks', { skip }, async () => {
  for (const when of ['withdrawn', 'before the request'] as const) {
    await withCaseRefunds(one, (w) => withShop(w, async (shop) => {
      await w.batch()
      const caseId = await w.open('CANCEL', 2)
      if (when === 'withdrawn') {
        const made = await w.request(caseId)
        await w.post()
        await (await import('@/lib/domain/returns/case-refund-withdraw')).withdrawCaseRefund({ caseId, refundId: made.refundId, actorId: null })
      }
      const id = wcId()
      assert.equal((await shop.deliver(shopRefund(id, 20))).outcome, 'applied', when)
      const rows = await liveRefunds(w)
      assert.deepEqual(rows.map((row) => [row.externalRefundId, row.returnCaseId]), [[id, null]], when)
      const found = await w.db.returnCase.findUniqueOrThrow({ where: { id: caseId } })
      assert.equal((await activity(w, 'wc_refund_linked_by_ims')), 0, when)
      // The case is asked about a payment of the very amount it had requested. Before any request nothing says they belong together.
      assert.equal(found.openQuestion, when === 'withdrawn' ? 'refunded_outside' : null, when)
    }))
  }
})

test('store credit is not money: it is parked and pays nothing; with the switch off the older question is asked', { skip }, async () => {
  const { RETURN_CASES_SWITCH_KEY } = await import('@/lib/domain/returns/switch')
  const { STORE_CREDIT_ATTEMPT_META } = await import('@/lib/domain/sales/refund-cn-parity')
  await withCaseRefunds(one, (w) => withShop(w, async (shop) => {
    await w.batch()
    const { caseId, refundId } = await requested(w)
    const result = await shop.deliver(shopRefund(wcId(), 20, { refunded_payment: false, meta_data: [{ key: STORE_CREDIT_ATTEMPT_META, value: 'a1' }] }))
    assert.equal(result.outcome, 'quarantined-refusal')
    assert.equal((await refundRow(w, refundId)).paymentState, 'WAITING')
    const [payment] = await readPayments(w, caseId)
    assert.deepEqual([payment!.storeCredit, payment!.choices.length], [true, 0])
    await assert.rejects(() => answer(w, { caseId, parkId: payment!.parkId, refundId, answer: 'PAID_THIS' }), /store credit/)

    await w.db.shoppingSyncLog.deleteMany({ where: { entityId: w.s.orderId } })
    await w.db.setting.update({ where: { key: RETURN_CASES_SWITCH_KEY }, data: { value: 'false' } })
    const off = await shop.deliver(shopRefund(wcId(), 20))
    assert.equal(off.outcome, 'quarantined-refusal')
    assert.match(off.error ?? '', /Confirm this WooCommerce refund settles IMS refund/)
    assert.doesNotMatch(off.error ?? '', /return case page/)
    await assert.rejects(() => answer(w, { caseId, parkId: payment!.parkId, refundId, answer: 'PAID_THIS' }), /switched off/)
  }))
})

test('paid in the shop for another amount: the open task asks for that amount, and its shop refund is linked', { skip }, async () => {
  await withCaseRefunds(one, (w) => withShop(w, async (shop) => {
    await w.batch()
    const { caseId, refundId } = await requested(w)
    await markPaid(w, caseId, refundId, { paidIn: 'SHOP', paidGross: 18 })
    const task = await w.db.wmsOperatorTask.findFirstOrThrow({ where: { orderId: w.s.orderId, reason: 'SHOP_REFUND_DUE', status: 'OPEN' } })
    assert.equal((task.payload as { shopRefund: { grossForeign: string } }).shopRefund.grossForeign, '18.00')
    const id = wcId()
    assert.equal((await shop.deliver(shopRefund(id, 18))).outcome, 'applied')
    assert.equal((await liveRefunds(w)).length, 1)
    assert.equal((await refundRow(w, refundId)).externalRefundId, id)
    assert.equal(await openTasks(w), 0)
  }))
})

const caseDetail = async (w: CaseRefundWorld, caseId: string) => {
  const list = await import('@/lib/domain/returns/list')
  const context = await list.returnCaseContext(w.db as never, new Date(), 'Europe/London')
  const found = (await (await import('@/lib/domain/returns/detail')).readReturnCaseDetail(w.db as never, caseId, context))!
  const [row] = await list.listReturnCasesOf(w.db as never, { orderId: w.s.orderId }, context).then((result) => (Array.isArray(result) ? result : (result as { rows: Array<{ id: string; nextStep: { text: string } }> }).rows).filter((each) => each.id === caseId))
  return { detail: found, listStep: row?.nextStep.text }
}
const withdraw = async (w: CaseRefundWorld, caseId: string, refundId: string) =>
  (await import('@/lib/domain/returns/case-refund-withdraw')).withdrawCaseRefund({ caseId, refundId, actorId: null })
const WAITS = /WooCommerce refund \d+ of 18\.00 waits for an answer on a return case of this order\. Answer it on that case first\./

test('while a shop refund of another amount waits for an answer, "Mark as paid" is refused and changes nothing', { skip }, async () => {
  await withCaseRefunds(one, (w) => withShop(w, async (shop) => {
    await w.batch()
    const { caseId, refundId } = await requested(w)
    assert.equal((await shop.deliver(shopRefund(wcId(), 18))).outcome, 'quarantined-refusal')
    const before = await ledger(w, refundId)
    for (const how of [{ paidIn: 'SHOP' }, { paidIn: 'BANK' }, { paidIn: 'SHOP', paidGross: 19 }, { paidIn: 'BANK', paidGross: 18 }, {}] as const) {
      await assert.rejects(() => markPaid(w, caseId, refundId, how), WAITS, JSON.stringify(how))
    }
    assert.deepEqual([(await refundRow(w, refundId)).paymentState, await creditNotes(w, refundId), await openTasks(w), (await parks(w)).length], ['WAITING', 0, 1, 1])
    assert.deepEqual(await ledger(w, refundId), before)
    const shown = await caseDetail(w, caseId)
    assert.deepEqual([shown.detail.nextStep.text, shown.listStep], ['Answer the question about the WooCommerce refund', 'Answer the question about the WooCommerce refund'])

    // While Sync > Exceptions reads the refund again the row is PENDING: still unanswered.
    const setPark = (status: 'PENDING' | 'QUARANTINED') => w.db.shoppingSyncLog.updateMany({ where: { entityId: w.s.orderId, status: { in: ['PENDING', 'QUARANTINED'] } }, data: { status } })
    await setPark('PENDING')
    await assert.rejects(() => markPaid(w, caseId, refundId, { paidIn: 'BANK' }), WAITS, 'while retried')
    await setPark('QUARANTINED')

    // Paid in the shop with exactly the parked amount is that refund.
    await markPaid(w, caseId, refundId, { paidIn: 'SHOP', paidGross: 18 })
    const [question] = await readPayments(w, caseId)
    await answer(w, { caseId, parkId: question!.parkId, refundId, answer: 'PAID_THIS' })
    assert.deepEqual([(await liveRefunds(w)).length, await creditNotes(w, refundId), n((await refundRow(w, refundId)).paidGrossForeign)], [1, 1, 18])
  }))
})

test('an answer racing "Mark as paid", either order, books the money the shop really paid, once', { skip }, async () => {
  for (const which of ['PAID_THIS', 'REST_FOLLOWS'] as const) {
    for (let round = 0; round < ROUNDS; round++) {
      await withCaseRefunds(one, (w) => withShop(w, async (shop) => {
        await w.batch()
        const { caseId, refundId } = await requested(w)
        await shop.deliver(shopRefund(wcId(), 18))
        const [question] = await readPayments(w, caseId)
        const give = () => answer(w, { caseId, parkId: question!.parkId, refundId, answer: which })
        const mark = () => markPaid(w, caseId, refundId, { paidIn: round % 2 === 0 ? 'SHOP' : 'BANK' })
        // Which of the two is started first changes from round to round. A "Mark as paid" that comes after the answer finds it paid.
        const first = round % 4 < 2 ? undefined : mark().catch(() => undefined)
        const [answered] = await Promise.allSettled([give(), first ?? mark()])
        assert.equal(answered.status, 'fulfilled', `${which} ${round}: ${answered.status === 'rejected' ? answered.reason : ''}`)
        await w.post()
        const paid = (await liveRefunds(w)).filter((refund) => refund.creditNoteNumber !== null)
        assert.deepEqual([paid.length, n(paid[0]?.paidGrossForeign), await creditNotes(w, refundId)], [1, 18, 1], `${which} ${round}`)
      }))
    }
  }
})

test('the shop refund arriving while "Mark as paid" is pressed: never booked without the question or twice', { skip }, async () => {
  for (let round = 0; round < ROUNDS; round++) {
    await withCaseRefunds(one, (w) => withShop(w, async (shop) => {
      await w.batch()
      const { caseId, refundId } = await requested(w)
      const [, marked] = await Promise.allSettled([shop.deliver(shopRefund(wcId(), 18)), markPaid(w, caseId, refundId, { paidIn: 'SHOP' })])
      const booked = await creditNotes(w, refundId)
      assert.equal(booked, marked.status === 'fulfilled' ? 1 : 0, String(round))
      // Refused: the question is there. Accepted first: the shop's other amount is asked about, not booked.
      assert.deepEqual([(await liveRefunds(w)).length, (await parks(w)).length], [1, 1], String(round))
    }))
  }
})

test('withdrawing with the question open keeps it on the case, answerable as a separate refund only', { skip }, async () => {
  await withCaseRefunds(one, (w) => withShop(w, async (shop) => {
    await w.batch()
    const { caseId, refundId } = await requested(w)
    await shop.deliver(shopRefund(wcId(), 18))
    await withdraw(w, caseId, refundId)
    const shown = await caseDetail(w, caseId)
    assert.deepEqual(shown.detail.shopPayments.map((payment) => [payment.paid, payment.choices]), [['18.00', []]])
    assert.deepEqual([shown.detail.nextStep.text, shown.listStep], ['Answer the question about the WooCommerce refund', 'Answer the question about the WooCommerce refund'])

    await w.post()
    await answer(w, { caseId, parkId: shown.detail.shopPayments[0]!.parkId, answer: 'SEPARATE' })
    assert.deepEqual([(await readPayments(w, caseId)).length, (await liveRefunds(w)).length], [0, 1])
  }))
})

test('a refused "separate refund" leaves the question as it was, and it can be answered later', { skip }, async () => {
  await withCaseRefunds(one, (w) => withShop(w, async (shop) => {
    await w.batch()
    const { caseId, refundId } = await requested(w)
    const park = async () => (await parks(w)).map((row) => [row.status, row.errorMessage])
    const refused = async (amount: number, label: string) => {
      const before = await park()
      const question = (await readPayments(w, caseId)).find((payment) => Number(payment.paid) === amount)!
      await assert.rejects(() => answer(w, { caseId, parkId: question.parkId, answer: 'SEPARATE' }), /./, label)
      assert.deepEqual(await park(), before, label)
      return question
    }
    await shop.deliver(shopRefund(wcId(), 18))
    await w.db.salesOrderRefund.update({ where: { id: refundId }, data: { accountingRetryRequired: true, accountingWarning: 'x' } })
    const question = await refused(18, 'the earlier refund is not finished')
    await w.db.salesOrderRefund.update({ where: { id: refundId }, data: { accountingRetryRequired: false, accountingWarning: null } })
    await shop.deliver(shopRefund(wcId(), 500))
    await refused(500, 'more than the order')
    await answer(w, { caseId, parkId: question.parkId, answer: 'SEPARATE' })
    assert.deepEqual([(await liveRefunds(w)).length, (await readPayments(w, caseId)).map((payment) => payment.paid)], [2, ['500.00']])
  }))
})

test('a parked revenue figure follows the amount paid when all of it goes back, and is left to the release when nothing is still to ship', { skip }, async () => {
  for (const [units, pay, park, expected] of [[2, 15, 20, 15], [2, 25, 20, 25], [5, 40, 50, 50]] as const) {
    await withCaseRefunds(one, (w) => withShop(w, async (shop) => {
      await w.batch()
      const { caseId, refundId } = await requested(w, units)
      // As the refund service leaves it while a typed journal is unconfirmed: nothing held to send, the figure parked.
      const held = (await refundRow(w, refundId)).heldEntries as Record<string, unknown>
      await w.db.salesOrderRefund.update({ where: { id: refundId }, data: { heldEntries: { ...held, unearned: [] }, unearnedReversalParkedAmount: park, unearnedReversedAmount: null } })
      await shop.deliver(shopRefund(wcId(), pay))
      const [question] = await readPayments(w, caseId)
      await answer(w, { caseId, parkId: question!.parkId, refundId, answer: 'PAID_THIS' })
      assert.equal(n((await refundRow(w, refundId)).unearnedReversalParkedAmount), expected, `${units} units, ${pay} paid`)
    }))
  }
})

test('a yen order at a real rate is asked about and linked like any other', { skip }, async () => {
  await withCaseRefunds({ ...one, vat: 0.1, currency: 'JPY', fx: 190 }, (w) => withShop(w, async (shop) => {
    await w.batch()
    const { caseId, refundId } = await requested(w, 4)
    const made = await refundRow(w, refundId)
    // 40 yen at 190 is 0.21 in the base currency; rounded as yen it was nothing, and the refund did not wait at all.
    assert.deepEqual([made.paymentState, n(made.totalForeign), n(made.totalBase)], ['WAITING', 40, 0.21])
    const delivered = await shop.deliver(shopRefund(wcId(), 33))
    assert.equal(delivered.outcome, 'quarantined-refusal')
    const [question] = await readPayments(w, caseId)
    assert.ok(question, 'the case asks')
    await answer(w, { caseId, parkId: question.parkId, refundId, answer: 'REST_FOLLOWS' })
    assert.equal((await shop.deliver(shopRefund(wcId(), 11))).outcome, 'applied')
  }))
})

test('one-stop-shop: another amount is refused with the figure to type, and withdraw, request it and Retry links it', { skip }, async () => {
  for (const pay of [10, 30]) {
    await withCaseRefunds({ ...one, vat: 0.21, currency: 'EUR', fx: 1.25 }, (w) => withShop(w, (shop) => withScheme(w, 'IOSS', async () => {
      await w.batch()
      const { caseId, refundId } = await requested(w)
      assert.notEqual((await refundRow(w, refundId)).schemeTreatedAt, null)
      const payload = shopRefund(wcId(), pay)
      await shop.deliver(payload)
      const [question] = await readPayments(w, caseId)
      const net = (20 * pay / 24.2).toFixed(4)
      const refusal = new RegExp(`Type ${net.replace('.', '\\.')} as the amount without VAT`)
      await assert.rejects(() => answer(w, { caseId, parkId: question!.parkId, refundId, answer: 'PAID_THIS' }), refusal, String(pay))
      await assert.rejects(() => markPaid(w, caseId, refundId, { paidIn: 'SHOP', paidGross: pay }), refusal, String(pay))

      await withdraw(w, caseId, refundId)
      await w.post()
      const row = (await (await import('@/lib/domain/returns/case-refund')).proposeCaseRefund(w.db as never, caseId)).rows[0]!
      const made = await w.request(caseId, { amounts: { [row.key]: Number(net) } })
      assert.equal(made.warning, undefined, 'with the scheme accounts set up, everything is queued')
      await w.post()
      // "Retry" on the parked row: it is put back to be tried, and the refund is read again.
      await w.db.shoppingSyncLog.updateMany({ where: { entityId: w.s.orderId, status: 'QUARANTINED' }, data: { status: 'PENDING' } })
      const again = await shop.deliver(payload)
      assert.equal(again.outcome, 'applied', JSON.stringify(again))
      const paid = await refundRow(w, made.refundId)
      assert.deepEqual([paid.paymentState, paid.externalRefundId !== null, n(paid.paidGrossForeign), (await readPayments(w, caseId)).length], ['SETTLED', true, pay, 0], String(pay))
      assert.deepEqual([paid.accountingRetryRequired, paid.accountingWarning, await creditNotes(w, made.refundId)], [false, null, 1], 'and its entries are queued')
    })))
  }
})

test('less paid than was recorded by hand: nothing is credited on top unasked; "only this" links it and says what to correct', { skip }, async () => {
  await withCaseRefunds(one, (w) => withShop(w, async (shop) => {
    await w.batch()
    const { caseId, refundId } = await requested(w)
    await markPaid(w, caseId, refundId, { paidIn: 'SHOP' })
    const before = await ledger(w, refundId)
    const id = wcId()
    assert.equal((await shop.deliver(shopRefund(id, 15))).outcome, 'quarantined-refusal')
    const [payment] = await readPayments(w, caseId)
    assert.deepEqual(payment!.choices.map((choice) => [choice.canPay, choice.paidLessThanRecorded]), [[false, true]])
    const result = await answer(w, { caseId, parkId: payment!.parkId, refundId, answer: 'ONLY_THIS' })
    assert.match(result.warning ?? '', /Correct the credit note and the payment in the accounting system by 5\.00 GBP/)
    assert.equal((await liveRefunds(w)).length, 1)
    assert.equal((await refundRow(w, refundId)).externalRefundId, id)
    assert.deepEqual(await ledger(w, refundId), before)
    assert.equal((await parks(w)).length, 0)
  }))
})

test('a shop refund of nothing opens no question and blocks nothing', { skip }, async () => {
  await withCaseRefunds(one, (w) => withShop(w, async (shop) => {
    await w.batch()
    const { caseId, refundId } = await requested(w)
    await shop.deliver(shopRefund(wcId(), 0))
    assert.deepEqual(await readPayments(w, caseId), [])
    // While the refund is still to be made in the shop it is held like any other shop refund, but nothing is asked on the case.
    assert.equal((await parks(w)).length, 1)
    await markPaid(w, caseId, refundId, { paidIn: 'BANK' })
    assert.equal((await refundRow(w, refundId)).paymentState, 'SETTLED')
  }))
})

test('a parked shop refund that is being read again is still shown, with nothing to answer', { skip }, async () => {
  await withCaseRefunds(one, (w) => withShop(w, async (shop) => {
    await w.batch()
    const { caseId } = await requested(w)
    await shop.deliver(shopRefund(wcId(), 15))
    await w.db.shoppingSyncLog.updateMany({ where: { entityId: w.s.orderId, status: 'QUARANTINED' }, data: { status: 'PENDING' } })
    const [payment] = await readPayments(w, caseId)
    assert.deepEqual([payment!.retrying, payment!.choices], [true, []])
  }))
})

test('"only this was paid" is refused for a refund paid from the bank', { skip }, async () => {
  await withCaseRefunds(one, (w) => withShop(w, async (shop) => {
    await w.batch()
    const { caseId, refundId } = await requested(w)
    await markPaid(w, caseId, refundId, { paidIn: 'BANK' })
    await shop.deliver(shopRefund(wcId(), 20))
    const [park] = await parks(w)
    await w.db.shoppingSyncLog.update({ where: { id: park!.id }, data: { payload: { ...(park!.payload as object), amount: '15.00' } } })
    await assert.rejects(() => answer(w, { caseId, parkId: park!.id, refundId, answer: 'ONLY_THIS' }), /recorded as paid in the shop/)
    assert.equal((await refundRow(w, refundId)).externalRefundId, null)
  }))
})

test('a shop refund without a readable amount is parked for the case and shown, not taken for one of nothing', { skip }, async () => {
  await withCaseRefunds(one, (w) => withShop(w, async (shop) => {
    await w.batch()
    const { caseId } = await requested(w)
    const result = await shop.deliver(shopRefund(wcId(), 0, { amount: '' }))
    assert.equal(result.outcome, 'quarantined-refusal')
    const [payment] = await readPayments(w, caseId)
    assert.deepEqual([payment!.paid, payment!.choices], [null, []])
    assert.equal((await liveRefunds(w)).length, 1)
  }))
})

const stageOf = async (w: CaseRefundWorld, caseId: string) => (await w.db.returnCase.findUniqueOrThrow({ where: { id: caseId }, select: { stage: true } })).stage
const drop = async (caseId: string, wcRefundId: number) => (await import('@/lib/domain/returns/case-shop-payment-rest')).dropOwedCaseRest({ caseId, wcRefundId, actorId: null })
const finish = async (w: CaseRefundWorld) => (await import('@/lib/domain/returns/case-shop-payment-rest')).finishCaseShopPayments(w.db as never)

/** "The rest follows", stopped after the payment is recorded and before the second request: the rest is owed. */
async function owedRest(w: CaseRefundWorld, shop: Shop) {
  await w.batch()
  const { caseId, refundId } = await requested(w)
  const wcRefundId = wcId()
  await shop.deliver(shopRefund(wcRefundId, 15))
  const [payment] = await readPayments(w, caseId)
  await assert.rejects(() => answer(w, { caseId, parkId: payment!.parkId, refundId, answer: 'REST_FOLLOWS' }, { queue: stopQueue }), /stopped before the queue/)
  assert.equal((await refundRow(w, refundId)).paymentState, 'SETTLED')
  assert.equal((await liveRefunds(w)).length, 1)
  return { caseId, refundId, wcRefundId }
}

test('a rest still owed keeps the case open, and dropping it closes the case for good', { skip }, async () => {
  await withCaseRefunds(one, (w) => withShop(w, async (shop) => {
    const { caseId, wcRefundId } = await owedRest(w, shop)
    assert.equal(await stageOf(w, caseId), 'REFUND_DUE')
    const { readReturnCaseDetail } = await import('@/lib/domain/returns/detail')
    const { returnCaseContext } = await import('@/lib/domain/returns/list')
    const read = async () => (await readReturnCaseDetail(w.db, caseId, await returnCaseContext(w.db, new Date(), 'Europe/London')))!
    const before = await read()
    assert.deepEqual([before.restsOwed, before.refundable], [[{ wcRefundId, amount: '5.00' }], false])
    assert.equal(await drop(caseId, wcRefundId), 'dropped')
    assert.equal(await stageOf(w, caseId), 'CLOSED')
    assert.equal(await drop(caseId, wcRefundId), 'already')
    await finish(w)
    assert.equal((await liveRefunds(w)).length, 1)
    assert.deepEqual((await read()).restsOwed, [])
  }))
})

test('a rest that has been requested cannot be dropped', { skip }, async () => {
  await withCaseRefunds(one, (w) => withShop(w, async (shop) => {
    const { caseId, wcRefundId } = await owedRest(w, shop)
    await finish(w)
    assert.equal((await liveRefunds(w)).length, 2)
    assert.equal(await stageOf(w, caseId), 'REFUND_DUE')
    await assert.rejects(() => drop(caseId, wcRefundId), /The rest has already been requested\. Withdraw that request instead\./)
  }))
})

test('dropping the rest racing the cron, and dropped twice at once: requested or dropped, never both', { skip }, async () => {
  for (let round = 0; round < ROUNDS; round++) {
    await withCaseRefunds(one, (w) => withShop(w, async (shop) => {
      const { caseId, wcRefundId } = await owedRest(w, shop)
      const results = await Promise.allSettled([drop(caseId, wcRefundId), drop(caseId, wcRefundId), finish(w)])
      const dropped = results.slice(0, 2).map((result) => (result.status === 'fulfilled' ? result.value : 'refused')).sort()
      const made = (await liveRefunds(w)).length - 1
      const label = `${round} ${JSON.stringify(dropped)} ${made}`
      if (made === 1) assert.deepEqual(dropped, ['refused', 'refused'], label)
      else assert.deepEqual(dropped, ['already', 'dropped'], label)
      assert.equal(await stageOf(w, caseId), made === 1 ? 'REFUND_DUE' : 'CLOSED', label)
      await finish(w)
      assert.equal((await liveRefunds(w)).length, 1 + made, label)
    }))
  }
})

// "ONLY THIS WAS PAID", AND THE REST ARRIVES LATER.

async function onlyThis(w: CaseRefundWorld, shop: Shop) {
  await w.batch()
  const { caseId, refundId } = await requested(w)
  await markPaid(w, caseId, refundId, { paidIn: 'SHOP' })
  await shop.deliver(shopRefund(wcId(), 15))
  const [payment] = await readPayments(w, caseId)
  await answer(w, { caseId, parkId: payment!.parkId, refundId, answer: 'ONLY_THIS' })
  return { caseId, refundId }
}

test('the rest paid after "only this was paid" is not credited a second time: the case asks, and books nothing', { skip }, async () => {
  await withCaseRefunds(one, (w) => withShop(w, async (shop) => {
    const { caseId, refundId } = await onlyThis(w, shop)
    const before = await ledger(w, refundId)
    const rest = shopRefund(wcId(), 5)
    assert.equal((await shop.deliver(rest)).outcome, 'quarantined-refusal')
    assert.equal((await liveRefunds(w)).length, 1)
    const [payment] = await readPayments(w, caseId)
    assert.equal(payment!.restOfPaid, '5.00')
    await answer(w, { caseId, parkId: payment!.parkId, answer: 'REST_PAID' })
    assert.equal((await answer(w, { caseId, parkId: payment!.parkId, answer: 'REST_PAID' })).alreadyAnswered, true)
    assert.equal((await shop.deliver(rest)).outcome, 'handled-unapplied-terminal')
    assert.equal((await liveRefunds(w)).length, 1)
    assert.deepEqual(await ledger(w, refundId), before)
    assert.equal((await parks(w)).length, 0)
    // The shortfall is used up: a later refund of the same amount is a refund of its own.
    assert.equal((await shop.deliver(shopRefund(wcId(), 5))).outcome, 'applied')
    assert.equal((await liveRefunds(w)).length, 2)
  }))
})

test('more than was short after "only this was paid" is a refund of its own, as before', { skip }, async () => {
  await withCaseRefunds(one, (w) => withShop(w, async (shop) => {
    await onlyThis(w, shop)
    assert.equal((await shop.deliver(shopRefund(wcId(), 10))).outcome, 'applied')
    assert.equal((await liveRefunds(w)).length, 2)
  }))
})

test('the rest settled while a redelivery is being imported is never linked to another waiting case of the same amount', { skip }, async () => {
  await withCaseRefunds(one, (w) => withShop(w, async (shop) => {
    const { caseId } = await onlyThis(w, shop)
    const rest = shopRefund(wcId(), 5)
    await shop.deliver(rest)
    const [payment] = await readPayments(w, caseId)
    const other = await w.request(await w.open('RETURN', 0, { amounts: [{ kind: 'GOODWILL', agreedNet: 5 }] }), { payBeforeGoods: { reason: 'agreed' } })
    await w.post()
    // The redelivery has read the case; the person answers before it takes the shop refund's lock.
    let answered = false
    const client = new Proxy(w.db, {
      get: (target, key) => key !== '$transaction' ? Reflect.get(target, key) : async (...args: unknown[]) => {
        if (!answered) {
          answered = true
          await answer(w, { caseId, parkId: payment!.parkId, answer: 'REST_PAID' })
        }
        return (target.$transaction as (...all: unknown[]) => Promise<unknown>).apply(target, args)
      },
    })
    const { importCaseShopRefund } = await import('@/lib/domain/sales/shop-refund-case-link')
    const { toDecimal } = await import('@/lib/domain/math/decimal')
    const result = await importCaseShopRefund(client as never, {
      orderId: w.s.orderId, wcRefundId: rest.id, amount: toDecimal(5), storeCredit: false, dateCreated: rest.date_created, park: async () => {},
    })
    assert.equal(answered, true)
    assert.equal((await refundRow(w, other.refundId)).externalRefundId, null)
    assert.equal(result.kind, 'settled')
  }))
})

// TWO ANSWERS TO ONE SHOP REFUND AT ONCE: it is the rest, or it is a refund of its own, never both.
async function restAsked(w: CaseRefundWorld, shop: Shop) {
  const { caseId } = await onlyThis(w, shop)
  const rest = shopRefund(wcId(), 5)
  await shop.deliver(rest)
  const [payment] = await readPayments(w, caseId)
  return { caseId, rest, parkId: payment!.parkId }
}
async function oneWon(w: CaseRefundWorld, caseId: string, label: string) {
  const own = (await liveRefunds(w)).length - 1
  const restPaid = await w.db.returnCaseEvent.count({ where: { caseId, code: 'shop_refund_rest_paid' } })
  assert.equal(own + restPaid, 1, `${label}: ${own} refunds of its own, ${restPaid} times the rest`)
  assert.equal(await w.db.shoppingSyncLog.count({ where: { entityId: w.s.orderId, status: { in: ['QUARANTINED', 'PENDING', 'FAILED'] } } }), 0, label)
}

/** Holds the shop refund's own lock while `first` and then `second` reach it, so that the order between them is known. */
async function inTurn(w: CaseRefundWorld, wcRefundId: number, first: () => Promise<unknown>, second: () => Promise<unknown>) {
  let release!: () => void
  const held = new Promise<void>((resolve) => { release = resolve })
  let locked!: () => void
  const taken = new Promise<void>((resolve) => { locked = resolve })
  const holder = w.db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`wc_refund:${wcRefundId}`}))`
    locked()
    await held
  }, { timeout: 30_000 })
  await taken
  const a = first()
  await new Promise((resolve) => setTimeout(resolve, 700))
  const b = second()
  await new Promise((resolve) => setTimeout(resolve, 700))
  release()
  await holder
  return Promise.allSettled([a, b])
}

for (const firstAnswer of ['REST_PAID', 'SEPARATE'] as const) {
  test(`"the rest" and "a separate refund" at once, ${firstAnswer} first: one of the two is recorded`, { skip }, async () => {
    await withCaseRefunds(one, (w) => withShop(w, async (shop) => {
      const { caseId, rest, parkId } = await restAsked(w, shop)
      const other = firstAnswer === 'REST_PAID' ? 'SEPARATE' as const : 'REST_PAID' as const
      const results = await inTurn(w, rest.id, () => answer(w, { caseId, parkId, answer: firstAnswer }), () => answer(w, { caseId, parkId, answer: other }))
      assert.deepEqual(results.map((result) => result.status), ['fulfilled', 'rejected'], JSON.stringify(results))
      await oneWon(w, caseId, firstAnswer)
    }))
  })
}

test('"the rest" and "a separate refund" unordered, and "the rest" against a redelivery: one outcome', { skip }, async () => {
  for (let round = 0; round < ROUNDS; round++) {
    await withCaseRefunds(one, (w) => withShop(w, async (shop) => {
      const { caseId, parkId } = await restAsked(w, shop)
      const say = (value: 'REST_PAID' | 'SEPARATE') => answer(w, { caseId, parkId, answer: value })
      await Promise.allSettled(round % 2 === 0 ? [say('REST_PAID'), say('SEPARATE')] : [say('SEPARATE'), say('REST_PAID')])
      await oneWon(w, caseId, `answers ${round}`)
    }))
    await withCaseRefunds(one, (w) => withShop(w, async (shop) => {
      const { caseId, rest, parkId } = await restAsked(w, shop)
      const results = await Promise.allSettled([answer(w, { caseId, parkId, answer: 'REST_PAID' }), shop.deliver(rest), shop.deliver(rest)])
      assert.equal(results[0]!.status, 'fulfilled', `redelivery ${round}`)
      assert.equal((await shop.deliver(rest)).outcome, 'handled-unapplied-terminal', `redelivery ${round}`)
      await oneWon(w, caseId, `redelivery ${round}`)
    }))
  }
})

/** What Retry on the parked row does: it is set back to be read again, and the shop refund is delivered. */
async function retry(w: CaseRefundWorld, shop: Shop, rest: ReturnType<typeof shopRefund>) {
  await w.db.shoppingSyncLog.updateMany({ where: { entityId: w.s.orderId, externalId: String(rest.id), status: 'QUARANTINED' }, data: { status: 'PENDING' } })
  return shop.deliver(rest)
}

test('Retry on the parked row during "a separate refund": it is recorded once, or "the rest" wins and the import is refused', { skip }, async () => {
  await withCaseRefunds(one, (w) => withShop(w, async (shop) => {
    const { caseId, rest, parkId } = await restAsked(w, shop)
    await answer(w, { caseId, parkId, answer: 'SEPARATE' }, { beforeImport: async () => { await retry(w, shop, rest) } })
    await oneWon(w, caseId, 'retried')
    assert.equal((await liveRefunds(w)).length, 2)
  }))
  await withCaseRefunds(one, (w) => withShop(w, async (shop) => {
    const { caseId, rest, parkId } = await restAsked(w, shop)
    await assert.rejects(() => answer(w, { caseId, parkId, answer: 'SEPARATE' }, { beforeImport: async () => {
      await retry(w, shop, rest)
      await answer(w, { caseId, parkId, answer: 'REST_PAID' })
    } }), /settled outside IMS/)
    // Nothing is saved and nothing is asked again.
    await oneWon(w, caseId, 'the rest during the import')
    assert.equal((await liveRefunds(w)).length, 1)
    assert.equal(await w.db.shoppingSyncLog.count({ where: { entityId: w.s.orderId, externalId: String(rest.id), status: { in: ['QUARANTINED', 'PENDING', 'FAILED'] } } }), 0)
    assert.equal((await shop.deliver(rest)).outcome, 'handled-unapplied-terminal')
  }))
})

test('a stop between "a separate refund" and its import leaves nothing behind: either answer can be given again', { skip }, async () => {
  for (const next of ['SEPARATE', 'REST_PAID'] as const) {
    await withCaseRefunds(one, (w) => withShop(w, async (shop) => {
      const { caseId, parkId } = await restAsked(w, shop)
      const before = (await parks(w))[0]!.errorMessage
      await assert.rejects(() => answer(w, { caseId, parkId, answer: 'SEPARATE' }, { beforeImport: async () => { throw new Error('the process stopped') } }), /the process stopped/)
      assert.equal((await parks(w))[0]!.errorMessage, before)
      await answer(w, { caseId, parkId, answer: next })
      await oneWon(w, caseId, next)
    }))
  }
})

// A SHOP REFUND OF 0.00 THAT CARRIES ALL THE UNITS is held, not booked: no unit is counted twice and no money moves.
test('a shop refund of nothing that carries all the units books nothing beside the case refund', { skip }, async () => {
  for (const when of ['waiting', 'paid'] as const) {
    await withCaseRefunds(one, (w) => withShop(w, async (shop) => {
      await w.batch()
      await w.db.salesOrderLine.update({ where: { id: w.lines[0]! }, data: { externalLineItemId: 555 } })
      const { caseId, refundId } = await requested(w)
      if (when === 'paid') await markPaid(w, caseId, refundId, { paidIn: 'BANK' })
      const line = { id: wcId(), product_id: 1, variation_id: 0, name: 'x', quantity: -5, total: '0.00', total_tax: '0.00', taxes: [], meta_data: [{ key: '_refunded_item_id', value: '555' }] }
      assert.equal((await shop.deliver(shopRefund(wcId(), 0, { line_items: [line] }))).outcome, 'quarantined-refusal', when)
      assert.equal((await liveRefunds(w)).length, 1, when)
      assert.deepEqual(await readPayments(w, caseId), [], when)
    }))
  }
})

/** 5 units at 10 + VAT 20 %: an order of 60, paid 45 in money and 15 with store credit. */
const paidWithCredit = (w: CaseRefundWorld) => w.db.salesOrder.update({
  where: { id: w.s.orderId }, data: { totalForeign: 45, totalBase: 45, storeCreditForeign: 15, storeCreditAssessment: 'ASSESSED' },
})

test('store credit: a shop refund of the whole 60 is not linked, the money share (45) is, and the credit note stays 50 net', { skip }, async () => {
  await withCaseRefunds({ ...one, vat: 0.2 }, (w) => withShop(w, async (shop) => {
    await paidWithCredit(w)
    await w.batch()
    const { caseId, refundId } = await requested(w, 5)
    assert.equal((await shop.deliver(shopRefund(wcId(), 60))).outcome, 'quarantined-refusal')
    assert.equal((await refundRow(w, refundId)).externalRefundId, null)
    await w.db.shoppingSyncLog.deleteMany({ where: { entityId: w.s.orderId } })

    assert.equal((await shop.deliver(shopRefund(wcId(), 30))).outcome, 'quarantined-refusal')
    const [payment] = await readPayments(w, caseId)
    // What the second request will ask for: all that is left of the 60, money first.
    const [choice] = payment!.choices
    assert.deepEqual([choice!.asked, choice!.restFollows, choice!.restSplit], ['45.00', '30.00', { money: '15.00', storeCredit: '15.00' }])
    await w.db.shoppingSyncLog.deleteMany({ where: { entityId: w.s.orderId } })

    const id = wcId()
    assert.equal((await shop.deliver(shopRefund(id, 45))).outcome, 'applied')
    const refund = await refundRow(w, refundId)
    assert.deepEqual([refund.paymentState, refund.externalRefundId, n(refund.paidGrossForeign), n(refund.totalForeign)], ['SETTLED', id, 45, 50])
    assert.equal(await creditNotes(w, refundId), 1)
  }))
})

test('store credit: a person confirming the money share of a parked shop refund settles the request without lowering it', { skip }, async () => {
  await withCaseRefunds({ ...one, vat: 0.2 }, (w) => withShop(w, async (shop) => {
    await paidWithCredit(w)
    await w.batch()
    const { caseId, refundId } = await requested(w, 5)
    // The import parks the money share itself when the request's stock entry is still to be queued ("Retry Accounting" then clears it).
    const stockEntry = (accountingRetryRequired: boolean) => w.db.salesOrderRefund.update({ where: { id: refundId }, data: { accountingRetryRequired } })
    await stockEntry(true)
    const id = wcId()
    assert.equal((await shop.deliver(shopRefund(id, 45))).outcome, 'quarantined-refusal')
    await stockEntry(false)
    const [payment] = await readPayments(w, caseId)
    assert.equal(payment!.choices[0]!.restFollows, null)
    await answer(w, { caseId, parkId: payment!.parkId, refundId, answer: 'PAID_THIS' })
    const refund = await refundRow(w, refundId)
    assert.deepEqual([refund.externalRefundId, n(refund.paidGrossForeign), n(refund.totalForeign)], [id, 45, 50])
  }))
})

test('store credit: "the rest follows" states what the second request asks for, in money and store credit', { skip }, async () => {
  await withCaseRefunds({ ...one, vat: 0.2 }, (w) => withShop(w, async (shop) => {
    await paidWithCredit(w)
    await w.batch()
    const { caseId, refundId } = await requested(w, 5)
    assert.equal((await shop.deliver(shopRefund(wcId(), 30))).outcome, 'quarantined-refusal')
    const [payment] = await readPayments(w, caseId)
    await answer(w, { caseId, parkId: payment!.parkId, refundId, answer: 'REST_FOLLOWS' })
    const second = (await liveRefunds(w)).find((row) => row.id !== refundId)!
    const task = await w.db.wmsOperatorTask.findFirstOrThrow({ where: { orderId: w.s.orderId, externalOrderId: second.id }, select: { payload: true } })
    const figures = (task.payload as { shopRefund: Record<string, string> }).shopRefund
    assert.deepEqual([figures.grossForeign, figures.moneyForeign, figures.storeCreditForeign], ['30.00', '15.00', '15.00'])
    const log = await w.db.activityLog.findFirstOrThrow({ where: { entityId: w.s.orderId, action: 'wc_refund_confirmed_settles_ims_refund' } })
    assert.match(log.description, /remaining 30\.00: 15\.00 in money and 15\.00 in store credit/)
  }))
})

test('store credit: money paid back without a payment row still counts against a later payment record, and is not counted twice', { skip }, async () => {
  const { addPayment } = await import('@/app/actions/sales')
  const { createSalesOrderRefund } = await import('@/lib/domain/sales/refund-service')
  const { refundSafeguards } = await import('@/lib/domain/sales/refund-target-balances')
  await withCaseRefunds({ ...one, vat: 0.2 }, (w) => withShop(w, async (shop) => {
    await paidWithCredit(w)
    await w.batch()
    const first = await requested(w, 3)
    assert.equal((await shop.deliver(shopRefund(wcId(), 36))).outcome, 'applied')
    const { productId } = await w.db.salesOrderLine.findUniqueOrThrow({ where: { id: w.lines[0]! }, select: { productId: true } })
    const made = await createSalesOrderRefund(w.db as never, {
      orderId: w.s.orderId, lines: [{ lineId: w.lines[0]!, productId, description: 'rest', qty: 1, totalForeign: 0, totalBase: 0, lineKind: 'sale' as const }],
      reason: 'credit', creditNotePrefix: `CNM${randomUUID().slice(0, 6)}-`, ...refundSafeguards({ isInternal: false }),
    })
    assert.equal(made.success, true, made.success ? '' : made.error)
    const second = (await liveRefunds(w)).find((row) => row.id !== first.refundId)!
    const pay = (refundId: string, amount: number) => addPayment({ orderId: w.s.orderId, refundId, amount, currency: 'GBP' })
    try {
      const tooMuch = await pay(second.id, 10)
      assert.equal(tooMuch.success, false)
      assert.match(tooMuch.error ?? '', /no more than 45\.00 GBP/)
      // The 36 the shop paid, written down as a payment row: the same money, once.
      assert.deepEqual(await pay(first.refundId, 30), { success: true })
      assert.deepEqual(await pay(second.id, 9), { success: true })
    } finally {
      await w.db.payment.deleteMany({ where: { orderId: w.s.orderId } })
    }
  }))
})

test('store credit: a person cannot confirm more money for a parked shop refund than was paid for the order', { skip }, async () => {
  await withCaseRefunds({ ...one, vat: 0.2 }, (w) => withShop(w, async (shop) => {
    await paidWithCredit(w)
    await w.batch()
    const { caseId, refundId } = await requested(w, 5)
    assert.equal((await shop.deliver(shopRefund(wcId(), 50))).outcome, 'quarantined-refusal')
    const [payment] = await readPayments(w, caseId)
    assert.equal(payment!.choices[0]!.canPay, false)
    await assert.rejects(answer(w, { caseId, parkId: payment!.parkId, refundId, answer: 'PAID_THIS' }), /no more than 45\.00 GBP/)
    const refund = await refundRow(w, refundId)
    assert.deepEqual([refund.externalRefundId, refund.paymentState], [null, 'WAITING'])
  }))
})

test('store credit: a payment stated by the shop above the money left is refused and nothing is recorded', { skip }, async () => {
  const { prepareRefundSettlement, recordRefundSettlementTx } = await import('@/lib/domain/sales/refund-settlement')
  await withCaseRefunds({ ...one, vat: 0.2 }, (w) => withShop(w, async () => {
    await paidWithCredit(w)
    await w.batch()
    const { refundId } = await requested(w, 5)
    const prepared = await prepareRefundSettlement()
    const result = await w.db.$transaction((tx) => recordRefundSettlementTx(tx as never, { refundId, how: 'WOOCOMMERCE', paidNetForeign: 50, day: today(), entered: { paidGross: 50 as never } }, prepared))
    assert.equal(result.ok, false)
    assert.match(result.ok ? '' : result.error, /no more than 45\.00 GBP/)
    const refund = await refundRow(w, refundId)
    assert.deepEqual([refund.paymentState, refund.paidGrossForeign], ['WAITING', null])
  }))
})

/** A refund of `units` that is no case's: what an operator records on the order. */
async function ordinaryRefund(w: CaseRefundWorld, units: number) {
  const { createSalesOrderRefund } = await import('@/lib/domain/sales/refund-service')
  const { refundSafeguards } = await import('@/lib/domain/sales/refund-target-balances')
  const { productId } = await w.db.salesOrderLine.findUniqueOrThrow({ where: { id: w.lines[0]! }, select: { productId: true } })
  const made = await createSalesOrderRefund(w.db as never, {
    orderId: w.s.orderId, lines: [{ lineId: w.lines[0]!, productId, description: 'units', qty: units, totalForeign: 0, totalBase: 0, lineKind: 'sale' as const }],
    reason: 'credit', creditNotePrefix: `CNI${randomUUID().slice(0, 6)}-`, ...refundSafeguards({ isInternal: false }),
  })
  assert.equal(made.success, true, made.success ? '' : made.error)
  return (await liveRefunds(w)).at(-1)!
}

/** A WooCommerce refund of `units` of the order's line (10.00 + VAT 2.00 each). */
const unitsRefund = (id: number, units: number) => shopRefund(id, units * 12, {
  line_items: [{ id: wcId(), product_id: 1, variation_id: 0, name: 'x', quantity: -units, total: (-units * 10).toFixed(2), total_tax: (-units * 2).toFixed(2), taxes: [], meta_data: [{ key: '_refunded_item_id', value: '555' }] }],
})

test('store credit: an imported WooCommerce refund that would give back more money than was paid is parked for a person, who can record it', { skip }, async () => {
  const { addPayment } = await import('@/app/actions/sales')
  const { recordRefundParkManually } = await import('@/app/actions/sync-exceptions')
  await withCaseRefunds({ ...one, vat: 0.2 }, (w) => withShop(w, async (shop) => {
    await paidWithCredit(w)
    await w.batch()
    await w.db.salesOrderLine.update({ where: { id: w.lines[0]! }, data: { externalLineItemId: 555 } })
    const first = await ordinaryRefund(w, 3) // 36.00
    try {
      // 25.00 of it paid from the bank, and its shop task marked done.
      assert.deepEqual(await addPayment({ orderId: w.s.orderId, refundId: first.id, amount: 25, currency: 'GBP' }), { success: true })
      await w.db.wmsOperatorTask.updateMany({ where: { orderId: w.s.orderId }, data: { status: 'DONE' } })

      await w.db.warehouse.update({ where: { id: w.warehouses.A }, data: { defaultReturnWarehouse: true } })
      // 25.00 + 24.00 is more than the 45.00 paid for the order.
      const id = wcId()
      const delivered = await shop.deliver(unitsRefund(id, 2))
      assert.equal(delivered.outcome, 'quarantined-refusal', JSON.stringify(delivered))
      const [park] = await parks(w)
      assert.match(park!.errorMessage ?? '', /49\.00 GBP in money.*45\.00 GBP.*Record manually/)
      assert.equal((await liveRefunds(w)).length, 1)

      const recorded = await recordRefundParkManually(park!.id, [{ lineId: w.lines[0]!, lineKind: 'sale', grossAmountForeign: 24 }], 'checked in the shop')
      assert.equal(recorded.success, true, JSON.stringify(recorded))
      assert.equal((await liveRefunds(w)).length, 2)
      assert.equal((await parks(w)).length, 0)
      assert.equal((await shop.deliver(unitsRefund(id, 2))).outcome, 'already-applied')
    } finally {
      await w.db.payment.deleteMany({ where: { orderId: w.s.orderId } })
    }
  }))
})

/** 36.00 refunded on the order, 25.00 of it paid from the bank; a further 24.00 would be 49.00 of the 45.00 paid in money. */
async function partPaidRefund(w: CaseRefundWorld, task: 'DONE' | 'OPEN') {
  const { addPayment } = await import('@/app/actions/sales')
  await paidWithCredit(w)
  await w.batch()
  await w.db.salesOrderLine.update({ where: { id: w.lines[0]! }, data: { externalLineItemId: 555 } })
  await w.db.warehouse.update({ where: { id: w.warehouses.A }, data: { defaultReturnWarehouse: true } })
  const first = await ordinaryRefund(w, 3)
  const pay = async (amount: number) => assert.deepEqual(await addPayment({ orderId: w.s.orderId, refundId: first.id, amount, currency: 'GBP' }), { success: true })
  await pay(25)
  if (task === 'DONE') await w.db.wmsOperatorTask.updateMany({ where: { orderId: w.s.orderId }, data: { status: 'DONE' } })
  return { pay }
}

test('store credit: with the Sales Invoices switch and the parity switch off, the shop amount is still checked', { skip }, async () => {
  await withCaseRefunds({ ...one, vat: 0.2 }, (w) => withShop(w, async (shop) => {
    const where = { key: 'xero_sync_sales_invoice' }
    const before = await w.db.setting.findUnique({ where })
    await w.db.setting.upsert({ where, create: { ...where, value: 'off' }, update: { value: 'off' } })
    try {
      await partPaidRefund(w, 'DONE')
      const delivered = await shop.deliver(unitsRefund(wcId(), 2))
      assert.equal(delivered.outcome, 'quarantined-refusal', JSON.stringify(delivered))
      assert.match((await parks(w))[0]!.errorMessage ?? '', /49\.00 GBP in money/)
    } finally {
      await w.db.payment.deleteMany({ where: { orderId: w.s.orderId } })
      if (before) await w.db.setting.update({ where, data: { value: before.value } })
      else await w.db.setting.deleteMany({ where })
    }
  }))
})

const moneyMarker = (payload: unknown) => (payload as { imsRefundMoneyCheck?: { givenBackForeign: string; orderId: string; currency: string } } | null)?.imsRefundMoneyCheck

/** A refund parked for another reason on an order part paid with store credit, and "Record manually" for its row. */
async function parkedForAnotherReason(w: CaseRefundWorld, shop: Shop) {
  const { recordRefundParkManually } = await import('@/app/actions/sync-exceptions')
  await partPaidRefund(w, 'OPEN')
  const id = wcId()
  assert.equal((await shop.deliver(unitsRefund(id, 2))).outcome, 'quarantined-refusal')
  const [park] = await parks(w)
  return { id, park: park!, record: () => recordRefundParkManually(park!.id, [{ lineId: w.lines[0]!, lineKind: 'sale', grossAmountForeign: 24 }], 'checked in the shop') }
}

test('store credit: money figures shown for another order or currency acknowledge nothing and are not carried over', { skip }, async () => {
  await withCaseRefunds({ ...one, vat: 0.2 }, (w) => withShop(w, async (shop) => {
    try {
      const { id, park, record } = await parkedForAnotherReason(w, shop)
      assert.equal((await record()).success, false)
      const tamper = async (change: { orderId?: string; currency?: string }) => {
        const [now] = await parks(w)
        const payload = now!.payload as Record<string, unknown>
        await w.db.shoppingSyncLog.update({ where: { id: park.id }, data: { payload: { ...payload, imsRefundMoneyCheck: { ...moneyMarker(payload)!, ...change } } as never } })
      }
      for (const change of [{ orderId: 'another-order' }, { currency: 'EUR' }]) {
        await tamper(change)
        const refused = await record()
        assert.equal(refused.success, false, `${JSON.stringify(change)} ${JSON.stringify(refused)}`)
        assert.equal((await liveRefunds(w)).length, 1)
        // What the refusal stamps is this order's and this currency's.
        const stamped = moneyMarker((await parks(w))[0]!.payload)!
        assert.deepEqual([stamped.orderId, stamped.currency], [w.s.orderId, 'GBP'])
      }
      await tamper({ orderId: 'another-order' })
      await w.db.shoppingSyncLog.update({ where: { id: park.id }, data: { status: 'PENDING' } })
      assert.equal((await shop.deliver(unitsRefund(id, 2))).outcome, 'quarantined-refusal')
      const [rewritten] = await parks(w)
      assert.equal(moneyMarker(rewritten!.payload), undefined)
      assert.doesNotMatch(rewritten!.errorMessage ?? '', /49\.00/)
    } finally {
      await w.db.payment.deleteMany({ where: { orderId: w.s.orderId } })
    }
  }))
})

/** Runs "Record manually" while the order is locked, and writes `change` to the row before letting it on: after its first read, before its own write. */
async function recordAcrossARewrite(w: CaseRefundWorld, record: () => Promise<{ success: boolean }>, parkId: string, change: Record<string, unknown>) {
  let running: Promise<{ success: boolean }> | undefined
  await w.db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM sales_orders WHERE id = ${w.s.orderId} FOR UPDATE`
    const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`
    running = record()
    const deadline = Date.now() + 10_000
    for (;;) {
      const [{ blocked }] = await w.db.$queryRaw<Array<{ blocked: number }>>`SELECT count(*)::int AS blocked FROM pg_stat_activity WHERE datname = current_database() AND ${pid}::int = ANY (pg_blocking_pids(pid))`
      if (blocked > 0) break
      assert.ok(Date.now() < deadline, 'PRECONDITION NOT REACHED: nothing waited for the order lock')
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    await tx.shoppingSyncLog.update({ where: { id: parkId }, data: change as never })
  }, { timeout: 30_000 })
  return running!
}

test('store credit: a refused Record manually keeps what the sync wrote to the row meanwhile', { skip }, async () => {
  const { CASE_PARK_MARK, STORE_CREDIT_PARK_MARK } = await import('@/lib/domain/sales/shop-refund-question')
  await withCaseRefunds({ ...one, vat: 0.2 }, (w) => withShop(w, async (shop) => {
    try {
      const { park, record } = await parkedForAnotherReason(w, shop)
      const newer = `Newer words from the sync: part of it ${STORE_CREDIT_PARK_MARK}. ${CASE_PARK_MARK}`
      const refused = await recordAcrossARewrite(w, record, park.id, { errorMessage: newer, payload: { ...(park.payload as object), readAgain: true } })
      assert.equal(refused.success, false, JSON.stringify(refused))
      const [now] = await parks(w)
      assert.match(now!.errorMessage ?? '', /49\.00 GBP in money/)
      assert.ok(now!.errorMessage!.endsWith(`It was parked because: ${newer}`), now!.errorMessage!)
      assert.equal((now!.payload as { readAgain?: boolean }).readAgain, true)
      assert.equal(moneyMarker(now!.payload)?.givenBackForeign, '49.00')
      // Refused again, the reason is still said once.
      assert.equal((await record()).success, true)
    } finally {
      await w.db.payment.deleteMany({ where: { orderId: w.s.orderId } })
    }
  }))
})

test('store credit: a refused Record manually writes nothing to a row that is no longer open', { skip }, async () => {
  await withCaseRefunds({ ...one, vat: 0.2 }, (w) => withShop(w, async (shop) => {
    try {
      const { park, record } = await parkedForAnotherReason(w, shop)
      const refused = await recordAcrossARewrite(w, record, park.id, { status: 'SYNCED', errorMessage: 'closed meanwhile' })
      assert.equal(refused.success, false, JSON.stringify(refused))
      const row = await w.db.shoppingSyncLog.findUniqueOrThrow({ where: { id: park.id } })
      assert.equal(row.errorMessage, 'closed meanwhile')
      assert.equal(moneyMarker(row.payload), undefined)
    } finally {
      await w.db.payment.deleteMany({ where: { orderId: w.s.orderId } })
    }
  }))
})

test('store credit: a refund parked for another reason is refused with the money figures before it is recorded, again when they have grown', { skip }, async () => {
  const { recordRefundParkManually } = await import('@/app/actions/sync-exceptions')
  await withCaseRefunds({ ...one, vat: 0.2 }, (w) => withShop(w, async (shop) => {
    try {
      // Its shop task is still open, so the shop refund is parked to ask whether it is that payment.
      const { pay } = await partPaidRefund(w, 'OPEN')
      const id = wcId()
      assert.equal((await shop.deliver(unitsRefund(id, 2))).outcome, 'quarantined-refusal')
      const [park] = await parks(w)
      assert.doesNotMatch(park!.errorMessage ?? '', /49\.00/)
      const record = () => recordRefundParkManually(park!.id, [{ lineId: w.lines[0]!, lineKind: 'sale', grossAmountForeign: 24 }], 'checked in the shop')
      const refusedWith = async (figure: RegExp) => {
        const refused = await record()
        assert.equal(refused.success, false, JSON.stringify(refused))
        assert.match((refused as { error?: string }).error ?? '', figure)
        const [now] = await parks(w)
        assert.match(now!.errorMessage ?? '', figure)
        assert.match(now!.errorMessage ?? '', /It was parked because: /)
        assert.equal((await liveRefunds(w)).length, 1)
      }
      await refusedWith(/49\.00 GBP in money/)

      // What Retry does: the shop's refund is read again and parks again. The figures already shown stay on the row.
      assert.equal((await shop.deliver(unitsRefund(id, 2))).outcome, 'handled-unapplied-resolvable')
      await w.db.shoppingSyncLog.update({ where: { id: park!.id }, data: { status: 'PENDING' } })
      assert.equal((await shop.deliver(unitsRefund(id, 2))).outcome, 'quarantined-refusal')
      assert.equal(moneyMarker((await parks(w))[0]!.payload)?.givenBackForeign, '49.00')
      // The row's words are the sync's new ones, and the person still reads the figure in them.
      assert.match((await parks(w))[0]!.errorMessage ?? '', /49\.00 GBP in money/)

      await pay(5)
      await refusedWith(/54\.00 GBP in money/)
      const recorded = await record()
      assert.equal(recorded.success, true, JSON.stringify(recorded))
      assert.equal((await liveRefunds(w)).length, 2)
      assert.equal((await parks(w)).length, 0)
    } finally {
      await w.db.payment.deleteMany({ where: { orderId: w.s.orderId } })
    }
  }))
})

test('store credit: a refund held for a return case question is refused with the money figures first, then recorded', { skip }, async () => {
  const { recordRefundParkManually } = await import('@/app/actions/sync-exceptions')
  const { CASE_PARK_MARK } = await import('@/lib/domain/sales/shop-refund-question')
  await withCaseRefunds({ ...one, vat: 0.2 }, (w) => withShop(w, async (shop) => {
    await paidWithCredit(w)
    await w.batch()
    await w.db.salesOrderLine.update({ where: { id: w.lines[0]! }, data: { externalLineItemId: 555 } })
    await w.db.warehouse.update({ where: { id: w.warehouses.A }, data: { defaultReturnWarehouse: true } })
    // A shop refund of 2 units, imported: 24.00 of the 45.00 is known to be paid back.
    assert.equal((await shop.deliver(unitsRefund(wcId(), 2))).outcome, 'applied')
    try {
      await requested(w, 1) // the case asks for 12.00
      assert.equal((await shop.deliver(unitsRefund(wcId(), 2))).outcome, 'quarantined-refusal')
      const [park] = await parks(w)
      assert.ok(park!.errorMessage?.includes(CASE_PARK_MARK))
      // As after "Retry Accounting" on the imported refund: nothing stands in the way of another refund.
      await w.db.salesOrderRefund.updateMany({ where: { orderId: w.s.orderId }, data: { accountingRetryRequired: false } })
      const record = () => recordRefundParkManually(park!.id, [{ lineId: w.lines[0]!, lineKind: 'sale', grossAmountForeign: 24 }], 'a separate refund')
      const refused = await record()
      assert.equal(refused.success, false, JSON.stringify(refused))
      assert.match((refused as { error?: string }).error ?? '', /48\.00 GBP in money/)
      const [kept] = await parks(w)
      assert.match(kept!.errorMessage ?? '', /48\.00 GBP in money/)
      assert.ok(kept!.errorMessage?.includes(CASE_PARK_MARK), 'the case still shows its question')
      const recorded = await record()
      assert.equal(recorded.success, true, JSON.stringify(recorded))
      assert.equal((await parks(w)).length, 0)
    } finally {
      await w.db.wmsOperatorTask.deleteMany({ where: { orderId: w.s.orderId } })
    }
  }))
})

test('store credit: an imported WooCommerce refund within the money paid is recorded as before', { skip }, async () => {
  const { addPayment } = await import('@/app/actions/sales')
  await withCaseRefunds({ ...one, vat: 0.2 }, (w) => withShop(w, async (shop) => {
    await paidWithCredit(w)
    await w.batch()
    await w.db.salesOrderLine.update({ where: { id: w.lines[0]! }, data: { externalLineItemId: 555 } })
    const first = await ordinaryRefund(w, 3)
    try {
      assert.deepEqual(await addPayment({ orderId: w.s.orderId, refundId: first.id, amount: 25, currency: 'GBP' }), { success: true })
      await w.db.wmsOperatorTask.updateMany({ where: { orderId: w.s.orderId }, data: { status: 'DONE' } })
      const delivered = await shop.deliver(unitsRefund(wcId(), 1))
      assert.equal(delivered.outcome, 'applied', JSON.stringify(delivered))
    } finally {
      await w.db.payment.deleteMany({ where: { orderId: w.s.orderId } })
    }
  }))
})

test('store credit: a request marked as paid with no amount records the money part and keeps the credit note; more than the money paid is refused', { skip }, async () => {
  const { readCancelledInvoiceCredit } = await import('@/lib/domain/sales/cancelled-order-refund')
  await withCaseRefunds({ ...one, vat: 0.2 }, (w) => withShop(w, async () => {
    await paidWithCredit(w)
    await w.batch()
    const { caseId, refundId } = await requested(w, 5)
    await assert.rejects(markPaid(w, caseId, refundId, { paidIn: 'BANK', paidGross: 50 }), /no more than 45\.00 GBP/)
    assert.equal((await refundRow(w, refundId)).paymentState, 'WAITING')
    await markPaid(w, caseId, refundId, { paidIn: 'SHOP' })
    const refund = await refundRow(w, refundId)
    assert.deepEqual([refund.paymentState, n(refund.paidGrossForeign), n(refund.totalForeign)], ['SETTLED', 45, 50])
    const [task] = await w.db.wmsOperatorTask.findMany({ where: { orderId: w.s.orderId, reason: 'SHOP_REFUND_DUE' }, select: { payload: true } })
    const figures = (task!.payload as { shopRefund: Record<string, string> }).shopRefund
    assert.deepEqual([figures.grossForeign, figures.moneyForeign, figures.storeCreditForeign], ['60.00', '45.00', '15.00'])
    // The credit note is for all 60, whatever part of it was money.
    const credit = await w.db.$transaction((tx) => readCancelledInvoiceCredit(tx, w.s.orderId))
    assert.equal(n(credit.left), 0)
  }))
})

test('store credit: recording and deleting a refund payment both move what the other open tasks ask for in money', { skip }, async () => {
  const { addPayment, deletePayment } = await import('@/app/actions/sales')
  const { createSalesOrderRefund } = await import('@/lib/domain/sales/refund-service')
  const { refundSafeguards } = await import('@/lib/domain/sales/refund-target-balances')
  await withCaseRefunds({ ...one, vat: 0.2 }, (w) => withShop(w, async () => {
    await paidWithCredit(w)
    await w.batch()
    const { productId } = await w.db.salesOrderLine.findUniqueOrThrow({ where: { id: w.lines[0]! }, select: { productId: true } })
    const refund = async (qty: number) => {
      const made = await createSalesOrderRefund(w.db as never, {
        orderId: w.s.orderId, lines: [{ lineId: w.lines[0]!, productId, description: 'units', qty, totalForeign: 0, totalBase: 0, lineKind: 'sale' as const }],
        reason: 'credit', creditNotePrefix: `CNP${randomUUID().slice(0, 6)}-`, ...refundSafeguards({ isInternal: false }),
      })
      assert.equal(made.success, true, made.success ? '' : made.error)
    }
    await refund(3) // 36.00
    await refund(1) // 12.00
    const [first, second] = await liveRefunds(w)
    const firstAsks = async () => {
      const task = await w.db.wmsOperatorTask.findFirstOrThrow({ where: { orderId: w.s.orderId, externalOrderId: first!.id }, select: { payload: true } })
      return (task.payload as { shopRefund: Record<string, string> }).shopRefund.moneyForeign ?? null
    }
    try {
      assert.deepEqual(await addPayment({ orderId: w.s.orderId, refundId: second!.id, amount: 10, currency: 'GBP' }), { success: true })
      assert.equal(await firstAsks(), '35.00')
      const payment = await w.db.payment.findFirstOrThrow({ where: { orderId: w.s.orderId, refundId: second!.id } })
      const deleted = await deletePayment(payment.id, w.s.orderId)
      assert.equal(deleted.success, true, deleted.error)
      assert.equal(await firstAsks(), null)
    } finally {
      await w.db.payment.deleteMany({ where: { orderId: w.s.orderId } })
    }
  }))
})
