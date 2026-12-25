import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { config } from 'dotenv'

import { Prisma } from '../../app/generated/prisma/client'

/**
 * THE SCOPED WAREHOUSE DESPATCH IS ALL OR NOTHING, AGAINST A REAL DATABASE (flag `wms_mixed_warehouse_push_enabled`).
 *
 * The scope check and EVERY shipment of the warehouse's part run in ONE transaction under the order lock. Proved here with real Postgres, real row locks and the
 * real despatch code (applyExternalFulfillmentUpdate -> updateShipmentStatusesAtomically -> transitionShipmentStatus):
 *
 *  1. the whole part ships together, the other warehouse's shipment is left alone, and the application is recorded once;
 *  2. a failure at the SECOND shipment rolls the FIRST back (nothing shipped, no stock moved, no application) and the retry then ships the lot;
 *  3. an allocation edit that commits while the despatch waits for the order lock is seen by the in-lock re-check: `wms_scope_mismatch`, nothing shipped;
 *  4. an allocation writer started while the despatch holds the order lock can only run AFTER the whole part shipped: it never observes the first shipment
 *     shipped and the second not (the gap the per-shipment transactions left).
 *
 * Committing, with its own cleanup, so it lives in the SERIAL concurrency tier. GATED on RUN_DB_CONCURRENCY_TESTS (npm run test:concurrency).
 */
const skip = process.env.RUN_DB_CONCURRENCY_TESTS !== '1'

// revalidatePath needs a Next.js request context; outside one it throws AFTER the work is done, which would mask the result.
mock.module('next/cache', { namedExports: { revalidatePath: () => undefined, revalidateTag: () => undefined } })

async function setup() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_CONCURRENCY_TESTS=1')
  const [{ db }, external, allocationService, dirty] = await Promise.all([
    import('../../lib/db'),
    import('../../lib/fulfillment/external-fulfillment'),
    import('../../lib/domain/sales/allocation-service'),
    import('../../lib/domain/wms/scope-dirty'),
  ])
  return { db, apply: external.applyExternalFulfillmentUpdate, lockSalesOrder: allocationService.lockSalesOrder, dirty }
}
type Deps = Awaited<ReturnType<typeof setup>>
const D = (value: string | number) => new Prisma.Decimal(String(value))

type Fixture = {
  orderId: string
  linkId: string
  wmsId: string
  ownId: string
  productIds: string[]
  lineIds: { a: string; b: string; c: string }
  shipments: { s1: string; s2: string; s3: string }
}

/**
 * Lines A, B, C (1 each). A and B are allocated to the warehouse W (the part the warehouse was sent, two shipments: s1 PACKED, s2 PENDING); C to the own
 * warehouse (s3). The link is a MIXED part with scope version 1 holding exactly A and B.
 */
