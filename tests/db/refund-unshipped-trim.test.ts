import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { config } from 'dotenv'

import { Prisma } from '../../app/generated/prisma/client'
import { trimUnshippedAllocationsForRefundTx } from '../../lib/domain/sales/allocation-service'

/**
 * THE SHIPMENT-SAFE TRIM AGAINST A REAL DATABASE: a refund of unshipped units on a part-shipped order gives back exactly
 * the unshipped reservation, leaves the shipped rows, the shipments and the cost records alone, and a replay trims nothing.
 * Every test runs inside a transaction that is ROLLED BACK, ALWAYS. Gated on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'

if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1, so every test in tests/db/refund-unshipped-trim.test.ts would have been skipped. Fix the invocation (npm run test:db).')
}

class RollbackProbe extends Error {}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Tx = any

async function withRollback<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
  const { db } = await import('../../lib/db')
  let captured: T | undefined
  try {
    await db.$transaction(async (tx: unknown) => {
      captured = await fn(tx as Tx)
      throw new RollbackProbe()
    }, { timeout: 60_000, maxWait: 30_000 })
  } catch (error) {
    if (!(error instanceof RollbackProbe)) throw error
  }
  return captured as T
}


const D = (value: string) => new Prisma.Decimal(value)

async function seed(tx: Tx) {
  const suffix = randomUUID().slice(0, 8)
  const a = await tx.product.create({ data: { sku: `TA-${suffix}`, name: 'a', type: 'SIMPLE' }, select: { id: true } })
  const b = await tx.product.create({ data: { sku: `TB-${suffix}`, name: 'b', type: 'SIMPLE' }, select: { id: true } })
  const wh = await tx.warehouse.create({ data: { code: `T${suffix}`, name: `t ${suffix}` }, select: { id: true } })
  const line = (productId: string, qty: string) => ({
    productId, description: 'l', qty: D(qty), unitPriceForeign: D('10'), unitPriceBase: D('10'), taxForeign: D('0'), taxBase: D('0'), totalForeign: D('10'), totalBase: D('10'),
  })
  const order = await tx.salesOrder.create({
    data: {
      orderNumber: `T-${suffix}`, status: 'PACKING', currency: 'GBP', fxRateToBase: D('1'),
      subtotalForeign: D('100'), totalForeign: D('100'), subtotalBase: D('100'), taxBase: D('0'), totalBase: D('100'),
      allocationBatchAmount: D('55.5'),
      lines: { create: [line(a.id, '5'), line(b.id, '2')] },
    },
    select: { id: true, lines: { select: { id: true, productId: true }, orderBy: { id: 'asc' } } },
  })
  const lineA = order.lines.find((l: { productId: string }) => l.productId === a.id).id
  const lineB = order.lines.find((l: { productId: string }) => l.productId === b.id).id
  const snapshot = [{ costLayerId: 'cl-1', qty: '5', unitCostBase: '4' }]
  await tx.orderAllocation.create({ data: { orderId: order.id, lineId: lineA, productId: a.id, warehouseId: wh.id, qty: D('5'), costLayerSnapshot: snapshot } })
  await tx.orderAllocation.create({ data: { orderId: order.id, lineId: lineB, productId: b.id, warehouseId: wh.id, qty: D('2') } })
  // Dispatch of 3 of line A retained its row and gave 3 units of reservation back: 2 left for A, 2 for B.
  await tx.stockLevel.create({ data: { productId: a.id, warehouseId: wh.id, quantity: D('7'), reservedQty: D('2') } })
  await tx.stockLevel.create({ data: { productId: b.id, warehouseId: wh.id, quantity: D('7'), reservedQty: D('2') } })
  const shipment = await tx.shipment.create({
    data: { orderId: order.id, warehouseId: wh.id, status: 'SHIPPED', lines: { create: [{ lineId: lineA, productId: a.id, qty: D('3') }] } },
    select: { id: true },
  })
  return { orderId: order.id, a: a.id, b: b.id, wh: wh.id, lineA, lineB, shipmentId: shipment.id }
}

async function refund(tx: Tx, fx: { orderId: string }, lineId: string, productId: string, qty: string) {
  await tx.salesOrderRefund.create({
    data: {
      orderId: fx.orderId, totalForeign: D('10'), totalBase: D('10'),
      lines: { create: [{ salesOrderLineId: lineId, productId, description: 'r', qty: D(qty), unitPriceBase: D('10'), totalBase: D('10') }] },
    },
  })
}

const rowQty = async (tx: Tx, orderId: string, lineId: string) => (await tx.orderAllocation.findFirst({ where: { orderId, lineId } }))?.qty.toFixed(4) ?? null
const reserved = async (tx: Tx, productId: string, warehouseId: string) => (await tx.stockLevel.findUnique({ where: { productId_warehouseId: { productId, warehouseId } } })).reservedQty.toFixed(4)
const run = (tx: Tx, orderId: string, noDemand = false) => trimUnshippedAllocationsForRefundTx(tx, { orderId, noDemand, userId: null })

test('[db] refund of 2 on a line with 5 allocated and 3 shipped releases exactly 2; the other line and the shipment are untouched; a replay releases nothing', { skip }, async () => {
  await withRollback(async (tx) => {
    const fx = await seed(tx)
    await refund(tx, fx, fx.lineA, fx.a, '2')
    const first = await run(tx, fx.orderId)
    assert.equal(first.trimmed, 1)
    assert.equal(await rowQty(tx, fx.orderId, fx.lineA), '3.0000', 'only the unshipped part came off; the 3 shipped stay on the retained row')
    assert.equal(await reserved(tx, fx.a, fx.wh), '0.0000')
    assert.equal(await rowQty(tx, fx.orderId, fx.lineB), '2.0000')
    assert.equal(await reserved(tx, fx.b, fx.wh), '2.0000')
    assert.equal((await tx.shipment.findUnique({ where: { id: fx.shipmentId } })).status, 'SHIPPED')
    assert.equal((await tx.shipmentLine.findFirst({ where: { shipmentId: fx.shipmentId } })).qty.toFixed(4), '3.0000')

    const replay = await run(tx, fx.orderId)
    assert.equal(replay.trimmed, 0)
    assert.equal(await reserved(tx, fx.a, fx.wh), '0.0000', 'a replay does not release twice')
  })
})

test('[db] the cost records are NOT adjusted by the trim (the refund already consumed them): snapshot and posted allocation amount are identical after', { skip }, async () => {
  await withRollback(async (tx) => {
    const fx = await seed(tx)
    await refund(tx, fx, fx.lineA, fx.a, '2')
    await run(tx, fx.orderId)
    const row = await tx.orderAllocation.findFirst({ where: { orderId: fx.orderId, lineId: fx.lineA } })
    assert.deepEqual(row.costLayerSnapshot, [{ costLayerId: 'cl-1', qty: '5', unitCostBase: '4' }])
    assert.equal((await tx.salesOrder.findUnique({ where: { id: fx.orderId } })).allocationBatchAmount.toFixed(2), '55.50')
  })
})

test('[db] a refund larger than the unshipped part is clamped at what shipped, never taking shipped rows', { skip }, async () => {
  await withRollback(async (tx) => {
    const fx = await seed(tx)
    await refund(tx, fx, fx.lineA, fx.a, '4')
    await run(tx, fx.orderId)
    assert.equal(await rowQty(tx, fx.orderId, fx.lineA), '3.0000')
    assert.equal(await reserved(tx, fx.a, fx.wh), '0.0000')
  })
})

test('[db] a picked/packed shipment keeps the rows it needs; only the uncommitted surplus is released', { skip }, async () => {
  await withRollback(async (tx) => {
    const fx = await seed(tx)
    await tx.shipment.create({ data: { orderId: fx.orderId, warehouseId: fx.wh, status: 'PACKED', lines: { create: [{ lineId: fx.lineA, productId: fx.a, qty: D('1') }] } } })
    await refund(tx, fx, fx.lineA, fx.a, '2')
    await run(tx, fx.orderId)
    // 5 allocated, 3 shipped + 1 packed committed -> floor 4; refund wants 3, so only 1 can come off.
    assert.equal(await rowQty(tx, fx.orderId, fx.lineA), '4.0000')
    assert.equal(await reserved(tx, fx.a, fx.wh), '1.0000')
  })
})

test('[db] a cancelled or fully refunded order releases every unshipped unit, keeping only what shipped', { skip }, async () => {
  await withRollback(async (tx) => {
    const fx = await seed(tx)
    await run(tx, fx.orderId, true)
    assert.equal(await rowQty(tx, fx.orderId, fx.lineA), '3.0000')
    assert.equal(await rowQty(tx, fx.orderId, fx.lineB), null, 'a row with nothing shipped and nothing committed is removed')
    assert.equal(await reserved(tx, fx.a, fx.wh), '0.0000')
    assert.equal(await reserved(tx, fx.b, fx.wh), '0.0000')
  })
})

test('[db] a reserved quantity too low to release refuses and rolls the trim back, never robbing another order', { skip }, async () => {
  await withRollback(async (tx) => {
    const fx = await seed(tx)
    await tx.stockLevel.update({ where: { productId_warehouseId: { productId: fx.a, warehouseId: fx.wh } }, data: { reservedQty: D('1') } })
    await refund(tx, fx, fx.lineA, fx.a, '2')
    await tx.$executeRaw`SAVEPOINT trim`
    await assert.rejects(() => run(tx, fx.orderId), /Cannot release/)
    await tx.$executeRaw`ROLLBACK TO SAVEPOINT trim`
    assert.equal(await rowQty(tx, fx.orderId, fx.lineA), '5.0000')
    assert.equal(await reserved(tx, fx.a, fx.wh), '1.0000')
  })
})

test('[db] a pending draft that the shrunken rows no longer back is retired by the trim; the shipped shipment stays', { skip }, async () => {
  await withRollback(async (tx) => {
    const fx = await seed(tx)
    // A draft for the 2 unshipped units of line A: backed while the row holds 5, unbacked once it holds 3.
    const draft = await tx.shipment.create({ data: { orderId: fx.orderId, warehouseId: fx.wh, status: 'PENDING', lines: { create: [{ lineId: fx.lineA, productId: fx.a, qty: D('2') }] } }, select: { id: true } })
    await refund(tx, fx, fx.lineA, fx.a, '2')
    await run(tx, fx.orderId)
    assert.equal(await tx.shipment.count({ where: { id: draft.id } }), 0, 'the unbacked draft is retired')
    assert.equal((await tx.shipment.findUnique({ where: { id: fx.shipmentId } })).status, 'SHIPPED')
  })
})

/** A COMPLETED order of 2 kits (K = 2 x A + 1 x B): 1 kit shipped, the other still allocated (A 2, B 1) and reserved. */
async function seedKitCompleted(tx: Tx, orderGraphVersion = 0, productGraphVersion = 0) {
  const suffix = randomUUID().slice(0, 8)
  const a = await tx.product.create({ data: { sku: `KA-${suffix}`, name: 'a', type: 'SIMPLE' }, select: { id: true } })
  const b = await tx.product.create({ data: { sku: `KB-${suffix}`, name: 'b', type: 'SIMPLE' }, select: { id: true } })
  const kit = await tx.product.create({
    data: { sku: `KK-${suffix}`, name: 'kit', type: 'KIT', fulfillmentGraphVersion: productGraphVersion, productComponents: { create: [{ componentId: a.id, qty: D('2') }, { componentId: b.id, qty: D('1') }] } },
    select: { id: true },
  })
  const wh = await tx.warehouse.create({ data: { code: `K${suffix}`, name: `k ${suffix}` }, select: { id: true } })
  const order = await tx.salesOrder.create({
    data: {
      orderNumber: `K-${suffix}`, status: 'COMPLETED', currency: 'GBP', fxRateToBase: D('1'),
      subtotalForeign: D('20'), totalForeign: D('20'), subtotalBase: D('20'), taxBase: D('0'), totalBase: D('20'),
      lines: { create: [{ productId: kit.id, description: 'kit', qty: D('2'), unitPriceForeign: D('10'), unitPriceBase: D('10'), taxForeign: D('0'), taxBase: D('0'), totalForeign: D('20'), totalBase: D('20') }] },
    },
    select: { id: true, lines: { select: { id: true } } },
  })
  const lineId = order.lines[0].id
  await tx.orderAllocation.create({ data: { orderId: order.id, lineId, productId: a.id, warehouseId: wh.id, qty: D('4'), fulfillmentGraphVersion: orderGraphVersion } })
  await tx.orderAllocation.create({ data: { orderId: order.id, lineId, productId: b.id, warehouseId: wh.id, qty: D('2'), fulfillmentGraphVersion: orderGraphVersion } })
  await tx.stockLevel.create({ data: { productId: a.id, warehouseId: wh.id, quantity: D('9'), reservedQty: D('2') } })
  await tx.stockLevel.create({ data: { productId: b.id, warehouseId: wh.id, quantity: D('9'), reservedQty: D('1') } })
  await tx.shipment.create({
    data: { orderId: order.id, warehouseId: wh.id, status: 'SHIPPED', lines: { create: [{ lineId, productId: a.id, qty: D('2') }, { lineId, productId: b.id, qty: D('1') }] } },
  })
  return { orderId: order.id, a: a.id, b: b.id, wh: wh.id, lineId }
}

