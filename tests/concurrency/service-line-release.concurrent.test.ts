import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { BATCH_TYPES, openShopRefundRig, shopRefundScenario } from './shop-refund-fixtures'

/**
 * Unearned Revenue (2100) on an order with something that never ships (a service line or a delivery charge) besides its goods:
 * a partial refund must not leave the rest deferred for ever, and an order whose goods were all refunded before anything
 * shipped can be marked as shipped so the rest is released. Real refund, dispatch and daily batch code.
 */
const skip = process.env.RUN_DB_CONCURRENCY_TESTS !== '1'
const session = { user: { id: '00000000-0000-4000-8000-0000000000c3', role: 'ADMIN' } }
const permitted = async () => session
mock.module('next/cache', { namedExports: { revalidatePath: () => undefined, revalidateTag: () => undefined } })
mock.module('@/lib/auth/server', { namedExports: { requirePermission: permitted, requireInternalUser: permitted, requireRole: permitted, requireFreshPermission: permitted } })
mock.module('@/lib/auth', { namedExports: { auth: async () => session } })

test.after(async () => { if (!skip) await (await import('@/lib/db')).db.$disconnect() })

const r2 = (value: number) => Math.round(value * 100) / 100
type Options = { service?: number; shipping?: number }

/** 5 units of goods at 10.00 (cost 4.00), plus `service` units of a Non-Inventory product at 10.00 and/or a delivery charge. */
async function build(o: Options) {
  const s = await shopRefundScenario(await openShopRefundRig(), { lines: [5], stock: 5 })
  const { db, rig } = s
  const D = (value: number) => new rig.Prisma.Decimal(String(value))
  await db.user.upsert({ where: { id: session.user.id }, create: { id: session.user.id, email: 'service-release@example.invalid', name: 'release', passwordHash: 'x' }, update: {} })
  const zero = await db.taxRate.create({ data: { name: `zero ${s.orderId}`, rate: 0, accountingTaxType: 'ZERORATEDOUTPUT' }, select: { id: true } })
  await db.salesOrderLine.updateMany({ where: { orderId: s.orderId }, data: { taxRateId: zero.id } })
  const goodsLine = s.lines[0]!
  let service: { lineId: string; productId: string } | null = null
  if (o.service) {
    const product = await db.product.create({ data: { sku: `NI-${randomUUID().slice(0, 8)}`, name: 'service', type: 'NON_INVENTORY', oversellAllowed: false }, select: { id: true } })
    const amount = 10 * o.service
    const line = await db.salesOrderLine.create({ data: { orderId: s.orderId, productId: product.id, description: 'service', qty: D(o.service), unitPriceForeign: D(10), unitPriceBase: D(10), taxForeign: D(0), taxBase: D(0), totalForeign: D(amount), totalBase: D(amount), taxRateId: zero.id }, select: { id: true } })
    service = { lineId: line.id, productId: product.id }
  }
  const total = 50 + 10 * (o.service ?? 0)
  const shipping = o.shipping ?? 0
  await db.salesOrder.update({ where: { id: s.orderId }, data: { subtotalForeign: D(total), subtotalBase: D(total), shippingForeign: D(shipping), shippingBase: D(shipping), totalForeign: D(total + shipping), totalBase: D(total + shipping) } })
  await s.allocate()

  const post = () => db.accountingSyncLog.updateMany({ where: { status: 'PENDING' }, data: { status: 'SYNCED' } })
  const nightly = async () => { const run = await rig.runDailyBatchSync(); assert.deepEqual(run.errors, [], 'the batch ran clean') }
  const batch = async () => { await post(); await nightly(); await post() }
  const ship = async (qty?: number) => {
    const { createdShipments } = await rig.confirmSalesOrderShipments(db, s.orderId)
    for (const { id } of createdShipments as Array<{ id: string }>) {
      if (qty !== undefined) await db.shipmentLine.updateMany({ where: { shipmentId: id }, data: { qty: D(qty) } })
      await s.dispatch(id)
      const { reconcileOrderAfterShipment } = await import('@/lib/domain/sales/shipment-service')
      await reconcileOrderAfterShipment(db as never, { orderId: s.orderId })
    }
  }
  let externalId = 700_000_000 + Math.floor(Math.random() * 100_000_000)
  /** A refund of `goods` units (no goods come back) and `ni` service units, through the app action. */
  const refund = async (goods: number, ni = 0, options: { settle?: boolean; inIms?: boolean; goodsCameBack?: boolean } = {}) => {
    const settle = options.settle ?? true
    if (settle) await post()
    const { createRefund } = await import('@/app/actions/sales')
    const { INTERNAL_ACTION_BYPASS } = await import('@/lib/internal-action-bypass')
    const lines = [
      ...(goods ? [{ lineId: goodsLine, productId: s.productId, description: 'sh', qty: goods, totalBase: goods * 10, totalForeign: goods * 10 }] : []),
      ...(ni ? [{ lineId: service!.lineId, productId: service!.productId, description: 'service', qty: ni, totalBase: ni * 10, totalForeign: ni * 10 }] : []),
    ]
    const result = await createRefund(s.orderId, lines, 'Customer refund', undefined, options.inIms ? (options.goodsCameBack === undefined ? undefined : { goodsCameBack: options.goodsCameBack }) : { internalBypassToken: INTERNAL_ACTION_BYPASS, externalRefundId: ++externalId })
    assert.equal(result.success, true, `refund (${result.success ? '' : result.error})`)
    if (settle) await post()
  }
  const order = () => db.salesOrder.findUniqueOrThrow({ where: { id: s.orderId }, select: { status: true, refundStatus: true, shippedAt: true } })
  const markShipped = async () => (await import('@/app/actions/sales')).markSalesOrderShipped(s.orderId)
  /** Balances of 2100 and 1210 over everything queued or posted for this order. */
  const books = async () => {
    const refunds = await db.salesOrderRefund.findMany({ where: { orderId: s.orderId }, select: { id: true } })
    const logs = await db.accountingSyncLog.findMany({ where: { type: { not: 'CREDIT_NOTE' }, status: { notIn: ['CANCELLED', 'FAILED'] }, OR: [{ type: { in: [...BATCH_TYPES, 'ALLOCATION_REVERSAL'] } }, { referenceId: { in: refunds.map((r) => r.id) } }] }, select: { payload: true } })
    const lines = logs.flatMap((row) => (row.payload as { lines?: Array<{ accountCode: string; debit?: number; credit?: number }> }).lines ?? [])
    const net = (code: string) => r2(lines.filter((l) => l.accountCode === code).reduce((sum, l) => sum + (l.debit ?? 0) - (l.credit ?? 0), 0))
    return { unearned: net('2100'), allocated: net('1210') }
  }
  const releases = () => db.shipment.count({ where: { orderId: s.orderId, releaseOnly: true } })
  /** The preview's revenue for this order, and what the run that follows actually releases from 2100. */
  const previewThenRun = async () => {
    await post()
    const { getXeroDailyBatchPreview } = await import('@/app/actions/xero-daily-batch')
    const preview = await getXeroDailyBatchPreview({ force: true })
    const previewed = r2(preview.groupB.shipments.filter((row) => row.orderId === s.orderId).reduce((sum, row) => sum + row.revenue, 0))
    const before = (await books()).unearned
    await batch()
    return { previewed, released: r2((await books()).unearned - before) }
  }
  const clean = async () => {
    await db.integrationOutbox.deleteMany({ where: { payloadJson: { path: ['orderId'], equals: s.orderId } } })
    await db.accountingSyncLog.deleteMany({ where: { OR: [{ type: 'ALLOCATION_REVERSAL' }, { referenceType: 'SalesOrder', referenceId: s.orderId }] } })
    await s.clean()
    if (service) await db.product.delete({ where: { id: service.productId } }).catch(() => {})
    await db.taxRate.delete({ where: { id: zero.id } }).catch(() => {})
    await db.user.delete({ where: { id: session.user.id } }).catch(() => {})
  }
  return { s, db, service, goodsLine, post, nightly, batch, ship, refund, order, markShipped, books, releases, previewThenRun, clean }
}
type World = Awaited<ReturnType<typeof build>>
async function withWorld<T>(o: Options, body: (w: World) => Promise<T>): Promise<T> {
  const w = await build(o)
  try { return await body(w) } finally { await w.clean() }
}

