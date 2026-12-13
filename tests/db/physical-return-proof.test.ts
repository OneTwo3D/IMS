import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { config } from 'dotenv'

/**
 * Physical return proof on a real database: a refund quantity is never proof that goods came back. Proof is a booking into quarantine,
 * a booking into the restock warehouse, or a logged Fulfillable (Mintsoft) return. The backorder allocator is replaced by a spy, so the
 * test sees exactly which products a refund's return booking OFFERS to waiting backorders.
 *
 * Gated on RUN_DB_RETENTION_TESTS (npm run test:db). Scratch database only; no network.
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'

const allocatorCalls: string[][] = []
mock.module('next/cache', { namedExports: { revalidatePath: () => undefined, revalidateTag: () => undefined } })
mock.module('../../lib/fulfillment/backorder-allocator', { namedExports: { allocateBackordersForProducts: async (ids: string[]) => { allocatorCalls.push([...ids]); return { orderIds: [], allocated: 0, skipped: 0, errors: 0 } } } })

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any

async function load() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
  const { db } = await import('../../lib/db')
  const { Prisma } = await import('../../app/generated/prisma/client')
  const proof = await import('../../lib/domain/inventory/physical-return-proof')
  const alloc = await import('../../lib/fulfillment/return-backorder-allocation')
  return { db: db as Any, Prisma, proof, alloc }
}

const alloc_run = (env: Awaited<ReturnType<typeof load>>, fx: { orderId: string; standard: string; pA: string }, refundId: string, qty: number) =>
  env.alloc.allocateBackordersForRefundReturn({ orderId: fx.orderId, orderRef: 'PRF', warehouseId: fx.standard, productIds: [fx.pA], quantities: new Map([[fx.pA, qty]]), refundId, referenceLabel: 'test' })

async function seed(env: Awaited<ReturnType<typeof load>>) {
  const { db, Prisma } = env
  const D = (v: string) => new Prisma.Decimal(v)
  const sfx = randomUUID().slice(0, 8)
  const wh = (code: string, type: string, name = code) => db.warehouse.create({ data: { code: `${code}-${sfx}`, name: `${name} ${sfx}`, type, active: true }, select: { id: true } })
  const standard = await wh('STD', 'STANDARD')
  const quarantine = await wh('QUA', 'QUARANTINE')
  const restockTyped = await wh('RST', 'RESTOCK')
  const restockNamed = await db.warehouse.create({ data: { code: `RN-${sfx}`, name: 'Restock', type: 'STANDARD', active: true }, select: { id: true } })
  const mk = (n: string) => db.product.create({ data: { sku: `PRF-${n}-${sfx}`, name: `proof ${n} ${sfx}`, type: 'SIMPLE' }, select: { id: true } })
  const [pA, pB] = await Promise.all([mk('A'), mk('B')])
  const order = await db.salesOrder.create({
    data: { orderNumber: `PRF-${sfx}`, status: 'PROCESSING', currency: 'GBP', fxRateToBase: D('1'), subtotalForeign: D('1'), totalForeign: D('1'), subtotalBase: D('1'), taxBase: D('0'), totalBase: D('1'), customerEmail: `prf-${sfx}@example.test`, customerName: 'Proof' },
    select: { id: true },
  })
  return { sfx, standard: standard.id as string, quarantine: quarantine.id as string, restockTyped: restockTyped.id as string, restockNamed: restockNamed.id as string, pA: pA.id as string, pB: pB.id as string, orderId: order.id as string }
}

type Fx = Awaited<ReturnType<typeof seed>>

async function cleanup(env: Awaited<ReturnType<typeof load>>, fx: Fx) {
  const { db } = env
  await db.salesOrderRefundLine.deleteMany({ where: { refund: { orderId: fx.orderId } } })
  await db.salesOrderRefund.deleteMany({ where: { orderId: fx.orderId } })
  await db.wmsReturnsInbox.deleteMany({ where: { orderId: fx.orderId } })
  await db.activityLog.deleteMany({ where: { entityId: fx.orderId } })
  await db.salesOrder.deleteMany({ where: { id: fx.orderId } })
  await db.product.deleteMany({ where: { id: { in: [fx.pA, fx.pB] } } })
  await db.warehouse.deleteMany({ where: { id: { in: [fx.standard, fx.quarantine, fx.restockTyped, fx.restockNamed] } } })
}

test('[db] refund alone proves nothing: no booking and no logged return leaves the product unproven', { skip }, async (t) => {
  const env = await load()
  const fx = await seed(env)
  t.after(() => cleanup(env, fx))
  const split = await env.proof.splitReturnedProductsByProof(env.db, { orderId: fx.orderId, warehouseId: null, productIds: [fx.pA] })
  assert.deepEqual(split.unproven, [fx.pA])
  assert.equal(split.proven.size, 0)
})

test('[db] quarantine booking proves, a Restock-TYPE warehouse proves, a warehouse merely named Restock (Standard type) or any other does not', { skip }, async (t) => {
  const env = await load()
  const fx = await seed(env)
  t.after(() => cleanup(env, fx))
  const { proof } = env
  const split = (warehouseId: string) => proof.splitReturnedProductsByProof(env.db, { orderId: fx.orderId, warehouseId, productIds: [fx.pA] })

  assert.equal((await split(fx.quarantine)).proven.get(fx.pA), 'quarantine_booking')
  assert.equal((await split(fx.restockTyped)).proven.get(fx.pA), 'restock_warehouse_booking')
  assert.deepEqual((await split(fx.standard)).unproven, [fx.pA], 'booking into another warehouse is not proof')
  assert.deepEqual((await split(fx.restockNamed)).unproven, [fx.pA], 'named "Restock" but typed Standard is not proof')
})

test('[db] a logged Mintsoft return proves the product it names, only for that order, and not when dismissed or erased', { skip }, async (t) => {
  const env = await load()
  const fx = await seed(env)
  t.after(() => cleanup(env, fx))
  const { db, proof } = env
  const row = (n: string, data: Record<string, unknown>) => db.wmsReturnsInbox.create({ data: { connector: 'mintsoft', externalReturnId: `prf-${fx.sfx}-${n}`, orderId: fx.orderId, productId: fx.pA, qty: 1, ...data } })

  await row('dismissed', { status: 'DISMISSED' })
  await row('erased', { erasedAt: new Date() })
  await db.wmsReturnsInbox.create({ data: { connector: 'mintsoft', externalReturnId: `prf-${fx.sfx}-other-order`, orderId: null, productId: fx.pA, qty: 1 } })
  let split = await proof.splitReturnedProductsByProof(db, { orderId: fx.orderId, warehouseId: fx.standard, productIds: [fx.pA, fx.pB] })
  assert.deepEqual(split.unproven.sort(), [fx.pA, fx.pB].sort(), 'dismissed, erased and other-order rows are not a Fulfillable return for this order')

  await row('live', { status: 'RESTOCKED' })
  split = await proof.splitReturnedProductsByProof(db, { orderId: fx.orderId, warehouseId: fx.standard, productIds: [fx.pA, fx.pB] })
  assert.equal(split.proven.get(fx.pA), 'wms_return_logged')
  assert.deepEqual(split.unproven, [fx.pB], 'the other product has no return logged')
})

test('[db] backorder allocation after a refund return ignores unproven products and offers proven ones', { skip }, async (t) => {
  const env = await load()
  const fx = await seed(env)
  t.after(() => cleanup(env, fx))
  const { db, alloc } = env
  const run = (warehouseId: string | null, productIds: string[]) => alloc.allocateBackordersForRefundReturn({ orderId: fx.orderId, orderRef: 'PRF', warehouseId, productIds, referenceLabel: 'test' })

  allocatorCalls.length = 0
  const held = await run(fx.standard, [fx.pA])
  assert.deepEqual(held, { allocatedFor: [], held: [fx.pA] })
  assert.equal(allocatorCalls.length, 0, 'an unproven refund booking is never offered to backorders')
  assert.equal(await db.activityLog.count({ where: { entityId: fx.orderId, action: 'refund_return_allocation_held' } }), 1, 'the hold is visible on the order')

  const viaRestock = await run(fx.restockTyped, [fx.pA])
  assert.deepEqual(viaRestock.allocatedFor, [fx.pA])
  assert.deepEqual(allocatorCalls, [[fx.pA]])

  allocatorCalls.length = 0
  await db.wmsReturnsInbox.create({ data: { connector: 'mintsoft', externalReturnId: `prf-${fx.sfx}-b`, orderId: fx.orderId, productId: fx.pB, qty: 1, status: 'RESTOCKED' } })
  const mixed = await run(fx.standard, [fx.pA, fx.pB])
  assert.deepEqual(mixed, { allocatedFor: [fx.pB], held: [fx.pA] })
  assert.deepEqual(allocatorCalls, [[fx.pB]])
})

test('[db] QUANTITY-AWARE: one logged return of 1 unit proves ONE refunded unit; the next refund of the same product on the order is not proven by it', { skip }, async (t) => {
  const env = await load()
  const fx = await seed(env)
  t.after(() => cleanup(env, fx))
  const { db, proof, Prisma } = env
  const D = (v: string) => new Prisma.Decimal(v)
  const mkRefund = (n: string, warehouseId: string, qty: string, createdAt: Date) => db.salesOrderRefund.create({
    data: { orderId: fx.orderId, creditNoteNumber: `CN-PRF-${n}-${fx.sfx}`, totalForeign: D('10'), totalBase: D('10'), returnWarehouseId: warehouseId, createdAt, lines: { create: [{ productId: fx.pA, description: 'line', qty: D(qty), unitPriceBase: D('10'), totalBase: D('10') }] } },
    select: { id: true },
  })
  await db.wmsReturnsInbox.create({ data: { connector: 'mintsoft', externalReturnId: `prf-${fx.sfx}-q1`, orderId: fx.orderId, productId: fx.pA, qty: 1 } })
  const r1 = await mkRefund('1', fx.standard, '1', new Date('2026-12-01T10:00:00Z'))
  const r2 = await mkRefund('2', fx.standard, '1', new Date('2026-12-02T10:00:00Z'))
  const judge = (refundId: string, qty: number, warehouseId = fx.standard) => proof.splitReturnedProductsByProof(db, { orderId: fx.orderId, warehouseId, productIds: [fx.pA], quantities: new Map([[fx.pA, qty]]), refundId })

  assert.deepEqual((await judge(r1.id, 1)).unproven, [], 'the logged unit covers the first refunded unit')
  assert.deepEqual((await judge(r2.id, 1)).unproven, [fx.pA], 'the same logged unit is not proof again for the later refund')
  assert.deepEqual((await judge(r1.id, 2)).unproven, [fx.pA], 'two refunded units, one logged')
  assert.equal((await judge(r2.id, 1, fx.quarantine)).proven.get(fx.pA), 'quarantine_booking', 'a quarantine booking proves on its own')

  // End to end through the backorder allocation: the later refund is held while only one unit is logged.
  allocatorCalls.length = 0
  const held = await alloc_run(env, fx, r2.id, 1)
  assert.deepEqual(held, { allocatedFor: [], held: [fx.pA] })
  assert.equal(allocatorCalls.length, 0)

  // A second logged unit covers the later refund; a refund booked into quarantine leaves the log alone.
  await db.wmsReturnsInbox.create({ data: { connector: 'mintsoft', externalReturnId: `prf-${fx.sfx}-q2`, orderId: fx.orderId, productId: fx.pA, qty: 1 } })
  assert.deepEqual((await judge(r2.id, 1)).unproven, [])
  await db.salesOrderRefund.update({ where: { id: r1.id }, data: { returnWarehouseId: fx.quarantine } })
  assert.deepEqual((await judge(r2.id, 2)).unproven, [], 'r1 was proven by its own quarantine booking: both logged units are free for r2')
})
