import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { config } from 'dotenv'

/**
 * Partial refunds and the figures built on "what is still owed", against a real Postgres: peg holds and peg ends, how much may be
 * pegged, and the pending-orders count of the stock-allocations report. Refunded units are netted by the one netting rule, so
 * shipped units that came back cancel nothing. Gated behind RUN_DB_CONCURRENCY_TESTS=1: `npm run test:concurrency`.
 */

const SKIP = { skip: process.env.RUN_DB_CONCURRENCY_TESTS !== '1' }

mock.module('next/cache', { namedExports: { revalidatePath: () => undefined } })
mock.module('@/lib/auth/server', {
  namedExports: {
    requirePermission: async () => ({ user: { role: 'ADMIN' } }),
    requireInternalUser: async () => ({ user: { role: 'ADMIN' } }),
  },
})

async function loadDeps() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL?.startsWith('postgres')) throw new Error('DATABASE_URL (a scratch Postgres) is required')
  const [{ db }, allocation, pegService, pegging, stats] = await Promise.all([
    import('@/lib/db'),
    import('@/lib/domain/sales/allocation-service'),
    import('@/lib/domain/sales/peg-service'),
    import('@/app/actions/pegging'),
    import('@/app/actions/inventory-stats'),
  ])
  return { db, allocation, pegService, pegging, stats }
}
type Deps = Awaited<ReturnType<typeof loadDeps>>

async function fixture(d: Deps) {
  const suffix = randomUUID()
  const warehouse = await d.db.warehouse.create({ data: { code: `PGR-${suffix.slice(0, 8)}`, name: `pgr ${suffix}`, active: true, availableForSale: true, syncToStore: false, isDefault: false }, select: { id: true } })
  const product = await d.db.product.create({ data: { sku: `PGR-${suffix}`, name: `pgr ${suffix}`, type: 'SIMPLE', oversellAllowed: false }, select: { id: true } })
  await d.db.stockLevel.create({ data: { productId: product.id, warehouseId: warehouse.id, quantity: 0, reservedQty: 0 } })
  const supplier = await d.db.supplier.create({ data: { name: `pgr supplier ${suffix}` }, select: { id: true } })
  const po = await d.db.purchaseOrder.create({
    data: {
      reference: `PGR-PO-${suffix.slice(0, 12)}`, supplierId: supplier.id, status: 'PO_SENT', currency: 'GBP', fxRateToBase: 1,
      subtotalForeign: 200, subtotalBase: 200, totalForeign: 200, totalBase: 200, destinationWarehouseId: warehouse.id,
      lines: { create: [{ productId: product.id, qty: 20, unitCostForeign: 10, unitCostBase: 10, totalForeign: 200, totalBase: 200 }] },
    },
    select: { id: true, lines: { select: { id: true } } },
  })
  return { warehouseId: warehouse.id, productId: product.id, supplierId: supplier.id, poId: po.id, poLineId: po.lines[0]!.id, orderIds: [] as string[], lineIds: [] as string[] }
}
type Fixture = Awaited<ReturnType<typeof fixture>>

