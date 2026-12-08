import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified (o3d-yvn8)
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { config } from 'dotenv'

/**
 * A WooCommerce order that was hard-deleted in WooCommerce, against a real Postgres:
 *   - a confirmed by-id 404 flags the dirty row and the guard still holds positive pushes (incomplete), nothing is cleared;
 *   - a 5xx / timeout on that read changes nothing (no flag);
 *   - an operator confirmation (ADMIN only, audited) clears the row, and the next guard run no longer holds positive pushes;
 *   - a non-admin cannot confirm; an unflagged row cannot be confirmed; a re-release resets the flag.
 * Gated behind RUN_DB_CONCURRENCY_TESTS=1 (`npm run test:concurrency`).
 */
const skip = process.env.RUN_DB_CONCURRENCY_TESTS !== '1'

async function openRig() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  const databaseUrl = process.env.DATABASE_URL
  if (!databaseUrl) throw new Error('DATABASE_URL is required when RUN_DB_CONCURRENCY_TESTS=1')
  const [{ PrismaClient }, { PrismaPg }, { default: pg }, dirty, held] = await Promise.all([
    import('@/app/generated/prisma/client'),
    import('@prisma/adapter-pg'),
    import('pg'),
    import('@/lib/connectors/woocommerce/sync/stock-dirty-orders'),
    import('@/lib/connectors/woocommerce/sync/stock-held-orders'),
  ])
  const poolConfig = { connectionString: databaseUrl, max: 4 }
  const pool = new pg.Pool(poolConfig)
  const db = new PrismaClient({ adapter: new PrismaPg(poolConfig) })
  return { db, pool, ...dirty, ...held }
}
type Rig = Awaited<ReturnType<typeof openRig>>

const VERSION = 'h391-version'
const BOUND = '2026-11-14T00:00:00.000Z'

async function withVersion(rig: Rig, fn: () => Promise<void>) {
  const before = await rig.db.setting.findUnique({ where: { key: 'wc_settings_version' } })
  await rig.db.setting.upsert({ where: { key: 'wc_settings_version' }, create: { key: 'wc_settings_version', value: VERSION }, update: { value: VERSION } })
  try { await fn() } finally {
    if (before) await rig.db.setting.update({ where: { key: 'wc_settings_version' }, data: { value: before.value } })
    else await rig.db.setting.delete({ where: { key: 'wc_settings_version' } }).catch(() => {})
  }
}

/** A store whose `include` read returns nothing (the order is gone) and whose by-id read answers `byId`. */
function storeDeps(rig: Rig, byId: { error: string; notFound?: boolean }): import('@/lib/connectors/woocommerce/sync/stock-held-orders').WcHeldUnitsDeps {
  return {
    fetchOrdersPage: async (params) => (params.orderby === 'modified' ? { data: [], totalItems: 0 } : { data: [], totalItems: 0 }),
    findImportedOrders: async () => new Map(),
    findProducts: async () => [],
    findVariationIdsByParentExternalId: async () => [],
    fetchOrderById: async () => byId,
  }
}

/** One stock-sync guard pass over this generation's dirty rows, exactly as stock-sync.ts drives it. */
async function guardRun(rig: Rig, byId: { error: string; notFound?: boolean }) {
  const rows = await rig.loadDirtyOrdersForGuard(rig.db, VERSION)
  const result = await rig.loadWcHeldUnitsByProduct(
    storeDeps(rig, byId),
    BOUND,
    rows.map((r) => ({ wcOrderId: r.wcOrderId, snapshot: rig.parseDirtySnapshot(r.lines, r.lineStatus), deletedConfirmed: r.deletedConfirmedAt !== null })),
  )
  assert.ok(result.ok)
  await rig.commitDirtyOrderOutcome(rig.db, VERSION, {
    tokenOf: new Map(rows.map((r) => [r.wcOrderId, r.token])),
    settled: result.settledDirtyWcOrderIds,
    refreshed: result.refreshedDirty,
    deletedConfirmed: result.deletedConfirmedDirty,
  })
  return result
}

const NOT_FOUND = { error: 'WC API error: 404 woocommerce_rest_shop_order_invalid_id: Invalid ID.', notFound: true }
const SERVER_ERROR = { error: 'WC API error: 503 Service Unavailable', notFound: false }
const ADMIN = (id: string) => ({ id, role: 'ADMIN' })

