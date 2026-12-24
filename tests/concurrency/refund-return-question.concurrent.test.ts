import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified
import assert from 'node:assert/strict'
import test, { mock } from 'node:test'
import { loadEnv, uid } from './po-landed-fixtures'

/**
 * "Did the goods come back?" through the real `createRefund` against a real PostgreSQL: an operator refund of a PARTLY
 * shipped order without an explicit answer is refused and writes nothing; internal callers and other orders are not asked.
 */
const SKIP = { skip: process.env.RUN_DB_CONCURRENCY_TESTS !== '1' && 'set RUN_DB_CONCURRENCY_TESTS=1' } as const

async function loadDeps() {
  loadEnv()
  process.env.SETTINGS_ENCRYPTION_KEY ??= 'a1'.repeat(32)
  mock.module('next/cache', { namedExports: { revalidatePath: () => {}, revalidateTag: () => {}, unstable_cache: (fn: unknown) => fn } })
  mock.module('@/lib/shopping', { namedExports: { enqueueStockSync: async () => {} } })
  mock.module('@/lib/notifications', { namedExports: { notify: async () => {} } })
  const realAuth = await import('@/lib/auth/server')
  const session = { user: { id: 'test-user', role: 'ADMIN' } }
  mock.module('@/lib/auth/server', {
    namedExports: { ...realAuth, requirePermission: async () => session, requireInternalUser: async () => session, requireRole: async () => session, requireFreshPermission: async () => session, freshAuthFailureResult: () => null },
  })
  const [{ db }, actions, { INTERNAL_ACTION_BYPASS }] = await Promise.all([import('@/lib/db'), import('@/app/actions/sales'), import('@/lib/internal-action-bypass')])
  return { db, actions, INTERNAL_ACTION_BYPASS }
}

test('a partly shipped order needs the answer; a fully shipped or unshipped one does not', SKIP, async () => {
  const { db, actions, INTERNAL_ACTION_BYPASS } = await loadDeps()
  const tag = uid()
  const warehouse = await db.warehouse.create({ data: { code: `RQ${tag.slice(0, 8)}`, name: `question ${tag}` }, select: { id: true } })
  const product = await db.product.create({ data: { sku: `RQ-${tag}`, name: 'question', type: 'SIMPLE' }, select: { id: true } })
  // The lines carry their own rate, so what another file left in the shared scratch database cannot change how they are taxed.
  const rate = await db.taxRate.create({ data: { name: `RQ zero ${tag}`, rate: 0, usedFor: 'SALES', accountingTaxType: 'ZERORATEDOUTPUT', active: true }, select: { id: true } })
  const orderIds: string[] = []
  const order = async (shipped: number) => {
    const created = await db.salesOrder.create({
      data: {
        orderNumber: `RQ-${uid().slice(0, 10)}`, status: 'ALLOCATED', currency: 'GBP', fxRateToBase: 1,
        subtotalForeign: 50, totalForeign: 50, subtotalBase: 50, taxBase: 0, totalBase: 50,
        lines: { create: [{ taxRateId: rate.id, productId: product.id, description: 'q', qty: 5, unitPriceForeign: 10, unitPriceBase: 10, taxForeign: 0, taxBase: 0, totalForeign: 50, totalBase: 50 }] },
      },
      select: { id: true, lines: { select: { id: true } } },
    })
    orderIds.push(created.id)
    if (shipped > 0) {
      await db.shipment.create({ data: { orderId: created.id, warehouseId: warehouse.id, status: 'SHIPPED', shippedAt: new Date(), lines: { create: [{ lineId: created.lines[0].id, productId: product.id, qty: shipped, costLayerSnapshot: [] }] } } })
    }
    const line = { lineId: created.lines[0].id, productId: product.id, description: 'q', qty: 1, totalForeign: 10, totalBase: 10, lineKind: 'sale' as const }
    return { id: created.id, line, refunds: () => db.salesOrderRefund.count({ where: { orderId: created.id } }) }
  }
  try {
    const partly = await order(3)
    assert.equal((await actions.getSalesOrder(partly.id))?.partlyShipped, true)
    const refused = async (returnWarehouseId: string | undefined, goodsCameBack: boolean | undefined, message: RegExp) => {
      const result = await actions.createRefund(partly.id, [partly.line], 'r', returnWarehouseId, { goodsCameBack })
      assert.equal(result.success, false)
      assert.match(result.error ?? '', message)
    }
    await refused(undefined, undefined, /only partly shipped/)
    await refused(warehouse.id, undefined, /only partly shipped/)
    await refused(undefined, true, /Choose the warehouse/)
    await refused(warehouse.id, false, /did not come back/)
    assert.equal(await partly.refunds(), 0, 'nothing written')

    const answered = await actions.createRefund(partly.id, [partly.line], 'r', undefined, { goodsCameBack: false })
    assert.equal(answered.success, true, answered.error)
    const booked = await db.salesOrderRefundLine.findFirstOrThrow({ where: { refund: { orderId: partly.id } }, select: { bookedUnshippedQty: true } })
    assert.equal(Number(booked.bookedUnshippedQty), 1, 'No = the unit will not be sent')

    const internal = await order(3)
    const byShop = await actions.createRefund(internal.id, [internal.line], 'shop', undefined, { internalBypassToken: INTERNAL_ACTION_BYPASS, externalRefundId: 1 + Math.floor(Math.random() * 1_000_000_000) })
    assert.equal(byShop.success, true, byShop.error)

    for (const shipped of [0, 5]) {
      const other = await order(shipped)
      assert.equal((await actions.getSalesOrder(other.id))?.partlyShipped, false, `shipped ${shipped}`)
      const result = await actions.createRefund(other.id, [other.line], 'r')
      assert.equal(result.success, true, `shipped ${shipped}: ${result.error}`)
    }

    // 4 of 5 shipped and the fifth cancelled by a refund: nothing is left to send, so nothing is asked.
    const cancelledRest = await order(4)
    assert.equal((await actions.createRefund(cancelledRest.id, [cancelledRest.line], 'r', undefined, { goodsCameBack: false })).success, true)
    assert.equal((await actions.getSalesOrder(cancelledRest.id))?.partlyShipped, false)
  } finally {
    await db.integrationOutbox.deleteMany({ where: { OR: orderIds.map((id) => ({ payloadJson: { path: ['orderId'], equals: id } })) } }).catch(() => {})
    await db.activityLog.deleteMany({ where: { entityId: { in: orderIds } } }).catch(() => {})
    await db.salesOrderRefundLine.deleteMany({ where: { refund: { orderId: { in: orderIds } } } }).catch(() => {})
    await db.salesOrderRefund.deleteMany({ where: { orderId: { in: orderIds } } }).catch(() => {})
    await db.shipmentLine.deleteMany({ where: { shipment: { orderId: { in: orderIds } } } }).catch(() => {})
    await db.shipment.deleteMany({ where: { orderId: { in: orderIds } } }).catch(() => {})
    await db.salesOrderLine.deleteMany({ where: { orderId: { in: orderIds } } }).catch(() => {})
    await db.salesOrder.deleteMany({ where: { id: { in: orderIds } } }).catch(() => {})
    await db.taxRate.deleteMany({ where: { id: rate.id } }).catch(() => {})
    await db.product.deleteMany({ where: { id: product.id } }).catch(() => {})
    await db.warehouse.deleteMany({ where: { id: warehouse.id } }).catch(() => {})
    await db.$disconnect()
  }
})