async function destroy(d: Deps, f: Fixture) {
  const run = async (op: () => Promise<unknown>) => { try { await op() } catch (error) { console.warn(`cleanup: ${(error as Error).message}`) } }
  await run(() => d.db.salesOrderLinePeg.deleteMany({ where: { OR: [{ purchaseOrderLineId: f.poLineId }, { salesOrderLineId: { in: f.lineIds } }] } }))
  await run(() => d.db.stockMovement.deleteMany({ where: { productId: f.productId } }))
  await run(() => d.db.returnExpectationLine.deleteMany({ where: { productId: f.productId } }))
  await run(() => d.db.returnExpectation.deleteMany({ where: { orderId: { in: f.orderIds } } }))
  await run(() => d.db.salesOrderRefundLine.deleteMany({ where: { refund: { orderId: { in: f.orderIds } } } }))
  await run(() => d.db.salesOrderRefund.deleteMany({ where: { orderId: { in: f.orderIds } } }))
  await run(() => d.db.shipmentLine.deleteMany({ where: { shipment: { orderId: { in: f.orderIds } } } }))
  await run(() => d.db.shipment.deleteMany({ where: { orderId: { in: f.orderIds } } }))
  await run(() => d.db.orderAllocation.deleteMany({ where: { orderId: { in: f.orderIds } } }))
  await run(() => d.db.activityLog.deleteMany({ where: { entityId: { in: [...f.orderIds, f.poId] } } }))
  await run(() => d.db.salesOrderLine.deleteMany({ where: { orderId: { in: f.orderIds } } }))
  await run(() => d.db.salesOrder.deleteMany({ where: { id: { in: f.orderIds } } }))
  await run(() => d.db.purchaseOrderLine.deleteMany({ where: { poId: f.poId } }))
  await run(() => d.db.purchaseOrder.delete({ where: { id: f.poId } }))
  await run(() => d.db.stockLevel.deleteMany({ where: { productId: f.productId } }))
  await run(() => d.db.supplier.delete({ where: { id: f.supplierId } }))
  await run(() => d.db.product.delete({ where: { id: f.productId } }))
  await run(() => d.db.warehouse.delete({ where: { id: f.warehouseId } }))
}

async function withFixture(fn: (d: Deps, f: Fixture) => Promise<void>) {
  const d = await loadDeps()
  const f = await fixture(d)
  try { await fn(d, f) } finally { await destroy(d, f) }
}

async function order(d: Deps, f: Fixture, qty: number, createdAt = new Date('2026-02-01T00:00:00Z')) {
  const created = await d.db.salesOrder.create({
    data: {
      orderNumber: `PGR-${randomUUID().slice(0, 12)}`, status: 'PROCESSING', currency: 'GBP', createdAt,
      subtotalForeign: 10 * qty, totalForeign: 10 * qty, subtotalBase: 10 * qty, totalBase: 10 * qty, shipFromWarehouseId: f.warehouseId,
      lines: { create: [{ productId: f.productId, description: 'l', sku: 'PGR', qty, unitPriceForeign: 10, unitPriceBase: 10, totalForeign: 10 * qty, totalBase: 10 * qty }] },
    },
    select: { id: true, lines: { select: { id: true } } },
  })
  f.orderIds.push(created.id)
  f.lineIds.push(created.lines[0]!.id)
  return { orderId: created.id, lineId: created.lines[0]!.id }
}
type Order = Awaited<ReturnType<typeof order>>

type RefundClient = Pick<Deps['db'], 'salesOrderRefund'>
async function refund(client: RefundClient, f: Fixture, o: Order, qty: number, options: { returnedToStock?: boolean; deleted?: boolean } = {}) {
  return client.salesOrderRefund.create({
    data: {
      orderId: o.orderId, totalForeign: 10 * qty, totalBase: 10 * qty, returnWarehouseId: options.returnedToStock ? f.warehouseId : null,
      deletedAt: options.deleted ? new Date() : null,
      lines: { create: [{ salesOrderLineId: o.lineId, productId: f.productId, description: 'r', qty, unitPriceBase: 10, totalBase: 10 * qty }] },
    },
    select: { id: true, lines: { select: { id: true } } },
  })
}

/** Units already reserved for the order (stock on hand and its allocation row), without going through allocation. */
async function reserve(d: Deps, f: Fixture, o: Order, qty: number) {
  await d.db.stockLevel.update({ where: { productId_warehouseId: { productId: f.productId, warehouseId: f.warehouseId } }, data: { quantity: { increment: qty }, reservedQty: { increment: qty } } })
  await d.db.orderAllocation.create({ data: { orderId: o.orderId, lineId: o.lineId, productId: f.productId, warehouseId: f.warehouseId, qty } })
}

