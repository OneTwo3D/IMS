import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified
import assert from 'node:assert/strict'
import test, { mock } from 'node:test'
import { config } from 'dotenv'

/**
 * An order with nothing to ship (gift card, service, fee) reaches Shipped with no shipment. The real
 * `runDailyBatchSync`, on a real database, releases its deferred revenue once, through Group B, dated by the
 * completion. No network: fetch and the connector transport throw.
 */

const RUN = process.env.RUN_DB_CONCURRENCY_TESTS === '1'
const skip = !RUN && 'set RUN_DB_CONCURRENCY_TESTS=1'

const NO_NETWORK = 'no-shipment release test: an outbound network call was attempted.'
globalThis.fetch = (async () => { throw new Error(NO_NETWORK) }) as typeof fetch
mock.module('@/lib/security/connector-fetch', {
  namedExports: {
    connectorFetch: async () => { throw new Error(NO_NETWORK) },
    DEFAULT_CONNECTOR_FETCH_TIMEOUT_MS: 30_000,
    DEFAULT_CONNECTOR_FETCH_MAX_RESPONSE_BYTES: 10 * 1024 * 1024,
    isAllAddressesLookup: () => false,
  },
})

// The preview is a server action; the permission check needs a request.
mock.module('@/lib/auth/server', { namedExports: { requirePermission: async () => undefined } })

// The batch reads the lock date from Xero at the start of each run. Offline: the GET is answered here.
const xeroLockDate: string | null = null
mock.module('@/lib/connectors/xero/api', {
  namedExports: {
    xeroGet: async () => ({
      ok: true, status: 200,
      data: { Organisations: [xeroLockDate ? { PeriodLockDate: `${xeroLockDate}T00:00:00` } : {}] },
    }),
  },
})

function loadEnv() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_CONCURRENCY_TESTS=1')
}

const ACCOUNTS = {
  xero_sync_enabled: 'true',
  xero_sales_account: '200',
  xero_unearned_revenue_account: '830',
  xero_allocated_inventory_account: '631',
  xero_inventory_account: '630',
  xero_cogs_account: '500',
}

const seededOrderIds: string[] = []
const seededProductIds: string[] = []
const seededWarehouseIds: string[] = []
const previousSettings = new Map<string, string | null>()

async function setSetting(key: string, value: string | null) {
  const { db } = await import('@/lib/db')
  if (!previousSettings.has(key)) {
    previousSettings.set(key, (await db.setting.findUnique({ where: { key } }))?.value ?? null)
  }
  if (value === null) await db.setting.deleteMany({ where: { key } })
  else await db.setting.upsert({ where: { key }, update: { value }, create: { key, value } })
}

type Kind = 'gift' | 'fee' | 'goods'

/** A paid, invoiced order of the given lines (10.00 each) that the storefront completed on 5 April, with no shipment. */
async function seedOrder(label: string, kinds: Kind[], data: Record<string, unknown> = {}) {
  const { db } = await import('@/lib/db')
  const tag = `NSR-${label}-${process.pid}-${Date.now()}`
  const warehouse = await db.warehouse.create({ data: { code: tag, name: tag, availableForSale: true, active: true } })
  seededWarehouseIds.push(warehouse.id)
  const lines = []
  for (const [i, kind] of kinds.entries()) {
    const money = { qty: 1, unitPriceForeign: 10, unitPriceBase: 10, totalForeign: 10, totalBase: 10 }
    if (kind === 'fee') { lines.push({ sku: `${tag}-${i}`, description: 'fee', externalFeeItemId: 900000 + i, ...money }); continue }
    const product = await db.product.create({ data: { sku: `${tag}-${i}`, name: `${tag} ${kind}`, type: kind === 'gift' ? 'NON_INVENTORY' : 'SIMPLE' } })
    seededProductIds.push(product.id)
    lines.push({ productId: product.id, sku: product.sku, description: kind, ...money })
  }
  const total = 10 * kinds.length
  const order = await db.salesOrder.create({
    data: {
      orderNumber: `SO-${tag}`, status: 'SHIPPED', currency: 'GBP', fxRateToBase: 1,
      subtotalForeign: total, shippingForeign: 0, taxForeign: 0, pricesIncludeVat: false, totalForeign: total,
      subtotalBase: total, shippingBase: 0, taxBase: 0, totalBase: total, shipFromWarehouseId: warehouse.id,
      paidAt: new Date('2026-04-02T10:00:00.000Z'), shippedAt: new Date('2026-04-05T10:00:00.000Z'), accountingInvoiceId: `INV-${tag}`,
      ...data,
      lines: { create: lines },
    },
  })
  seededOrderIds.push(order.id)
  return order.id
}