const release = (tx: Tx, orderId: string) => trimUnshippedAllocationsForRefundTx(tx, { orderId, noDemand: true, userId: null, reverseAccounting: true, markWmsDirty: false, perRowFloor: true, completedOrder: true })
const qtyOf = async (tx: Tx, orderId: string, productId: string) => (await tx.orderAllocation.findFirst({ where: { orderId, productId } }))?.qty.toFixed(4) ?? null

test('[db] completed-order release of a KIT order frees the unshipped kit as a whole (every component row), never the shipped kit', { skip }, async () => {
  await withRollback(async (tx) => {
    const fx = await seedKitCompleted(tx)
    const result = await release(tx, fx.orderId)
    assert.equal(result.trimmed, 2, 'both component rows')
    assert.equal(await qtyOf(tx, fx.orderId, fx.a), '2.0000', 'one shipped kit of A stays')
    assert.equal(await qtyOf(tx, fx.orderId, fx.b), '1.0000', 'one shipped kit of B stays')
    assert.equal(await reserved(tx, fx.a, fx.wh), '0.0000')
    assert.equal(await reserved(tx, fx.b, fx.wh), '0.0000')
    assert.equal((await release(tx, fx.orderId)).trimmed, 0, 'a replay frees nothing')
  })
})

test('[db] a stale component-graph stamp on a kit line does not block the release on a COMPLETED order (re-allocation is impossible there)', { skip }, async () => {
  await withRollback(async (tx) => {
    const fx = await seedKitCompleted(tx, 0, 3)
    const result = await release(tx, fx.orderId)
    assert.equal(result.trimmed, 2)
    assert.equal(await qtyOf(tx, fx.orderId, fx.a), '2.0000')
    assert.equal(await reserved(tx, fx.a, fx.wh), '0.0000')
  })
})

