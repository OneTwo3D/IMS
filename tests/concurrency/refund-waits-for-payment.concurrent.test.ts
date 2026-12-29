import './scratch-database-setup'
import assert from 'node:assert/strict'
import test, { mock } from 'node:test'
import { BATCH_TYPES, accountingSettings, openShopRefundRig, shopRefundScenario, type ShopRefundScenario } from './shop-refund-fixtures'

/**
 * A REFUND THAT WAITS FOR ITS PAYMENT, against a real Postgres, through the app action, the nightly batch and `settleRefund`.
 *
 * At the request only DR Inventory / CR Allocated Inventory goes out. The credit note and DR Unearned Revenue / CR Sales are held on the
 * refund until the money has been paid back, and no way out may send them earlier.
 */
const session = { user: { id: '00000000-0000-4000-8000-0000000000c8', role: 'ADMIN', name: 'waits', email: 'waits@example.invalid' } }
const permitted = async () => session
mock.module('next/cache', { namedExports: { revalidatePath: () => undefined, revalidateTag: () => undefined } })
mock.module('@/lib/auth/server', { namedExports: { requirePermission: permitted, requireInternalUser: permitted, requireRole: permitted, requireFreshPermission: permitted, requireApiAuth: permitted, requireAuth: permitted } })
mock.module('@/lib/auth', { namedExports: { auth: async () => session } })

const skip = process.env.RUN_DB_CONCURRENCY_TESTS !== '1'
const r2 = (value: number) => Math.round(value * 100) / 100
const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London' }).format(new Date())

test.after(async () => {
  if (skip) return
  const { db } = await import('@/lib/db')
  // A user row left behind makes the shared scratch database look like an installed one, and every later file refuses to run.
  await db.activityLog.deleteMany({ where: { userId: session.user.id } })
  await db.user.deleteMany({ where: { id: session.user.id } })
  await db.$disconnect()
})

type Line = { accountCode?: string; debit?: number; credit?: number }

async function withOrder(options: { ordered?: number; currency?: { code: string; rate: number } }, body: (w: World) => Promise<void>) {
  const rig = await openShopRefundRig()
  const s = await shopRefundScenario(rig, { ordered: options.ordered ?? 4 })
  let failure: unknown
  try {
    await body(await world(s, options.currency))
  } catch (error) {
    failure = error
  }
  // The body's own failure is the one to report: a half-run test leaves rows that the clean-up then trips over.
  await db().then((db) => db.invoiceDocumentFetchState.deleteMany({ where: { orderId: s.orderId } }))
  await db().then((db) => db.payment.deleteMany({ where: { orderId: s.orderId } }))
  try {
    await s.clean()
  } catch (error) {
    throw failure ?? error
  }
  if (failure) throw failure
}
const db = async () => (await import('@/lib/db')).db
type World = Awaited<ReturnType<typeof world>>