async function seedRow(rig: Rig) {
  const wcOrderId = `9${Math.floor(Math.random() * 1e9)}`
  const row = await rig.db.wcStockDirtyOrder.create({ data: { wcOrderId, orderId: randomUUID(), token: randomUUID(), syncVersion: VERSION } })
  return { wcOrderId, id: row.id }
}

async function seedUser(rig: Rig, role: 'ADMIN' | 'MANAGER') {
  const user = await rig.db.user.create({ data: { email: `h391-${randomUUID()}@example.invalid`, name: 'h391', passwordHash: 'x', role } as never, select: { id: true } })
  return user.id
}

test('404 flags the row and the exception is visible, pushes stay held; operator confirm clears it and pushes resume', { skip }, async () => {
  const rig = await openRig()
  let rowId: string | undefined
  let userId: string | undefined
  try {
    await withVersion(rig, async () => {
      const seeded = await seedRow(rig)
      rowId = seeded.id
      userId = await seedUser(rig, 'ADMIN')

      const first = await guardRun(rig, NOT_FOUND)
      assert.equal(first.incomplete, true, 'pushes held')
      const flagged = await rig.db.wcStockDirtyOrder.findUnique({ where: { id: seeded.id } })
      assert.ok(flagged?.deletedConfirmedAt, 'the confirmed 404 is recorded on the row')
      assert.ok(await rig.countConfirmedDeletedDirtyOrders(rig.db) >= 1, 'it is counted for the exceptions inbox')
      const listed = await rig.db.wcStockDirtyOrder.findMany({ where: { syncVersion: VERSION, deletedConfirmedAt: { not: null } } })
      assert.ok(listed.some((r) => r.wcOrderId === seeded.wcOrderId), 'visible to the exceptions list query')

      const second = await guardRun(rig, NOT_FOUND)
      assert.equal(second.incomplete, true, 'still held on every run until a person confirms')
      assert.equal(second.deletedConfirmedDirty.length, 0, 'a flagged row is not asked again')
      assert.ok(await rig.db.wcStockDirtyOrder.findUnique({ where: { id: seeded.id } }), 'nothing cleared automatically')

      const noAck = await rig.confirmWcDirtyOrderDeleted(rig.db, { id: seeded.id, actor: ADMIN(userId) })
      assert.equal(noAck.ok, false, 'a never-read (unknown status) entry needs the units acknowledgement')
      const done = await rig.confirmWcDirtyOrderDeleted(rig.db, { id: seeded.id, actor: ADMIN(userId), acknowledgedUnitsBack: true })
      assert.equal(done.ok, true)
      assert.equal(await rig.db.wcStockDirtyOrder.findUnique({ where: { id: seeded.id } }), null, 'row cleared')
      const audit = await rig.db.activityLog.findFirst({ where: { action: 'wc_stock_dirty_order_confirmed_deleted', entityId: seeded.wcOrderId } })
      assert.ok(audit, 'audited in the activity log')
      assert.equal(audit.userId, userId)

      const after = await guardRun(rig, NOT_FOUND)
      assert.equal(after.incomplete, false, 'positive pushes are no longer held')
      await rig.db.activityLog.deleteMany({ where: { entityId: seeded.wcOrderId } })
    })
  } finally {
    if (rowId) await rig.db.wcStockDirtyOrder.deleteMany({ where: { id: rowId } })
    if (userId) await rig.db.user.deleteMany({ where: { id: userId } }).catch(() => {})
    await rig.db.$disconnect()
    await rig.pool.end()
  }
})

