import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified (o3d-yvn8)
import assert from 'node:assert/strict'
import test, { after, mock } from 'node:test'
import { randomUUID } from 'node:crypto'
import { config } from 'dotenv'
import * as realRegistryNs from '@/lib/connectors/wms/registry'
import * as realInFlightNs from '@/lib/connectors/mintsoft/sync/in-flight-dispatch'
import * as realAccountingNs from '@/lib/accounting'
import { normalizeMintsoftStockLevels } from '@/lib/connectors/mintsoft/api/normalizers'
import { mintsoftAlignDownIdempotencyToken } from '@/lib/connectors/mintsoft/sync/stock-sync-helpers'
import { PROBE_ROWS } from '@/tests/helpers/mintsoft-stock-probe-rows'

/**
 * Align-down on a confirmed ALIGN_TO_WMS binding BOOKS the write-off. The idempotency token it passes to
 * applyStockAdjustment used to contain ':' which manualStockAdjustmentMovementKey refuses, so every SKU
 * logged "token contains invalid characters", the sync ended PARTIAL and IMS stock never moved.
 * The real runStockSyncForBinding runs on a real PostgreSQL; only the Mintsoft transport is a double.
 */
const RUN = process.env.RUN_DB_CONCURRENCY_TESTS === '1'
const SKIP = { skip: !RUN && 'set RUN_DB_CONCURRENCY_TESTS=1' } as const

mock.module('@/lib/auth/server', {
  namedExports: {
    requirePermission: async () => ({ user: { id: 'test-user', role: 'ADMIN' } }),
    requireInternalUser: async () => ({ user: { id: 'test-user', role: 'ADMIN' } }),
  },
})
mock.module('next/cache', { namedExports: { revalidatePath: () => {}, revalidateTag: () => {} } })
const activityActions: string[] = []
mock.module('@/lib/activity-log', { namedExports: { logActivity: async (row: { action?: string }) => { if (row?.action) activityActions.push(row.action) }, logActivityInTransaction: async () => {}, redactActivityLogText: (v: unknown) => v } })
mock.module('@/lib/shopping', { namedExports: { enqueueStockSync: async () => {} } })
const notifications: Array<{ userId: string; title: string; message: string }> = []
mock.module('@/lib/notifications', { namedExports: { notify: async (n: { userId: string; title: string; message: string }) => { notifications.push(n) } } })

// LOW-3 seam: right after the PLAN of the next align-down for `sku` has read its inputs, a reservation lands (as a concurrent order would), so
// only the under-lock re-check can see it. The pre-pass and the plan each make one non-transactional call; the under-lock re-check is the tx one.
// Post-pre-pass seam: after the pre-pass's FIRST non-transactional read for `productId`, the order holding it (unlinked) is removed, so the later plan sees it released.
const releaseAfterPrePass: { productId: string | null; orderId: string | null; calls: number } = { productId: null, orderId: null, calls: 0 }
// Lease seam: records the RUNNING job's heartbeatAt at every non-transactional in-flight read, and pushes Date.now forward so the heartbeat interval has passed.
const heartbeatWatch: { warehouseId: string | null; seen: Array<string | null>; advanceMs: number } = { warehouseId: null, seen: [], advanceMs: 0 }
const realDateNow = Date.now.bind(Date)
Date.now = () => realDateNow() + heartbeatWatch.advanceMs
const reserveAfterPlan: { productId: string | null; warehouseId: string | null; calls: number } = { productId: null, warehouseId: null, calls: 0 }
// LOW-4 seam: an accounting system is connected, posts inventory adjustments, and has NO inventory account mapped.
const accountingOverride: { noInventoryAccount: boolean } = { noInventoryAccount: false }
{
mock.module('@/lib/connectors/mintsoft/sync/in-flight-dispatch', {
  namedExports: {
    ...realInFlightNs,
    loadInFlightDispatch: async (...args: Parameters<typeof realInFlightNs.loadInFlightDispatch>) => {
      const result = await realInFlightNs.loadInFlightDispatch(...args)
      const input = args[1]
      const { db } = await import('@/lib/db')
      if (releaseAfterPrePass.productId === input.productId && args[0] === db) {
        releaseAfterPrePass.calls += 1
        if (releaseAfterPrePass.calls === 1) await db.orderAllocation.deleteMany({ where: { orderId: releaseAfterPrePass.orderId! } })
      }
      if (heartbeatWatch.warehouseId === input.warehouseId && args[0] === db) {
        const running = await db.wmsSyncJob.findFirst({ where: { warehouseId: input.warehouseId, status: 'RUNNING' }, select: { summary: true } })
        heartbeatWatch.seen.push(((running?.summary ?? null) as { heartbeatAt?: string } | null)?.heartbeatAt ?? null)
        heartbeatWatch.advanceMs += 31_000
      }
      if (reserveAfterPlan.productId === input.productId && args[0] === db) {
        reserveAfterPlan.calls += 1
        if (reserveAfterPlan.calls === 2) {
          const key = { productId_warehouseId: { productId: input.productId, warehouseId: input.warehouseId } }
          const level = await db.stockLevel.findUniqueOrThrow({ where: key })
          await db.stockLevel.update({ where: key, data: { reservedQty: level.quantity } }) // everything on hand is now reserved
        }
      }
      return result
    },
  },
})

mock.module('@/lib/accounting', {
  namedExports: {
    ...realAccountingNs,
    getAccountingSettings: async () => {
      const real = await realAccountingNs.getAccountingSettings()
      return accountingOverride.noInventoryAccount ? { ...real, connector: 'xero' as never, inventoryAccount: null } : real
    },
    accountingPostingVerdictForChart: async (...args: Parameters<typeof realAccountingNs.accountingPostingVerdictForChart>) => (
      accountingOverride.noInventoryAccount ? ({ verdict: 'post', connector: 'xero' } as never) : realAccountingNs.accountingPostingVerdictForChart(...args)
    ),
  },
})
}

let responseBody: unknown = []
const connectorDouble = { id: 'mintsoft', fetchStockLevels: async () => normalizeMintsoftStockLevels(responseBody) }
mock.module('@/lib/connectors/wms/registry', {
  namedExports: { ...realRegistryNs, getWmsConnector: () => connectorDouble },
})

function loadEnv() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_CONCURRENCY_TESTS=1')
}

test('token shape: only characters the movement key accepts, stable per job+product, distinct across them', () => {
  const t = mintsoftAlignDownIdempotencyToken('job1', 'prod1')
  assert.match(t, /^[A-Za-z0-9._-]+$/)
  assert.equal(t, mintsoftAlignDownIdempotencyToken('job1', 'prod1'))
  assert.notEqual(t, mintsoftAlignDownIdempotencyToken('job2', 'prod1'))
  assert.notEqual(t, mintsoftAlignDownIdempotencyToken('job1', 'prod2'))
  const odd = mintsoftAlignDownIdempotencyToken('a:b', 'p/q')
  assert.match(odd, /^[A-Za-z0-9._-]+$/)
  assert.notEqual(odd, mintsoftAlignDownIdempotencyToken('a-b', 'p-q'))
  assert.notEqual(mintsoftAlignDownIdempotencyToken('a:b', 'x'), mintsoftAlignDownIdempotencyToken('a/b', 'x'))
})

// The tier's guard refuses a database that holds a `users` row, and it is checked as each file loads: this file's recipients must not outlive it.
const createdUserIds: string[] = []
after(async () => {
  if (createdUserIds.length === 0) return
  const { db } = await import('@/lib/db')
  await db.user.deleteMany({ where: { id: { in: createdUserIds } } })
})

const PERMISSIVE_BREAKER = { alignDownMaxSkus: 1000, alignDownMaxPercent: 100, alignDownMaxValue: 1_000_000 }
const CRON_KEY = 'cron_mintsoft_stock_sync_enabled'

