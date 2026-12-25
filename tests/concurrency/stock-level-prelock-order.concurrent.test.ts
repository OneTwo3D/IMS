import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified (o3d-yvn8)
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { config } from 'dotenv'

/**
 * STOCK_LEVELS LOCK ORDER — real Postgres, real actions.
 *
 * Every multi-row stock_levels lock takes rows in ("productId","warehouseId") order (lockStockLevels). Two callers
 * used to lock single rows in the order their lines were entered, which a concurrent sorted locker can cycle
 * against (SQLSTATE 40P01):
 *
 *   1. transfer validation (createTransfer): lines entered B-then-A vs a locker holding A then wanting B. The
 *      test makes the interleaving certain: the blocker holds A, waits until the transfer is queued behind a
 *      lock, then takes B. Pre-lock: the transfer queues on A while holding nothing, so the blocker finishes.
 *      No pre-lock: the transfer already holds B, so blocker and transfer deadlock.
 *   2. an assembly vs a disassembly whose OUTPUT is one of the assembly's COMPONENTS (BOM [K, S], K itself
 *      disassembles into S, id(S) < id(K)). The assembly pre-locks S then K; a disassembly that locked K first and
 *      reached S later cycles with it. Both completions run concurrently many times; neither may deadlock.
 */

const RUN = process.env.RUN_DB_CONCURRENCY_TESTS === '1'
const skip = !RUN && 'set RUN_DB_CONCURRENCY_TESTS=1'

mock.module('@/lib/auth/server', {
  namedExports: {
    requirePermission: async () => ({ user: { id: 'test-user', role: 'ADMIN' } }),
    requireInternalUser: async () => ({ user: { id: 'test-user', role: 'ADMIN' } }),
  },
})
mock.module('next/cache', { namedExports: { revalidatePath: () => {}, revalidateTag: () => {} } })
mock.module('@/lib/shopping', { namedExports: { enqueueStockSync: async () => {} } })

function loadEnv() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_CONCURRENCY_TESTS=1')
}

const PAIRS = Number.parseInt(process.env.PRELOCK_ORDER_PAIRS ?? '40', 10)
const PARALLEL_PAIRS = 4
const WAITER_TIMEOUT_MS = 5000

const tag = `PRELOCK-${randomUUID().replace(/-/g, '').slice(0, 12)}`
const productIds: string[] = []
const warehouseIds: string[] = []

async function newWarehouse(label: string) {
  const { db } = await import('@/lib/db')
  const warehouse = await db.warehouse.create({
    data: { code: `${tag}-${label}-${randomUUID().slice(0, 6)}`, name: `${tag} ${label}`, type: 'STANDARD', availableForSale: true, active: true },
    select: { id: true },
  })
  warehouseIds.push(warehouse.id)
  return warehouse.id
}

/** Products with explicit ids, returned in ascending id order, so "A sorts before B" is a fact, not luck. */
async function newSortedProducts(count: number, label: string) {
  const { db } = await import('@/lib/db')
  const ids = Array.from({ length: count }, () => randomUUID()).sort()
  for (const [index, id] of ids.entries()) {
    await db.product.create({
      data: { id, sku: `${tag}-${label}-${index}-${id.slice(0, 6)}`, name: `${tag} ${label} ${index}`, type: 'SIMPLE', countryOfOrigin: 'CN' },
    })
    productIds.push(id)
  }
  return ids
}