async function ship(d: Deps, f: Fixture, o: Order, qty: number) {
  await d.db.shipment.create({ data: { orderId: o.orderId, warehouseId: f.warehouseId, status: 'SHIPPED', lines: { create: [{ lineId: o.lineId, productId: f.productId, qty }] } } })
  await d.db.stockLevel.update({ where: { productId_warehouseId: { productId: f.productId, warehouseId: f.warehouseId } }, data: { quantity: { decrement: qty }, reservedQty: { decrement: qty } } })
}

async function receive(d: Deps, f: Fixture, qty: number) {
  await d.db.$transaction(async (tx) => {
    await tx.purchaseOrderLine.update({ where: { id: f.poLineId }, data: { qtyReceived: { increment: qty } } })
    await tx.stockLevel.update({ where: { productId_warehouseId: { productId: f.productId, warehouseId: f.warehouseId } }, data: { quantity: { increment: qty } } })
  })
}

async function peg(d: Deps, f: Fixture, o: Order, qty: number, baselineAllocatedQty = 0) {
  return d.db.salesOrderLinePeg.create({ data: { salesOrderLineId: o.lineId, purchaseOrderLineId: f.poLineId, qty, baselineAllocatedQty }, select: { id: true } })
}

const allocated = async (d: Deps, o: Order) => Number((await d.db.orderAllocation.aggregate({ where: { orderId: o.orderId }, _sum: { qty: true } }))._sum.qty ?? 0)
const pegRow = (d: Deps, id: string) => d.db.salesOrderLinePeg.findUniqueOrThrow({ where: { id } })
const createPeg = (d: Deps, f: Fixture, o: Order, qty: number) => d.pegging.createPeg({ salesOrderLineId: o.lineId, purchaseOrderLineId: f.poLineId, qty })

/** A pegged order of 10 with `held` reserved and a peg for the rest, and an older order that wants the received units. */
async function peggedAndOlder(d: Deps, f: Fixture, held: number, pegQty: number) {
  const older = await order(d, f, 10, new Date('2026-01-01T00:00:00Z'))
  const pegged = await order(d, f, 10)
  if (held > 0) await reserve(d, f, pegged, held)
  const p = await peg(d, f, pegged, pegQty, held)
  return { older, pegged, pegId: p.id }
}

test('no refund: the peg holds the received units from an older order', SKIP, () => withFixture(async (d, f) => {
  const { older } = await peggedAndOlder(d, f, 6, 4)
  await receive(d, f, 4)
  await d.allocation.allocateSalesOrder(d.db, { orderId: older.orderId })
  assert.equal(await allocated(d, older), 0)
}))

test('partial refund of the pegged units, reservation released: nothing is held and the peg ends', SKIP, () => withFixture(async (d, f) => {
  const { older, pegged, pegId } = await peggedAndOlder(d, f, 6, 4)
  await refund(d.db, f, pegged, 4)
  await receive(d, f, 4)
  await d.allocation.allocateSalesOrder(d.db, { orderId: older.orderId })
  assert.equal(await allocated(d, older), 4, 'the refunded units are not owed, so nothing is held for them')
  await d.pegService.sweepPegs(d.db)
  assert.equal((await pegRow(d, pegId)).endReason, 'FULLY_ALLOCATED')
  const log = await d.db.activityLog.findFirstOrThrow({ where: { entityId: pegged.orderId, action: 'peg_ended' } })
  assert.match(log.description, /refund/)
}))

test('partial refund before the reservation release: the peg holds nothing, and the release leaves only what is owed', SKIP, () => withFixture(async (d, f) => {
  const { older, pegged, pegId } = await peggedAndOlder(d, f, 8, 2)
  await refund(d.db, f, pegged, 4)
  await receive(d, f, 2)
  await d.allocation.allocateSalesOrder(d.db, { orderId: older.orderId })
  assert.equal(await allocated(d, older), 2)
  await d.allocation.allocateSalesOrder(d.db, { orderId: pegged.orderId })
  assert.equal(await allocated(d, pegged), 6)
  assert.ok((await pegRow(d, pegId)).endedAt, 'the release settles the peg')
}))