test('[db] the same stale stamp still refuses the trim when the caller is not the completed-order release', { skip }, async () => {
  await withRollback(async (tx) => {
    const fx = await seedKitCompleted(tx, 0, 3)
    await assert.rejects(
      trimUnshippedAllocationsForRefundTx(tx, { orderId: fx.orderId, noDemand: true, userId: null, reverseAccounting: true, markWmsDirty: false, perRowFloor: true }),
      /older version of that product's component graph/,
    )
  })
})

test('[db] the completed-order trim reads the order status itself: an open order is refused, a DELIVERED one is released', { skip }, async () => {
  await withRollback(async (tx) => {
    const fx = await seedKitCompleted(tx, 0, 3)
    await tx.salesOrder.update({ where: { id: fx.orderId }, data: { status: 'PACKING' } })
    await tx.$executeRaw`SAVEPOINT refuse`
    await assert.rejects(() => release(tx, fx.orderId), /only on a COMPLETED or DELIVERED order/)
    await tx.$executeRaw`ROLLBACK TO SAVEPOINT refuse`
    assert.equal(await qtyOf(tx, fx.orderId, fx.a), '4.0000', 'nothing was trimmed')
    await tx.salesOrder.update({ where: { id: fx.orderId }, data: { status: 'DELIVERED' } })
    assert.equal((await release(tx, fx.orderId)).trimmed, 2)
    assert.equal(await qtyOf(tx, fx.orderId, fx.a), '2.0000')
  })
})