async function waitForLockWaiter() {
  const { db } = await import('@/lib/db')
  const deadline = Date.now() + WAITER_TIMEOUT_MS
  while (Date.now() < deadline) {
    const rows = await db.$queryRaw<Array<{ n: bigint }>>`
      SELECT count(*)::bigint AS n FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event_type = 'Lock' AND pid <> pg_backend_pid()
    `
    if (Number(rows[0]?.n ?? 0) > 0) return true
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  return false
}

test('transfer validation pre-lock: lines entered B-then-A vs a locker holding A and wanting B do not deadlock', { skip }, async () => {
  loadEnv()
  const { db } = await import('@/lib/db')
  const { createTransfer } = await import('@/app/actions/transfers')
  const fromId = await newWarehouse('from')
  const toId = await newWarehouse('to')
  const [a, b] = await newSortedProducts(2, 'xfer')
  for (const productId of [a!, b!]) {
    await db.stockLevel.create({ data: { productId, warehouseId: fromId, quantity: 10, reservedQty: 0 } })
  }

  let blockerError: unknown = null
  let transferPromise!: ReturnType<typeof createTransfer>
  let sawWaiter = false
  try {
    await db.$transaction(async (tx) => {
      // The blocker stands in for an allocation / stock count: A first, then B.
      await tx.$queryRaw`SELECT id FROM stock_levels WHERE "productId" = ${a} AND "warehouseId" = ${fromId} FOR UPDATE`
      transferPromise = createTransfer(fromId, toId, [
        { productId: b!, sku: 'b', productName: 'b', qty: 1 },
        { productId: a!, sku: 'a', productName: 'a', qty: 1 },
      ])
      sawWaiter = await waitForLockWaiter()
      await tx.$queryRaw`SELECT id FROM stock_levels WHERE "productId" = ${b} AND "warehouseId" = ${fromId} FOR UPDATE`
    }, { timeout: 20000, maxWait: 10000 })
  } catch (error) {
    blockerError = error
  }
  const result = await transferPromise
  assert.equal(sawWaiter, true, 'the transfer never queued behind the blocker: the interleaving was not reached')
  assert.equal(blockerError, null, `the blocker was aborted: ${String(blockerError)}`)
  assert.equal(result.message, undefined, `createTransfer failed: ${result.message}`)
  assert.ok(result.transfer, 'the transfer was created')
})

type MoFixture = { assemblyId: string; disassemblyId: string; componentS: string; componentK: string }

async function seedPair(): Promise<MoFixture> {
  const { db } = await import('@/lib/db')
  // S sorts before K: the assembly pre-lock takes S then K; a disassembly that reached S only after K would cycle with it.
  const [s, k, p] = await newSortedProducts(3, 'mo')
  const warehouseId = await newWarehouse('mo')
  const bom = await db.bom.create({ data: { name: `bom ${tag}-${randomUUID().slice(0, 6)}` }, select: { id: true } })
  // K: 2 units, both reserved (one for the assembly, one for the disassembly). S: 2 units, 1 reserved (the assembly's).
  await db.stockLevel.create({ data: { productId: k!, warehouseId, quantity: 2, reservedQty: 2 } })
  await db.stockLevel.create({ data: { productId: s!, warehouseId, quantity: 2, reservedQty: 1 } })
  const now = Date.now()
  for (const productId of [k!, s!]) {
    await db.costLayer.create({
      data: { productId, warehouseId, receivedQty: 2, remainingQty: 2, unitCostBase: 5, receivedAt: new Date(now - 60_000), isOpeningStock: true },
    })
  }
  const assembly = await db.productionOrder.create({
    data: {
      reference: `MO-A-${tag}-${randomUUID().slice(0, 8)}`, orderType: 'ASSEMBLY', bomId: bom.id, outputProductId: p!, warehouseId,
      qtyPlanned: 1, status: 'IN_PROGRESS', startedAt: new Date(),
      componentSnapshot: [{ componentId: k!, qty: 1 }, { componentId: s!, qty: 1 }],
    },
    select: { id: true },
  })
  const disassembly = await db.productionOrder.create({
    data: {
      reference: `MO-D-${tag}-${randomUUID().slice(0, 8)}`, orderType: 'DISASSEMBLY', bomId: bom.id, outputProductId: k!, warehouseId,
      qtyPlanned: 1, status: 'IN_PROGRESS', startedAt: new Date(),
      componentSnapshot: [{ componentId: s!, qty: 1 }],
    },
    select: { id: true },
  })
  return { assemblyId: assembly.id, disassemblyId: disassembly.id, componentS: s!, componentK: k! }
}

test('assembly complete vs disassembly complete over the same rows: no deadlock', { skip, timeout: 280_000 }, async () => {
  loadEnv()
  const { updateManufacturingOrderStatus } = await import('@/app/actions/manufacturing')
  const failures: string[] = []
  let completed = 0
  for (let done = 0; done < PAIRS; done += PARALLEL_PAIRS) {
    const batch = await Promise.all(Array.from({ length: Math.min(PARALLEL_PAIRS, PAIRS - done) }, () => seedPair()))
    const results = await Promise.all(batch.flatMap((pair) => [
      updateManufacturingOrderStatus(pair.assemblyId, 'COMPLETED').then((r) => ({ kind: 'assembly', ...r })),
      updateManufacturingOrderStatus(pair.disassemblyId, 'COMPLETED').then((r) => ({ kind: 'disassembly', ...r })),
    ]))
    for (const result of results) {
      if (result.success) completed += 1
      else failures.push(`${result.kind}: ${result.error}`)
    }
  }
  assert.deepEqual(failures, [], `${failures.length} completion(s) failed (a deadlock surfaces here)`)
  assert.equal(completed, PAIRS * 2)
})

test('teardown removes what this file seeded', { skip }, async () => {
  loadEnv()
  const { db } = await import('@/lib/db')
  const errors: string[] = []
  const run = async (label: string, op: () => Promise<unknown>) => {
    try { await op() } catch (error) { errors.push(`${label}: ${error instanceof Error ? error.message : String(error)}`) }
  }
  const layers = { costLayer: { productId: { in: productIds } } }
  await run('cogs', () => db.cogsEntry.deleteMany({ where: layers }))
  await run('source lines', () => db.costLayerSourceLine.deleteMany({ where: { OR: [{ costLayer: { productId: { in: productIds } } }, { sourceProductId: { in: productIds } }] } }))
  await run('movements', () => db.stockMovement.deleteMany({ where: { productId: { in: productIds } } }))
  await run('cost layers', () => db.costLayer.deleteMany({ where: { productId: { in: productIds } } }))
  await run('stock levels', () => db.stockLevel.deleteMany({ where: { productId: { in: productIds } } }))
  await run('transfer lines', () => db.stockTransferLine.deleteMany({ where: { productId: { in: productIds } } }))
  await run('transfers', () => db.stockTransfer.deleteMany({ where: { fromWarehouseId: { in: warehouseIds } } }))
  await run('production orders', () => db.productionOrder.deleteMany({ where: { warehouseId: { in: warehouseIds } } }))
  await run('boms', () => db.bom.deleteMany({ where: { name: { startsWith: `bom ${tag}` } } }))
  await run('products', () => db.product.deleteMany({ where: { id: { in: productIds } } }))
  await run('warehouses', () => db.warehouse.deleteMany({ where: { id: { in: warehouseIds } } }))
  assert.deepEqual(errors, [])
})