async function world(s: ShopRefundScenario, currency?: { code: string; rate: number }) {
  const { db, rig } = s
  const D = (value: number) => new rig.Prisma.Decimal(String(value))
  await db.user.upsert({ where: { id: session.user.id }, create: { id: session.user.id, email: session.user.email, name: 'waits', passwordHash: 'x' }, update: {} })
  const zero = await db.taxRate.create({ data: { name: `zero ${s.orderId}`, rate: 0, accountingTaxType: 'ZERORATEDOUTPUT' }, select: { id: true } })
  await db.salesOrderLine.updateMany({ where: { orderId: s.orderId }, data: { taxRateId: zero.id } })
  if (currency) {
    const order = await db.salesOrder.findUniqueOrThrow({ where: { id: s.orderId }, select: { totalForeign: true } })
    const foreign = Number(order.totalForeign)
    // The order was booked at `rate` units of the currency to one of base: foreign figures are base times rate.
    await db.salesOrder.update({ where: { id: s.orderId }, data: { currency: currency.code, fxRateToBase: D(currency.rate), totalForeign: D(r2(foreign * currency.rate)), subtotalForeign: D(r2(foreign * currency.rate)) } })
    await db.salesOrderLine.updateMany({ where: { orderId: s.orderId }, data: { unitPriceForeign: D(10 * currency.rate), totalForeign: D(r2(foreign * currency.rate)) } })
  }
  const rate = currency?.rate ?? 1
  const actions = await import('@/app/actions/sales')
  const { INTERNAL_ACTION_BYPASS } = await import('@/lib/internal-action-bypass')
  const { settleRefund } = await import('@/lib/domain/sales/refund-settlement')
  const { refundPaymentHold } = await import('@/lib/domain/sales/refund-payment-hold')

  const post = () => db.accountingSyncLog.updateMany({ where: { status: 'PENDING' }, data: { status: 'SYNCED' } })
  const batch = async () => { await post(); await s.batch(); await post() }
  const ship = async () => {
    await s.ship()
    const { reconcileOrderAfterShipment } = await import('@/lib/domain/sales/shipment-service')
    await reconcileOrderAfterShipment(db as never, { orderId: s.orderId })
  }
  const refundIds = async () => (await db.salesOrderRefund.findMany({ where: { orderId: s.orderId }, select: { id: true } })).map((row) => row.id)
  const request = async (units: number, wait = true) => {
    await post()
    const before = await refundIds()
    const result = await actions.createRefund(
      s.orderId,
      [{ lineId: s.lineId, productId: s.productId, description: 'sh', qty: units, totalBase: units * 10, totalForeign: r2(units * 10 * rate) }],
      'Customer refund',
      undefined,
      wait ? { internalBypassToken: INTERNAL_ACTION_BYPASS, waitForPayment: true } : { internalBypassToken: INTERNAL_ACTION_BYPASS },
    )
    assert.equal(result.success, true, `refund: ${result.error}`)
    const made = await db.salesOrderRefund.findFirstOrThrow({ where: { orderId: s.orderId, id: { notIn: before } }, select: { id: true } })
    await post()
    return made.id
  }
  const settle = async (refundId: string, paidForeign: number, day = today()) => {
    const result = await settleRefund(refundId, 'BY_HAND', paidForeign, day)
    assert.equal(result.ok, true, `settle: ${result.ok ? '' : result.error}`)
    if (result.ok) assert.equal(result.accountingError, undefined)
    await post()
    return result
  }
  const row = (refundId: string) => db.salesOrderRefund.findUniqueOrThrow({ where: { id: refundId }, include: { lines: true } })
  const rowsOf = async (refundId: string) => db.accountingSyncLog.findMany({ where: { referenceId: refundId, status: { not: 'CANCELLED' } }, orderBy: { createdAt: 'asc' } })
  const lines = async () => {
    const ids = await refundIds()
    const rows = await db.accountingSyncLog.findMany({ where: { status: { not: 'CANCELLED' }, OR: [{ type: { in: [...BATCH_TYPES] } }, { referenceId: { in: ids } }] }, select: { payload: true } })
    return rows.flatMap((entry) => ((entry.payload as { lines?: Line[] }).lines ?? []).filter((line) => line.debit !== undefined || line.credit !== undefined))
  }
  /** DR - CR over the batch and refund journals. */
  const net = async (code: string) => r2((await lines()).filter((line) => line.accountCode === code).reduce((sum, line) => sum + (line.debit ?? 0) - (line.credit ?? 0), 0))
  const books = async () => ({ unearned: await net('2100'), allocated: await net('1210'), inventory: await net('1200') })
  const creditNotes = async () => db.accountingSyncLog.count({ where: { type: 'CREDIT_NOTE', referenceId: { in: await refundIds() }, status: { not: 'CANCELLED' } } })
  /** The revenue rows of one refund: the journals that touch Unearned Revenue. */
  const revenueRows = async (refundId: string) => (await rowsOf(refundId)).filter((entry) => ((entry.payload as { lines?: Line[] }).lines ?? []).some((line) => line.accountCode === '2100'))
  const cleanRefunds = async () => db.taxRate.delete({ where: { id: zero.id } }).catch(() => {})
  return { s, db, rig, D, actions, INTERNAL_ACTION_BYPASS, settleRefund, refundPaymentHold, post, batch, ship, request, settle, row, rowsOf, revenueRows, net, books, creditNotes, refundIds, cleanRefunds, today }
}

test('a waiting refund sends the stock entry at once, holds the money, and settling posts both held entries once', { skip, timeout: 300_000 }, async () => {
  await withOrder({}, async (w) => {
    await w.batch()
    const id = await w.request(1)

    const waiting = await w.row(id)
    assert.equal(waiting.paymentState, 'WAITING')
    assert.equal(waiting.creditNoteNumber, null)
    assert.equal(waiting.settledAt, null)
    assert.equal(waiting.accountingRetryRequired, false, 'waiting is not a failed hand-off')
    assert.equal(await w.creditNotes(), 0)
    assert.equal((await w.revenueRows(id)).length, 0)
    assert.deepEqual(await w.books(), { unearned: -40, allocated: 12, inventory: -12 }, 'only the allocated stock of the cancelled unit came back')

    await w.settle(id, 10)
    const settled = await w.row(id)
    assert.equal(settled.paymentState, 'SETTLED')
    assert.equal(settled.settledBy, 'BY_HAND')
    assert.equal(settled.settledAt?.toISOString().slice(0, 10), w.today())
    assert.ok(settled.creditNoteNumber, 'the number is given at the payment')
    assert.equal(settled.accountingRetryRequired, false)
    assert.equal(await w.creditNotes(), 1)
    const revenue = await w.revenueRows(id)
    assert.equal(revenue.length, 1)
    assert.equal((revenue[0]!.payload as { date?: string }).date, w.today())
    assert.equal((await w.books()).unearned, -30)

    const again = await w.settleRefund(id, 'PROVIDER', 25, w.today())
    assert.deepEqual(again, { ok: true, alreadySettled: true })
    assert.equal((await w.row(id)).settledBy, 'BY_HAND')
    assert.equal(await w.creditNotes(), 1)
    assert.equal((await w.revenueRows(id)).length, 1)
    await w.ship()
    await w.batch()
    assert.deepEqual(await w.books(), { unearned: 0, allocated: 0, inventory: -12 })
    await w.cleanRefunds()
  })
})