async function seed(d: Deps): Promise<Fixture> {
  const { db } = d
  const suffix = randomUUID().slice(0, 8)
  const [a, b, c] = await Promise.all(['A', 'B', 'C'].map((name) => db.product.create({ data: { sku: `SD-${name}-${suffix}`, name: name, type: 'SIMPLE' }, select: { id: true } })))
  const wms = await db.warehouse.create({ data: { code: `DW${suffix}`, name: `sd wms ${suffix}`, active: true, availableForSale: true, syncToStore: false, isDefault: false }, select: { id: true } })
  const own = await db.warehouse.create({ data: { code: `DO${suffix}`, name: `sd own ${suffix}`, active: true, availableForSale: true, syncToStore: false, isDefault: false }, select: { id: true } })
  for (const [product, warehouse] of [[a, wms], [b, wms], [c, own]] as const) {
    await db.stockLevel.create({ data: { productId: product.id, warehouseId: warehouse.id, quantity: 5, reservedQty: 1 } })
    await db.costLayer.create({ data: { productId: product.id, warehouseId: warehouse.id, receivedQty: 5, remainingQty: 5, unitCostBase: 3 } })
  }
  const line = (product: { id: string }, sku: string) => ({ productId: product.id, sku, description: sku, qty: D(1), unitPriceForeign: D(10), unitPriceBase: D(10), taxForeign: D(2), taxBase: D(2), totalForeign: D(10), totalBase: D(10) })
  const order = await db.salesOrder.create({
    data: {
      orderNumber: `SD-${suffix}`, status: 'ALLOCATED', currency: 'GBP', fxRateToBase: D(1), shipFromWarehouseId: wms.id,
      subtotalForeign: D(30), taxForeign: D(6), shippingForeign: D(0), discountAmount: D(0), totalForeign: D(36), subtotalBase: D(30), taxBase: D(6), totalBase: D(36),
      lines: { create: [line(a, `SD-A-${suffix}`), line(b, `SD-B-${suffix}`), line(c, `SD-C-${suffix}`)] },
    },
    select: { id: true, lines: { select: { id: true, sku: true } } },
  })
  const lineOf = (name: string) => order.lines.find((row) => row.sku?.startsWith(`SD-${name}-`))!.id
  const lineIds = { a: lineOf('A'), b: lineOf('B'), c: lineOf('C') }
  await db.orderAllocation.createMany({
    data: [
      { orderId: order.id, lineId: lineIds.a, productId: a.id, warehouseId: wms.id, qty: D(1) },
      { orderId: order.id, lineId: lineIds.b, productId: b.id, warehouseId: wms.id, qty: D(1) },
      { orderId: order.id, lineId: lineIds.c, productId: c.id, warehouseId: own.id, qty: D(1) },
    ],
  })
  const s1 = await db.shipment.create({ data: { orderId: order.id, warehouseId: wms.id, status: 'PACKED', lines: { create: [{ lineId: lineIds.a, productId: a.id, qty: D(1) }] } }, select: { id: true } })
  const s2 = await db.shipment.create({ data: { orderId: order.id, warehouseId: wms.id, status: 'PENDING', lines: { create: [{ lineId: lineIds.b, productId: b.id, qty: D(1) }] } }, select: { id: true } })
  const s3 = await db.shipment.create({ data: { orderId: order.id, warehouseId: own.id, status: 'PENDING', lines: { create: [{ lineId: lineIds.c, productId: c.id, qty: D(1) }] } }, select: { id: true } })
  const link = await db.wmsOrderPushLink.create({
    data: {
      orderId: order.id, connector: 'mintsoft', state: 'SYNCED', externalOrderId: `W-${suffix}`, externalOrderNumber: `SD-${suffix}`, pushedAt: new Date(Date.now() - 3_600_000),
      pushWarehouseId: wms.id, scopeMode: 'MIXED', scopeVersion: 1,
    },
    select: { id: true },
  })
  await db.wmsOrderPushScopeLine.createMany({ data: [{ linkId: link.id, scopeVersion: 1, orderLineId: lineIds.a, sku: `SD-A-${suffix}`, quantity: D(1) }, { linkId: link.id, scopeVersion: 1, orderLineId: lineIds.b, sku: `SD-B-${suffix}`, quantity: D(1) }] })
  return { orderId: order.id, linkId: link.id, wmsId: wms.id, ownId: own.id, productIds: [a.id, b.id, c.id], lineIds, shipments: { s1: s1.id, s2: s2.id, s3: s3.id } }
}

async function clean(d: Deps, fx: Fixture) {
  const { db } = d
  const run = async (op: () => Promise<unknown>) => { try { await op() } catch (error) { console.warn(`scoped despatch cleanup: ${String(error)}`) } }
  await run(() => db.cogsEntry.deleteMany({ where: { movement: { productId: { in: fx.productIds } } } }))
  await run(() => db.wmsDespatchApplication.deleteMany({ where: { linkId: fx.linkId } }))
  await run(() => db.wmsOrderPushLink.deleteMany({ where: { orderId: fx.orderId } }))
  await run(() => db.shipment.deleteMany({ where: { orderId: fx.orderId } }))
  await run(() => db.stockMovement.deleteMany({ where: { productId: { in: fx.productIds } } }))
  await run(() => db.orderAllocation.deleteMany({ where: { orderId: fx.orderId } }))
  await run(() => db.salesOrderLine.deleteMany({ where: { orderId: fx.orderId } }))
  await run(() => db.salesOrder.delete({ where: { id: fx.orderId } }))
  await run(() => db.costLayer.deleteMany({ where: { productId: { in: fx.productIds } } }))
  await run(() => db.stockLevel.deleteMany({ where: { productId: { in: fx.productIds } } }))
  await run(() => db.product.deleteMany({ where: { id: { in: fx.productIds } } }))
  await run(() => db.warehouse.deleteMany({ where: { id: { in: [fx.wmsId, fx.ownId] } } }))
}