test('a 5xx or timeout on the by-id read leaves the row unflagged and behaving as before', { skip }, async () => {
  const rig = await openRig()
  let rowId: string | undefined
  try {
    await withVersion(rig, async () => {
      const seeded = await seedRow(rig)
      rowId = seeded.id
      const r = await guardRun(rig, SERVER_ERROR)
      assert.equal(r.incomplete, true)
      assert.equal((await rig.db.wcStockDirtyOrder.findUnique({ where: { id: seeded.id } }))?.deletedConfirmedAt, null)
      const timeout = await guardRun(rig, { error: 'WC fetch threw: TimeoutError: timed out' })
      assert.equal(timeout.incomplete, true)
      assert.equal((await rig.db.wcStockDirtyOrder.findUnique({ where: { id: seeded.id } }))?.deletedConfirmedAt, null)
      const refused = await rig.confirmWcDirtyOrderDeleted(rig.db, { id: seeded.id, actor: ADMIN('x'), acknowledgedUnitsBack: true })
      assert.equal(refused.ok, false, 'an unconfirmed row cannot be cleared by hand')
      assert.ok(await rig.db.wcStockDirtyOrder.findUnique({ where: { id: seeded.id } }))
    })
  } finally {
    if (rowId) await rig.db.wcStockDirtyOrder.deleteMany({ where: { id: rowId } })
    await rig.db.$disconnect()
    await rig.pool.end()
  }
})

test('a non-admin cannot confirm; a re-release of the order resets the flag', { skip }, async () => {
  const rig = await openRig()
  let rowId: string | undefined
  try {
    await withVersion(rig, async () => {
      const seeded = await seedRow(rig)
      rowId = seeded.id
      await guardRun(rig, NOT_FOUND)
      for (const role of ['MANAGER', 'WAREHOUSE', 'FINANCE', 'READONLY', '']) {
        const refused = await rig.confirmWcDirtyOrderDeleted(rig.db, { id: seeded.id, actor: { id: 'u', role }, acknowledgedUnitsBack: true })
        assert.equal(refused.ok, false)
      }
      assert.ok(await rig.db.wcStockDirtyOrder.findUnique({ where: { id: seeded.id } }), 'the row is untouched')
      assert.equal(await rig.db.activityLog.count({ where: { action: 'wc_stock_dirty_order_confirmed_deleted', entityId: seeded.wcOrderId } }), 0)

      // IMS releases the same order again through the real recorder: new token, flag reset.
      const { Prisma } = await import('@/app/generated/prisma/client')
      const D = (v: string) => new Prisma.Decimal(v)
      const order = await rig.db.salesOrder.create({
        data: { orderNumber: `H391-${seeded.id.slice(-8)}`, status: 'ALLOCATED', currency: 'GBP', fxRateToBase: D('1'), subtotalForeign: D('1'), totalForeign: D('1'), subtotalBase: D('1'), taxBase: D('0'), totalBase: D('1') },
        select: { id: true },
      })
      try {
        await rig.db.shoppingOrderLink.create({ data: { orderId: order.id, connector: 'woocommerce', externalOrderId: seeded.wcOrderId } })
        const before = await rig.db.wcStockDirtyOrder.findUnique({ where: { id: seeded.id } })
        assert.ok(before?.deletedConfirmedAt)
        await rig.db.$transaction(async (tx) => { await rig.markWcOrderDirtyForStockGuard(tx, order.id) })
        const after = await rig.db.wcStockDirtyOrder.findUnique({ where: { id: seeded.id } })
        assert.equal(after?.deletedConfirmedAt, null, 'a re-release resets the flag')
        assert.notEqual(after?.token, before.token)
        await guardRun(rig, NOT_FOUND)
        assert.ok((await rig.db.wcStockDirtyOrder.findUnique({ where: { id: seeded.id } }))?.deletedConfirmedAt, 'flagged again from a fresh confirmation')
      } finally {
        await rig.db.shoppingOrderLink.deleteMany({ where: { orderId: order.id } })
        await rig.db.salesOrder.delete({ where: { id: order.id } }).catch(() => {})
      }
    })
  } finally {
    if (rowId) await rig.db.wcStockDirtyOrder.deleteMany({ where: { id: rowId } })
    await rig.db.$disconnect()
    await rig.pool.end()
  }
})