test('two refunds: the hold is only what is still owed, and the peg ends once that is allocated', SKIP, () => withFixture(async (d, f) => {
  const { older, pegged, pegId } = await peggedAndOlder(d, f, 0, 10)
  await refund(d.db, f, pegged, 3)
  await refund(d.db, f, pegged, 3)
  await receive(d, f, 10)
  await d.allocation.allocateSalesOrder(d.db, { orderId: older.orderId })
  assert.equal(await allocated(d, older), 6, '4 are still owed to the pegged order')
  await d.allocation.allocateSalesOrder(d.db, { orderId: pegged.orderId, capPeggedLines: true })
  assert.equal(await allocated(d, pegged), 4)
  assert.equal((await pegRow(d, pegId)).endReason, 'FULLY_ALLOCATED')
}))

test('a deleted refund does not reduce the hold or the peg', SKIP, () => withFixture(async (d, f) => {
  const { older, pegged, pegId } = await peggedAndOlder(d, f, 6, 4)
  await refund(d.db, f, pegged, 4, { deleted: true })
  await receive(d, f, 4)
  await d.allocation.allocateSalesOrder(d.db, { orderId: older.orderId })
  assert.equal(await allocated(d, older), 0)
  await d.pegService.sweepPegs(d.db)
  assert.equal((await pegRow(d, pegId)).endedAt, null)
}))

test('every unit of the line refunded: the peg ends and holds nothing', SKIP, () => withFixture(async (d, f) => {
  const { older, pegged, pegId } = await peggedAndOlder(d, f, 0, 10)
  await refund(d.db, f, pegged, 10)
  await receive(d, f, 10)
  await d.allocation.allocateSalesOrder(d.db, { orderId: older.orderId })
  assert.equal(await allocated(d, older), 10)
  await d.pegService.sweepPegs(d.db)
  assert.equal((await pegRow(d, pegId)).endReason, 'FULLY_ALLOCATED')
}))

test('shipped units that came back cancel nothing: the peg holds, and the rest of the line can still be pegged', SKIP, () => withFixture(async (d, f) => {
  const pegged = await order(d, f, 10)
  await reserve(d, f, pegged, 8)
  await ship(d, f, pegged, 8)
  const r = await refund(d.db, f, pegged, 2, { returnedToStock: true })
  await d.db.stockMovement.create({ data: { type: 'RETURN_INBOUND', productId: f.productId, toWarehouseId: f.warehouseId, qty: 2, referenceType: 'SalesOrderRefund', referenceId: r.id, idempotencyKey: `t:${r.id}:line:${r.lines[0]!.id}:warehouse:${f.warehouseId}` } })
  assert.deepEqual(await createPeg(d, f, pegged, 2), { success: true })
  await d.pegService.sweepPegs(d.db)
  assert.equal((await d.db.salesOrderLinePeg.findFirstOrThrow({ where: { salesOrderLineId: pegged.lineId } })).endedAt, null)
}))

test('createPeg: cancelled units cannot be pegged, the rest can; a deleted refund cancels nothing', SKIP, () => withFixture(async (d, f) => {
  const refunded = await order(d, f, 10)
  await refund(d.db, f, refunded, 4)
  const over = await createPeg(d, f, refunded, 7)
  assert.match(over.success ? '' : over.error, /only still needs 6 /)
  assert.deepEqual(await createPeg(d, f, refunded, 6), { success: true })

  const undone = await order(d, f, 10)
  await refund(d.db, f, undone, 4, { deleted: true })
  assert.deepEqual(await createPeg(d, f, undone, 10), { success: true })
}))