test('[db] a stale graph on one line skips the integrity check for that line only: another line of the order that is broken still refuses the release', { skip }, async () => {
  await withRollback(async (tx) => {
    const fx = await seedKitCompleted(tx, 0, 3)
    const suffix = randomUUID().slice(0, 8)
    const c = await tx.product.create({ data: { sku: `KC-${suffix}`, name: 'c', type: 'SIMPLE' }, select: { id: true } })
    const wh2 = await tx.warehouse.create({ data: { code: `K2${suffix}`, name: `k2 ${suffix}` }, select: { id: true } })
    const wh = (await tx.orderAllocation.findFirst({ where: { orderId: fx.orderId }, select: { warehouseId: true } })).warehouseId
    const extra = await tx.salesOrderLine.create({
      data: { orderId: fx.orderId, productId: c.id, description: 'plain', qty: D('2'), unitPriceForeign: D('10'), unitPriceBase: D('10'), taxForeign: D('0'), taxBase: D('0'), totalForeign: D('20'), totalBase: D('20') },
      select: { id: true },
    })
    // The plain line holds a leftover row in one warehouse and a SHIPPED unit from another that no row backs: its own check must still refuse.
    await tx.orderAllocation.create({ data: { orderId: fx.orderId, lineId: extra.id, productId: c.id, warehouseId: wh, qty: D('2') } })
    await tx.stockLevel.create({ data: { productId: c.id, warehouseId: wh, quantity: D('9'), reservedQty: D('2') } })
    await tx.shipment.create({ data: { orderId: fx.orderId, warehouseId: wh2.id, status: 'SHIPPED', lines: { create: [{ lineId: extra.id, productId: c.id, qty: D('1') }] } } })
    await assert.rejects(() => release(tx, fx.orderId), /commit 1 unit\(s\) but only 0 are allocated/, 'the healthy-graph line is still validated')
  })
})