/** A confirmed ALIGN_TO_WMS binding over the five probe SKUs, IMS holding two units more than Mintsoft for each (so every SKU wants a 2-unit, 20-value write-off). */
// percentDelta 101: the zero-stock probe SKU is a 100% delta and the check is inclusive, so 101 keeps every SKU inside the per-SKU cap.
async function seed(thresholds: Record<string, number>, opts: { syncFrequencyMinutes?: number; unconfirmed?: boolean } = {}) {
  loadEnv()
  const { db } = await import('@/lib/db')
  const uid = randomUUID().replace(/-/g, '')
  const warehouse = await db.warehouse.create({ data: { code: `${uid}-ad`, name: 'align-down wh', type: 'STANDARD' }, select: { id: true } })
  const connection = await db.wmsConnection.create({ data: { connector: 'mintsoft', label: `${uid}-ad`, active: true }, select: { id: true } })
  const reason = await db.adjustmentReason.create({ data: { name: `align-down ${uid}`, accountCode: '5150', active: true }, select: { id: true } })
  const user = await db.user.create({ data: { email: `${uid}@align-down.test`, name: 'align-down recipient', role: 'ADMIN', active: true, passwordHash: 'x' }, select: { id: true } })
  createdUserIds.push(user.id)
  const binding = await db.externalWmsBinding.create({
    data: {
      connectionId: connection.id, warehouseId: warehouse.id, connector: 'mintsoft', externalWarehouseId: `ext-${uid}`, active: true,
      stockSyncMode: 'ALIGN_TO_WMS', alignmentConfirmedAt: opts.unconfirmed ? null : new Date(), alignDownReasonId: reason.id, discrepancyThresholds: thresholds,
      reportRecipients: [`${uid}@align-down.test`], ...(opts.syncFrequencyMinutes ? { syncFrequencyMinutes: opts.syncFrequencyMinutes } : {}),
    },
    select: { id: true },
  })
  const rows = PROBE_ROWS.map((row) => ({ ...row, SKU: `${uid}-${row.SKU}` }))
  const productIds: Record<string, string> = {}
  for (const row of rows) {
    const product = await db.product.create({ data: { sku: row.SKU, name: `ad ${row.SKU}`, type: 'SIMPLE', countryOfOrigin: 'CN' }, select: { id: true } })
    productIds[row.SKU] = product.id
    const qty = String(row.TotalStockLevel + 2)
    await db.stockLevel.create({ data: { productId: product.id, warehouseId: warehouse.id, quantity: qty, reservedQty: '0' } })
    await db.costLayer.create({ data: { productId: product.id, warehouseId: warehouse.id, receivedQty: qty, remainingQty: qty, unitCostBase: '10' } })
  }
  responseBody = rows
  return { db, uid, warehouse, binding, reason, userId: user.id, rows, productIds }
}
type Seeded = Awaited<ReturnType<typeof seed>>

async function withCronOff(fn: () => Promise<void>) {
  const { db } = await import('@/lib/db')
  const saved = await db.setting.findUnique({ where: { key: CRON_KEY } })
  await db.setting.upsert({ where: { key: CRON_KEY }, create: { key: CRON_KEY, value: 'false' }, update: { value: 'false' } })
  try { await fn() } finally {
    if (saved) await db.setting.update({ where: { key: CRON_KEY }, data: { value: saved.value } })
    else await db.setting.deleteMany({ where: { key: CRON_KEY } })
  }
}
const SCHEDULE_KEY = 'cron_mintsoft_stock_sync_schedule'
async function withCronSchedule(value: string, fn: () => Promise<void>) {
  const { db } = await import('@/lib/db')
  const saved = await db.setting.findUnique({ where: { key: SCHEDULE_KEY } })
  await db.setting.upsert({ where: { key: SCHEDULE_KEY }, create: { key: SCHEDULE_KEY, value }, update: { value } })
  try { await fn() } finally {
    if (saved) await db.setting.update({ where: { key: SCHEDULE_KEY }, data: { value: saved.value } })
    else await db.setting.deleteMany({ where: { key: SCHEDULE_KEY } })
  }
}
const ENABLED_KEY = 'cron_mintsoft_stock_sync_enabled'
/** The stock-sync cron setting ON (the schedule only counts while the cron is on) for the duration of `fn`; the outer withCronOff restores it. */
async function withCronOn(fn: () => Promise<void>) {
  const { db } = await import('@/lib/db')
  await db.setting.upsert({ where: { key: ENABLED_KEY }, create: { key: ENABLED_KEY, value: 'true' }, update: { value: 'true' } })
  await fn()
}
async function lastJob(t: { db: Awaited<ReturnType<typeof seed>>['db']; warehouse: { id: string } }) {
  return t.db.wmsSyncJob.findFirstOrThrow({ where: { warehouseId: t.warehouse.id }, orderBy: [{ startedAt: 'desc' }, { id: 'desc' }] })
}
async function run(bindingId: string) {
  const { runStockSyncForBinding } = await import('@/lib/connectors/mintsoft/sync/stock-sync')
  return runStockSyncForBinding(bindingId, 'manual')
}
async function qty(t: Seeded, sku: string) {
  return Number((await t.db.stockLevel.findFirstOrThrow({ where: { productId: t.productIds[sku], warehouseId: t.warehouse.id } })).quantity)
}
const writeOffs = (t: Seeded) => t.db.stockMovement.count({ where: { fromWarehouseId: t.warehouse.id, referenceType: 'WmsSyncJob' } })
async function assertNothingBooked(t: Seeded, label: string) {
  assert.equal(await writeOffs(t), 0, `${label}: no write-off movement`)
  for (const row of t.rows) assert.equal(await qty(t, row.SKU), row.TotalStockLevel + 2, `${label}: ${row.SKU} untouched`)
}
async function discrepancyMessages(t: Seeded) {
  const rows = await t.db.wmsStockDiscrepancy.findMany({ where: { warehouseId: t.warehouse.id, status: 'OPEN', category: 'QTY_MISMATCH' }, select: { message: true } })
  return rows.map((r) => r.message ?? '')
}

test('a confirmed ALIGN_TO_WMS binding books the align-down write-off on the second run (the arming run books nothing), and a replay of the same job+product books nothing more', SKIP, async () => {
  const t = await seed({ absoluteDelta: 5, percentDelta: 101, ...PERMISSIVE_BREAKER })
  const { db, rows, productIds, warehouse, reason } = t
  const { applyStockAdjustment } = await import('@/lib/domain/inventory/stock-adjustment-apply')
  await withCronOff(async () => {
    const first = await run(t.binding.id) // arms
    assert.equal(first.status, 'SUCCEEDED', String(first.skippedReason))
    await assertNothingBooked(t, 'arming run') // the arming run must not book anything
    assert.equal((await discrepancyMessages(t)).length, rows.length, 'the arming run recorded every delta as an open discrepancy')
    const second = await run(t.binding.id) // writes off
    assert.equal(second.status, 'SUCCEEDED', `status ${second.status}: ${String(second.skippedReason)}`)

    for (const row of rows) {
      const level = await db.stockLevel.findFirstOrThrow({ where: { productId: productIds[row.SKU], warehouseId: warehouse.id } })
      assert.equal(Number(level.quantity), row.TotalStockLevel, `${row.SKU} aligned down to the Mintsoft on-hand`)
    }
    const movements = await db.stockMovement.findMany({ where: { fromWarehouseId: warehouse.id, referenceType: 'WmsSyncJob' } })
    assert.equal(movements.length, rows.length, 'one write-off per SKU')
    for (const m of movements) {
      assert.match(m.idempotencyKey ?? '', /^[A-Za-z0-9._:-]+$/)
      assert.match(m.idempotencyKey ?? '', /mintsoft-align-down\./)
      assert.equal(Number(m.qty), 2)
    }
    // Replay: the same job + product with the same payload resolves to the existing movement and writes nothing.
    const target = movements[0]
    const wmsOf = (productId: string) => rows.find((r) => productIds[r.SKU] === productId)!.TotalStockLevel
    const stockBefore = await db.stockLevel.findFirstOrThrow({ where: { productId: target.productId, warehouseId: warehouse.id } })
    const replay = await db.$transaction((tx) => applyStockAdjustment({
      tx,
      productId: target.productId,
      warehouseId: warehouse.id,
      qty: -Number(target.qty),
      reasonId: reason.id,
      note: `Mintsoft Align To WMS: aligned down from ${wmsOf(target.productId) + 2} to ${wmsOf(target.productId)}`,
      referenceType: 'WmsSyncJob',
      referenceId: target.referenceId!,
      idempotencyToken: mintsoftAlignDownIdempotencyToken(target.referenceId!, target.productId),
    }))
    assert.equal(replay.movementId, target.id, 'replay returns the original movement')
    assert.equal(await db.stockMovement.count({ where: { fromWarehouseId: warehouse.id, referenceType: 'WmsSyncJob' } }), rows.length)
    const stockAfter = await db.stockLevel.findFirstOrThrow({ where: { productId: target.productId, warehouseId: warehouse.id } })
    assert.equal(Number(stockAfter.quantity), Number(stockBefore.quantity), 'replay did not move stock again')
  })
})