async function runBatch(orderIds: string[]) {
  const { runDailyBatchSync } = await import('@/lib/connectors/xero/daily-sync')
  const result = await runDailyBatchSync()
  assert.deepEqual(result.errors.filter((error) => orderIds.some((id) => error.includes(id)) || error.includes('NSR-') || error.includes('nothing to ship')), [])
}

async function releasesOf(orderId: string) {
  const { db } = await import('@/lib/db')
  return db.shipment.findMany({ where: { orderId }, include: { lines: true } })
}

async function journal(referenceId: string | null) {
  const { db } = await import('@/lib/db')
  assert.ok(referenceId, 'the release is stamped with its journal reference')
  const rows = await db.accountingSyncLog.findMany({ where: { referenceId, type: 'DAILY_BATCH_GROUP_B' } })
  assert.equal(rows.length, 1)
  return rows[0].payload as { date: string; lines: Array<{ accountCode: string; debit?: number; credit?: number }> }
}

test.before(async () => {
  if (!RUN) return
  loadEnv()
  for (const [key, value] of Object.entries(ACCOUNTS)) await setSetting(key, value)
  await setSetting('xero_books_lock_date', null)
  await setSetting('xero_books_lock_date_read_at', null)
})

test.after(async () => {
  if (!RUN) return
  const { db } = await import('@/lib/db')
  const where = { orderId: { in: seededOrderIds } }
  const shipments = await db.shipment.findMany({ where, select: { id: true, shipmentJournalBatchRef: true } })
  const orders = await db.salesOrder.findMany({ where: { id: { in: seededOrderIds } }, select: { revenueDeferredBatchRef: true, inventoryAllocatedBatchRef: true } })
  const refs = [...shipments.map((s) => s.shipmentJournalBatchRef), ...orders.flatMap((o) => [o.revenueDeferredBatchRef, o.inventoryAllocatedBatchRef])]
    .filter((ref): ref is string => !!ref)
  await db.cogsSubledgerMovement.deleteMany({ where: { sourceRef: { in: shipments.map((s) => s.id) } } })
  const events = await db.accountingEvent.findMany({ where: { sourceEntityId: { in: refs } }, select: { id: true } })
  await db.accountingEventLog.deleteMany({ where: { accountingEventId: { in: events.map((event) => event.id) } } })
  await db.accountingEvent.deleteMany({ where: { id: { in: events.map((event) => event.id) } } })
  await db.accountingSyncLog.deleteMany({ where: { referenceId: { in: refs } } })
  await db.shipment.deleteMany({ where })
  await db.salesOrderRefund.deleteMany({ where })
  await db.salesOrderLine.deleteMany({ where })
  await db.salesOrder.deleteMany({ where: { id: { in: seededOrderIds } } })
  await db.product.deleteMany({ where: { id: { in: seededProductIds } } })
  await db.warehouse.deleteMany({ where: { id: { in: seededWarehouseIds } } })
  for (const [key, value] of previousSettings) {
    if (value === null) await db.setting.deleteMany({ where: { key } })
    else await db.setting.upsert({ where: { key }, update: { value }, create: { key, value } })
  }
  await db.$disconnect()
})