test('settling for another amount may reach the parts of an order whose total is a little short of them', { skip, timeout: 300_000 }, async () => {
  await withOrder({}, async (w) => {
    // Three parts, the two extra ones free of charge: 39.97 on parts that come to 40.00 is rounding, so 40.00 may be refunded.
    for (const description of ['free 1', 'free 2']) {
      await w.db.salesOrderLine.create({ data: { orderId: w.s.orderId, description, qty: w.D(1), unitPriceForeign: w.D(0), unitPriceBase: w.D(0), totalForeign: w.D(0), totalBase: w.D(0), taxForeign: w.D(0), taxBase: w.D(0) } })
    }
    await w.db.salesOrder.update({ where: { id: w.s.orderId }, data: { totalForeign: w.D(39.97), totalBase: w.D(39.97), taxForeign: w.D(0), taxBase: w.D(0) } })
    await w.batch()
    const id = await w.request(1)
    await w.request(3, false)
    // Asked 10.00, paid 9.99: 39.99 refunded in all, above the stored total.
    await w.settle(id, 9.99)
    assert.equal(Number((await w.row(id)).totalForeign), 9.99)
    await w.cleanRefunds()
  })
})

test('parallel settlements post once', { skip, timeout: 300_000 }, async () => {
  await withOrder({}, async (w) => {
    await w.batch()
    const id = await w.request(2)
    const results = await Promise.all([1, 2, 3, 4].map(() => w.settleRefund(id, 'PROVIDER', 20, w.today())))
    assert.deepEqual(results.map((result) => result.ok), [true, true, true, true], JSON.stringify(results))
    assert.equal(results.filter((result) => result.ok && !result.alreadySettled).length, 1)
    assert.equal(await w.creditNotes(), 1)
    assert.equal((await w.revenueRows(id)).length, 1)
    assert.equal((await w.books()).unearned, -20)
    await w.cleanRefunds()
  })
})

test('a refund never paid: batches during and after leave the money held', { skip, timeout: 300_000 }, async () => {
  await withOrder({}, async (w) => {
    await w.batch()
    const id = await w.request(1)
    await w.batch()
    await w.batch()
    assert.equal((await w.revenueRows(id)).length, 0)
    await w.ship()
    await w.batch()
    await w.batch()
    assert.equal(await w.creditNotes(), 0)
    assert.equal((await w.revenueRows(id)).length, 0)
    assert.deepEqual(await w.books(), { unearned: -10, allocated: 0, inventory: -12 }, 'the unpaid money stays deferred')
    await w.settle(id, 10)
    assert.deepEqual(await w.books(), { unearned: 0, allocated: 0, inventory: -12 })
    await w.cleanRefunds()
  })
})

test('requested before the first batch: the batch defers without the refunded unit, and the payment sends only the credit note', { skip, timeout: 300_000 }, async () => {
  await withOrder({}, async (w) => {
    const id = await w.request(1)
    await w.batch()
    // Nothing was deferred for the refunded unit, so no revenue entry is held for it.
    assert.equal((await w.books()).unearned, -30)
    await w.settle(id, 10)
    assert.equal(await w.creditNotes(), 1)
    assert.equal((await w.revenueRows(id)).length, 0)
    // Nothing was held, so the list of entries owed was empty: that is not a lost staging, and no entry is made a second time.
    const stockRows = async () => (await w.rowsOf(id)).length
    const sent = await stockRows()
    await w.db.salesOrderRefund.update({ where: { id }, data: { accountingRetryRequired: true, accountingRetrySyncs: [] } })
    await w.actions.retryRefundAccounting(id)
    await w.post()
    assert.equal(await stockRows(), sent)
    assert.equal((await w.books()).allocated, 12)
    await w.ship()
    await w.batch()
    assert.deepEqual(await w.books(), { unearned: 0, allocated: 0, inventory: -12 })
    await w.cleanRefunds()
  })
})

test('Allocated Inventory closes while a full cancel waits for its payment', { skip, timeout: 300_000 }, async () => {
  await withOrder({}, async (w) => {
    await w.batch()
    const id = await w.request(4)
    await w.batch()
    assert.equal((await w.books()).allocated, 0)
    assert.equal((await w.books()).unearned, -40)
    await w.settle(id, 40)
    await w.batch()
    assert.deepEqual(await w.books(), { unearned: 0, allocated: 0, inventory: 0 })
    await w.cleanRefunds()
  })
})

for (const order of [['first', 'second'], ['second', 'first']] as const) {
  test(`a second refund while one waits, paid ${order[0]} then ${order[1]}`, { skip, timeout: 300_000 }, async () => {
    await withOrder({}, async (w) => {
      await w.batch()
      const first = await w.request(1)
      const second = await w.request(3)
      const ids = { first, second }
      const amounts = { first: 10, second: 30 }
      await w.batch()
      for (const which of order) { await w.settle(ids[which], amounts[which]); await w.batch() }
      assert.equal(await w.creditNotes(), 2)
      assert.deepEqual(await w.books(), { unearned: 0, allocated: 0, inventory: 0 })
      await w.cleanRefunds()
    })
  })
}