test('the per-run circuit breaker holds EVERY align-down and notifies, whichever limit trips (count, percent, value), and the held run books nothing', SKIP, async () => {
  const cases: Array<[string, Record<string, number>, RegExp]> = [
    ['count', { ...PERMISSIVE_BREAKER, alignDownMaxSkus: 4 }, /5 SKUs would be written off \(limit 4\)/],
    ['percent', { ...PERMISSIVE_BREAKER, alignDownMaxPercent: 80 }, /\(100\.0%\) would be written off \(limit 80%\)/],
    ['value', { ...PERMISSIVE_BREAKER, alignDownMaxValue: 99 }, /write-off value would be 100\.00 \(limit 99\)/],
    ['defaults (10 SKUs / 10% / 500 when unset)', {}, /\(100\.0%\) would be written off \(limit 10%\)/],
  ]
  for (const [label, limits, expected] of cases) {
    const t = await seed({ absoluteDelta: 5, percentDelta: 101, ...limits })
    await withCronOff(async () => {
      notifications.length = 0
      await run(t.binding.id) // arms
      const second = await run(t.binding.id) // would write off, the breaker holds it
      assert.equal(second.status, 'SUCCEEDED', `${label}: ${String(second.skippedReason)}`)
      await assertNothingBooked(t, label)
      const messages = await discrepancyMessages(t)
      assert.equal(messages.length, t.rows.length, `${label}: every SKU stays an open discrepancy`)
      for (const message of messages) assert.match(message, expected, `${label}: the hold names the limit`)
      const mine = notifications.filter((n) => n.userId === t.userId && /circuit breaker/.test(n.title))
      assert.equal(mine.length, 1, `${label}: the recipients are notified once (the second run)`)
      assert.match(mine[0]!.message, expected)
      const job = await t.db.wmsSyncJob.findFirstOrThrow({ where: { warehouseId: t.warehouse.id }, orderBy: { startedAt: 'desc' } })
      assert.equal((job.summary as { alignDownBreaker?: { tripped: boolean } } | null)?.alignDownBreaker?.tripped, true, `${label}: the job summary records the trip`)
    })
  }
})

test('align-down needs BOTH per-SKU thresholds: either alone books nothing and the hold says so', SKIP, async () => {
  for (const thresholds of [{ absoluteDelta: 5 }, { percentDelta: 101 }] as Array<Record<string, number>>) {
    const t = await seed({ ...thresholds, ...PERMISSIVE_BREAKER })
    await withCronOff(async () => {
      await run(t.binding.id)
      await run(t.binding.id)
      await assertNothingBooked(t, JSON.stringify(thresholds))
      for (const message of await discrepancyMessages(t)) assert.match(message, /needs BOTH discrepancy thresholds/)
    })
  }
})

test('an open allocated order with no IMS push link (a woo-mintsoft bridge order) holds that product only, as a hold not an error, until it is linked', SKIP, async () => {
  const t = await seed({ absoluteDelta: 5, percentDelta: 101, ...PERMISSIVE_BREAKER })
  const held = t.rows[0]!
  const id = `${t.uid}ORD`
  await t.db.salesOrder.create({
    data: {
      id, orderNumber: `IMSTEST-${id}`, status: 'PACKING', currency: 'GBP', subtotalForeign: 10, totalForeign: 10, subtotalBase: 10, totalBase: 10,
      lines: { create: [{ id: `${id}L`, productId: t.productIds[held.SKU], sku: held.SKU, description: held.SKU, qty: 1, unitPriceForeign: 1, unitPriceBase: 1, totalForeign: 1, totalBase: 1, cogsBase: 0 }] },
    },
  })
  await t.db.orderAllocation.create({ data: { orderId: id, lineId: `${id}L`, productId: t.productIds[held.SKU], warehouseId: t.warehouse.id, qty: '1' } })
  await withCronOff(async () => {
    await run(t.binding.id)
    const second = await run(t.binding.id)
    assert.equal(second.status, 'SUCCEEDED', `a hold, not an error: ${String(second.skippedReason)}`)
    assert.equal(await qty(t, held.SKU), held.TotalStockLevel + 2, 'the product with an unlinked open order is not written off')
    for (const row of t.rows.slice(1)) assert.equal(await qty(t, row.SKU), row.TotalStockLevel, `${row.SKU} is written off`)
    assert.ok((await discrepancyMessages(t)).some((m) => /no IMS push link to Mintsoft/.test(m) && m.includes(held.SKU)), 'the hold names the reason')
    const job = await t.db.wmsSyncJob.findFirstOrThrow({ where: { warehouseId: t.warehouse.id }, orderBy: { startedAt: 'desc' } })
    assert.equal(job.errors, 0, 'no error counted')
    // Once the order is linked to a push (and its WMS status is fresh and not despatched) the product is released.
    await t.db.wmsOrderPushLink.create({ data: { orderId: id, connector: 'mintsoft', state: 'SYNCED', externalOrderId: `ext-${id}`, externalOrderNumber: `MS-${id}` } })
    await t.db.wmsOrderStatusSnapshot.create({ data: { orderId: id, connector: 'mintsoft', connectorLabel: 'Mintsoft', externalOrderId: `ext-${id}`, externalOrderNumber: `MS-${id}`, status: 'NEW', statusLabel: 'NEW', fetchedAt: new Date() } })
    await run(t.binding.id)
    assert.equal(await qty(t, held.SKU), held.TotalStockLevel, 'released once the order is linked')
  })
})

test('stale persistence evidence re-arms instead of writing off: an OPEN discrepancy older than the previous run is not "the same delta twice"', SKIP, async () => {
  const t = await seed({ absoluteDelta: 5, percentDelta: 101, ...PERMISSIVE_BREAKER }, { syncFrequencyMinutes: 60 })
  await withCronOff(async () => {
    await run(t.binding.id) // arms
    const threeHoursAgo = new Date(Date.now() - 3 * 3_600_000)
    await t.db.wmsStockDiscrepancy.updateMany({ where: { warehouseId: t.warehouse.id }, data: { lastSeenAt: threeHoursAgo } })
    await run(t.binding.id)
    await assertNothingBooked(t, 'stale evidence')
    for (const message of await discrepancyMessages(t)) assert.match(message, /Re-armed/)
    await run(t.binding.id) // the previous sighting is fresh again
    for (const row of t.rows) assert.equal(await qty(t, row.SKU), row.TotalStockLevel, `${row.SKU} written off once re-armed`)
  })
})

test('an IGNORED discrepancy holds align-down for that product only', SKIP, async () => {
  const t = await seed({ absoluteDelta: 5, percentDelta: 101, ...PERMISSIVE_BREAKER })
  const ignored = t.rows[1]!
  await withCronOff(async () => {
    await run(t.binding.id)
    await t.db.wmsStockDiscrepancy.updateMany({ where: { warehouseId: t.warehouse.id, productId: t.productIds[ignored.SKU] }, data: { status: 'IGNORED' } })
    await run(t.binding.id)
    await run(t.binding.id)
    assert.equal(await qty(t, ignored.SKU), ignored.TotalStockLevel + 2, 'the ignored product is left alone')
    for (const row of t.rows.filter((r) => r !== ignored)) assert.equal(await qty(t, row.SKU), row.TotalStockLevel, `${row.SKU} written off`)
    assert.ok((await discrepancyMessages(t)).some((m) => /marked a discrepancy for this product as ignored/.test(m)))
  })
})

test('a reservation that lands after planning is caught under the lock: a clean hold, not a PARTIAL run with an error', SKIP, async () => {
  const t = await seed({ absoluteDelta: 5, percentDelta: 101, ...PERMISSIVE_BREAKER })
  const target = t.rows[2]!
  await withCronOff(async () => {
    await run(t.binding.id) // arms
    reserveAfterPlan.productId = t.productIds[target.SKU]!
    reserveAfterPlan.warehouseId = t.warehouse.id
    reserveAfterPlan.calls = 0
    try {
      const second = await run(t.binding.id)
      const errs = await t.db.wmsSyncLog.findMany({ where: { job: { warehouseId: t.warehouse.id }, action: 'error' }, select: { reason: true } })
      assert.equal(second.status, 'SUCCEEDED', `a hold, not an error: ${errs.map((e) => e.reason).join(' | ')}`)
    } finally { reserveAfterPlan.productId = null }
    const job = await t.db.wmsSyncJob.findFirstOrThrow({ where: { warehouseId: t.warehouse.id }, orderBy: { startedAt: 'desc' } })
    assert.equal(job.errors, 0)
    assert.equal(await qty(t, target.SKU), target.TotalStockLevel + 2, 'the reserved product is not written off')
    for (const row of t.rows.filter((r) => r !== target)) assert.equal(await qty(t, row.SKU), row.TotalStockLevel, `${row.SKU} written off`)
  })
})

