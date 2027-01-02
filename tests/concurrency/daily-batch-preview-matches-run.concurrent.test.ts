import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified
import assert from 'node:assert/strict'
import test, { mock } from 'node:test'
import { config } from 'dotenv'

/**
 * The Daily Batch preview and the real `runDailyBatchSync` on the same rows: what the run refuses is not in the
 * preview's figures, and the preview says why. Only this file's own orders are counted (the database is shared).
 */

const RUN = process.env.RUN_DB_CONCURRENCY_TESTS === '1'
const skip = !RUN && 'set RUN_DB_CONCURRENCY_TESTS=1'

const NO_NETWORK = 'preview/run parity test: an outbound network call was attempted.'
globalThis.fetch = (async () => { throw new Error(NO_NETWORK) }) as typeof fetch
mock.module('@/lib/security/connector-fetch', {
  namedExports: {
    connectorFetch: async () => { throw new Error(NO_NETWORK) },
    DEFAULT_CONNECTOR_FETCH_TIMEOUT_MS: 30_000,
    DEFAULT_CONNECTOR_FETCH_MAX_RESPONSE_BYTES: 10 * 1024 * 1024,
    isAllAddressesLookup: () => false,
  },
})
mock.module('@/lib/auth/server', { namedExports: { requirePermission: async () => undefined } })
// The batch reads the lock date from Xero at the start of each run. Offline: the GET is answered here, with no lock.
mock.module('@/lib/connectors/xero/api', {
  namedExports: { xeroGet: async () => ({ ok: true, status: 200, data: { Organisations: [{}] } }) },
})

const ACCOUNTS = {
  xero_sync_enabled: 'true',
  xero_sales_account: '200',
  xero_unearned_revenue_account: '830',
  xero_allocated_inventory_account: '631',
  xero_inventory_account: '630',
  xero_cogs_account: '500',
  xero_books_lock_date: '',
}

const orderIds: string[] = []
const productIds: string[] = []
const warehouseIds: string[] = []
const layerIds: string[] = []
const previousSettings = new Map<string, string | null>()

async function setSetting(key: string, value: string | null) {
  const { db } = await import('@/lib/db')
  if (!previousSettings.has(key)) {
    previousSettings.set(key, (await db.setting.findUnique({ where: { key } }))?.value ?? null)
  }
  if (value === null) await db.setting.deleteMany({ where: { key } })
  else await db.setting.upsert({ where: { key }, update: { value }, create: { key, value } })
}