test('an ordinary refund beside a waiting one is not blocked and posts at once', { skip, timeout: 300_000 }, async () => {
  await withOrder({}, async (w) => {
    await w.batch()
    const waiting = await w.request(1)
    const ordinary = await w.request(1, false)
    const row = await w.row(ordinary)
    assert.equal(row.paymentState, null)
    assert.ok(row.creditNoteNumber)
    assert.equal(await w.creditNotes(), 1)
    assert.equal((await w.books()).unearned, -30)
    await w.settle(waiting, 10)
    assert.equal((await w.books()).unearned, -20)
    await w.cleanRefunds()
  })
})

for (const paid of [8, 13]) {
  test(`${paid} paid for a unit of 10, the rest still to ship`, { skip, timeout: 300_000 }, async () => {
    await withOrder({}, async (w) => {
      await w.batch()
      const id = await w.request(1)
      await w.settle(id, paid)
      const row = await w.row(id)
      assert.equal(Number(row.totalForeign), paid)
      assert.equal(Number(row.totalBase), paid)
      assert.equal(row.lines.reduce((sum, line) => sum + Number(line.totalBase), 0), paid)
      assert.equal((await w.books()).unearned, r2(paid - 40))
      await w.ship()
      await w.batch()
      assert.equal((await w.books()).unearned, 0)
      await w.cleanRefunds()
    })
  })

  test(`${paid} paid for a unit of 10, after the rest has shipped`, { skip, timeout: 300_000 }, async () => {
    await withOrder({}, async (w) => {
      await w.batch()
      const id = await w.request(1)
      await w.ship()
      await w.batch()
      await w.settle(id, paid)
      assert.equal((await w.books()).unearned, 0, 'nothing is left deferred')
      await w.cleanRefunds()
    })
  })
}

for (const batchFirst of [true, false]) {
  test(`a full cancel paid short is a partial refund again, ${batchFirst ? 'after' : 'before'} the first batch`, { skip, timeout: 300_000 }, async () => {
    await withOrder({}, async (w) => {
      if (batchFirst) await w.batch()
      const id = await w.request(4)
      assert.equal((await w.db.salesOrder.findUniqueOrThrow({ where: { id: w.s.orderId } })).refundStatus, 'FULL')
      await w.settle(id, 36)
      assert.equal((await w.db.salesOrder.findUniqueOrThrow({ where: { id: w.s.orderId } })).refundStatus, 'PARTIAL')
      await w.batch()
      await w.batch()
      // BEFORE THE FIRST BATCH the 4.00 kept is deferred by the batch and nothing releases it. The same happens to a refund of 36 of 40 today, with no wait
      // (nothing ships and nothing was sent); it is left for the step that releases such orders.
      assert.deepEqual(await w.books(), { unearned: batchFirst ? 0 : -4, allocated: 0, inventory: 0 })
      await w.cleanRefunds()
    })
  })
}

for (const [paid, released] of [[8, true], [12, true], [10, true], [8, false], [12, false]] as const) {
  test(`${paid} paid for a service unit of 10 on an order with nothing to ship, ${released ? 'after' : 'before'} the batch released the rest`, { skip, timeout: 300_000 }, async () => {
    await withOrder({}, async (w) => {
      const { db, s } = w
      await db.orderAllocation.deleteMany({ where: { orderId: s.orderId } })
      await db.stockLevel.updateMany({ where: { productId: s.productId }, data: { reservedQty: w.D(0) } })
      await db.product.update({ where: { id: s.productId }, data: { type: 'NON_INVENTORY' } })
      await w.batch()
      assert.equal((await w.books()).unearned, -40)
      const id = await w.request(1)
      const complete = async () => {
        await db.salesOrder.update({ where: { id: s.orderId }, data: { status: 'SHIPPED', shippedAt: new Date() } })
        await w.batch()
        assert.equal(await db.shipment.count({ where: { orderId: s.orderId, releaseOnly: true } }), 1, 'the batch released the order')
      }
      if (released) {
        await complete()
        assert.equal((await w.books()).unearned, -10, 'only the unpaid money stays deferred')
      }
      await w.settle(id, paid)
      if (!released) {
        assert.equal((await w.books()).unearned, paid - 40)
        await complete()
      }
      assert.equal((await w.books()).unearned, 0)
      await w.cleanRefunds()
    })
  })
}

test('foreign currency: the held entries post at the order rate, also for a different amount', { skip, timeout: 300_000 }, async () => {
  for (const paid of [12, 9]) {
    await withOrder({ currency: { code: 'EUR', rate: 1.2 } }, async (w) => {
      await w.batch()
      const id = await w.request(1)
      assert.equal(Number((await w.row(id)).totalForeign), 12)
      await w.settle(id, paid)
      const row = await w.row(id)
      assert.equal(Number(row.totalForeign), paid)
      assert.equal(Number(row.totalBase), r2(paid / 1.2))
      assert.equal((await w.books()).unearned, r2(paid / 1.2 - 40))
      await w.ship()
      await w.batch()
      assert.equal((await w.books()).unearned, 0)
      await w.cleanRefunds()
    })
  }
})