test('no inventory account mapped (accounting connected) holds align-down even with the cost-required switch off', SKIP, async () => {
  const t = await seed({ absoluteDelta: 5, percentDelta: 101, ...PERMISSIVE_BREAKER })
  await withCronOff(async () => {
    accountingOverride.noInventoryAccount = true
    try {
      await run(t.binding.id)
      await run(t.binding.id)
      await assertNothingBooked(t, 'no inventory account')
      for (const message of await discrepancyMessages(t)) assert.match(message, /no inventory account is mapped/)
    } finally { accountingOverride.noInventoryAccount = false }
  })
})

test('cadence: the sighting only has to come from the immediately previous completed run, whatever the wall-clock gap (hourly cron at freq 60 ~120 min, freq 15)', SKIP, async () => {
  for (const [freq, gapMinutes] of [[60, 121], [15, 61], [15, 30]] as const) {
    const t = await seed({ absoluteDelta: 5, percentDelta: 101, ...PERMISSIVE_BREAKER }, { syncFrequencyMinutes: freq })
    await withCronOff(async () => {
      await run(t.binding.id) // arms
      await assertNothingBooked(t, `arming (freq ${freq})`)
      // age the previous run and its sightings together, as a real gap would
      const shift = (d: Date) => new Date(d.getTime() - gapMinutes * 60_000)
      for (const j of await t.db.wmsSyncJob.findMany({ where: { warehouseId: t.warehouse.id } })) await t.db.wmsSyncJob.update({ where: { id: j.id }, data: { startedAt: shift(j.startedAt), finishedAt: j.finishedAt ? shift(j.finishedAt) : null } })
      for (const d of await t.db.wmsStockDiscrepancy.findMany({ where: { warehouseId: t.warehouse.id } })) await t.db.wmsStockDiscrepancy.update({ where: { id: d.id }, data: { lastSeenAt: shift(d.lastSeenAt) } })
      await run(t.binding.id)
      for (const row of t.rows) assert.equal(await qty(t, row.SKU), row.TotalStockLevel, `freq ${freq}, gap ${gapMinutes}: ${row.SKU} written off on the second run`)
    })
  }
})

test('cadence: a failed run between the arming run and this one re-arms, and the run after fires', SKIP, async () => {
  const t = await seed({ absoluteDelta: 5, percentDelta: 101, ...PERMISSIVE_BREAKER })
  await withCronOff(async () => {
    await run(t.binding.id) // arms
    await t.db.wmsSyncJob.create({ data: { connector: 'mintsoft', type: 'STOCK_SYNC', status: 'FAILED', warehouseId: t.warehouse.id, startedAt: new Date(), finishedAt: new Date() } })
    await new Promise((resolve) => setTimeout(resolve, 20))
    await run(t.binding.id)
    await assertNothingBooked(t, 'run after a failed run')
    for (const message of await discrepancyMessages(t)) assert.match(message, /Re-armed/)
    await run(t.binding.id)
    for (const row of t.rows) assert.equal(await qty(t, row.SKU), row.TotalStockLevel, `${row.SKU} written off once consecutive runs saw it`)
  })
})

test('breaker notification is on state change only: a 3rd identical tripped run sends nothing new; changed limits notify again', SKIP, async () => {
  const t = await seed({ absoluteDelta: 5, percentDelta: 101, ...PERMISSIVE_BREAKER, alignDownMaxSkus: 4 })
  const mine = () => notifications.filter((n) => n.userId === t.userId && /circuit breaker/.test(n.title)).length
  await withCronOff(async () => {
    notifications.length = 0
    await run(t.binding.id) // arms
    await run(t.binding.id) // trips: notifies
    assert.equal(mine(), 1)
    await run(t.binding.id) // same trip again
    await run(t.binding.id)
    assert.equal(mine(), 1, 'an unchanged trip does not notify again')
    const job = await t.db.wmsSyncJob.findFirstOrThrow({ where: { warehouseId: t.warehouse.id }, orderBy: { startedAt: 'desc' } })
    assert.equal((job.summary as { alignDownBreaker?: { tripped: boolean } } | null)?.alignDownBreaker?.tripped, true, 'still recorded on every run')
    await assertNothingBooked(t, 'held runs')
    await t.db.externalWmsBinding.update({ where: { id: t.binding.id }, data: { discrepancyThresholds: { absoluteDelta: 5, percentDelta: 101, ...PERMISSIVE_BREAKER, alignDownMaxSkus: 3 } } })
    await run(t.binding.id)
    assert.equal(mine(), 2, 'changed limits are a state change')
  })
})

test('dry run trips, then confirm: the first LIVE trip notifies (a dry run never did), the next identical live trip is silent, and clearing notifies once', SKIP, async () => {
  const t = await seed({ absoluteDelta: 5, percentDelta: 101, ...PERMISSIVE_BREAKER, alignDownMaxSkus: 4 }, { unconfirmed: true })
  const count = (re: RegExp) => notifications.filter((n) => n.userId === t.userId && re.test(n.title)).length
  await withCronOff(async () => {
    notifications.length = 0
    await run(t.binding.id) // dry run: arms
    await run(t.binding.id) // dry run: trips (recorded, never notified)
    const dry = await t.db.wmsSyncJob.findFirstOrThrow({ where: { warehouseId: t.warehouse.id }, orderBy: { startedAt: 'desc' } })
    assert.equal((dry.summary as { alignDownBreaker?: { tripped: boolean }; dryRun?: boolean } | null)?.alignDownBreaker?.tripped, true)
    assert.equal(count(/circuit breaker/), 0, 'a dry run does not notify')
    await t.db.externalWmsBinding.update({ where: { id: t.binding.id }, data: { alignmentConfirmedAt: new Date() } }) // confirming creates no job
    await run(t.binding.id)
    assert.equal(count(/held by the circuit breaker/), 1, 'the first live trip notifies although the dry run recorded the same keys')
    await run(t.binding.id)
    assert.equal(count(/held by the circuit breaker/), 1, 'the next identical live trip is silent')
    await assertNothingBooked(t, 'held live runs')
    await t.db.externalWmsBinding.update({ where: { id: t.binding.id }, data: { discrepancyThresholds: { absoluteDelta: 5, percentDelta: 101, ...PERMISSIVE_BREAKER } } })
    await run(t.binding.id) // limits raised: not tripped, still armed from the held run, so it writes off
    assert.equal(count(/circuit breaker cleared/), 1, 'clearing notifies once')
    for (const row of t.rows) assert.equal(await qty(t, row.SKU), row.TotalStockLevel, `${row.SKU} written off once cleared`)
    await run(t.binding.id)
    assert.equal(count(/circuit breaker cleared/), 1, 'and only once')
  })
})

test('previous run selection: an alignment-exit handover job and a later-stamped job are not "the previous run"', SKIP, async () => {
  const t = await seed({ absoluteDelta: 5, percentDelta: 101, ...PERMISSIVE_BREAKER })
  await withCronOff(async () => {
    await run(t.binding.id) // arms
    await t.db.wmsSyncJob.create({ data: { connector: 'mintsoft', type: 'STOCK_SYNC', status: 'SUCCEEDED', warehouseId: t.warehouse.id, startedAt: new Date(), finishedAt: new Date(), summary: { handover: true, snapshotCount: 0, openDiscrepancies: 0 }, triggeredBy: 'manual:alignment-exit' } })
    await t.db.wmsSyncJob.create({ data: { connector: 'mintsoft', type: 'STOCK_SYNC', status: 'FAILED', warehouseId: t.warehouse.id, startedAt: new Date(Date.now() + 3_600_000), finishedAt: new Date(Date.now() + 3_600_000) } })
    await new Promise((resolve) => setTimeout(resolve, 20))
    await run(t.binding.id)
    for (const row of t.rows) assert.equal(await qty(t, row.SKU), row.TotalStockLevel, `${row.SKU} written off: neither row displaced the real previous run`)
  })
})

async function ageEverything(t: Seeded, minutes: number) {
  const shift = (d: Date) => new Date(d.getTime() - minutes * 60_000)
  for (const j of await t.db.wmsSyncJob.findMany({ where: { warehouseId: t.warehouse.id } })) await t.db.wmsSyncJob.update({ where: { id: j.id }, data: { startedAt: shift(j.startedAt), finishedAt: j.finishedAt ? shift(j.finishedAt) : null } })
  for (const d of await t.db.wmsStockDiscrepancy.findMany({ where: { warehouseId: t.warehouse.id } })) await t.db.wmsStockDiscrepancy.update({ where: { id: d.id }, data: { lastSeenAt: shift(d.lastSeenAt) } })
}