/** One unit cost per order line; `null` means that line carries no cost record. */
async function seedShipped(label: string, unitCosts: Array<number | null>, batchAmount: number, order: Record<string, unknown> = {}) {
  const { db } = await import('@/lib/db')
  const tag = `DBPM-${label}-${process.pid}-${Date.now()}`
  const warehouse = await db.warehouse.create({ data: { code: tag, name: tag, availableForSale: true, active: true } })
  warehouseIds.push(warehouse.id)
  const products: Array<{ id: string; sku: string }> = []
  for (const index of unitCosts.keys()) {
    const product = await db.product.create({ data: { sku: `${tag}-${index}`, name: tag, type: 'SIMPLE' } })
    productIds.push(product.id)
    products.push(product)
  }
  const total = 10 * unitCosts.length
  const created = await db.salesOrder.create({
    data: {
      orderNumber: `SO-${tag}`, status: 'SHIPPED', currency: 'GBP', fxRateToBase: 1,
      subtotalForeign: total, shippingForeign: 0, taxForeign: 0, pricesIncludeVat: false, totalForeign: total,
      subtotalBase: total, shippingBase: 0, taxBase: 0, totalBase: total, shipFromWarehouseId: warehouse.id,
      paidAt: new Date('2026-04-02T10:00:00Z'), shippedAt: new Date('2026-04-05T10:00:00Z'),
      accountingInvoiceId: `inv-${tag}`, invoicedAt: new Date('2026-04-02T10:00:00Z'),
      revenueDeferredDate: new Date('2026-04-02T12:00:00Z'), unearnedRevenueAmount: total,
      inventoryAllocatedDate: new Date('2026-04-03T12:00:00Z'),
      lines: {
        create: products.map((product) => ({
          productId: product.id, sku: product.sku, description: 'goods', qty: 1,
          unitPriceForeign: 10, unitPriceBase: 10, totalForeign: 10, totalBase: 10,
        })),
      },
      ...order,
    },
    include: { lines: true },
  })
  orderIds.push(created.id)
  const snapshots: Array<Array<{ costLayerId: string; qty: string; unitCostBase: string; source: string }>> = []
  for (const [index, unitCost] of unitCosts.entries()) {
    if (unitCost === null) { snapshots.push([]); continue }
    // The layer a landed-cost credit can take below zero: the revaluation rewrites the shipment's snapshot and batch amount.
    const layer = await db.costLayer.create({
      data: { productId: products[index].id, warehouseId: warehouse.id, receivedQty: 1, remainingQty: 0, unitCostBase: unitCost },
    })
    layerIds.push(layer.id)
    snapshots.push([{ costLayerId: layer.id, qty: '1.000000', unitCostBase: unitCost.toFixed(6), source: 'shipment' }])
  }
  const shipment = await db.shipment.create({
    data: {
      orderId: created.id, warehouseId: warehouse.id, status: 'SHIPPED', shippedAt: new Date('2026-04-05T10:00:00Z'),
      cogsBatchAmount: batchAmount,
      lines: {
        create: created.lines.map((line) => ({
          lineId: line.id, productId: line.productId!, qty: 1,
          costLayerSnapshot: snapshots[products.findIndex((product) => product.id === line.productId)],
        })),
      },
    },
  })
  return { orderId: created.id, orderNumber: created.orderNumber!, shipmentId: shipment.id }
}

test('the preview leaves out, and explains, exactly the shipments the run refuses', { skip }, async () => {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  const { db } = await import('@/lib/db')
  try {
    for (const [key, value] of Object.entries(ACCOUNTS)) await setSetting(key, value)
    const good = await seedShipped('good', [4], 4)
    const negative = await seedShipped('negative', [-6], -6)
    const mismatch = await seedShipped('mismatch', [4], 7)
    const incomplete = await seedShipped('incomplete', [4, null], 4)
    const refused = [negative, mismatch, incomplete]
    const mine = [good, ...refused]

    const { getXeroDailyBatchPreview } = await import('@/app/actions/xero-daily-batch')
    const preview = await getXeroDailyBatchPreview({ force: true })
    const listed = preview.groupB.shipments.filter((row) => mine.some((seeded) => seeded.orderId === row.orderId))
    assert.deepEqual(listed.map((row) => [row.id, row.revenue, row.cogs]), [[good.shipmentId, 10, 4]])
    const reason = (orderNumber: string) => (preview.refusals ?? []).filter((line) => line.includes(orderNumber)).join('\n')
    assert.match(reason(negative.orderNumber), /negative cost basis/)
    assert.match(reason(mismatch.orderNumber), /differs from the cost on its lines/)
    assert.match(reason(incomplete.orderNumber), /a shipment line has no recorded cost/)
    assert.equal(reason(good.orderNumber), '')
    assert.equal(preview.runBlocked, undefined)

    const { runDailyBatchSync } = await import('@/lib/connectors/xero/daily-sync')
    const run = await runDailyBatchSync()
    const journaled = await db.shipment.findMany({
      where: { id: { in: mine.map((seeded) => seeded.shipmentId) }, shipmentJournalDate: { not: null } },
      select: { id: true, cogsBatchAmount: true, revenueRecognizedAmount: true },
    })
    assert.deepEqual(journaled.map((row) => [row.id, Number(row.revenueRecognizedAmount), Number(row.cogsBatchAmount)]), [[good.shipmentId, 10, 4]], 'the run journals what the preview listed, at its figures')
    assert.ok(run.errors.some((line) => line.includes(negative.orderNumber) && /negative cost basis/.test(line)))
    assert.ok(run.errors.some((line) => line.includes(mismatch.orderNumber) && /Precomputed COGS mismatch/.test(line)))
    assert.ok(run.errors.some((line) => line.includes(incomplete.orderNumber) && /Incomplete precomputed FIFO/.test(line)))
  } finally {
    await cleanUp()
  }
})