test('settleRefund refuses what it cannot record and changes nothing', { skip, timeout: 300_000 }, async () => {
  await withOrder({}, async (w) => {
    await w.batch()
    const id = await w.request(1)
    for (const [amount, day] of [[0, w.today()], [-1, w.today()], [10, '2999-01-01'], [10, '2026-02-31'], [1000, w.today()]] as const) {
      const result = await w.settleRefund(id, 'BY_HAND', amount, day)
      assert.equal(result.ok, false, `${amount} ${day}`)
    }
    const ordinary = await w.request(1, false)
    assert.equal((await w.settleRefund(ordinary, 'BY_HAND', 10, w.today())).ok, false)
    assert.equal((await w.row(id)).paymentState, 'WAITING')
    assert.equal((await w.row(id)).settledAt, null)
    assert.equal(Number((await w.row(id)).totalBase), 10)
    await w.cleanRefunds()
  })
})

test('a different amount that is refused leaves the refund as it was, and a second try is refused again', { skip, timeout: 300_000 }, async () => {
  await withOrder({}, async (w) => {
    await w.batch()
    const id = await w.request(2)
    // An earlier reversal journal that cannot be read: how much revenue is still open is then unknown.
    const unreadable = await w.db.accountingSyncLog.create({
      data: { connector: 'xero', type: 'UNEARNED_REV_REVERSAL', status: 'SYNCED', referenceType: 'SalesOrder', referenceId: w.s.orderId, payload: { narration: 'no lines' } },
      select: { id: true },
    })
    const before = JSON.stringify(await w.row(id))
    for (const attempt of [1, 2]) {
      const result = await w.settleRefund(id, 'BY_HAND', 15, w.today())
      assert.equal(result.ok, false, `attempt ${attempt}`)
      assert.match(result.ok ? '' : result.error, /cannot be worked out/)
      assert.equal(JSON.stringify(await w.row(id)), before, `attempt ${attempt} changed nothing`)
      assert.equal(await w.creditNotes(), 0)
      assert.equal((await w.revenueRows(id)).length, 0)
    }
    await w.db.accountingSyncLog.delete({ where: { id: unreadable.id } })
    await w.settle(id, 15)
    assert.equal(Number((await w.row(id)).totalForeign), 15)
    assert.equal((await w.books()).unearned, -25)
    await w.cleanRefunds()
  })
})

