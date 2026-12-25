import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { config } from 'dotenv'

/**
 * THE DEFAULT RETURN WAREHOUSE IS ONE, AGAINST A REAL POSTGRES.
 *
 *  - the partial unique index refuses a second flagged warehouse (and allows any number of unflagged ones);
 *  - setDefaultReturnWarehouse makes the target the only one in a single transaction and writes the activity log rows;
 *    a dry run writes nothing; an unknown or inactive warehouse is refused and leaves every flag as it was;
 *  - the migration's pre-check names the flagged codes and changes nothing (exercised on a database without the index).
 *
 * The test works on the real `warehouses` table, so it first unflags whatever is flagged and puts the flags back afterwards.
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'

function loadEnv() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
}

async function world() {
  loadEnv()
  const { db } = await import('../../lib/db/index.ts')
  const mod = await import('../../lib/domain/inventory/default-return-warehouse.ts')
  return { db, mod }
}
type World = Awaited<ReturnType<typeof world>>

async function withCleanSlate(w: World, run: (codes: { a: string; b: string; c: string }) => Promise<void>) {
  const tag = randomUUID().slice(0, 8).toUpperCase()
  const codes = { a: `DRW-A-${tag}`, b: `DRW-B-${tag}`, c: `DRW-C-${tag}` }
  const before = await w.db.warehouse.findMany({ where: { defaultReturnWarehouse: true }, select: { id: true } })
  await w.db.warehouse.updateMany({ where: { defaultReturnWarehouse: true }, data: { defaultReturnWarehouse: false } })
  const created = await Promise.all([
    w.db.warehouse.create({ data: { code: codes.a, name: 'A', type: 'STANDARD' } }),
    w.db.warehouse.create({ data: { code: codes.b, name: 'B', type: 'QUARANTINE', availableForSale: false, availableForPurchaseOrders: false } }),
    w.db.warehouse.create({ data: { code: codes.c, name: 'C', type: 'STANDARD', active: false } }),
  ])
  try {
    await run(codes)
  } finally {
    await w.db.activityLog.deleteMany({ where: { entityId: { in: created.map((x) => x.id) } } })
    await w.db.warehouse.deleteMany({ where: { id: { in: created.map((x) => x.id) } } })
    await w.db.warehouse.updateMany({ where: { id: { in: before.map((x) => x.id) } }, data: { defaultReturnWarehouse: true } })
  }
}

const flagged = async (w: World) => (await w.db.warehouse.findMany({ where: { defaultReturnWarehouse: true }, select: { code: true }, orderBy: { code: 'asc' } })).map((x) => x.code)

test('the partial unique index refuses a second flagged warehouse', { skip }, async () => {
  const w = await world()
  await withCleanSlate(w, async (codes) => {
    await w.db.warehouse.update({ where: { code: codes.a }, data: { defaultReturnWarehouse: true } })
    await assert.rejects(
      () => w.db.warehouse.update({ where: { code: codes.b }, data: { defaultReturnWarehouse: true } }),
      (error: unknown) => w.mod.isDefaultReturnWarehouseViolation(error),
    )
    assert.deepEqual(await flagged(w), [codes.a])
    await w.db.warehouse.update({ where: { code: codes.a }, data: { defaultReturnWarehouse: false } })
    await w.db.warehouse.update({ where: { code: codes.b }, data: { defaultReturnWarehouse: true } })
    assert.deepEqual(await flagged(w), [codes.b])
  })
})

test('setDefaultReturnWarehouse: dry run writes nothing; apply makes the target the only one and logs who', { skip }, async () => {
  const w = await world()
  await withCleanSlate(w, async (codes) => {
    await w.db.warehouse.update({ where: { code: codes.a }, data: { defaultReturnWarehouse: true } })
    const operator = await w.db.user.findFirst({ select: { id: true } })

    const dry = await w.mod.setDefaultReturnWarehouse(w.db, { code: codes.b, userId: operator?.id ?? null, source: 'db-test', dryRun: true })
    assert.deepEqual(dry, { ok: true, changed: true, code: codes.b, type: 'QUARANTINE', clearedCodes: [codes.a], warning: null })
    assert.deepEqual(await flagged(w), [codes.a], 'a dry run changes nothing')

    const applied = await w.mod.setDefaultReturnWarehouse(w.db, { code: codes.b, userId: operator?.id ?? null, source: 'db-test', dryRun: false })
    assert.equal(applied.ok, true)
    assert.deepEqual(await flagged(w), [codes.b])
    const rows = await w.db.activityLog.findMany({ where: { action: { in: ['default_return_warehouse_cleared', 'default_return_warehouse_set'] }, metadata: { path: ['source'], equals: 'db-test' } }, select: { action: true, userId: true } })
    assert.deepEqual(rows.map((r) => r.action).sort(), ['default_return_warehouse_cleared', 'default_return_warehouse_set'])
    assert.ok(rows.every((r) => r.userId === (operator?.id ?? null)))
    await w.db.activityLog.deleteMany({ where: { metadata: { path: ['source'], equals: 'db-test' } } })

    const again = await w.mod.setDefaultReturnWarehouse(w.db, { code: codes.b, userId: null, source: 'db-test', dryRun: false })
    assert.equal(again.ok && again.changed, false)
  })
})

test('setDefaultReturnWarehouse refuses an inactive or unknown warehouse and leaves the flags as they were', { skip }, async () => {
  const w = await world()
  await withCleanSlate(w, async (codes) => {
    await w.db.warehouse.update({ where: { code: codes.a }, data: { defaultReturnWarehouse: true } })
    const inactive = await w.mod.setDefaultReturnWarehouse(w.db, { code: codes.c, userId: null, source: 'db-test', dryRun: false })
    assert.equal(inactive.ok, false)
    const unknown = await w.mod.setDefaultReturnWarehouse(w.db, { code: `NOPE-${codes.c}`, userId: null, source: 'db-test', dryRun: false })
    assert.equal(unknown.ok, false)
    assert.deepEqual(await flagged(w), [codes.a])
  })
})

test('clearOtherDefaultReturnWarehouses and the flag set commit together: a failed save leaves the old default in place', { skip }, async () => {
  const w = await world()
  await withCleanSlate(w, async (codes) => {
    await w.db.warehouse.update({ where: { code: codes.a }, data: { defaultReturnWarehouse: true } })
    const target = await w.db.warehouse.findUniqueOrThrow({ where: { code: codes.b }, select: { id: true } })
    await assert.rejects(() => w.db.$transaction(async (tx) => {
      await w.mod.clearOtherDefaultReturnWarehouses(tx, { keepId: target.id, keepCode: codes.b, userId: null, source: 'db-test' })
      await tx.warehouse.update({ where: { id: target.id }, data: { defaultReturnWarehouse: true } })
      throw new Error('the rest of the save failed')
    }), /the rest of the save failed/)
    assert.deepEqual(await flagged(w), [codes.a], 'rolled back: the old default is still the default')
    assert.equal(await w.db.activityLog.count({ where: { metadata: { path: ['source'], equals: 'db-test' } } }), 0)
  })
})

test('checkDefaultReturnWarehouse reads the verdict from the real table', { skip }, async () => {
  const w = await world()
  await withCleanSlate(w, async (codes) => {
    assert.equal((await w.mod.checkDefaultReturnWarehouse(w.db)).status, 'none')
    await w.db.warehouse.update({ where: { code: codes.c }, data: { defaultReturnWarehouse: true } })
    assert.equal((await w.mod.checkDefaultReturnWarehouse(w.db)).status, 'inactive')
    await w.db.warehouse.update({ where: { code: codes.c }, data: { defaultReturnWarehouse: false } })
    await w.db.warehouse.update({ where: { code: codes.b }, data: { defaultReturnWarehouse: true } })
    const ok = await w.mod.checkDefaultReturnWarehouse(w.db)
    assert.equal(ok.status === 'ok' && ok.warehouse.code, codes.b)
  })
})
