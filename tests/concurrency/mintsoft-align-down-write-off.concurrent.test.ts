import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified (o3d-yvn8)
import assert from 'node:assert/strict'
import test, { mock } from 'node:test'
import { randomUUID } from 'node:crypto'
import { config } from 'dotenv'
import * as realRegistryNs from '@/lib/connectors/wms/registry'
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
mock.module('@/lib/activity-log', { namedExports: { logActivity: async () => {}, logActivityInTransaction: async () => {}, redactActivityLogText: (v: unknown) => v } })
mock.module('@/lib/shopping', { namedExports: { enqueueStockSync: async () => {} } })
mock.module('@/lib/notifications', { namedExports: { notify: async () => {} } })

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

test('a confirmed ALIGN_TO_WMS binding books the align-down write-off on the second run, and a replay of the same job+product books nothing more', SKIP, async () => {
  loadEnv()
  const { db } = await import('@/lib/db')
  const { runStockSyncForBinding } = await import('@/lib/connectors/mintsoft/sync/stock-sync')
  const { applyStockAdjustment } = await import('@/lib/domain/inventory/stock-adjustment-apply')
  const uid = randomUUID().replace(/-/g, '')
  const warehouse = await db.warehouse.create({ data: { code: `${uid}-ad`, name: 'align-down wh', type: 'STANDARD' }, select: { id: true } })
  const connection = await db.wmsConnection.create({ data: { connector: 'mintsoft', label: `${uid}-ad`, active: true }, select: { id: true } })
  const reason = await db.adjustmentReason.create({ data: { name: `align-down ${uid}`, accountCode: '5150', active: true }, select: { id: true } })
  const binding = await db.externalWmsBinding.create({
    data: {
      connectionId: connection.id, warehouseId: warehouse.id, connector: 'mintsoft', externalWarehouseId: `ext-${uid}`, active: true,
      stockSyncMode: 'ALIGN_TO_WMS', alignmentConfirmedAt: new Date(), alignDownReasonId: reason.id, discrepancyThresholds: { absoluteDelta: 5 },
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
  const key = 'cron_mintsoft_stock_sync_enabled'
  const saved = await db.setting.findUnique({ where: { key } })
  await db.setting.upsert({ where: { key }, create: { key, value: 'false' }, update: { value: 'false' } })
  try {
    const first = await runStockSyncForBinding(binding.id, 'manual') // arms
    assert.equal(first.status, 'SUCCEEDED', String(first.skippedReason))
    const second = await runStockSyncForBinding(binding.id, 'manual') // writes off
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
  } finally {
    if (saved) await db.setting.update({ where: { key }, data: { value: saved.value } })
    else await db.setting.deleteMany({ where: { key } })
  }
})