test('every way out leaves a waiting refund alone, and works once it is paid', { skip, timeout: 300_000 }, async () => {
  await withOrder({}, async (w) => {
    const { db, s } = w
    await w.batch()
    const id = await w.request(1)
    const assertHeld = async (after: string) => {
      assert.equal(await w.creditNotes(), 0, `${after}: no credit note`)
      assert.equal((await w.revenueRows(id)).length, 0, `${after}: no revenue entry`)
      assert.equal((await w.row(id)).creditNoteNumber, null, `${after}: no number`)
    }
    assert.equal((await w.refundPaymentHold(db, id))?.reason, 'awaiting-payment')

    // A retry by a person (and what the cron calls).
    await w.actions.retryRefundAccounting(id)
    await w.actions.retryRefundAccounting(id, { internalBypassToken: w.INTERNAL_ACTION_BYPASS })
    await assertHeld('retry')
    const { retryWaitingRefundAccounting } = await import('@/lib/domain/sales/waiting-refund-retry')
    await retryWaitingRefundAccounting(undefined, new Date(Date.now() + 86_400_000))
    await assertHeld('cron retry')

    // The credit note PDF.
    const pdf = await import('@/app/api/credit-note/[id]/route')
    const get = () => pdf.GET(new Request('http://localhost/x'), { params: Promise.resolve({ id }) })
    assert.equal((await get()).status, 409)

    // The storefront's credit note PDF.
    const shop = await import('@/app/api/shopping/[connector]/credit-note-pdf/route')
    const externalRefundId = Math.floor(Math.random() * 1_000_000_000)
    await db.salesOrderRefund.update({ where: { id }, data: { externalRefundId } })
    assert.equal(await shop.findRefundOfOrder(s.orderId, String(externalRefundId)), null)

    // The copy from the ledger: on request, and by the fetch service.
    const { INVOICE_DOCUMENTS_LAZY_FETCH_SETTING, INVOICE_DOCUMENTS_CREDIT_NOTES_SETTING, requestInvoiceDocumentOnDemand } = await import('@/lib/domain/invoice-documents/on-demand')
    for (const key of [INVOICE_DOCUMENTS_LAZY_FETCH_SETTING, INVOICE_DOCUMENTS_CREDIT_NOTES_SETTING]) await db.setting.upsert({ where: { key }, create: { key, value: 'true' }, update: { value: 'true' } })
    const onDemand = () => requestInvoiceDocumentOnDemand({ orderId: s.orderId, kind: 'CREDIT_NOTE', refundId: id })
    assert.deepEqual(await onDemand(), { status: 'unavailable', reason: 'the refund is waiting for its payment' })
    const { ensureInvoiceDocument } = await import('@/lib/domain/invoice-documents/fetch-service')
    const ensured = await ensureInvoiceDocument({ orderId: s.orderId, kind: 'CREDIT_NOTE', refundId: id }, { now: () => new Date() } as never)
    assert.deepEqual(ensured, { status: 'not-applicable', reason: 'the refund is waiting for its payment' })

    // A payment typed against the refund.
    const payment = await w.actions.addPayment({ orderId: s.orderId, refundId: id, amount: 10, currency: 'GBP' })
    assert.equal(payment.success, false)
    assert.match(payment.error ?? '', /waiting/i)
    assert.equal(await db.payment.count({ where: { refundId: id } }), 0)

    // A parked revenue reversal is not released by confirming the journal.
    const { releaseParkedRefundsForOrder } = await import('@/lib/domain/sales/refund-unearned-hold')
    let queued = 0
    const deps = { client: db, settings: accountingSettings, queueJournal: async () => { queued++; return { queued: true } } } as never
    await db.salesOrderRefund.update({ where: { id }, data: { unearnedReversalParkedAmount: w.D(10) } })
    const released = await releaseParkedRefundsForOrder(s.orderId, deps)
    assert.equal(released.released.length, 0)
    assert.match(released.stillParked[0]?.reason ?? '', /waiting/i)
    assert.equal(queued, 0)
    await db.salesOrderRefund.update({ where: { id }, data: { unearnedReversalParkedAmount: null } })

    // Taking a credit note found in the ledger as this refund's own.
    const logRow = await db.accountingSyncLog.create({ data: { connector: 'xero', type: 'CREDIT_NOTE', status: 'FAILED', referenceType: 'Other', referenceId: s.orderId, payload: {} } })
    await db.salesOrderRefund.update({ where: { id }, data: { creditNoteDuplicateHold: [{ creditNoteId: 'cn-found', rowId: logRow.id }] } })
    const { confirmCreditNoteIsThisRefunds } = await import('@/app/actions/sync-exceptions')
    const confirmed = await confirmCreditNoteIsThisRefunds(id, 'cn-found', 'raised by hand')
    assert.equal(confirmed.success, false)
    assert.match((confirmed as { error?: string }).error ?? '', /waiting for (its|the) payment/i)
    await db.accountingSyncLog.delete({ where: { id: logRow.id } })
    await db.salesOrderRefund.update({ where: { id }, data: { creditNoteDuplicateHold: w.rig.Prisma.DbNull } })

    // The receivables revaluation does not net it off.
    const { RECEIVABLE_NETTING_REFUND_WHERE } = await import('@/lib/accounting-fx-revaluation')
    const netted = () => db.salesOrderRefund.count({ where: { AND: [{ orderId: s.orderId }, RECEIVABLE_NETTING_REFUND_WHERE] } })
    assert.equal(await netted(), 0)

    // It cannot be deleted.
    const { deleteSalesOrderRefund } = await import('@/lib/domain/sales/refund-delete-service')
    const deleted = await deleteSalesOrderRefund(db, { refundId: id, actorUserId: session.user.id, reason: 'x' })
    assert.equal(deleted.success, false)
    // (The switch is off here, so there are other refusals too.)
    assert.ok(!deleted.success && deleted.refusals.some((refusal) => refusal.code === 'awaiting_payment'))
    await assertHeld('all of them')

    await w.settle(id, 10)
    assert.equal(await w.refundPaymentHold(db, id), null)
    assert.equal(await w.creditNotes(), 1)
    assert.equal((await w.revenueRows(id)).length, 1)
    await w.actions.retryRefundAccounting(id)
    await retryWaitingRefundAccounting(undefined, new Date(Date.now() + 86_400_000))
    await w.post()
    assert.equal(await w.creditNotes(), 1, 'a retry after the payment adds nothing')
    assert.equal((await w.revenueRows(id)).length, 1)
    assert.equal((await get()).status, 200)
    assert.equal((await shop.findRefundOfOrder(s.orderId, String(externalRefundId)))?.refundId, id)
    assert.notEqual((await onDemand() as { reason?: string }).reason, 'the refund is waiting for its payment')
    assert.equal(await netted(), 1)
    const paidOut = await w.actions.addPayment({ orderId: s.orderId, refundId: id, amount: 10, currency: 'GBP' })
    assert.doesNotMatch(paidOut.error ?? '', /waiting/i)
    for (const key of [INVOICE_DOCUMENTS_LAZY_FETCH_SETTING, INVOICE_DOCUMENTS_CREDIT_NOTES_SETTING]) await db.setting.delete({ where: { key } })
    await w.cleanRefunds()
  })
})

