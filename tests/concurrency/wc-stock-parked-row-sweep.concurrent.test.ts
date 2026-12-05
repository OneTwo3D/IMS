import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified (o3d-yvn8)
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { config } from 'dotenv'

/**
 * THE DRAIN SWEEP FOR PARKED WOOCOMMERCE STOCK ROWS, AGAINST A REAL POSTGRES.
 *
 * A stock.push job a killed worker left PROCESSING past its lease is parked (unsafe to replay), and the folded changes in it used to wait
 * for the next change to that product or the daily reconcile. `sweepParkedWcStockPushRows` opens the next generation as a forced push and
 * raises one warning naming the SKU. What a hand-written double cannot show, and this file does:
 *   - several sweeps running at once land on ONE `:g1` row and write ONE warning (the unique key plus the conditional marker UPDATE);
 *   - the shipped claim, scoped the way the drain scopes it (`idempotencyKeyPrefixes`), hands out the `:g1` row and never the parked one;
 *   - a second sweep, after the generation exists, does nothing.
 * Not driven: the push to WooCommerce itself (it writes to a live store); the claim is the last step exercised.
 *
 * Gated behind RUN_DB_CONCURRENCY_TESTS=1: `npm run test:concurrency`.
 */
const RUN = process.env.RUN_DB_CONCURRENCY_TESTS === '1'
const SWEEPERS = 8

function loadEnv() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  const url = process.env.DATABASE_URL
  if (!url) throw new Error('DATABASE_URL is required when RUN_DB_CONCURRENCY_TESTS=1')
}

async function loadDeps() {
  loadEnv()
  const [{ db }, jobs, outbox, leases] = await Promise.all([
    import('@/lib/db'),
    import('@/lib/connectors/woocommerce/sync/stock-sync-jobs'),
    import('@/lib/domain/integrations/outbox'),
    import('@/lib/domain/integrations/outbox-leases'),
  ])
  return { db, ...jobs, ...outbox, ...leases }
}

type Deps = Awaited<ReturnType<typeof loadDeps>>

async function seedProduct(db: Deps['db']) {
  const sku = `SWEEP-${randomUUID().slice(0, 8)}`
  const product = await db.product.create({ data: { sku, name: `Parked sweep probe ${sku}` } })
  return { id: product.id, sku }
}

function cleanup(deps: Deps, productId: string, base: string) {
  return async () => {
    await deps.db.integrationOutbox.deleteMany({ where: { OR: [{ idempotencyKey: base }, { idempotencyKey: { startsWith: `${base}:g` } }] } })
    await deps.db.activityLog.deleteMany({ where: { entityId: productId } })
    await deps.db.product.delete({ where: { id: productId } })
  }
}

test(
  'concurrent sweeps open exactly one forced next generation and one SKU warning; the drain then claims it, not the parked row',
  { skip: !RUN && 'set RUN_DB_CONCURRENCY_TESTS=1' },
  async (t) => {
    const deps = await loadDeps()
    const { db } = deps
    const product = await seedProduct(db)
    const base = deps.buildOutboxIdempotencyKey('woocommerce', 'stock.push', product.id)
    const lease = deps.INTEGRATION_OUTBOX_DRAIN_LEASES_MS.default
    t.after(cleanup(deps, product.id, base))
    const parked = await db.integrationOutbox.create({
      data: {
        connector: 'woocommerce', operation: 'stock.push', idempotencyKey: base,
        payloadJson: { productId: product.id, reason: 'IMS_CHANGE', force: false, webhookQty: null },
        status: 'PROCESSING', attempts: 1, lockedAt: new Date(Date.now() - lease * 3), lockedBy: 'woocommerce-stock-sync',
      },
    })

    const sweeps = await Promise.all(Array.from({ length: SWEEPERS }, () => deps.sweepParkedWcStockPushRows()))
    assert.ok(sweeps.every((s) => s.errors.length === 0), `no sweep errored: ${JSON.stringify(sweeps)}`)
    assert.ok(sweeps.every((s) => s.examined >= 1), 'every sweeper reached the parked row (the race happened)')

    const generations = await db.integrationOutbox.findMany({ where: { idempotencyKey: { startsWith: `${base}:g` } } })
    assert.equal(generations.length, 1, 'exactly one next generation, however many sweeps raced')
    assert.equal(generations[0].idempotencyKey, `${base}:g1`)
    assert.equal(generations[0].status, 'PENDING')
    assert.equal((generations[0].payloadJson as { force: boolean }).force, true, 'opened as a forced push')

    const warnings = await db.activityLog.findMany({ where: { entityId: product.id, action: 'stock_sync_parked_row' } })
    assert.equal(warnings.length, 1, 'one warning, not one per sweeper')
    assert.equal(warnings[0].level, 'WARNING')
    assert.ok(warnings[0].description.includes(product.sku), 'the warning names the SKU')

    const after = await db.integrationOutbox.findUniqueOrThrow({ where: { id: parked.id } })
    assert.equal(after.status, 'PROCESSING', 'the parked row is still parked')
    assert.equal(after.lockedBy, 'woocommerce-stock-sync')
    assert.equal(after.lockedAt?.getTime(), parked.lockedAt?.getTime())

    // A later sweep finds a newer generation behind the parked row and does nothing.
    const again = await deps.sweepParkedWcStockPushRows()
    assert.equal(again.opened, 0)
    assert.equal(await db.integrationOutbox.count({ where: { idempotencyKey: { startsWith: `${base}:g` } } }), 1)
    assert.equal(await db.activityLog.count({ where: { entityId: product.id, action: 'stock_sync_parked_row' } }), 1)

    // The drain's own scoping (key + generation prefix) claims the g1 row and never the parked one.
    const claimed = await deps.claimIntegrationOutboxWork({
      connector: 'woocommerce', operation: 'stock.push',
      idempotencyKeys: [base], idempotencyKeyPrefixes: [`${base}:g`],
      limit: 10, claimLimit: 5, workerId: 'woocommerce-stock-sync', now: new Date(),
    })
    assert.deepEqual(claimed.map((r) => r.idempotencyKey), [`${base}:g1`])
  },
)