test('reactivation: a disable handover is a barrier, and a previous run older than 3x frequency + 60 min re-arms; normal cadence is unaffected', SKIP, async () => {
  // 1. deactivate (manual:disable handover) -> weeks idle -> reactivate: the first run re-arms, the second fires
  const barrier = await seed({ absoluteDelta: 5, percentDelta: 101, ...PERMISSIVE_BREAKER })
  await withCronOff(async () => {
    await run(barrier.binding.id) // arms
    await barrier.db.wmsSyncJob.create({ data: { connector: 'mintsoft', type: 'STOCK_SYNC', status: 'SUCCEEDED', warehouseId: barrier.warehouse.id, startedAt: new Date(), finishedAt: new Date(), triggeredBy: 'manual:disable', summary: { handover: true, snapshotCount: 0, openDiscrepancies: 0 } } })
    await ageEverything(barrier, 21 * 24 * 60)
    await run(barrier.binding.id)
    await assertNothingBooked(barrier, 'first run after reactivation')
    for (const message of await discrepancyMessages(barrier)) assert.match(message, /Re-armed/)
    await run(barrier.binding.id)
    for (const row of barrier.rows) assert.equal(await qty(barrier, row.SKU), row.TotalStockLevel, `${row.SKU} written off by the second run`)
  })
  // 1b. the barrier alone (handover just written, nothing aged) re-arms too
  const fresh = await seed({ absoluteDelta: 5, percentDelta: 101, ...PERMISSIVE_BREAKER })
  await withCronOff(async () => {
    await run(fresh.binding.id)
    await fresh.db.wmsSyncJob.create({ data: { connector: 'mintsoft', type: 'STOCK_SYNC', status: 'SUCCEEDED', warehouseId: fresh.warehouse.id, startedAt: new Date(), finishedAt: new Date(), triggeredBy: 'manual:disable', summary: { handover: true, snapshotCount: 0, openDiscrepancies: 0 } } })
    await new Promise((resolve) => setTimeout(resolve, 20))
    await run(fresh.binding.id)
    await assertNothingBooked(fresh, 'barrier')
  })
  // 2. no handover at all, but the previous run is weeks old: re-arms
  const idle = await seed({ absoluteDelta: 5, percentDelta: 101, ...PERMISSIVE_BREAKER })
  await withCronOff(async () => {
    await run(idle.binding.id)
    await ageEverything(idle, 21 * 24 * 60)
    await run(idle.binding.id)
    await assertNothingBooked(idle, 'weeks-old previous run')
  })
  // 3. normal cadence: freq 60 with a 239 min gap (just inside 3x60+60) still fires
  const normal = await seed({ absoluteDelta: 5, percentDelta: 101, ...PERMISSIVE_BREAKER }, { syncFrequencyMinutes: 60 })
  await withCronOff(async () => {
    await run(normal.binding.id)
    await ageEverything(normal, 239)
    await run(normal.binding.id)
    for (const row of normal.rows) assert.equal(await qty(normal, row.SKU), row.TotalStockLevel, `${row.SKU} written off at the edge of the window`)
  })
})

test('cleared notice only after a write-off applied; a FAILED run mid-trip does not re-page', SKIP, async () => {
  const t = await seed({ absoluteDelta: 5, percentDelta: 101, ...PERMISSIVE_BREAKER, alignDownMaxSkus: 4 })
  const count = (re: RegExp) => notifications.filter((n) => n.userId === t.userId && re.test(n.title)).length
  await withCronOff(async () => {
    notifications.length = 0
    await run(t.binding.id) // arms
    await run(t.binding.id) // trips
    assert.equal(count(/held by the circuit breaker/), 1)
    await t.db.wmsSyncJob.create({ data: { connector: 'mintsoft', type: 'STOCK_SYNC', status: 'FAILED', warehouseId: t.warehouse.id, startedAt: new Date(), finishedAt: new Date() } })
    await new Promise((resolve) => setTimeout(resolve, 20))
    await run(t.binding.id) // same trip again after a failed run: still silent (state read from the latest live completed run)
    assert.equal(count(/held by the circuit breaker/), 1, 'a FAILED run mid-trip does not re-page')
    // nothing left to write off (IMS now equals Mintsoft): the run is not tripped but wrote nothing, so no "cleared" notice
    for (const row of t.rows) await t.db.stockLevel.update({ where: { productId_warehouseId: { productId: t.productIds[row.SKU]!, warehouseId: t.warehouse.id } }, data: { quantity: String(row.TotalStockLevel) } })
    await run(t.binding.id)
    assert.equal(count(/circuit breaker cleared/), 0, 'cleared is sent only when a write-off applied')
  })
})

// ---- follow-ups: schedule-derived evidence window, breaker-state lookback, edge and handover tests ----

test('the previous-run allowance follows the cron schedule in force: a 2-hourly cron with freq 15 (~120 min between runs) still fires; an hourly one would not', SKIP, async () => {
  const gapMinutes = 120
  // 2-hourly: window 3*15 + 120 = 165 > 120, so the second run writes off and the summary carries no re-arm reason
  const slow = await seed({ absoluteDelta: 5, percentDelta: 101, ...PERMISSIVE_BREAKER }, { syncFrequencyMinutes: 15 })
  await withCronOff(async () => withCronOn(async () => withCronSchedule('0 */2 * * *', async () => {
    await run(slow.binding.id)
    await ageEverything(slow, gapMinutes)
    await run(slow.binding.id)
    for (const row of slow.rows) assert.equal(await qty(slow, row.SKU), row.TotalStockLevel, `${row.SKU} written off on a 2-hourly cron`)
    assert.equal(((await lastJob(slow)).summary as { alignDownRearm?: unknown }).alignDownRearm, undefined, 'no re-arm reason on the summary')
  })))
  // the same gap on the default hourly cron is "too old" (window 105): re-arms, and the job summary says why
  const fast = await seed({ absoluteDelta: 5, percentDelta: 101, ...PERMISSIVE_BREAKER }, { syncFrequencyMinutes: 15 })
  await withCronOff(async () => {
    await run(fast.binding.id)
    await ageEverything(fast, gapMinutes)
    await run(fast.binding.id)
    await assertNothingBooked(fast, 'previous run too old on an hourly cron')
    const summary = (await lastJob(fast)).summary as { alignDownRearm?: { reason: string } }
    assert.match(summary.alignDownRearm?.reason ?? '', /Previous run too old/)
    assert.match(summary.alignDownRearm?.reason ?? '', /105 minutes/)
  })
})

test('an unreadable cron schedule fails safe: align-down does not fire, the job summary says why, and fixing the schedule releases it', SKIP, async () => {
  const t = await seed({ absoluteDelta: 5, percentDelta: 101, ...PERMISSIVE_BREAKER })
  await withCronOff(async () => {
    await withCronOn(async () => withCronSchedule('whenever', async () => {
      await run(t.binding.id)
      await run(t.binding.id)
      await assertNothingBooked(t, 'unreadable schedule')
      const summary = (await lastJob(t)).summary as { alignDownRearm?: { reason: string } }
      assert.match(summary.alignDownRearm?.reason ?? '', /cron schedule could not be read/)
      for (const message of await discrepancyMessages(t)) assert.match(message, /cron schedule could not be read/, 'the per-discrepancy hold says why too')
    }))
    await run(t.binding.id) // default schedule again: re-armed by the previous run's sightings, so this one writes off
    for (const row of t.rows) assert.equal(await qty(t, row.SKU), row.TotalStockLevel, `${row.SKU} written off once the schedule is readable`)
  })
})

test('just outside the allowance: freq 60 at 241 minutes re-arms (240 is the edge), and the reason names it', SKIP, async () => {
  const t = await seed({ absoluteDelta: 5, percentDelta: 101, ...PERMISSIVE_BREAKER }, { syncFrequencyMinutes: 60 })
  await withCronOff(async () => {
    await run(t.binding.id)
    await ageEverything(t, 241)
    await run(t.binding.id)
    await assertNothingBooked(t, '241 minutes')
    assert.match(((await lastJob(t)).summary as { alignDownRearm?: { reason: string } }).alignDownRearm?.reason ?? '', /Previous run too old: it started 241 minutes ago, beyond the 240 minutes/)
  })
})