test('gift card and fee order completed before the batch: deferred and released once, dated by completion', { skip }, async () => {
  const { db } = await import('@/lib/db')
  const orderId = await seedOrder('gift', ['gift', 'fee'])
  await runBatch([orderId])

  const [release, ...rest] = await releasesOf(orderId)
  assert.equal(rest.length, 0)
  assert.equal(release.releaseOnly, true)
  assert.equal(release.lines.length, 0)
  assert.equal(Number(release.revenueRecognizedAmount), 20)
  assert.equal(Number(release.cogsBatchAmount), 0)
  assert.match(release.shipmentJournalBatchRef ?? '', /^B-2026-04-05-/)
  const posted = await journal(release.shipmentJournalBatchRef)
  assert.equal(posted.date, '2026-04-05')
  assert.deepEqual(posted.lines.map((line) => [line.accountCode, line.debit ?? 0, line.credit ?? 0]), [['830', 20, 0], ['200', 0, 20]])

  await runBatch([orderId])
  const after = await releasesOf(orderId)
  assert.equal(after.length, 1, 'a re-run records no second release')
  assert.equal(after[0].shipmentJournalBatchRef, release.shipmentJournalBatchRef)
  assert.equal(await db.accountingSyncLog.count({ where: { referenceId: release.shipmentJournalBatchRef!, type: 'DAILY_BATCH_GROUP_B' } }), 1)

  const { collectAccountingInvariantRows, evaluateAccountingInvariantRows } = await import('@/lib/domain/accounting/invariants')
  const findings = evaluateAccountingInvariantRows(await collectAccountingInvariantRows(db as never))
  assert.deepEqual(findings.filter((finding) => finding.orderId === orderId), [])
})

test('an order already deferred and left stuck, completed with no shipment, is released', { skip }, async () => {
  const stuck = {
    revenueDeferredDate: new Date('2026-04-02T12:00:00.000Z'), unearnedRevenueAmount: 10,
    inventoryAllocatedDate: new Date('2026-04-05T12:00:00.000Z'), allocationBatchAmount: 0,
  }
  const orderId = await seedOrder('stuck', ['gift'], stuck)
  await runBatch([orderId])
  const [release] = await releasesOf(orderId)
  assert.equal(Number(release?.revenueRecognizedAmount), 10)
})

test('a partial refund already reversed out of the deferral is not released again', { skip }, async () => {
  const { db } = await import('@/lib/db')
  const orderId = await seedOrder('partial', ['gift', 'fee', 'fee'], {
    revenueDeferredDate: new Date('2026-04-02T12:00:00.000Z'), unearnedRevenueAmount: 30,
    inventoryAllocatedDate: new Date('2026-04-05T12:00:00.000Z'), allocationBatchAmount: 0, refundStatus: 'PARTIAL',
  })
  await db.salesOrderRefund.create({ data: { orderId, totalForeign: 10, totalBase: 10, totalsBasis: 'NET', source: 'MANUAL_UI', unearnedReversedAmount: 10 } })
  await runBatch([orderId])
  const [release] = await releasesOf(orderId)
  assert.equal(Number(release?.revenueRecognizedAmount), 20)
})

test('a fully refunded order, and an order with a goods line and no shipment, get no release', { skip }, async () => {
  const refunded = await seedOrder('full', ['gift'], { refundStatus: 'FULL' })
  const mixed = await seedOrder('mixed', ['gift', 'goods'])
  await runBatch([refunded, mixed])
  assert.deepEqual(await releasesOf(refunded), [])
  assert.deepEqual(await releasesOf(mixed), [])
})

/** What the preview lists as released for these orders, before the run that posts it. */
async function previewedReleases(orderIds: string[]) {
  const { getXeroDailyBatchPreview } = await import('@/app/actions/xero-daily-batch')
  const preview = await getXeroDailyBatchPreview({ force: true })
  return preview.groupB.shipments
    .filter((shipment) => orderIds.includes(shipment.orderId))
    .map((shipment) => [shipment.orderId, shipment.revenue] as const)
}