test(
  'a live PROCESSING row (inside the lease) is not swept',
  { skip: !RUN && 'set RUN_DB_CONCURRENCY_TESTS=1' },
  async (t) => {
    const deps = await loadDeps()
    const { db } = deps
    const product = await seedProduct(db)
    const base = deps.buildOutboxIdempotencyKey('woocommerce', 'stock.push', product.id)
    t.after(cleanup(deps, product.id, base))
    await db.integrationOutbox.create({
      data: {
        connector: 'woocommerce', operation: 'stock.push', idempotencyKey: base,
        payloadJson: { productId: product.id, reason: 'IMS_CHANGE', force: false, webhookQty: null },
        status: 'PROCESSING', attempts: 1, lockedAt: new Date(Date.now() - 30_000), lockedBy: 'woocommerce-stock-sync',
      },
    })
    await deps.sweepParkedWcStockPushRows()
    assert.equal(await db.integrationOutbox.count({ where: { idempotencyKey: { startsWith: `${base}:g` } } }), 0)
    assert.equal(await db.activityLog.count({ where: { entityId: product.id } }), 0)
  },
)

test(
  'handled parked rows beyond the page limit do not hide a newly parked row (the NOT EXISTS runs in Postgres)',
  { skip: !RUN && 'set RUN_DB_CONCURRENCY_TESTS=1' },
  async (t) => {
    const deps = await loadDeps()
    const { db } = deps
    const lease = deps.INTEGRATION_OUTBOX_DRAIN_LEASES_MS.default
    const products = [] as Array<{ id: string; sku: string; base: string }>
    for (let i = 0; i < 4; i++) {
      const p = await seedProduct(db)
      const base = deps.buildOutboxIdempotencyKey('woocommerce', 'stock.push', p.id)
      products.push({ ...p, base })
      t.after(cleanup(deps, p.id, base))
    }
    const payload = (id: string) => ({ productId: id, reason: 'IMS_CHANGE', force: false, webhookQty: null })
    // three OLD parked rows that already have their next generation (one of them parked at generation 1, so its next key is :g2)
    for (const [i, p] of products.slice(0, 3).entries()) {
      const parkedKey = i === 2 ? `${p.base}:g1` : p.base
      const nextKey = i === 2 ? `${p.base}:g2` : `${p.base}:g1`
      await db.integrationOutbox.create({ data: { connector: 'woocommerce', operation: 'stock.push', idempotencyKey: parkedKey, payloadJson: payload(p.id), status: 'PROCESSING', attempts: 1, lockedAt: new Date(Date.now() - lease * 10 - i), lockedBy: 'woocommerce-stock-sync' } })
      await db.integrationOutbox.create({ data: { connector: 'woocommerce', operation: 'stock.push', idempotencyKey: nextKey, payloadJson: payload(p.id), status: 'PENDING' } })
    }
    const fresh = products[3]
    await db.integrationOutbox.create({ data: { connector: 'woocommerce', operation: 'stock.push', idempotencyKey: fresh.base, payloadJson: payload(fresh.id), status: 'PROCESSING', attempts: 1, lockedAt: new Date(Date.now() - lease * 2), lockedBy: 'woocommerce-stock-sync' } })
    const out = await deps.sweepParkedWcStockPushRows({ limit: 3 })
    assert.equal(out.errors.length, 0)
    assert.ok(await db.integrationOutbox.findUnique({ where: { idempotencyKey: `${fresh.base}:g1` } }), 'the newly parked row was reached')
    assert.equal(await db.activityLog.count({ where: { entityId: fresh.id, action: 'stock_sync_parked_row' } }), 1)
  },
)