test('a refund that commits while createPeg waits for the order lock is seen by it', SKIP, () => withFixture(async (d, f) => {
  const o = await order(d, f, 10)
  let pending: ReturnType<typeof createPeg> | null = null
  let settled = false
  await d.db.$transaction(async (tx) => {
    await d.allocation.lockSalesOrder(tx, o.orderId)
    pending = createPeg(d, f, o, 10)
    void pending.then(() => { settled = true })
    await new Promise((resolve) => setTimeout(resolve, 500))
    assert.equal(settled, false, 'createPeg waits on the order lock the refund holds')
    await refund(tx, f, o, 4)
  }, { timeout: 15_000 })
  const result = await pending!
  assert.equal(result.success, false)
  assert.match(result.success ? '' : result.error, /only still needs 6 /)
}))

test('stock allocations: an order whose line for the product is fully refunded is not pending for it', SKIP, () => withFixture(async (d, f) => {
  const open = await order(d, f, 2)
  await reserve(d, f, open, 2)
  const partly = await order(d, f, 5)
  await refund(d.db, f, partly, 4)
  const gone = await order(d, f, 5)
  await refund(d.db, f, gone, 3)
  await refund(d.db, f, gone, 2)
  const undone = await order(d, f, 5)
  await refund(d.db, f, undone, 5, { deleted: true })
  const full = await order(d, f, 5)
  await d.db.salesOrder.update({ where: { id: full.orderId }, data: { refundStatus: 'FULL' } })
  const row = (await d.stats.getStockAllocations()).find((r) => r.productId === f.productId)
  assert.equal(row?.pendingOrders, 3, 'open, partly refunded and the one whose refund was deleted')
}))

/** 10 ordered, 8 allocated and shipped, the other 2 pegged; then 2 SHIPPED units are refunded with a return that is still awaited. */
async function awaitedReturn(d: Deps, f: Fixture, mode: 'restockOwed' | 'inTransit') {
  const pegged = await order(d, f, 10)
  await reserve(d, f, pegged, 8)
  await ship(d, f, pegged, 8)
  const p = await peg(d, f, pegged, 2, 8)
  const r = await refund(d.db, f, pegged, 2, { returnedToStock: true })
  let expectationLineId: string | null = null
  if (mode === 'restockOwed') {
    await d.db.salesOrderRefund.update({ where: { id: r.id }, data: { accountingRetryRequired: true } })
  } else {
    await d.db.salesOrderRefund.update({ where: { id: r.id }, data: { returnInTransit: true } })
    const doc = await d.db.returnExpectation.create({
      data: { reference: `RX-${r.id}`, orderId: pegged.orderId, refundId: r.id, expectedWarehouseId: f.warehouseId, lines: { create: [{ refundLineId: r.lines[0]!.id, productId: f.productId, sku: 'PGR', qty: 2, costSnapshot: [] }] } },
      select: { lines: { select: { id: true } } },
    })
    expectationLineId = doc.lines[0]!.id
  }
  return { pegged, pegId: p.id, refundId: r.id, refundLineId: r.lines[0]!.id, expectationLineId }
}
type Awaited2 = Awaited<ReturnType<typeof awaitedReturn>>

/** The goods come back: into stock, and recorded the way each route records it. */
async function bookReturn(d: Deps, f: Fixture, a: Awaited2) {
  await d.db.stockLevel.update({ where: { productId_warehouseId: { productId: f.productId, warehouseId: f.warehouseId } }, data: { quantity: { increment: 2 } } })
  if (a.expectationLineId) {
    await d.db.returnExpectationLine.update({ where: { id: a.expectationLineId }, data: { qtyReceived: 2 } })
  } else {
    await d.db.stockMovement.create({ data: { type: 'RETURN_INBOUND', productId: f.productId, toWarehouseId: f.warehouseId, qty: 2, referenceType: 'SalesOrderRefund', referenceId: a.refundId, idempotencyKey: `t:${a.refundId}:line:${a.refundLineId}:warehouse:${f.warehouseId}` } })
    await d.db.salesOrderRefund.update({ where: { id: a.refundId }, data: { accountingRetryRequired: false } })
  }
}