const CASES: Array<[string, number, number, number]> = [
  // name, goods refunded, service units refunded, service units on the order
  ['1 goods unit', 1, 0, 1],
  ['2 goods units', 2, 0, 1],
  ['1 of 2 service units', 0, 1, 2],
  ['1 goods unit and 1 of 2 service units', 1, 1, 2],
]
for (const when of ['before the batch', 'after the batch', 'after 2 units shipped'] as const) {
  for (const [name, goods, ni, niQty] of CASES) {
    test(`a partial refund of ${name} ${when} leaves nothing in Unearned once the goods have gone, and the preview says so`, { skip }, async () => {
      await withWorld({ service: niQty }, async (w) => {
        if (when !== 'before the batch') await w.batch()
        if (when === 'after 2 units shipped') { await w.ship(2); await w.batch() }
        await w.refund(goods, ni)
        await w.batch()
        await w.ship()
        const run = await w.previewThenRun()
        assert.equal(run.previewed, run.released, 'the preview shows what the run releases')
        assert.deepEqual(await w.books(), { unearned: 0, allocated: 0 })
      })
    })
  }
}

for (const [name, options, ni] of [['a service line', { service: 1 }, 0], ['half of a service line', { service: 2 }, 1], ['a delivery charge', { shipping: 10 }, 0]] as const) {
  for (const when of ['before the batch', 'after the batch'] as const) {
    test(`all goods refunded ${when} with ${name} left: the order can be marked as shipped and Unearned is released`, { skip }, async () => {
      await withWorld(options, async (w) => {
        if (when === 'after the batch') await w.batch()
        await w.refund(5, ni)
        await w.batch()
        assert.equal((await w.order()).status, 'ALLOCATED')
        const { getSalesOrder } = await import('@/app/actions/sales')
        assert.equal((await getSalesOrder(w.s.orderId))?.shipmentOutstandingQty, 0, 'the order page is told nothing is owed, so it offers Mark as shipped')
        assert.deepEqual(await w.markShipped(), { success: true })
        const order = await w.order()
        assert.equal(order.status, 'SHIPPED')
        assert.notEqual(order.shippedAt, null)
        const first = await w.previewThenRun()
        assert.equal(first.previewed, first.released, 'the preview shows what the run releases')
        await w.batch()
        assert.deepEqual(await w.books(), { unearned: 0, allocated: 0 })
        const rows = await w.releases()
        await w.batch()
        assert.equal(await w.releases(), rows, 'a second run releases nothing more')
        const { collectAccountingInvariantRows, evaluateAccountingInvariantRows } = await import('@/lib/domain/accounting/invariants')
        const findings = evaluateAccountingInvariantRows(await collectAccountingInvariantRows(w.db as never))
        assert.deepEqual(findings.filter((finding) => JSON.stringify(finding).includes(w.s.orderId)).map((finding) => finding.code), [], 'the accounting checks report nothing for the order')
      })
    })
  }
}