test('a waiting refund whose stock entry failed: the retry sends the stock entry only, and the payment waits for it', { skip, timeout: 300_000 }, async () => {
  await withOrder({}, async (w) => {
    const { db, s, rig } = w
    await w.batch()
    const broken = new Proxy(accountingSettings as object, {
      get: (target, key) => { if (key === 'inventoryAccount' || key === 'unearnedRevenueAccount') throw new Error('settings unavailable'); return Reflect.get(target, key) },
    }) as never
    const result = await rig.createSalesOrderRefund(db, {
      orderId: s.orderId, lines: [{ lineId: s.lineId, productId: s.productId, description: 'sh', qty: 1, totalBase: 10, totalForeign: 10 }],
      reason: 'Customer refund', creditNotePrefix: 'WF-', accountingSettings: broken, activeAccountingConnector: 'xero', waitForPayment: true,
    })
    assert.equal(result.success, true, result.success ? '' : result.error)
    if (!result.success) return
    const id = result.createdRefund.id
    await s.release()
    assert.equal((await w.row(id)).accountingRetryRequired, true)
    const early = await w.settleRefund(id, 'BY_HAND', 10, w.today())
    assert.equal(early.ok, false, 'the stock entry comes first')

    const retried = await w.actions.retryRefundAccounting(id)
    assert.equal(retried.success, true, retried.error)
    await w.post()
    const row = await w.row(id)
    assert.equal(row.accountingRetryRequired, false)
    assert.equal(row.paymentState, 'WAITING')
    assert.equal(await w.creditNotes(), 0)
    assert.equal((await w.revenueRows(id)).length, 0)
    assert.deepEqual(await w.books(), { unearned: -40, allocated: 12, inventory: -12 })

    await w.settle(id, 10)
    assert.equal(await w.creditNotes(), 1)
    assert.equal((await w.books()).unearned, -30)
    await w.cleanRefunds()
  })
})

test('a full waiting refund whose stock entry waits for a journal: the retry queues no credit note on the side', { skip, timeout: 300_000 }, async () => {
  await withOrder({}, async (w) => {
    const { db, s, rig } = w
    // The batch's journals are written and NOT sent: a full refund waits for them.
    await s.rig.runDailyBatchSync()
    const result = await rig.createSalesOrderRefund(db, {
      orderId: s.orderId, lines: [{ lineId: s.lineId, productId: s.productId, description: 'sh', qty: 4, totalBase: 40, totalForeign: 40 }],
      reason: 'Customer refund', creditNotePrefix: 'WJ-', accountingSettings, activeAccountingConnector: 'xero', waitForPayment: true,
    })
    assert.equal(result.success, true, result.success ? '' : result.error)
    if (!result.success) return
    const id = result.createdRefund.id
    assert.equal((await w.row(id)).accountingRetryRequired, true, 'it waits for the journal')
    const retried = await w.actions.retryRefundAccounting(id)
    assert.equal(retried.success, false, 'still waiting')
    assert.equal(await w.creditNotes(), 0)
    assert.equal((await w.revenueRows(id)).length, 0)
    await w.post()
    const again = await w.actions.retryRefundAccounting(id)
    assert.equal(again.success, true, again.error)
    await w.post()
    assert.equal(await w.creditNotes(), 0)
    assert.equal((await w.books()).unearned, -40)
    await w.settle(id, 40)
    assert.deepEqual(await w.books(), { unearned: 0, allocated: 0, inventory: 0 })
    await w.cleanRefunds()
  })
})

test('paid while accounting sync is off: the held entry is written down, the stock entry already sent keeps its relief', { skip, timeout: 300_000 }, async () => {
  await withOrder({}, async (w) => {
    await w.batch()
    const id = await w.request(1)
    const before = await w.row(id)
    assert.equal(Number(before.allocatedReliefAmount), 4)
    assert.equal(Number(before.unearnedReversedAmount), 10)
    await w.db.setting.update({ where: { key: 'xero_sync_enabled' }, data: { value: 'false' } })
    const result = await w.settleRefund(id, 'BY_HAND', 10, w.today())
    assert.equal(result.ok, true)
    const after = await w.row(id)
    assert.equal(after.accountingRetryRequired, false, 'nothing is owed to books that are not kept')
    assert.equal(Number(after.allocatedReliefAmount), 4)
    assert.equal(Number(after.unearnedReversedAmount), 0)
    await w.cleanRefunds()
  })
})

test('the control reports: waiting is no fault, settled without its entries is', { skip, timeout: 300_000 }, async () => {
  await withOrder({}, async (w) => {
    const { db } = w
    const invariants = await import('@/lib/domain/accounting/invariants')
    const reconciliation = await import('@/lib/domain/accounting/reconciliation')
    await w.batch()
    const id = await w.request(1)
    await w.ship()
    await w.batch()
    const found = async () => {
      const a = invariants.evaluateAccountingInvariantRows(await invariants.collectAccountingInvariantRows())
      const b = reconciliation.evaluateAccountingReconciliationRows(await reconciliation.collectAccountingReconciliationRows(undefined, { toDate: new Date() }))
      return [...a, ...b].filter((finding) => JSON.stringify(finding).includes(id)).map((finding) => finding.code)
    }
    assert.deepEqual(await found(), [], 'a waiting refund is reported nowhere')
    await w.settle(id, 10)
    assert.deepEqual(await found(), [])
    // The credit note and the held revenue journal go missing; the stock entry sent at the request stays, and must not stand in for them.
    await db.accountingSyncLog.deleteMany({ where: { referenceId: id, type: 'CREDIT_NOTE' } })
    await db.accountingSyncLog.deleteMany({ where: { referenceId: id, payload: { path: ['_idempotencyKey'], equals: `sales-order-refund:${id}:unearned-reversal-paid` } } })
    const codes = await found()
    assert.ok(codes.includes('refund_missing_credit_note_sync'), codes.join())
    assert.ok(codes.includes('refund_missing_reversal_sync'), codes.join())
    await w.cleanRefunds()
  })
})