test('a completed snapshot needs the units acknowledgement (recorded in the audit); a cancelled one clears on the single confirm; the wrong generation and a live-returned order are handled', { skip }, async () => {
  const rig = await openRig()
  const ids: string[] = []
  let userId: string | undefined
  try {
    await withVersion(rig, async () => {
      userId = await seedUser(rig, 'ADMIN')
      const lines = [{ productId: 11, variationId: 0, sku: 'SKU-A', quantity: 3 }]
      const mk = async (status: string, version = VERSION) => {
        const wcOrderId = `8${Math.floor(Math.random() * 1e9)}`
        const row = await rig.db.wcStockDirtyOrder.create({ data: { wcOrderId, orderId: randomUUID(), token: randomUUID(), syncVersion: version, lines, lineStatus: status, deletedConfirmedAt: new Date() } })
        ids.push(row.id)
        return { id: row.id, wcOrderId }
      }
      const completed = await mk('completed')
      const refused = await rig.confirmWcDirtyOrderDeleted(rig.db, { id: completed.id, actor: ADMIN(userId) })
      assert.equal(refused.ok, false)
      assert.match(refused.ok ? '' : refused.error, /not given back/)
      assert.ok(await rig.db.wcStockDirtyOrder.findUnique({ where: { id: completed.id } }), 'row kept')
      const ok = await rig.confirmWcDirtyOrderDeleted(rig.db, { id: completed.id, actor: ADMIN(userId), acknowledgedUnitsBack: true })
      assert.equal(ok.ok, true)
      const audit = await rig.db.activityLog.findFirst({ where: { action: 'wc_stock_dirty_order_confirmed_deleted', entityId: completed.wcOrderId } })
      const meta = audit?.metadata as Record<string, unknown>
      assert.equal(meta.snapshotStatus, 'completed')
      assert.equal(meta.unitsAcknowledgedBack, true)
      assert.deepEqual((meta.snapshotLines as Array<{ sku: string; quantity: number }>).map((l) => [l.sku, l.quantity]), [['SKU-A', 3]])

      const cancelled = await mk('cancelled')
      assert.equal((await rig.confirmWcDirtyOrderDeleted(rig.db, { id: cancelled.id, actor: ADMIN(userId) })).ok, true, 'single confirm where WooCommerce gave the stock back')

      const old = await mk('cancelled', 'some-old-generation')
      const wrong = await rig.confirmWcDirtyOrderDeleted(rig.db, { id: old.id, actor: ADMIN(userId), acknowledgedUnitsBack: true })
      assert.equal(wrong.ok, false, 'an old-generation entry is refused')
      assert.ok(await rig.db.wcStockDirtyOrder.findUnique({ where: { id: old.id } }))

      // WooCommerce returns a flagged order live: the flag goes.
      const live = await mk('processing')
      const rows = await rig.loadDirtyOrdersForGuard(rig.db, VERSION)
      const liveRow = rows.find((r) => r.wcOrderId === live.wcOrderId)!
      const returned = await rig.loadWcHeldUnitsByProduct(
        { ...storeDeps(rig, NOT_FOUND), findProducts: async () => [{ id: 'p1', sku: 'SKU-A', type: 'SIMPLE', externalProductId: 11, components: [] }], fetchOrdersPage: async (p) => ('include' in p ? { data: [{ id: Number(live.wcOrderId), status: 'processing', line_items: [{ product_id: 11, variation_id: 0, quantity: 3, sku: 'SKU-A' }] }], totalItems: null } : { data: [], totalItems: 0 }) },
        BOUND, [{ wcOrderId: live.wcOrderId, snapshot: null, deletedConfirmed: true }],
      )
      assert.ok(returned.ok)
      await rig.commitDirtyOrderOutcome(rig.db, VERSION, { tokenOf: new Map([[liveRow.wcOrderId, liveRow.token]]), settled: returned.settledDirtyWcOrderIds, refreshed: returned.refreshedDirty, deletedFlagCleared: returned.deletedFlagClearedDirty, byIdAsked: returned.byIdAskedDirty })
      const kept = await rig.db.wcStockDirtyOrder.findUnique({ where: { id: live.id } })
      assert.ok(kept, 'a live held order stays on the list')
      assert.equal(kept.deletedConfirmedAt, null, 'flag cleared when Woo returns the order')
      await rig.db.activityLog.deleteMany({ where: { entityId: { in: [completed.wcOrderId, cancelled.wcOrderId] } } })
    })
  } finally {
    await rig.db.wcStockDirtyOrder.deleteMany({ where: { id: { in: ids } } })
    if (userId) await rig.db.user.deleteMany({ where: { id: userId } }).catch(() => {})
    await rig.db.$disconnect()
    await rig.pool.end()
  }
})
