import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { config } from 'dotenv'

/**
 * THE DRAIN SWEEP FOR PARKED WOOCOMMERCE STOCK PUSH ROWS, AGAINST A REAL POSTGRES.
 *
 * A worker killed mid-push leaves its `stock.push` row PROCESSING past the lease. `sweepParkedWcStockPushRows` opens the next generation
 * (`<base>:g1`) as a FORCED push and raises the parked-row warning. The unit test drives an in-memory store, which cannot witness the two
 * properties that live in the database: the candidate query (the NOT EXISTS probe on the exact next-generation key) and the unique index
 * that makes two concurrent sweeps land on ONE next-generation row.
 *
 * Asserted here: an expired-lease row with no newer generation gets exactly one forced g1 row under two concurrent sweeps (and one warning);
 * a row that already has a newer generation is left alone; a live lease is left alone.
 *
 * Gated behind RUN_DB_CONCURRENCY_TESTS=1: `npm run test:concurrency`.
 */
const RUN = process.env.RUN_DB_CONCURRENCY_TESTS === '1'
const SKIP = { skip: !RUN && 'set RUN_DB_CONCURRENCY_TESTS=1' } as const
const LEASE_MS = 600_000

mock.module('next/cache', { namedExports: { revalidatePath: () => {}, revalidateTag: () => {} } })

async function deps() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  const [{ db }, jobs, outbox, registry] = await Promise.all([
    import('@/lib/db'),
    import('@/lib/connectors/woocommerce/sync/stock-sync-jobs'),
    import('@/lib/domain/integrations/outbox'),
    import('@/lib/domain/integrations/outbox-registry'),
  ])
  return { db, sweep: jobs.sweepParkedWcStockPushRows, buildKey: outbox.buildOutboxIdempotencyKey, op: registry.INTEGRATION_OUTBOX_OPERATIONS.woocommerce.stockSync }
}
type Deps = Awaited<ReturnType<typeof deps>>

const created: { productIds: string[] } = { productIds: [] }

async function seedProduct(d: Deps, label: string) {
  const sku = `PSWEEP-${label}-${process.pid}-${randomUUID().slice(0, 8)}`
  const product = await d.db.product.create({ data: { sku, name: `sweep ${label}`, countryOfOrigin: 'CN' }, select: { id: true, sku: true } })
  created.productIds.push(product.id)
  return product
}

async function seedRow(d: Deps, productId: string, generation: number, status: string, lockAgeMs: number | null) {
  const key = generation === 0 ? d.buildKey('woocommerce', d.op, productId) : d.buildKey('woocommerce', d.op, productId, `g${generation}`)
  const at = lockAgeMs === null ? null : new Date(Date.now() - lockAgeMs)
  return d.db.integrationOutbox.create({
    data: {
      connector: 'woocommerce', operation: d.op, idempotencyKey: key, status,
      payloadJson: { productId, reason: 'MANUAL', force: false, webhookQty: null },
      lockedAt: at, lockedBy: status === 'PROCESSING' ? 'woocommerce-stock-sync' : null,
    },
  })
}

async function rowsFor(d: Deps, productId: string) {
  return d.db.integrationOutbox.findMany({ where: { connector: 'woocommerce', operation: d.op, idempotencyKey: { startsWith: d.buildKey('woocommerce', d.op, productId) } }, orderBy: { idempotencyKey: 'asc' } })
}

async function warnings(d: Deps, productId: string) {
  return d.db.activityLog.count({ where: { entityId: productId, action: 'stock_sync_parked_row' } })
}

test.after(async () => {
  if (!RUN) return
  const d = await deps()
  for (const id of created.productIds) {
    await d.db.integrationOutbox.deleteMany({ where: { idempotencyKey: { startsWith: d.buildKey('woocommerce', d.op, id) } } })
    await d.db.activityLog.deleteMany({ where: { entityId: id, action: 'stock_sync_parked_row' } })
    await d.db.product.delete({ where: { id } }).catch(() => undefined)
  }
  await d.db.$disconnect()
})

test('an expired-lease PROCESSING row with no newer generation gets ONE forced g1 row under two concurrent sweeps', SKIP, async () => {
  const d = await deps()
  const product = await seedProduct(d, 'expired')
  const parked = await seedRow(d, product.id, 0, 'PROCESSING', LEASE_MS + 120_000)

  const [a, b] = await Promise.all([d.sweep(), d.sweep()])
  assert.deepEqual([...a.errors, ...b.errors], [], 'neither sweep errored')

  const rows = await rowsFor(d, product.id)
  assert.equal(rows.length, 2, 'the parked row plus exactly one next generation')
  const g1 = rows.find((r) => r.idempotencyKey === d.buildKey('woocommerce', d.op, product.id, 'g1'))
  assert.ok(g1, 'g1 exists')
  assert.equal(g1.status, 'PENDING')
  assert.equal((g1.payloadJson as { force: boolean }).force, true, 'the next generation is a FORCED push')
  const still = rows.find((r) => r.id === parked.id)!
  assert.equal(still.status, 'PROCESSING', 'the parked row is left parked')
  assert.ok(still.lastError?.startsWith('Parked past the drain lease'), 'the parked row carries the marker')
  assert.equal(await warnings(d, product.id), 1, 'one warning however many sweeps reached the row')

  const again = await d.sweep()
  assert.equal((await rowsFor(d, product.id)).length, 2, 'a later sweep does nothing')
  assert.equal(again.errors.length, 0)
})

test('a row that already has a newer generation is left alone', SKIP, async () => {
  const d = await deps()
  const product = await seedProduct(d, 'newer')
  const parked = await seedRow(d, product.id, 0, 'PROCESSING', LEASE_MS + 120_000)
  const newer = await seedRow(d, product.id, 1, 'PENDING', null)

  const result = await d.sweep()
  assert.deepEqual(result.errors, [])
  const rows = await rowsFor(d, product.id)
  assert.equal(rows.length, 2, 'no g2 opened')
  assert.equal(rows.find((r) => r.id === newer.id)!.status, 'PENDING')
  const p = rows.find((r) => r.id === parked.id)!
  assert.equal(p.status, 'PROCESSING')
  assert.equal(p.lastError, null, 'no marker, no warning')
  assert.equal(await warnings(d, product.id), 0)
})

test('a PROCESSING row on a live lease is left alone', SKIP, async () => {
  const d = await deps()
  const product = await seedProduct(d, 'live')
  const live = await seedRow(d, product.id, 0, 'PROCESSING', 30_000)

  const result = await d.sweep()
  assert.deepEqual(result.errors, [])
  const rows = await rowsFor(d, product.id)
  assert.equal(rows.length, 1, 'no next generation')
  assert.equal(rows[0].id, live.id)
  assert.equal(rows[0].lastError, null)
  assert.equal(await warnings(d, product.id), 0)
})
