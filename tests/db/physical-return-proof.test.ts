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

async function seed(env: Awaited<ReturnType<typeof load>>) {
  const { db, Prisma } = env
  const D = (v: string) => new Prisma.Decimal(v)
  const sfx = randomUUID().slice(0, 8)
  const wh = (code: string, type: string, name = code) => db.warehouse.create({ data: { code: `${code}-${sfx}`, name: `${name} ${sfx}`, type, active: true }, select: { id: true } })
  const standard = await wh('STD', 'STANDARD')
  const quarantine = await wh('QUA', 'QUARANTINE')
  const restockTyped = await wh('RST', 'RESTOCK')
  const restockNamed = await db.warehouse.create({ data: { code: `RN-${sfx}`, name: `proofres-${sfx}`, type: 'STANDARD', active: true }, select: { id: true } })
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
  await db.wmsReturnsInbox.deleteMany({ where: { orderId: fx.orderId } })
  await db.activityLog.deleteMany({ where: { entityId: fx.orderId } })
  await db.salesOrder.deleteMany({ where: { id: fx.orderId } })
  await db.product.deleteMany({ where: { id: { in: [fx.pA, fx.pB] } } })
  await db.warehouse.deleteMany({ where: { id: { in: [fx.standard, fx.quarantine, fx.restockTyped, fx.restockNamed] } } })
  await db.setting.deleteMany({ where: { key: env.proof.PHYSICAL_RETURN_RESTOCK_WAREHOUSE_SETTING } })
}

test('[db] refund alone proves nothing: no booking and no logged return leaves the product unproven', { skip }, async (t) => {
  const env = await load()
  const fx = await seed(env)
  t.after(() => cleanup(env, fx))
  const split = await env.proof.splitReturnedProductsByProof(env.db, { orderId: fx.orderId, warehouseId: null, productIds: [fx.pA] })
  assert.deepEqual(split.unproven, [fx.pA])
  assert.equal(split.proven.size, 0)
})

test('[db] quarantine booking proves, restock-warehouse booking proves (by type and by configured name), another warehouse does not', { skip }, async (t) => {
  const env = await load()
  const fx = await seed(env)
  t.after(() => cleanup(env, fx))
  const { db, proof } = env
  const split = (warehouseId: string) => proof.splitReturnedProductsByProof(db, { orderId: fx.orderId, warehouseId, productIds: [fx.pA] })

  assert.equal((await split(fx.quarantine)).proven.get(fx.pA), 'quarantine_booking')
  assert.equal((await split(fx.restockTyped)).proven.get(fx.pA), 'restock_warehouse_booking')
  assert.deepEqual((await split(fx.standard)).unproven, [fx.pA], 'booking into another warehouse is not proof')

  // a warehouse that is not typed RESTOCK is recognised by the setting naming it, never by chance
  assert.deepEqual((await split(fx.restockNamed)).unproven, [fx.pA])
  await db.setting.upsert({ where: { key: proof.PHYSICAL_RETURN_RESTOCK_WAREHOUSE_SETTING }, create: { key: proof.PHYSICAL_RETURN_RESTOCK_WAREHOUSE_SETTING, value: `proofres-${fx.sfx}` }, update: { value: `proofres-${fx.sfx}` } })
  assert.equal((await split(fx.restockNamed)).proven.get(fx.pA), 'restock_warehouse_booking')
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