/** What the run actually released for these orders, in the same shape. */
async function postedReleases(orderIds: string[]) {
  const { db } = await import('@/lib/db')
  const rows = await db.shipment.findMany({ where: { orderId: { in: orderIds }, releaseOnly: true } })
  return rows.map((row) => [row.orderId, Number(row.revenueRecognizedAmount)] as const)
}

const byOrder = (rows: ReadonlyArray<readonly [string, number]>) => [...rows].sort((a, b) => a[0].localeCompare(b[0]))

test('the preview lists the release of an order the same run defers, stamps and releases, at the amount posted', { skip }, async () => {
  // Not yet deferred (with a refund entered before the batch), and deferred but not yet through A2.
  const { db } = await import('@/lib/db')
  const fresh = await seedOrder('preview-fresh', ['gift', 'fee'], { refundStatus: 'PARTIAL' })
  await db.salesOrderRefund.create({ data: { orderId: fresh, totalForeign: 5, totalBase: 5, totalsBasis: 'NET', source: 'MANUAL_UI' } })
  const deferred = await seedOrder('preview-deferred', ['gift'], { revenueDeferredDate: new Date('2026-04-02T12:00:00.000Z'), unearnedRevenueAmount: 10 })
  // Not released: goods to ship, and nothing paid to defer.
  const mixed = await seedOrder('preview-mixed', ['gift', 'goods'])
  const unpaid = await seedOrder('preview-unpaid', ['gift'], { paidAt: null })
  const ids = [fresh, deferred, mixed, unpaid]

  const previewed = await previewedReleases(ids)
  assert.deepEqual(byOrder(previewed), byOrder([[fresh, 15], [deferred, 10]]))
  await runBatch(ids)
  assert.deepEqual(byOrder(await postedReleases(ids)), byOrder(previewed))
})

test('the preview holds back the releases the batch limit holds back', { skip }, async () => {
  const older = await seedOrder('limit-old', ['gift'], { paidAt: new Date('2026-04-01T10:00:00.000Z') })
  const newer = await seedOrder('limit-new', ['gift'], { paidAt: new Date('2026-04-03T10:00:00.000Z'), shippedAt: new Date('2026-04-04T10:00:00.000Z') })
  const previous = process.env.XERO_DAILY_BATCH_LIMIT
  process.env.XERO_DAILY_BATCH_LIMIT = '1'
  try {
    const previewed = await previewedReleases([older, newer])
    assert.deepEqual(previewed, [[older, 10]], 'only the order A1 takes this run')
    await runBatch([older, newer])
    assert.deepEqual(await postedReleases([older, newer]), previewed)
  } finally {
    if (previous === undefined) delete process.env.XERO_DAILY_BATCH_LIMIT
    else process.env.XERO_DAILY_BATCH_LIMIT = previous
  }
  await runBatch([older, newer])
})

test('a zero-cost A2 stamp is reported only where the order had something to ship', { skip }, async () => {
  // Stamped now: the collector reads a retention window of recent stamps.
  const stamped = { revenueDeferredDate: new Date(), unearnedRevenueAmount: 20, inventoryAllocatedDate: new Date(), allocationBatchAmount: 0 }
  const nothing = await seedOrder('zero-nothing', ['gift', 'fee'], stamped)
  const goods = await seedOrder('zero-goods', ['fee', 'goods'], stamped)
  const { db } = await import('@/lib/db')
  const { collectAccountingInvariantRows, evaluateAccountingInvariantRows } = await import('@/lib/domain/accounting/invariants')
  const findings = evaluateAccountingInvariantRows(await collectAccountingInvariantRows(db as never))
  const codesOf = (orderId: string) => findings
    .filter((finding) => finding.orderId === orderId && finding.code.startsWith('sales_order_inventory_allocation_'))
    .map((finding) => finding.code).sort()
  assert.deepEqual(codesOf(nothing), [])
  assert.deepEqual(codesOf(goods), ['sales_order_inventory_allocation_missing_amount', 'sales_order_inventory_allocation_without_sync_evidence'])
})