test('A1 shows what the deferral moves and not an order held back for its uncosted shipment; a locked run says it posts nothing', { skip }, async () => {
  const { db } = await import('@/lib/db')
  try {
    for (const [key, value] of Object.entries(ACCOUNTS)) await setSetting(key, value)
    const notDeferred = { revenueDeferredDate: null, unearnedRevenueAmount: null, inventoryAllocatedDate: null }
    // Paid after it was shipped, with an incomplete cost record: the direct pass refuses it, so A1 waits.
    const held = await seedShipped('held', [4, null], 4, { ...notDeferred, paidAt: new Date('2026-04-06T10:00:00Z') })
    const deferred = await seedShipped('deferred', [4], 4, { ...notDeferred, status: 'ALLOCATED', taxBase: 2, totalBase: 12 })
    await db.shipment.deleteMany({ where: { orderId: deferred.orderId } })

    const { getXeroDailyBatchPreview } = await import('@/app/actions/xero-daily-batch')
    const preview = await getXeroDailyBatchPreview({ force: true })
    const a1 = preview.groupA1.orders.filter((row) => row.id === held.orderId || row.id === deferred.orderId)
    assert.deepEqual(a1.map((row) => [row.id, row.amount]), [[deferred.orderId, 10]])
    assert.ok((preview.refusals ?? []).some((line) => line.includes(held.orderNumber) && /will not defer/.test(line)))

    await setSetting('xero_books_lock_date', '2099-12-31')
    const locked = await getXeroDailyBatchPreview({ force: true })
    assert.match((locked.runBlocked ?? []).join('\n'), /locked up to 2099-12-31/)
  } finally {
    await cleanUp()
  }
})

/** Everything this file made, and the settings as they were. */
async function cleanUp() {
  const { db } = await import('@/lib/db')
  const shipments = await db.shipment.findMany({ where: { orderId: { in: orderIds } }, select: { id: true, shipmentJournalBatchRef: true } })
  const orders = await db.salesOrder.findMany({ where: { id: { in: orderIds } }, select: { revenueDeferredBatchRef: true, inventoryAllocatedBatchRef: true } })
  const batchRefs = [
    ...shipments.map((row) => row.shipmentJournalBatchRef),
    ...orders.flatMap((row) => [row.revenueDeferredBatchRef, row.inventoryAllocatedBatchRef]),
  ].filter((ref): ref is string => !!ref)
  const syncs = await db.accountingSyncLog.findMany({ where: { referenceId: { in: [...batchRefs, ...orderIds] } }, select: { id: true } })
  await db.accountingEventLog.deleteMany({ where: { accountingEvent: { sourceEntityId: { in: [...batchRefs, ...orderIds] } } } })
  await db.accountingEvent.deleteMany({ where: { sourceEntityId: { in: [...batchRefs, ...orderIds] } } })
  await db.accountingSyncLog.deleteMany({ where: { id: { in: syncs.map((row) => row.id) } } })
  await db.cogsSubledgerMovement.deleteMany({ where: { sourceRef: { in: shipments.map((row) => row.id) } } })
  await db.activityLog.deleteMany({ where: { entityId: { in: orderIds } } })
  await db.shipmentLine.deleteMany({ where: { shipment: { orderId: { in: orderIds } } } })
  await db.shipment.deleteMany({ where: { orderId: { in: orderIds } } })
  await db.salesOrderLine.deleteMany({ where: { orderId: { in: orderIds } } })
  await db.salesOrder.deleteMany({ where: { id: { in: orderIds } } })
  await db.costLayer.deleteMany({ where: { id: { in: layerIds } } })
  await db.product.deleteMany({ where: { id: { in: productIds } } })
  await db.warehouse.deleteMany({ where: { id: { in: warehouseIds } } })
  for (const [key, value] of previousSettings) await setSetting(key, value)
  orderIds.length = 0
  layerIds.length = 0
  productIds.length = 0
  warehouseIds.length = 0
  previousSettings.clear()
}