for (const from of ['PROCESSING', 'ON_HOLD'] as const) {
  test(`with every unit refunded, Mark as shipped also finishes an order standing in ${from}`, { skip }, async () => {
    await withWorld({ service: 1 }, async (w) => {
      await w.batch()
      await w.refund(5)
      await w.db.salesOrder.update({ where: { id: w.s.orderId }, data: { status: from } })
      assert.deepEqual(await w.markShipped(), { success: true })
      await w.batch()
      assert.deepEqual(await w.books(), { unearned: 0, allocated: 0 })
    })
  })
}

test('Shipped is still refused while a unit is owed', { skip }, async () => {
  await withWorld({ service: 1 }, async (w) => {
    await w.batch()
    await w.refund(4)
    const { getSalesOrder } = await import('@/app/actions/sales')
    assert.equal((await getSalesOrder(w.s.orderId))?.shipmentOutstandingQty, null)
    const result = await w.markShipped()
    assert.equal(result.success, false)
    assert.match(result.error ?? '', /Shipments are required/)
    assert.equal((await w.order()).status, 'ALLOCATED')
  })
})

test('Shipped is refused while a refund waits for its accounting', { skip }, async () => {
  await withWorld({ service: 1 }, async (w) => {
    await w.nightly() // the allocation journal stays queued, so the refund waits
    await w.refund(5, 0, { settle: false })
    assert.equal((await w.db.salesOrderRefund.findFirstOrThrow({ where: { orderId: w.s.orderId } })).accountingRetryRequired, true, 'the refund waits')
    const result = await w.markShipped()
    assert.equal(result.success, false)
    assert.equal((await w.order()).status, 'ALLOCATED')
  })
})