test('the control reports say nothing of a full cancel that waits', { skip, timeout: 300_000 }, async () => {
  await withOrder({}, async (w) => {
    const invariants = await import('@/lib/domain/accounting/invariants')
    const reconciliation = await import('@/lib/domain/accounting/reconciliation')
    await w.batch()
    const id = await w.request(4)
    await w.batch()
    const a = invariants.evaluateAccountingInvariantRows(await invariants.collectAccountingInvariantRows())
    const b = reconciliation.evaluateAccountingReconciliationRows(await reconciliation.collectAccountingReconciliationRows(undefined, { toDate: new Date() }))
    assert.deepEqual([...a, ...b].filter((finding) => JSON.stringify(finding).includes(id) || JSON.stringify(finding).includes(w.s.orderId)).map((finding) => finding.code), [])
    await w.cleanRefunds()
  })
})

test('erasure and ledger retention with a waiting refund: nothing held names the person, it can still be paid, and the retention counts from the payment', { skip, timeout: 300_000 }, async () => {
  await withOrder({}, async (w) => {
    const { db, s } = w
    const name = 'Zebedee Quillfeather'
    await db.salesOrder.update({ where: { id: s.orderId }, data: { customerName: name, customerEmail: 'zebedee@example.invalid' } })
    await w.batch()
    const id = await w.request(1)
    const { eraseOrderPersonalData } = await import('@/lib/domain/erasure/erase-personal-data')
    const erased = await eraseOrderPersonalData(s.orderId, { trigger: 'ON_REQUEST', userId: null })
    assert.equal(erased.success, true, JSON.stringify(erased))
    assert.doesNotMatch(JSON.stringify((await w.row(id)).heldEntries), /Zebedee|zebedee/)
    await w.settle(id, 10)
    const rows = await w.rowsOf(id)
    assert.equal(rows.filter((row) => row.type === 'CREDIT_NOTE').length, 1)
    assert.doesNotMatch(JSON.stringify(rows.map((row) => row.payload)), /Zebedee|zebedee/)

    // A request long ago, paid now: the credit note's day is the payment's.
    await db.salesOrderRefund.update({ where: { id }, data: { refundedAt: new Date('2020-01-15T12:00:00.000Z'), accountingCreditNoteId: `cn-${id}` } })
    const { postedLedgerDocumentsInTx } = await import('@/lib/domain/erasure/accounting-retention')
    const posted = await db.$transaction((tx) => postedLedgerDocumentsInTx(tx, [s.orderId], [id]))
    assert.deepEqual(posted.refunds.map((refund) => refund.date.toISOString().slice(0, 10)), [w.today()])
    await db.salesOrderRefund.update({ where: { id }, data: { accountingCreditNoteId: null } })
    await w.cleanRefunds()
  })
})

test('store credit is settled in the transaction that creates the refund', { skip, timeout: 300_000 }, async () => {
  await withOrder({}, async (w) => {
    const { db, s, rig } = w
    await w.batch()
    const result = await rig.createSalesOrderRefund(db, {
      orderId: s.orderId, lines: [{ lineId: s.lineId, productId: s.productId, description: 'sh', qty: 1, totalBase: 10, totalForeign: 10 }],
      reason: 'Store credit', creditNotePrefix: `SC${s.orderId.slice(0, 6)}-`, accountingSettings, activeAccountingConnector: 'xero', paidByStoreCredit: true,
    })
    assert.equal(result.success, true, result.success ? '' : result.error)
    if (!result.success) return
    const row = await w.row(result.createdRefund.id)
    assert.equal(row.paymentState, 'SETTLED')
    assert.equal(row.settledBy, 'STORE_CREDIT')
    assert.ok(row.settledAt)
    assert.ok(row.creditNoteNumber)
    assert.equal((await w.refundPaymentHold(db, row.id)), null)
    await w.cleanRefunds()
  })
})

test('the database refuses a waiting refund with a credit note number or a settled one with no day', { skip, timeout: 300_000 }, async () => {
  await withOrder({}, async (w) => {
    await w.batch()
    const id = await w.request(1)
    await assert.rejects(w.db.salesOrderRefund.update({ where: { id }, data: { creditNoteNumber: 'CN-X' } }), /payment_state_check/)
    await assert.rejects(w.db.salesOrderRefund.update({ where: { id }, data: { paymentState: 'SETTLED' } }), /payment_state_check/)
    await assert.rejects(w.db.salesOrderRefund.update({ where: { id }, data: { paymentState: null } }), /payment_state_check/)
    await w.cleanRefunds()
  })
})