test(
  'a PROCESSING row with no lockedAt is parked once its last touch is past the lease, and not before; the lease is judged on the database clock',
  { skip: !RUN && 'set RUN_DB_CONCURRENCY_TESTS=1' },
  async (t) => {
    const deps = await loadDeps()
    const { db } = deps
    const lease = deps.INTEGRATION_OUTBOX_DRAIN_LEASES_MS.default
    const fresh = await seedProduct(db)
    const stale = await seedProduct(db)
    const freshBase = deps.buildOutboxIdempotencyKey('woocommerce', 'stock.push', fresh.id)
    const staleBase = deps.buildOutboxIdempotencyKey('woocommerce', 'stock.push', stale.id)
    t.after(cleanup(deps, fresh.id, freshBase))
    t.after(cleanup(deps, stale.id, staleBase))
    // Stamped by the DATABASE clock (not this process's), 5 s either side of the lease edge.
    for (const [product, base, offsetMs] of [[fresh, freshBase, -5_000], [stale, staleBase, 5_000]] as const) {
      await db.$executeRaw`
        INSERT INTO integration_outbox (id, connector, operation, "idempotencyKey", "payloadJson", status, attempts, "lockedAt", "lockedBy", "createdAt", "updatedAt")
        VALUES (${randomUUID()}, 'woocommerce', 'stock.push', ${base},
          ${JSON.stringify({ productId: product.id, reason: 'IMS_CHANGE', force: false, webhookQty: null })}::jsonb,
          'PROCESSING', 1, NULL, NULL, now(), now() - (${lease + offsetMs} * interval '1 millisecond'))`
    }
    const swept = await deps.sweepParkedWcStockPushRows()
    assert.deepEqual(swept.errors, [])
    assert.equal(await db.integrationOutbox.count({ where: { idempotencyKey: `${staleBase}:g1` } }), 1, 'null lockedAt past the lease is parked and gets g1')
    assert.equal(await db.integrationOutbox.count({ where: { idempotencyKey: `${freshBase}:g1` } }), 0, 'null lockedAt inside the lease is left alone')
  },
)

test(
  'enqueue resolves the newest generation by exact-key probes: folds into a live newest row, opens the next one behind an expired newest row, across a pruned gap',
  { skip: !RUN && 'set RUN_DB_CONCURRENCY_TESTS=1' },
  async (t) => {
    const deps = await loadDeps()
    const { db } = deps
    const lease = deps.INTEGRATION_OUTBOX_DRAIN_LEASES_MS.default
    const product = await seedProduct(db)
    const base = deps.buildOutboxIdempotencyKey('woocommerce', 'stock.push', product.id)
    t.after(cleanup(deps, product.id, base))
    const payloadJson = { productId: product.id, reason: 'IMS_CHANGE', force: false, webhookQty: null }
    const row = (key: string, status: string, lockedMsAgo: number | null) => db.integrationOutbox.create({
      data: {
        connector: 'woocommerce', operation: 'stock.push', idempotencyKey: key, payloadJson, status, attempts: 1,
        lockedAt: lockedMsAgo === null ? null : new Date(Date.now() - lockedMsAgo), lockedBy: lockedMsAgo === null ? null : 'woocommerce-stock-sync',
      },
    })
    await row(base, 'PROCESSING', lease * 3)           // parked
    await row(`${base}:g1`, 'SUCCEEDED', null)
    await row(`${base}:g3`, 'PROCESSING', lease * 3)   // g2 pruned: a gap, newest is g3 and parked
    await deps.enqueueWcStockSyncJobs([product.id], 'IMS_CHANGE')
    const keys = (await db.integrationOutbox.findMany({ where: { OR: [{ idempotencyKey: base }, { idempotencyKey: { startsWith: `${base}:g` } }] }, select: { idempotencyKey: true } })).map((r) => r.idempotencyKey).sort()
    assert.deepEqual(keys, [base, `${base}:g1`, `${base}:g3`, `${base}:g4`], 'the change went into g4 behind the expired newest g3')

    // A live newest row is folded into, not stepped past.
    await db.integrationOutbox.update({ where: { idempotencyKey: `${base}:g4` }, data: { status: 'PROCESSING', lockedAt: new Date(), lockedBy: 'woocommerce-stock-sync' } })
    await deps.enqueueWcStockSyncJobs([product.id], 'IMS_CHANGE')
    assert.equal(await db.integrationOutbox.count({ where: { idempotencyKey: `${base}:g5` } }), 0)
  },
)