test('a manual:deactivate handover (the trigger the deactivate action writes) is a barrier like manual:disable; so is a legacy handover with a null triggeredBy', SKIP, async () => {
  for (const triggeredBy of ['manual:deactivate', null] as const) {
    const t = await seed({ absoluteDelta: 5, percentDelta: 101, ...PERMISSIVE_BREAKER })
    await withCronOff(async () => {
      await run(t.binding.id) // arms
      await t.db.wmsSyncJob.create({ data: { connector: 'mintsoft', type: 'STOCK_SYNC', status: 'SUCCEEDED', warehouseId: t.warehouse.id, startedAt: new Date(), finishedAt: new Date(), triggeredBy, summary: { handover: true, snapshotCount: 0, openDiscrepancies: 0 } } })
      await new Promise((resolve) => setTimeout(resolve, 20))
      await run(t.binding.id)
      await assertNothingBooked(t, `handover (${String(triggeredBy)}) is a barrier`)
      for (const message of await discrepancyMessages(t)) assert.match(message, /Re-armed/)
      await run(t.binding.id)
      for (const row of t.rows) assert.equal(await qty(t, row.SKU), row.TotalStockLevel, `${row.SKU} written off by the run after the barrier (${String(triggeredBy)})`)
    })
  }
})

test('breaker state is found beyond a long run of dry runs: a still-tripped breaker does not re-page after 12 dry runs in between', SKIP, async () => {
  const t = await seed({ absoluteDelta: 5, percentDelta: 101, ...PERMISSIVE_BREAKER, alignDownMaxSkus: 4 })
  const count = (re: RegExp) => notifications.filter((n) => n.userId === t.userId && re.test(n.title)).length
  await withCronOff(async () => {
    notifications.length = 0
    await run(t.binding.id) // arms
    await run(t.binding.id) // live trip: notifies once
    assert.equal(count(/held by the circuit breaker/), 1)
    await t.db.externalWmsBinding.update({ where: { id: t.binding.id }, data: { alignmentConfirmedAt: null } })
    for (let i = 0; i < 12; i += 1) await run(t.binding.id) // 12 dry runs, each recorded without notification state
    await t.db.externalWmsBinding.update({ where: { id: t.binding.id }, data: { alignmentConfirmedAt: new Date() } })
    await run(t.binding.id) // live again, same candidates and limits
    assert.equal(count(/held by the circuit breaker/), 1, 'the live trip older than 10 dry runs is still the state compared against')
  })
})

test('realistic dry run -> confirm -> apply: a breaker that only ever tripped in DRY runs sends no "cleared" notice when the confirmed run writes off', SKIP, async () => {
  const t = await seed({ absoluteDelta: 5, percentDelta: 101, ...PERMISSIVE_BREAKER, alignDownMaxSkus: 4 }, { unconfirmed: true })
  const count = (re: RegExp) => notifications.filter((n) => n.userId === t.userId && re.test(n.title)).length
  await withCronOff(async () => {
    notifications.length = 0
    await run(t.binding.id) // dry: arms
    await run(t.binding.id) // dry: trips, recorded only
    assert.equal(((await lastJob(t)).summary as { alignDownBreaker?: { tripped: boolean } }).alignDownBreaker?.tripped, true)
    // the operator reviews, raises the limit and confirms
    await t.db.externalWmsBinding.update({ where: { id: t.binding.id }, data: { alignmentConfirmedAt: new Date(), discrepancyThresholds: { absoluteDelta: 5, percentDelta: 101, ...PERMISSIVE_BREAKER } } })
    await run(t.binding.id)
    for (const row of t.rows) assert.equal(await qty(t, row.SKU), row.TotalStockLevel, `${row.SKU} written off by the first confirmed run`)
    assert.equal(count(/circuit breaker/), 0, 'no held notice (dry trips never notify) and no cleared notice (nothing live to clear)')
  })
})

test('the post-pre-pass eligibility guard: a SKU that becomes eligible only after the breaker pre-pass waits for the next run', SKIP, async () => {
  const t = await seed({ absoluteDelta: 5, percentDelta: 101, ...PERMISSIVE_BREAKER })
  const late = t.rows[3]!
  const id = `${t.uid}LATE`
  await t.db.salesOrder.create({
    data: {
      id, orderNumber: `IMSTEST-${id}`, status: 'PACKING', currency: 'GBP', subtotalForeign: 10, totalForeign: 10, subtotalBase: 10, totalBase: 10,
      lines: { create: [{ id: `${id}L`, productId: t.productIds[late.SKU], sku: late.SKU, description: late.SKU, qty: 1, unitPriceForeign: 1, unitPriceBase: 1, totalForeign: 1, totalBase: 1, cogsBase: 0 }] },
    },
  })
  await t.db.orderAllocation.create({ data: { orderId: id, lineId: `${id}L`, productId: t.productIds[late.SKU], warehouseId: t.warehouse.id, qty: '1' } })
  await withCronOff(async () => {
    await run(t.binding.id) // arms
    // The unlinked-order hold clears right after the pre-pass looked at `late` (its first non-transactional in-flight read).
    releaseAfterPrePass.productId = t.productIds[late.SKU]!
    releaseAfterPrePass.orderId = id
    releaseAfterPrePass.calls = 0
    try { await run(t.binding.id) } finally { releaseAfterPrePass.productId = null }
    assert.equal(await qty(t, late.SKU), late.TotalStockLevel + 2, 'not written off: it was not in the set the breaker approved')
    for (const row of t.rows.filter((r) => r !== late)) assert.equal(await qty(t, row.SKU), row.TotalStockLevel, `${row.SKU} written off`)
    await run(t.binding.id) // the next run counts it and writes it off
    assert.equal(await qty(t, late.SKU), late.TotalStockLevel, 'written off on the next run')
  })
})

test('the pre-pass keeps the run lease alive: a heartbeat lands between SKUs once the heartbeat interval has passed', SKIP, async () => {
  const t = await seed({ absoluteDelta: 5, percentDelta: 101, ...PERMISSIVE_BREAKER })
  await withCronOff(async () => {
    await run(t.binding.id) // arms (so the next run's pre-pass has candidates to walk)
    heartbeatWatch.warehouseId = t.warehouse.id
    heartbeatWatch.seen = []
    heartbeatWatch.advanceMs = 0
    try { await run(t.binding.id) } finally { heartbeatWatch.warehouseId = null; heartbeatWatch.advanceMs = 0 }
    // Only the first reads count: with one candidate per SKU they are the pre-pass's (the apply phase refreshes the lease on its own).
    const prePassReads = heartbeatWatch.seen.slice(0, t.rows.length)
    const distinct = new Set(prePassReads.filter((v): v is string => v != null))
    assert.ok(distinct.size >= 2, `the RUNNING job's heartbeatAt moved during the pre-pass (saw ${distinct.size} distinct values over ${prePassReads.length} pre-pass reads)`)
  })
})

test('the schedule only counts while the cron is ON: with the cron OFF a weekly or unreadable schedule is ignored and the old one-hour gap term applies', SKIP, async () => {
  const t = await seed({ absoluteDelta: 5, percentDelta: 101, ...PERMISSIVE_BREAKER }, { syncFrequencyMinutes: 15 })
  await withCronOff(async () => withCronSchedule('whenever', async () => {
    await run(t.binding.id)
    await ageEverything(t, 60) // inside 3*15 + 60 = 105
    await run(t.binding.id)
    for (const row of t.rows) assert.equal(await qty(t, row.SKU), row.TotalStockLevel, `${row.SKU} written off: the unreadable schedule of an OFF cron is not consulted`)
    assert.equal(((await lastJob(t)).summary as { alignDownRearm?: unknown }).alignDownRearm, undefined)
  }))
  const slow = await seed({ absoluteDelta: 5, percentDelta: 101, ...PERMISSIVE_BREAKER }, { syncFrequencyMinutes: 15 })
  await withCronOff(async () => withCronSchedule('0 */2 * * *', async () => {
    await run(slow.binding.id)
    await ageEverything(slow, 120) // a 2-hourly schedule would allow this, but the cron is OFF: window 105
    await run(slow.binding.id)
    await assertNothingBooked(slow, 'cron off, 120 minutes')
    assert.match(((await lastJob(slow)).summary as { alignDownRearm?: { reason: string } }).alignDownRearm?.reason ?? '', /Previous run too old/)
  }))
})