async function withFixture(body: (d: Deps, fx: Fixture) => Promise<void>) {
  const d = await setup()
  const fx = await seed(d)
  try {
    await body(d, fx)
  } finally {
    await clean(d, fx)
  }
}

const statuses = async (d: Deps, fx: Fixture) => {
  const rows = await d.db.shipment.findMany({ where: { orderId: fx.orderId }, select: { id: true, status: true } })
  const of = (id: string) => rows.find((row) => row.id === id)?.status
  return { s1: of(fx.shipments.s1), s2: of(fx.shipments.s2), s3: of(fx.shipments.s3) }
}
const dispatchMovements = (d: Deps, fx: Fixture) => d.db.stockMovement.count({ where: { productId: { in: fx.productIds }, type: 'SALE_DISPATCH' } })

/**
 * The despatch is PARKED on the order lock: a backend of this database is waiting on a row lock of `sales_orders`. Without this the test could commit the
 * edit before the despatch even started and prove nothing.
 */
async function waitForOrderLockWaiter(d: Deps): Promise<void> {
  const deadline = Date.now() + 20_000
  while (Date.now() < deadline) {
    const rows = await d.db.$queryRaw<Array<{ n: bigint }>>`
      SELECT count(*)::bigint AS n FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE '%sales_orders%FOR UPDATE%'`
    if (Number(rows[0]?.n ?? 0) > 0) return
    await new Promise((resolve) => setTimeout(resolve, 15))
  }
  assert.fail('no backend is waiting on the order lock: the despatch never reached it')
}

const update = (extra: Record<string, unknown> = {}) => ({ source: 'mintsoft' as const, lookup: { orderId: '' }, targetShipmentStatus: 'SHIPPED' as const, tracking: [{ trackingNumber: 'TRK-1' }], ...extra })

test('the whole part ships together; the other warehouse is left open; the application is recorded once', { skip }, async () => {
  await withFixture(async (d, fx) => {
    const result = await d.apply({ ...update(), lookup: { orderId: fx.orderId } })
    assert.deepEqual(result, { success: true })
    assert.deepEqual(await statuses(d, fx), { s1: 'SHIPPED', s2: 'SHIPPED', s3: 'PENDING' })
    assert.equal(await dispatchMovements(d, fx), 2)
    assert.equal(await d.db.wmsDespatchApplication.count({ where: { linkId: fx.linkId } }), 1)
    assert.ok((await d.db.wmsOrderPushLink.findUniqueOrThrow({ where: { id: fx.linkId }, select: { despatchSettledAt: true } })).despatchSettledAt)
    assert.deepEqual(await d.apply({ ...update(), lookup: { orderId: fx.orderId } }), { success: true, noop: true }, 'a replay ships nothing')
    assert.equal(await dispatchMovements(d, fx), 2)
  })
})

test('a failure at the SECOND shipment rolls the FIRST back: nothing shipped, no stock moved, no application; the retry ships the lot', { skip }, async () => {
  await withFixture(async (d, fx) => {
    let fenceCalls = 0
    // The fence runs under the order lock, inside the shipping transaction, once per SHIPPED transition: refuse on the second (s1 has already been moved by then).
    const failing = update({ lookup: { orderId: fx.orderId }, storefrontAlreadyCompleted: true, shipFence: async () => { fenceCalls += 1; return fenceCalls === 2 ? 'second shipment refused by the test' : null } })
    const refused = await d.apply(failing as never)
    assert.equal(refused.success, false, JSON.stringify(refused))
    assert.equal(fenceCalls, 2, 'the first shipment WAS moved inside the transaction before the second failed')
    assert.deepEqual(await statuses(d, fx), { s1: 'PACKED', s2: 'PENDING', s3: 'PENDING' }, 'the first shipment is NOT left shipped')
    assert.equal(await dispatchMovements(d, fx), 0)
    assert.equal(await d.db.wmsDespatchApplication.count({ where: { linkId: fx.linkId } }), 0)
    assert.equal((await d.db.stockLevel.findFirstOrThrow({ where: { productId: fx.productIds[0], warehouseId: fx.wmsId }, select: { quantity: true } })).quantity.toString(), '5')
    assert.equal((await d.db.wmsOrderPushLink.findUniqueOrThrow({ where: { id: fx.linkId }, select: { despatchSettledAt: true } })).despatchSettledAt, null)

    assert.deepEqual(await d.apply({ ...update(), lookup: { orderId: fx.orderId } }), { success: true })
    assert.deepEqual(await statuses(d, fx), { s1: 'SHIPPED', s2: 'SHIPPED', s3: 'PENDING' })
    assert.equal(await dispatchMovements(d, fx), 2)
  })
})