/** A COMPLETED order of 1 kit (K = 1 x A + 1 x B) whose shipment carried only A: B was short-shipped. Rows A 3 / B 3 (the line is 3 kits); reservation is the post-dispatch state: allocated less shipped, per component. */
async function seedPartialKit(tx: Tx, shipped: Array<'a' | 'b'>, shippedQty: { a: string; b: string } = { a: '1', b: '1' }) {
  const suffix = randomUUID().slice(0, 8)
  const a = await tx.product.create({ data: { sku: `PA-${suffix}`, name: 'a', type: 'SIMPLE' }, select: { id: true } })
  const b = await tx.product.create({ data: { sku: `PB-${suffix}`, name: 'b', type: 'SIMPLE' }, select: { id: true } })
  const kit = await tx.product.create({ data: { sku: `PK-${suffix}`, name: 'kit', type: 'KIT', productComponents: { create: [{ componentId: a.id, qty: D('1') }, { componentId: b.id, qty: D('1') }] } }, select: { id: true } })
  const wh = await tx.warehouse.create({ data: { code: `P${suffix}`, name: `p ${suffix}` }, select: { id: true } })
  const order = await tx.salesOrder.create({
    data: {
      orderNumber: `P-${suffix}`, status: 'COMPLETED', currency: 'GBP', fxRateToBase: D('1'),
      subtotalForeign: D('30'), totalForeign: D('30'), subtotalBase: D('30'), taxBase: D('0'), totalBase: D('30'),
      lines: { create: [{ productId: kit.id, description: 'kit', qty: D('3'), unitPriceForeign: D('10'), unitPriceBase: D('10'), taxForeign: D('0'), taxBase: D('0'), totalForeign: D('30'), totalBase: D('30') }] },
    },
    select: { id: true, lines: { select: { id: true } } },
  })
  const lineId = order.lines[0].id
  await tx.orderAllocation.create({ data: { orderId: order.id, lineId, productId: a.id, warehouseId: wh.id, qty: D('3') } })
  await tx.orderAllocation.create({ data: { orderId: order.id, lineId, productId: b.id, warehouseId: wh.id, qty: D('3') } })
  const shippedOf = (k: 'a' | 'b') => (shipped.includes(k) ? D(shippedQty[k]) : D('0'))
  await tx.stockLevel.create({ data: { productId: a.id, warehouseId: wh.id, quantity: D('9'), reservedQty: D('3').sub(shippedOf('a')) } })
  await tx.stockLevel.create({ data: { productId: b.id, warehouseId: wh.id, quantity: D('9'), reservedQty: D('3').sub(shippedOf('b')) } })
  const ids = { a: a.id, b: b.id }
  await tx.shipment.create({
    data: { orderId: order.id, warehouseId: wh.id, status: 'SHIPPED', lines: { create: shipped.map((k) => ({ lineId, productId: ids[k], qty: D(shippedQty[k]) })) } },
  })
  return { orderId: order.id, a: a.id, b: b.id, wh: wh.id, lineId }
}