test('caps: a daily cron (incl. a 25h DST day) still fires; a weekly cron is capped at 26h so a 28h-old previous run re-arms', SKIP, async () => {
  const daily = await seed({ absoluteDelta: 5, percentDelta: 101, ...PERMISSIVE_BREAKER }, { syncFrequencyMinutes: 15 })
  await withCronOff(async () => withCronOn(async () => withCronSchedule('30 3 * * *', async () => {
    await run(daily.binding.id)
    await ageEverything(daily, 25 * 60)
    await run(daily.binding.id)
    for (const row of daily.rows) assert.equal(await qty(daily, row.SKU), row.TotalStockLevel, `${row.SKU} written off across a 25h DST day`)
  })))
  const weekly = await seed({ absoluteDelta: 5, percentDelta: 101, ...PERMISSIVE_BREAKER }, { syncFrequencyMinutes: 15 })
  await withCronOff(async () => withCronOn(async () => withCronSchedule('0 3 * * 1', async () => {
    await run(weekly.binding.id)
    await ageEverything(weekly, 28 * 60) // beyond 3*15 + 26h
    await run(weekly.binding.id)
    await assertNothingBooked(weekly, 'weekly cron, 28h old')
    assert.match(((await lastJob(weekly)).summary as { alignDownRearm?: { reason: string } }).alignDownRearm?.reason ?? '', /Previous run too old/)
  })))
})

test('a settings read that throws fails safe: no align-down, summary and hold name the reason', SKIP, async () => {
  const t = await seed({ absoluteDelta: 5, percentDelta: 101, ...PERMISSIVE_BREAKER })
  await withCronOff(async () => {
    const { db } = await import('@/lib/db')
    const original = db.setting.findUnique
    ;(db.setting as { findUnique: unknown }).findUnique = (args: { where: { key?: string } }, ...rest: unknown[]) => (
      args?.where?.key === SCHEDULE_KEY ? Promise.reject(new Error('settings unavailable')) : (original as (...a: unknown[]) => unknown).call(db.setting, args, ...rest)
    )
    try {
      await run(t.binding.id)
      await run(t.binding.id)
    } finally { (db.setting as { findUnique: unknown }).findUnique = original }
    await assertNothingBooked(t, 'settings read throws')
    assert.match(((await lastJob(t)).summary as { alignDownRearm?: { reason: string } }).alignDownRearm?.reason ?? '', /schedule setting could not be read/)
  })
})

test('an alignment-exit handover is a breaker-state barrier: the first trip after leaving and re-entering Align To WMS notifies again', SKIP, async () => {
  const t = await seed({ absoluteDelta: 5, percentDelta: 101, ...PERMISSIVE_BREAKER, alignDownMaxSkus: 4 })
  const count = (re: RegExp) => notifications.filter((n) => n.userId === t.userId && re.test(n.title)).length
  await withCronOff(async () => {
    notifications.length = 0
    await run(t.binding.id) // arms
    await run(t.binding.id) // trips: notifies
    assert.equal(count(/held by the circuit breaker/), 1)
    await t.db.wmsSyncJob.create({ data: { connector: 'mintsoft', type: 'STOCK_SYNC', status: 'SUCCEEDED', warehouseId: t.warehouse.id, startedAt: new Date(), finishedAt: new Date(), triggeredBy: 'manual:alignment-exit', summary: { handover: true, snapshotCount: 0, openDiscrepancies: 0 } } })
    await new Promise((resolve) => setTimeout(resolve, 20))
    await run(t.binding.id) // the exit handover is skipped as "previous run", so this trips on the earlier run's sightings
    assert.equal(count(/held by the circuit breaker/), 2, 'the trip after the exit handover is a new episode and notifies')
  })
})

// --- daily write-off cap (owner ruling 2026-12-03) ------------------------------------------------------------------------------------

/** An earlier APPLIED align-down in this warehouse: a stock-sync job and the write-off movement it booked, `hoursAgo` hours back, worth `value`. */
async function seedAppliedWriteOff(t: Seeded, value: number, hoursAgo: number, warehouseId = t.warehouse.id) {
  const at = new Date(Date.now() - hoursAgo * 3_600_000)
  const job = await t.db.wmsSyncJob.create({ data: { connector: 'mintsoft', type: 'STOCK_SYNC', status: 'SUCCEEDED', warehouseId, startedAt: at, finishedAt: at, triggeredBy: 'manual', summary: { dryRun: false } } })
  const product = await t.db.product.create({ data: { sku: `${t.uid}-prior-${hoursAgo}-${value}`, name: 'prior write-off', type: 'SIMPLE', countryOfOrigin: 'CN' }, select: { id: true } })
  const units = Math.round(value * 100)
  // A real write-off through the same writer the sync uses (cost 1 per unit, so `value` units are worth `value`), then dated back.
  await t.db.stockLevel.create({ data: { productId: product.id, warehouseId, quantity: String(units), reservedQty: '0' } })
  await t.db.costLayer.create({ data: { productId: product.id, warehouseId, receivedQty: String(units), remainingQty: String(units), unitCostBase: '0.01' } })
  const { applyStockAdjustment } = await import('@/lib/domain/inventory/stock-adjustment-apply')
  const applied = await t.db.$transaction((tx) => applyStockAdjustment({ tx, productId: product.id, warehouseId, qty: -units, reasonId: t.reason.id, referenceType: 'WmsSyncJob', referenceId: job.id }))
  await t.db.stockMovement.update({ where: { id: applied.movementId }, data: { createdAt: at } })
}

async function assertNoneAligned(t: Seeded, label: string) {
  for (const row of t.rows) assert.equal(await qty(t, row.SKU), row.TotalStockLevel + 2, `${label}: ${row.SKU} untouched`)
}

test('daily write-off cap: a run that would take the rolling 24 hours over the cap is held IN FULL, books nothing, names the cap and notifies once', SKIP, async () => {
  const t = await seed({ absoluteDelta: 5, percentDelta: 101, ...PERMISSIVE_BREAKER, alignDownDailyCap: 1000 })
  await seedAppliedWriteOff(t, 950, 3) // this run would write off 100: 1050 > 1000
  await withCronOff(async () => {
    notifications.length = 0
    await run(t.binding.id) // arms
    const second = await run(t.binding.id)
    assert.equal(second.status, 'SUCCEEDED', String(second.skippedReason))
    await assertNoneAligned(t, 'over the cap')
    const messages = await discrepancyMessages(t)
    assert.equal(messages.length, t.rows.length, 'every SKU stays an open discrepancy for an operator')
    for (const m of messages) assert.match(m, /Daily write-off cap.*950\.00.*100\.00.*1000\.00/)
    const mine = notifications.filter((n) => n.userId === t.userId && /circuit breaker/.test(n.title))
    assert.equal(mine.length, 1)
    assert.match(mine[0]!.message, /Daily write-off cap/)
    await run(t.binding.id) // unchanged trip: no second page
    assert.equal(notifications.filter((n) => n.userId === t.userId && /circuit breaker/.test(n.title)).length, 1)
  })
})

test('daily write-off cap: the default is 1000 when unset, an exact fit passes, and write-offs older than 24 hours or in another warehouse do not count', SKIP, async () => {
  // exactly 900 + 100 = 1000 books; 25h old and other-warehouse write-offs are ignored.
  const t = await seed({ absoluteDelta: 5, percentDelta: 101, ...PERMISSIVE_BREAKER })
  const other = await seed({ absoluteDelta: 5, percentDelta: 101, ...PERMISSIVE_BREAKER })
  await seedAppliedWriteOff(t, 900, 2)
  await seedAppliedWriteOff(t, 5000, 25)
  await seedAppliedWriteOff(t, 5000, 1, other.warehouse.id)
  responseBody = t.rows
  await withCronOff(async () => {
    await run(t.binding.id)
    await run(t.binding.id)
    for (const row of t.rows) assert.equal(await qty(t, row.SKU), row.TotalStockLevel, `${row.SKU} written off: the cap is met exactly`)
  })
  // one more cent over: held
  const u = await seed({ absoluteDelta: 5, percentDelta: 101, ...PERMISSIVE_BREAKER })
  await seedAppliedWriteOff(u, 900.01, 2)
  await withCronOff(async () => {
    await run(u.binding.id)
    await run(u.binding.id)
    await assertNoneAligned(u, 'default cap, one cent over')
  })
})

test('daily write-off cap: a held run clears once the oldest write-offs leave the 24-hour window', SKIP, async () => {
  const t = await seed({ absoluteDelta: 5, percentDelta: 101, ...PERMISSIVE_BREAKER, alignDownDailyCap: 1000 })
  await seedAppliedWriteOff(t, 950, 3)
  await withCronOff(async () => {
    await run(t.binding.id)
    await run(t.binding.id)
    await assertNoneAligned(t, 'over the cap')
    await t.db.stockMovement.updateMany({ where: { fromWarehouseId: t.warehouse.id, referenceType: 'WmsSyncJob' }, data: { createdAt: new Date(Date.now() - 25 * 3_600_000) } })
    await run(t.binding.id)
    for (const row of t.rows) assert.equal(await qty(t, row.SKU), row.TotalStockLevel, `${row.SKU} written off once the window has moved on`)
  })
})