test('no release is recorded while a refund waits, and the order is not treated as having nothing to ship', { skip }, async () => {
  await withWorld({ service: 1 }, async (w) => {
    await w.batch()
    await w.refund(5)
    assert.deepEqual(await w.markShipped(), { success: true })
    const { findNothingToShipOrderIds } = await import('@/lib/domain/accounting/no-shipment-release')
    const where = { id: w.s.orderId }
    assert.deepEqual(await findNothingToShipOrderIds(w.db, where), [w.s.orderId])
    await w.db.salesOrderRefund.updateMany({ where: { orderId: w.s.orderId }, data: { accountingRetryRequired: true } })
    assert.deepEqual(await findNothingToShipOrderIds(w.db, where), [])
    await w.batch()
    assert.equal(await w.releases(), 0)
  })
})

test('refunded goods lines do not count once something of the order was sent, or once the order is refunded in full', { skip }, async () => {
  await withWorld({ service: 1 }, async (w) => {
    const { findNothingToShipOrderIds } = await import('@/lib/domain/accounting/no-shipment-release')
    const where = { id: w.s.orderId }
    await w.batch()
    await w.refund(5)
    assert.deepEqual(await findNothingToShipOrderIds(w.db, where), [w.s.orderId])
    await w.db.salesOrder.update({ where, data: { refundStatus: 'FULL' } })
    assert.deepEqual(await findNothingToShipOrderIds(w.db, where), [], 'refunded in full')
    await w.db.salesOrder.update({ where, data: { refundStatus: 'PARTIAL' } })
    await w.db.shipment.create({ data: { orderId: w.s.orderId, warehouseId: w.s.mainId, status: 'SHIPPED', shippedAt: new Date() } })
    assert.deepEqual(await findNothingToShipOrderIds(w.db, where), [], 'something was sent')
  })
})

test('a Non-Inventory product cannot be made stock-tracked while a fully refunded order still waits for its release', { skip }, async () => {
  await withWorld({ service: 1 }, async (w) => {
    await w.batch()
    await w.refund(5)
    assert.deepEqual(await w.markShipped(), { success: true })
    const { unbookedNoShipmentOrderWhere } = await import('@/lib/domain/accounting/unbooked-orders')
    assert.equal(await w.db.salesOrder.count({ where: { AND: [{ id: w.s.orderId }, unbookedNoShipmentOrderWhere(w.service!.productId)] } }), 1)
  })
})

for (const c of [
  { name: 'the service refunded in full, beside a delivery charge', options: { service: 1, shipping: 10 }, batchFirst: true, goods: 0, ni: 1 },
  { name: 'one goods unit refunded, its unit gone from the shipment', options: { service: 1 }, batchFirst: true, goods: 1, ni: 0 },
  { name: 'refund and shipment before the first batch', options: { service: 1 }, batchFirst: false, goods: 1, ni: 0 },
]) {
  test(`the only goods of a partly refunded order cannot be made Non-Inventory while its shipment waits for the batch (${c.name})`, { skip }, async () => {
    await withWorld(c.options, async (w) => {
      if (c.batchFirst) await w.batch()
      await w.refund(c.goods, c.ni)
      await w.ship()
      const { findUnbookedOrders } = await import('@/lib/domain/accounting/unbooked-orders')
      const blockers = () => findUnbookedOrders(w.db, { productId: w.s.productId, change: 'stop', kitIds: [], closed: { id: w.s.orderId } })
      assert.deepEqual((await blockers()).map((row) => row.id), [w.s.orderId])
      await w.batch()
      assert.equal((await w.books()).unearned, 0, 'left as it was, the batch releases it all')
      assert.deepEqual(await blockers(), [], 'and then the change is allowed')
    })
  })
}