for (const mode of ['restockOwed', 'inTransit'] as const) {
  test(`a return still awaited (${mode}): the hold drops but the peg stays, and it holds again once the goods are booked`, SKIP, () => withFixture(async (d, f) => {
    const a = await awaitedReturn(d, f, mode)
    const older = await order(d, f, 2, new Date('2026-01-01T00:00:00Z'))
    await receive(d, f, 2)
    await d.allocation.allocateSalesOrder(d.db, { orderId: older.orderId })
    assert.equal(await allocated(d, older), 2, 'nothing is held while the units count as cancelled')
    await d.pegService.sweepPegs(d.db)
    assert.equal((await pegRow(d, a.pegId)).endedAt, null)

    await bookReturn(d, f, a)
    const second = await order(d, f, 5, new Date('2026-01-02T00:00:00Z'))
    await d.allocation.allocateSalesOrder(d.db, { orderId: second.orderId })
    assert.equal(await allocated(d, second), 0, 'the returned units are owed again, so the peg holds them')
    await d.allocation.allocateSalesOrder(d.db, { orderId: a.pegged.orderId, capPeggedLines: true })
    assert.equal(await allocated(d, a.pegged), 10)
    assert.equal((await pegRow(d, a.pegId)).endReason, 'FULLY_ALLOCATED')
  }))

  test(`a return settled without owing anything (${mode}): the peg then ends`, SKIP, () => withFixture(async (d, f) => {
    const a = await awaitedReturn(d, f, mode)
    await d.pegService.sweepPegs(d.db)
    assert.equal((await pegRow(d, a.pegId)).endedAt, null)
    // restock owed: the flag is cleared and nothing was booked. In transit: the units are written off.
    if (a.expectationLineId) await d.db.returnExpectationLine.update({ where: { id: a.expectationLineId }, data: { qtyWrittenOff: 2 } })
    else await d.db.salesOrderRefund.update({ where: { id: a.refundId }, data: { accountingRetryRequired: false } })
    await d.pegService.sweepPegs(d.db)
    assert.equal((await pegRow(d, a.pegId)).endReason, 'FULLY_ALLOCATED')
  }))
}

test('a real cancellation still ends the peg while the restock flag is owed: nothing had shipped', SKIP, () => withFixture(async (d, f) => {
  const { pegged, pegId } = await peggedAndOlder(d, f, 6, 4)
  const r = await refund(d.db, f, pegged, 4, { returnedToStock: true })
  await d.db.salesOrderRefund.update({ where: { id: r.id }, data: { accountingRetryRequired: true } })
  await d.pegService.sweepPegs(d.db)
  assert.equal((await pegRow(d, pegId)).endReason, 'FULLY_ALLOCATED')
}))

test('an amount-only full refund: the peg holds nothing', SKIP, () => withFixture(async (d, f) => {
  const { older, pegged } = await peggedAndOlder(d, f, 0, 10)
  await d.db.salesOrder.update({ where: { id: pegged.orderId }, data: { refundStatus: 'FULL' } })
  await receive(d, f, 10)
  await d.allocation.allocateSalesOrder(d.db, { orderId: older.orderId })
  assert.equal(await allocated(d, older), 10)
}))

test('an order line changed while createPeg waits for the order lock is read after the lock', SKIP, () => withFixture(async (d, f) => {
  const o = await order(d, f, 10)
  let pending: ReturnType<typeof createPeg> | null = null
  await d.db.$transaction(async (tx) => {
    await d.allocation.lockSalesOrder(tx, o.orderId)
    pending = createPeg(d, f, o, 10)
    await new Promise((resolve) => setTimeout(resolve, 500))
    await tx.salesOrderLine.update({ where: { id: o.lineId }, data: { qty: 6 } })
  }, { timeout: 15_000 })
  const result = await pending!
  assert.match(result.success ? '' : result.error, /only still needs 6 /)
}))