test('[db] a kit line that shipped only one component (A x1, B none) is released to each row\'s shipped floor, the relaxation is reported, and nothing shipped is un-reserved', { skip }, async () => {
  await withRollback(async (tx) => {
    const fx = await seedPartialKit(tx, ['a'])
    const result = await release(tx, fx.orderId)
    assert.equal(result.trimmed, 2)
    assert.equal(await qtyOf(tx, fx.orderId, fx.a), '1.0000', 'the shipped unit of A stays')
    assert.equal(await qtyOf(tx, fx.orderId, fx.b), null, 'B shipped nothing: its row goes')
    assert.equal(await reserved(tx, fx.a, fx.wh), '0.0000', 'the 2 unshipped units of A came back; the shipped one was already handed back at dispatch')
    assert.equal(await reserved(tx, fx.b, fx.wh), '0.0000', 'all 3 unshipped units of B came back')
    assert.deepEqual(result.relaxedIntegrity?.lineIds, [fx.lineId])
    assert.equal((await release(tx, fx.orderId)).trimmed, 0, 'a replay frees nothing')
  })
})

test('[db] disproportionate shipped components (A x2, B x1 of a 1:1 kit) release to each floor; coverage-only check applies', { skip }, async () => {
  await withRollback(async (tx) => {
    const fx = await seedPartialKit(tx, ['a', 'b'], { a: '2', b: '1' })
    const result = await release(tx, fx.orderId)
    assert.equal(result.trimmed, 2)
    assert.equal(await qtyOf(tx, fx.orderId, fx.a), '2.0000')
    assert.equal(await qtyOf(tx, fx.orderId, fx.b), '1.0000')
    assert.ok(result.relaxedIntegrity)
  })
})

test('[db] a fully shipped kit (A x3, B x3) releases nothing and reports no relaxation', { skip }, async () => {
  await withRollback(async (tx) => {
    const fx = await seedPartialKit(tx, ['a', 'b'], { a: '3', b: '3' })
    const result = await release(tx, fx.orderId)
    assert.equal(result.trimmed, 0)
    assert.equal(result.relaxedIntegrity, null)
    assert.equal(await qtyOf(tx, fx.orderId, fx.a), '3.0000')
  })
})

test('[db] a kit released in recipe proportion reports no relaxation (the full check passed)', { skip }, async () => {
  await withRollback(async (tx) => {
    const fx = await seedKitCompleted(tx)
    assert.equal((await release(tx, fx.orderId)).relaxedIntegrity, null)
  })
})

test('[db] a non-kit line with a partial shipment releases its leftover with no relaxation', { skip }, async () => {
  await withRollback(async (tx) => {
    const fx = await seed(tx)
    await tx.salesOrder.update({ where: { id: fx.orderId }, data: { status: 'COMPLETED' } })
    const result = await release(tx, fx.orderId)
    assert.equal(result.relaxedIntegrity, null)
    assert.equal(await rowQty(tx, fx.orderId, fx.lineA), '3.0000')
    assert.equal(await reserved(tx, fx.a, fx.wh), '0.0000')
  })
})

test('[db] the coverage-only fallback still refuses a shipment no allocation row covers', { skip }, async () => {
  await withRollback(async (tx) => {
    const fx = await seedPartialKit(tx, ['a'])
    await tx.orderAllocation.update({ where: { id: (await tx.orderAllocation.findFirst({ where: { orderId: fx.orderId, productId: fx.a } })).id }, data: { qty: D('0.5') } })
    await assert.rejects(() => release(tx, fx.orderId), /commit 1 unit\(s\) but only/)
  })
})

test('[db] the partial-kit fixture still refuses with the full check when completedOrder is omitted (refund/close callers)', { skip }, async () => {
  await withRollback(async (tx) => {
    const fx = await seedPartialKit(tx, ['a'])
    await assert.rejects(
      trimUnshippedAllocationsForRefundTx(tx, { orderId: fx.orderId, noDemand: true, userId: null, reverseAccounting: true, markWmsDirty: false, perRowFloor: true }),
      /complete component set|matching quantities/,
    )
  })
})

test('[db] completedOrder=true on a PROCESSING order refuses before any trim', { skip }, async () => {
  await withRollback(async (tx) => {
    const fx = await seedPartialKit(tx, ['a'])
    await tx.salesOrder.update({ where: { id: fx.orderId }, data: { status: 'PROCESSING' } })
    await assert.rejects(() => release(tx, fx.orderId), /runs only on a COMPLETED or DELIVERED order/)
  })
})