/** Delete the order's refund number `index` (oldest first) through the delete service, with the switch on. */
async function deleteRefundOf(w: World, index = 0) {
  const { REFUND_DELETE_SETTING } = await import('@/lib/domain/sales/refund-delete-policy')
  await w.db.setting.upsert({ where: { key: REFUND_DELETE_SETTING }, create: { key: REFUND_DELETE_SETTING, value: 'true' }, update: { value: 'true' } })
  try {
    const refunds = await w.db.salesOrderRefund.findMany({ where: { orderId: w.s.orderId, deletedAt: null }, orderBy: { createdAt: 'asc' }, select: { id: true } })
    const { deleteSalesOrderRefund } = await import('@/lib/domain/sales/refund-delete-service')
    return await deleteSalesOrderRefund(w.db, { refundId: refunds[index]!.id, actorUserId: session.user.id, reason: 'recorded in error' })
  } finally {
    await w.db.setting.delete({ where: { key: REFUND_DELETE_SETTING } })
    await w.db.salesOrderRefundDeletion.deleteMany({ where: { orderId: w.s.orderId } })
  }
}
const assertRefusedClosedShort = async (w: World) => {
  const before = await w.db.salesOrderRefundLine.count({ where: { refund: { orderId: w.s.orderId } } })
  const result = await deleteRefundOf(w)
  assert.equal(result.success, false, 'the delete is refused')
  assert.deepEqual(result.success ? [] : result.refusals.map((refusal) => refusal.code), ['order_closed_short'])
  assert.equal(await w.db.salesOrderRefundLine.count({ where: { refund: { orderId: w.s.orderId } } }), before)
  assert.equal((await w.order()).refundStatus, 'PARTIAL')
}

test('a refund cannot be deleted once the order was marked as shipped with its units never sent', { skip }, async () => {
  await withWorld({ service: 1 }, async (w) => {
    await w.refund(5, 0, { inIms: true, settle: false })
    assert.deepEqual(await w.markShipped(), { success: true })
    await assertRefusedClosedShort(w)
    await w.batch()
    assert.deepEqual(await w.books(), { unearned: 0, allocated: 0 })
    // Once the batch has booked the order there are further reasons; this one is still among them.
    const later = await deleteRefundOf(w)
    assert.ok(!later.success && later.refusals.some((refusal) => refusal.code === 'order_closed_short'))
  })
})

test('a refund cannot be deleted once a part-sent order finished with its units never sent', { skip }, async () => {
  await withWorld({ service: 1 }, async (w) => {
    await w.ship(2)
    await w.refund(3, 0, { inIms: true, settle: false, goodsCameBack: false })
    if ((await w.order()).status !== 'SHIPPED') assert.deepEqual(await w.markShipped(), { success: true })
    await assertRefusedClosedShort(w)
  })
})

test('harmless deletes stay allowed: before the order is marked as shipped', { skip }, async () => {
  await withWorld({ service: 1 }, async (w) => {
    await w.refund(5, 0, { inIms: true, settle: false })
    const result = await deleteRefundOf(w)
    assert.equal(result.success, true, result.success ? '' : result.error)
  })
})

test('harmless deletes stay allowed: a service line on an order marked as shipped', { skip }, async () => {
  await withWorld({ service: 2 }, async (w) => {
    await w.refund(5, 0, { inIms: true, settle: false })
    await w.refund(0, 1, { inIms: true, settle: false })
    assert.deepEqual(await w.markShipped(), { success: true })
    const result = await deleteRefundOf(w, 1)
    assert.equal(result.success, true, result.success ? '' : result.error)
  })
})

test('harmless deletes stay allowed: goods that had all been sent', { skip }, async () => {
  await withWorld({ service: 1 }, async (w) => {
    await w.ship()
    await w.refund(2, 0, { inIms: true, settle: false, goodsCameBack: false })
    if ((await w.order()).status !== 'SHIPPED') assert.deepEqual(await w.markShipped(), { success: true })
    const result = await deleteRefundOf(w)
    assert.equal(result.success, true, result.success ? '' : result.error)
  })
})