test('an allocation edit that commits while the despatch waits for the order lock is seen by the in-lock re-check: scope mismatch, nothing shipped', { skip }, async () => {
  await withFixture(async (d, fx) => {
    let release!: () => void
    const held = new Promise<void>((resolve) => { release = resolve })
    let entered!: () => void
    const inside = new Promise<void>((resolve) => { entered = resolve })
    // The writer: takes the order lock first (as every allocation writer does), removes the pending shipment of B and its allocation, marks the scope dirty, and
    // keeps the lock until told to commit.
    const writer = d.db.$transaction(async (tx) => {
      await d.lockSalesOrder(tx, fx.orderId)
      entered()
      await held
      await tx.shipment.deleteMany({ where: { id: fx.shipments.s2 } })
      await tx.orderAllocation.deleteMany({ where: { orderId: fx.orderId, lineId: fx.lineIds.b } })
      await d.dirty.markWmsScopeDirtyInTx(tx, fx.orderId)
    }, { timeout: 30_000, maxWait: 10_000 })
    await inside

    const despatch = d.apply({ ...update(), lookup: { orderId: fx.orderId } })
    await waitForOrderLockWaiter(d)
    release()
    await writer
    const result = await despatch
    assert.equal(result.success, false, JSON.stringify(result))
    assert.equal((result as { refusal?: string }).refusal, 'wms_scope_mismatch')
    assert.deepEqual(await statuses(d, fx), { s1: 'PACKED', s2: undefined, s3: 'PENDING' }, 'the first shipment was NOT shipped on the stale part')
    assert.equal(await dispatchMovements(d, fx), 0)
    assert.equal(await d.db.wmsDespatchApplication.count({ where: { linkId: fx.linkId } }), 0)
  })
})

test('an allocation writer started while the despatch holds the order lock only runs after the whole part shipped (never between two shipments)', { skip }, async () => {
  await withFixture(async (d, fx) => {
    let observed: { s1?: string; s2?: string } | null = null
    let writer: Promise<void> | null = null
    let fenceCalls = 0
    const fence = async () => {
      fenceCalls += 1
      if (fenceCalls === 1) {
        // Inside the despatch transaction, with the first shipment moved and the second not yet: start a writer that wants the order lock.
        writer = d.db.$transaction(async (tx) => {
          await d.lockSalesOrder(tx, fx.orderId)
          const rows = await tx.shipment.findMany({ where: { id: { in: [fx.shipments.s1, fx.shipments.s2] } }, select: { id: true, status: true } })
          observed = { s1: rows.find((row) => row.id === fx.shipments.s1)?.status, s2: rows.find((row) => row.id === fx.shipments.s2)?.status }
          await d.dirty.markWmsScopeDirtyInTx(tx, fx.orderId)
        }, { timeout: 30_000, maxWait: 10_000 })
        // Parked behind the despatch's order lock, not yet running.
        await new Promise((resolve) => setTimeout(resolve, 50))
        await waitForOrderLockWaiter(d)
      }
      return null
    }
    const result = await d.apply({ ...update(), lookup: { orderId: fx.orderId }, storefrontAlreadyCompleted: true, shipFence: fence } as never)
    assert.deepEqual(result, { success: true })
    assert.ok(writer, 'the writer was started inside the despatch')
    await writer
    assert.deepEqual(observed, { s1: 'SHIPPED', s2: 'SHIPPED' }, 'the writer saw the finished part, never a half-shipped one')
    assert.equal(await dispatchMovements(d, fx), 2)
  })
})