// --- unlinked orders older than 14 days raise an operator row, once per order, closed when the order is linked ----------------------------

async function seedUnlinkedOrder(t: Seeded, sku: string, daysOld: number, suffix: string) {
  const id = `${t.uid}${suffix}`
  const placed = new Date(Date.now() - daysOld * 86_400_000)
  await t.db.salesOrder.create({
    data: {
      id, orderNumber: `IMSTEST-${id}`, status: 'PACKING', currency: 'GBP', subtotalForeign: 10, totalForeign: 10, subtotalBase: 10, totalBase: 10, externalCreatedAt: placed,
      lines: { create: [{ id: `${id}L`, productId: t.productIds[sku], sku, description: sku, qty: 1, unitPriceForeign: 1, unitPriceBase: 1, totalForeign: 1, totalBase: 1, cogsBase: 0 }] },
    },
  })
  await t.db.orderAllocation.create({ data: { orderId: id, lineId: `${id}L`, productId: t.productIds[sku], warehouseId: t.warehouse.id, qty: '1' } })
  return id
}
const openBlockRows = (t: Seeded, orderId?: string) => t.db.refusedAction.findMany({ where: { action: 'WMS_ALIGN_DOWN_BLOCKED', resolvedAt: null, ...(orderId ? { entityId: orderId } : { entityId: { startsWith: t.uid } }) } })

test('an unlinked order older than 14 days keeps blocking its SKU AND raises one operator row (deduplicated per order); a younger one raises none; linking it closes the row', SKIP, async () => {
  const t = await seed({ absoluteDelta: 5, percentDelta: 101, ...PERMISSIVE_BREAKER })
  const old = await seedUnlinkedOrder(t, t.rows[0]!.SKU, 20, 'OLD')
  await seedUnlinkedOrder(t, t.rows[1]!.SKU, 3, 'YNG')
  await withCronOff(async () => {
    await run(t.binding.id)
    await run(t.binding.id)
    await run(t.binding.id)
    assert.equal(await qty(t, t.rows[0]!.SKU), t.rows[0]!.TotalStockLevel + 2, 'still blocked: no age filter')
    assert.equal(await qty(t, t.rows[1]!.SKU), t.rows[1]!.TotalStockLevel + 2, 'the young order blocks too')
    const rows = await openBlockRows(t)
    assert.deepEqual(rows.map((r) => r.entityId), [old], 'one row, for the old order only, however many runs')
    assert.equal(rows[0]!.entityType, 'SALES_ORDER')
    assert.match(rows[0]!.detail ?? '', /open 20 days/)
    assert.doesNotMatch(rows[0]!.detail ?? '', /mintsoft/i)
    // linking the old order closes its row
    await t.db.wmsOrderPushLink.create({ data: { orderId: old, connector: 'mintsoft', state: 'SYNCED', externalOrderId: `ext-${old}`, externalOrderNumber: `MS-${old}` } })
    await run(t.binding.id)
    assert.equal((await openBlockRows(t)).length, 0, 'closed once linked')
    const closed = await t.db.refusedAction.findFirstOrThrow({ where: { action: 'WMS_ALIGN_DOWN_BLOCKED', entityId: old } })
    assert.ok(closed.resolvedAt)
  })
})

test('the operator row for an unlinked order closes when the order is cancelled', SKIP, async () => {
  const t = await seed({ absoluteDelta: 5, percentDelta: 101, ...PERMISSIVE_BREAKER })
  const old = await seedUnlinkedOrder(t, t.rows[0]!.SKU, 30, 'CAN')
  await withCronOff(async () => {
    await run(t.binding.id)
    await run(t.binding.id)
    assert.equal((await openBlockRows(t, old)).length, 1)
    await t.db.salesOrder.update({ where: { id: old }, data: { status: 'CANCELLED' } })
    await run(t.binding.id)
    assert.equal((await openBlockRows(t, old)).length, 0, 'closed when the order ends')
  })
})

// --- LOWs ---------------------------------------------------------------------------------------------------------------------------

test('the unreadable-schedule WARNING is written once per episode, not on every run', SKIP, async () => {
  const t = await seed({ absoluteDelta: 5, percentDelta: 101, ...PERMISSIVE_BREAKER })
  await withCronOff(async () => {
    await withCronOn(async () => withCronSchedule('whenever', async () => {
      activityActions.length = 0
      await run(t.binding.id)
      await run(t.binding.id)
      await run(t.binding.id)
      assert.equal(activityActions.filter((a) => a === 'mintsoft_align_down_schedule_unreadable').length, 1, 'one WARNING for the episode')
    }))
    await run(t.binding.id) // readable again: the episode ends
    await withCronOn(async () => withCronSchedule('whenever', async () => {
      activityActions.length = 0
      await run(t.binding.id)
      assert.equal(activityActions.filter((a) => a === 'mintsoft_align_down_schedule_unreadable').length, 1, 'a new episode warns again')
    }))
  })
})

test('findBreakerSourceJob: pages with a compound (startedAt, id) cursor, so equal start times across a 100-row page boundary lose no row, and nothing older than the 14-day floor is read', SKIP, async () => {
  loadEnv()
  const { db } = await import('@/lib/db')
  const { findBreakerSourceJob } = await import('@/lib/connectors/mintsoft/sync/stock-sync')
  const uid = randomUUID().replace(/-/g, '')
  const warehouse = await db.warehouse.create({ data: { code: `${uid}-bj`, name: 'breaker source wh', type: 'STANDARD' }, select: { id: true } })
  const now = new Date()
  const mk = (startedAt: Date, summary: object, status: 'SUCCEEDED' | 'FAILED' = 'SUCCEEDED') => ({ connector: 'mintsoft', type: 'STOCK_SYNC' as const, status, warehouseId: warehouse.id, startedAt, finishedAt: startedAt, summary })
  // 150 dry runs ALL with the very same start time (a page boundary inside a tie), then the live run with the breaker state, strictly older.
  const tieAt = new Date(now.getTime() - 3 * 3_600_000)
  await db.wmsSyncJob.createMany({ data: Array.from({ length: 150 }, () => mk(tieAt, { dryRun: true })) })
  const live = await db.wmsSyncJob.create({ data: mk(new Date(tieAt.getTime() - 60_000), { dryRun: false, alignDownBreaker: { tripped: true } }) })
  const found = await findBreakerSourceJob(warehouse.id, 'current', now)
  assert.equal(found?.summary && (found.summary as { alignDownBreaker?: { tripped: boolean } }).alignDownBreaker?.tripped, true, 'found past the 100-row page of ties')
  // a live run with state exactly at the page edge among ties is not skipped either
  const edgeWarehouse = await db.warehouse.create({ data: { code: `${uid}-be`, name: 'breaker edge wh', type: 'STANDARD' }, select: { id: true } })
  const edgeMk = (startedAt: Date, summary: object) => ({ ...mk(startedAt, summary), warehouseId: edgeWarehouse.id })
  const ids = Array.from({ length: 101 }, (_, i) => `edge-${uid}-${String(i).padStart(3, '0')}`)
  await db.wmsSyncJob.createMany({ data: ids.map((id, i) => ({ id, ...edgeMk(tieAt, i === 0 ? { dryRun: false, alignDownBreaker: { tripped: true } } : { dryRun: true }) })) })
  const edge = await findBreakerSourceJob(edgeWarehouse.id, 'current', now) // ordered id desc: the live row (lowest id) is row 101, past the first page
  assert.equal((edge?.summary as { alignDownBreaker?: { tripped: boolean } } | null)?.alignDownBreaker?.tripped, true, 'the row at position 101 of a tie is read')
  // the floor: a live run older than 14 days is not state
  const oldWarehouse = await db.warehouse.create({ data: { code: `${uid}-bo`, name: 'breaker old wh', type: 'STANDARD' }, select: { id: true } })
  await db.wmsSyncJob.create({ data: { ...mk(new Date(now.getTime() - 15 * 86_400_000), { dryRun: false, alignDownBreaker: { tripped: true } }), warehouseId: oldWarehouse.id } })
  assert.equal(await findBreakerSourceJob(oldWarehouse.id, 'current', now), null, 'past the 14-day floor: no state')
  await db.wmsSyncJob.create({ data: { ...mk(new Date(now.getTime() - 13 * 86_400_000), { dryRun: false, alignDownBreaker: { tripped: true } }), warehouseId: oldWarehouse.id } })
  assert.ok(await findBreakerSourceJob(oldWarehouse.id, 'current', now), 'inside the floor: found')
  void live
})
