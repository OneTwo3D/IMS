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
  await db.shipmentLine.deleteMany({ where: { shipment: where } })
  await db.shipment.deleteMany({ where })
  await db.orderAllocation.deleteMany({ where })
  await db.costLayer.deleteMany({ where: { productId: { in: seededProductIds } } })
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

/**
 * A paid, invoiced, allocated order of one goods line (one unit, 10.00, costing `unitCost`). With `shippedOn`, one unit
 * shipment per date (the order then has that many units), each carrying the cost it was dispatched at.
 */
async function seedGoodsOrder(label: string, options: { unitCost?: number; shippedOn?: string[]; data?: Record<string, unknown> } = {}) {
  const { db } = await import('@/lib/db')
  const tag = `NSR-${label}-${process.pid}-${Date.now()}`
  const unitCost = options.unitCost ?? 4
  const shippedOn = options.shippedOn ?? []
  const qty = Math.max(1, shippedOn.length)
  const warehouse = await db.warehouse.create({ data: { code: tag, name: tag, availableForSale: true, active: true } })
  seededWarehouseIds.push(warehouse.id)
  const product = await db.product.create({ data: { sku: tag, name: tag, type: 'SIMPLE' } })
  seededProductIds.push(product.id)
  const layer = await db.costLayer.create({ data: { productId: product.id, warehouseId: warehouse.id, receivedQty: 10, remainingQty: 10, unitCostBase: unitCost, receivedAt: new Date('2026-03-01T00:00:00.000Z') } })
  const total = 10 * qty
  const order = await db.salesOrder.create({
    data: {
      orderNumber: `SO-${tag}`, status: shippedOn.length > 0 ? 'SHIPPED' : 'ALLOCATED', currency: 'GBP', fxRateToBase: 1,
      subtotalForeign: total, shippingForeign: 0, taxForeign: 0, pricesIncludeVat: false, totalForeign: total,
      subtotalBase: total, shippingBase: 0, taxBase: 0, totalBase: total, shipFromWarehouseId: warehouse.id,
      paidAt: new Date('2026-04-02T10:00:00.000Z'), shippedAt: shippedOn.length > 0 ? new Date(`${shippedOn[shippedOn.length - 1]}T10:00:00.000Z`) : null,
      accountingInvoiceId: `INV-${tag}`,
      ...options.data,
      lines: { create: [{ productId: product.id, sku: tag, description: 'goods', qty, unitPriceForeign: 10, unitPriceBase: 10, totalForeign: total, totalBase: total }] },
    },
    include: { lines: true },
  })
  seededOrderIds.push(order.id)
  const lineId = order.lines[0].id
  await db.orderAllocation.create({ data: { orderId: order.id, lineId, productId: product.id, warehouseId: warehouse.id, qty } })
  for (const day of shippedOn) {
    await db.shipment.create({
      data: {
        orderId: order.id, warehouseId: warehouse.id, status: 'SHIPPED', shippedAt: new Date(`${day}T10:00:00.000Z`),
        lines: { create: [{ lineId, productId: product.id, qty: 1, costLayerSnapshot: [{ costLayerId: layer.id, qty: '1.000000', unitCostBase: unitCost.toFixed(6) }] }] },
      },
    })
  }
  return order.id
}

/** The preview's A2 rows and Group B rows for these orders, sorted. */
async function previewedGoods(orderIds: string[]) {
  const { getXeroDailyBatchPreview } = await import('@/app/actions/xero-daily-batch')
  const preview = await getXeroDailyBatchPreview({ force: true })
  return {
    a2: preview.groupA2.orders.filter((order) => orderIds.includes(order.id)).map((order) => `${order.id} ${order.amount}`).sort(),
    b: preview.groupB.shipments.filter((shipment) => orderIds.includes(shipment.orderId)).map((shipment) => `${shipment.orderId} revenue=${shipment.revenue} cogs=${shipment.cogs}`).sort(),
  }
}

/** What the run did to these orders, in the same shape (a direct-cost shipment posts no revenue). */
async function postedGoods(orderIds: string[]) {
  const { db } = await import('@/lib/db')
  const orders = await db.salesOrder.findMany({ where: { id: { in: orderIds }, inventoryAllocatedDate: { not: null } } })
  const shipments = await db.shipment.findMany({ where: { orderId: { in: orderIds }, shipmentJournalDate: { not: null } } })
  return {
    a2: orders.map((order) => `${order.id} ${Number(order.allocationBatchAmount ?? 0)}`).sort(),
    b: shipments.map((shipment) => `${shipment.orderId} revenue=${shipment.cogsRelievedFromInventoryAt ? 0 : Number(shipment.revenueRecognizedAmount)} cogs=${Number(shipment.cogsBatchAmount)}`).sort(),
  }
}

test('the preview lists goods orders and shipments the same run has still to defer and stamp, as posted', { skip }, async () => {
  const fresh = await seedGoodsOrder('goods-fresh', { shippedOn: ['2026-04-05'] })
  const deferred = await seedGoodsOrder('goods-deferred', { shippedOn: ['2026-04-05'], data: { revenueDeferredDate: new Date('2026-04-02T12:00:00.000Z'), unearnedRevenueAmount: 10 } })
  const unshipped = await seedGoodsOrder('goods-unshipped')
  const ids = [fresh, deferred, unshipped]

  const previewed = await previewedGoods(ids)
  assert.deepEqual(previewed, {
    // The shipped orders' units are recorded from their shipments; the unshipped one is pinned from the open layer.
    a2: [`${fresh} 4`, `${deferred} 4`, `${unshipped} 4`].sort(),
    b: [`${fresh} revenue=10 cogs=4`, `${deferred} revenue=10 cogs=4`].sort(),
  })
  await runBatch(ids)
  assert.deepEqual(await postedGoods(ids), previewed)
})

test('the preview lists a shipment that left before payment as cost only, and releases only the rest', { skip }, async () => {
  // One unit left the day before payment, one the day after.
  const orderId = await seedGoodsOrder('goods-before-payment', { shippedOn: ['2026-04-01', '2026-04-05'] })
  const previewed = await previewedGoods([orderId])
  assert.deepEqual(previewed, {
    a2: [`${orderId} 4`],
    b: [`${orderId} revenue=0 cogs=4`, `${orderId} revenue=10 cogs=4`].sort(),
  })
  await runBatch([orderId])
  assert.deepEqual(await postedGoods([orderId]), previewed)
})

test('the preview fills the A2 slot a refused order frees, as the run does', { skip }, async () => {
  const deferredOn = (day: string) => ({ revenueDeferredDate: new Date(`${day}T12:00:00.000Z`), unearnedRevenueAmount: 10 })
  // Oldest in the queue, and refused for a negative cost basis.
  const refused = await seedGoodsOrder('slot-refused', { unitCost: -6, data: deferredOn('2020-01-01') })
  const release = await seedOrder('slot-release', ['gift'], deferredOn('2020-01-02'))
  const previous = process.env.XERO_DAILY_BATCH_LIMIT
  process.env.XERO_DAILY_BATCH_LIMIT = '1'
  try {
    const previewed = await previewedGoods([refused, release])
    assert.deepEqual(previewed.a2, [`${release} 0`])
    assert.deepEqual(previewed.b, [`${release} revenue=10 cogs=0`])
    const { getXeroDailyBatchPreview } = await import('@/app/actions/xero-daily-batch')
    const { db } = await import('@/lib/db')
    const number = (await db.salesOrder.findUniqueOrThrow({ where: { id: refused } })).orderNumber!
    assert.ok((await getXeroDailyBatchPreview({ force: true })).refusals?.some((line) => line.includes(number) && /negative cost basis/.test(line)), 'and says which order it leaves out')
    const { runDailyBatchSync } = await import('@/lib/connectors/xero/daily-sync')
    await runDailyBatchSync()
    assert.deepEqual(await postedGoods([refused, release]), previewed)
  } finally {
    if (previous === undefined) delete process.env.XERO_DAILY_BATCH_LIMIT
    else process.env.XERO_DAILY_BATCH_LIMIT = previous
  }
})

/** The refusal lines of a fresh preview that name this order. */
async function previewRefusalsNaming(orderId: string) {
  const { getXeroDailyBatchPreview } = await import('@/app/actions/xero-daily-batch')
  const { db } = await import('@/lib/db')
  const number = (await db.salesOrder.findUniqueOrThrow({ where: { id: orderId } })).orderNumber!
  return ((await getXeroDailyBatchPreview({ force: true })).refusals ?? []).filter((line) => line.includes(number))
}

test('the preview skips a later shipment of an order whose pre-payment shipment is refused, as the run does', { skip }, async () => {
  const { db } = await import('@/lib/db')
  const orderId = await seedGoodsOrder('skip-as-unit', { shippedOn: ['2026-04-01', '2026-04-01'] })
  const first = await db.shipmentLine.findFirstOrThrow({ where: { shipment: { orderId } }, orderBy: { shipment: { createdAt: 'asc' } } })
  const [entry] = first.costLayerSnapshot as Array<Record<string, unknown>>
  await db.shipmentLine.update({ where: { id: first.id }, data: { costLayerSnapshot: [{ ...entry, unitCostBase: '-4.000000' }] } })
  const previous = process.env.XERO_DAILY_BATCH_LIMIT
  // One shipment a window, so the second one is only reached by a further pass.
  process.env.XERO_DAILY_BATCH_LIMIT = '1'
  try {
    const previewed = await previewedGoods([orderId])
    assert.deepEqual(previewed, { a2: [], b: [] })
    const { runDailyBatchSync } = await import('@/lib/connectors/xero/daily-sync')
    await runDailyBatchSync()
    assert.deepEqual(await postedGoods([orderId]), previewed)
  } finally {
    if (previous === undefined) delete process.env.XERO_DAILY_BATCH_LIMIT
    else process.env.XERO_DAILY_BATCH_LIMIT = previous
  }
})

/** A goods order through A1 and A2 whose one shipment carries no line snapshot and no batch amount. */
async function seedLegacyShipment(label: string, pinned: boolean) {
  const { db } = await import('@/lib/db')
  const orderId = await seedGoodsOrder(label, {
    shippedOn: ['2026-04-05'],
    data: { revenueDeferredDate: new Date('2026-04-02T12:00:00.000Z'), unearnedRevenueAmount: 10, inventoryAllocatedDate: new Date('2026-04-02T12:00:00.000Z'), allocationBatchAmount: 4 },
  })
  const line = await db.shipmentLine.findFirstOrThrow({ where: { shipment: { orderId } } })
  if (pinned) await db.orderAllocation.updateMany({ where: { orderId }, data: { costLayerSnapshot: line.costLayerSnapshot! } })
  await db.shipmentLine.update({ where: { id: line.id }, data: { costLayerSnapshot: [] } })
  return orderId
}

test('the preview costs a shipment with no snapshot from its allocation, and leaves out one the run cannot cost', { skip }, async () => {
  const pinned = await seedLegacyShipment('legacy-pinned', true)
  const uncovered = await seedLegacyShipment('legacy-uncovered', false)
  // The same, shipped before payment and not yet deferred: it must stay out of A1 and A2 as well.
  const direct = await seedGoodsOrder('legacy-direct', { shippedOn: ['2026-04-01'] })
  const { db } = await import('@/lib/db')
  await db.shipmentLine.updateMany({ where: { shipment: { orderId: direct } }, data: { costLayerSnapshot: [] } })
  const ids = [pinned, uncovered, direct]

  const previewed = await previewedGoods(ids)
  assert.deepEqual(previewed.b, [`${pinned} revenue=10 cogs=4`])
  assert.deepEqual(previewed.a2, [])
  for (const orderId of [uncovered, direct]) {
    assert.ok((await previewRefusalsNaming(orderId)).some((line) => /Missing allocated cost layers/.test(line)), 'and names the order it leaves out')
  }

  const { runDailyBatchSync } = await import('@/lib/connectors/xero/daily-sync')
  await runDailyBatchSync()
  const shipments = await db.shipment.findMany({ where: { orderId: { in: ids }, shipmentJournalDate: { not: null } } })
  assert.deepEqual(shipments.map((shipment) => `${shipment.orderId} revenue=${Number(shipment.revenueRecognizedAmount)} cogs=${Number(shipment.cogsBatchAmount)}`), previewed.b)
  assert.equal((await db.salesOrder.findUniqueOrThrow({ where: { id: direct } })).revenueDeferredDate, null)
})

/** A goods order through A1 and A2 whose shipments wait for paid Group B; `queuedOn` places them in the run's queue. */
async function seedWaiting(label: string, queuedOn: string[], options: { unitCost?: number; deferred?: number } = {}) {
  const { db } = await import('@/lib/db')
  const stamp = new Date('2026-04-02T12:00:00.000Z')
  const orderId = await seedGoodsOrder(label, {
    unitCost: options.unitCost,
    shippedOn: queuedOn.map(() => '2026-04-05'),
    data: { revenueDeferredDate: stamp, unearnedRevenueAmount: options.deferred ?? 10, inventoryAllocatedDate: stamp, allocationBatchAmount: 4 },
  })
  const shipments = await db.shipment.findMany({ where: { orderId }, orderBy: { createdAt: 'asc' } })
  for (const [i, shipment] of shipments.entries()) {
    await db.shipment.update({ where: { id: shipment.id }, data: { createdAt: new Date(`${queuedOn[i]}T00:00:00.000Z`) } })
  }
  return orderId
}

/** A window refusal for a negative cost basis. */
const seedRefused = (label: string, queuedOn: string) => seedWaiting(label, [queuedOn], { unitCost: -6 })

/** Nothing left by earlier tests waits in the queue, and nothing seeded here is left behind to wait in it. */
async function withQueue(limit: number, seeded: () => Promise<void>) {
  const { db } = await import('@/lib/db')
  await db.shipment.updateMany({ where: { shipmentJournalDate: null }, data: { shipmentJournalDate: new Date() } })
  const previous = process.env.XERO_DAILY_BATCH_LIMIT
  process.env.XERO_DAILY_BATCH_LIMIT = String(limit)
  try {
    await seeded()
  } finally {
    await db.shipment.updateMany({ where: { orderId: { in: seededOrderIds }, shipmentJournalDate: null }, data: { shipmentJournalDate: new Date() } })
    if (previous === undefined) delete process.env.XERO_DAILY_BATCH_LIMIT
    else process.env.XERO_DAILY_BATCH_LIMIT = previous
  }
}

/** Runs the batch and returns what it journaled out of the shipments that were still waiting. */
async function postedFromQueue(orderIds: string[]) {
  const { db } = await import('@/lib/db')
  const waiting = await db.shipment.findMany({ where: { orderId: { in: orderIds }, shipmentJournalDate: null }, select: { id: true } })
  const { runDailyBatchSync } = await import('@/lib/connectors/xero/daily-sync')
  await runDailyBatchSync()
  const rows = await db.shipment.findMany({ where: { orderId: { in: orderIds }, shipmentJournalDate: { not: null } } })
  const ids = new Set(waiting.map((row) => row.id))
  return rows.filter((row) => ids.has(row.id) || row.releaseOnly)
    .map((row) => `${row.orderId} revenue=${Number(row.revenueRecognizedAmount)} cogs=${Number(row.cogsBatchAmount)}`).sort()
}

async function freshPreview() {
  const { getXeroDailyBatchPreview } = await import('@/app/actions/xero-daily-batch')
  return getXeroDailyBatchPreview({ force: true })
}

test('the preview fills the Group B slots that several refused shipments free, as the run does', { skip }, async () => {
  await withQueue(2, async () => {
    const refused = [await seedRefused('fill-bad1', '2019-01-01'), await seedRefused('fill-bad2', '2019-01-02'), await seedRefused('fill-bad3', '2019-01-04')]
    const good = [await seedWaiting('fill-good1', ['2019-01-03']), await seedWaiting('fill-good2', ['2019-01-05'])]
    const ids = [...refused, ...good]

    const preview = await freshPreview()
    const previewed = (await previewedGoods(ids)).b
    assert.deepEqual(previewed, good.map((id) => `${id} revenue=10 cogs=4`).sort())
    // Each shipment counted once, and the totals are the listed ones.
    assert.equal(preview.groupB.shipmentCount, 2)
    assert.equal(preview.groupB.totalRevenue, 20)
    assert.equal(preview.groupB.totalCogs, 8)
    assert.equal(preview.refusals?.filter((line) => line.includes('NSR-fill-bad')).length, 3)
    assert.deepEqual(await postedFromQueue(ids), previewed)
  })
})

test('an order split across two preview passes is trued up and costed once, as the run does', { skip }, async () => {
  const { db } = await import('@/lib/db')
  await withQueue(3, async () => {
    const split = await seedWaiting('split', ['2019-01-01', '2019-01-03', '2019-01-04'])
    const refused = await seedRefused('split-bad', '2019-01-02')
    // Costed from the allocation, whose three units cost differently: a unit taken in the first pass is not taken again.
    const layer = (await db.costLayer.findFirstOrThrow({ where: { productId: (await db.orderAllocation.findFirstOrThrow({ where: { orderId: split } })).productId } })).id
    const allocation = await db.orderAllocation.findFirstOrThrow({ where: { orderId: split } })
    await db.orderAllocation.update({
      where: { id: allocation.id },
      data: { costLayerSnapshot: ['4.000000', '5.000000', '6.000000'].map((unitCostBase) => ({ costLayerId: layer, qty: '1.000000', unitCostBase, orderAllocationId: allocation.id, source: 'allocation' })) },
    })
    await db.shipmentLine.updateMany({ where: { shipment: { orderId: split } }, data: { costLayerSnapshot: [] } })

    const previewed = (await previewedGoods([split, refused])).b
    assert.deepEqual(previewed, [`${split} revenue=3.33 cogs=4`, `${split} revenue=3.33 cogs=5`, `${split} revenue=3.34 cogs=6`].sort())
    assert.deepEqual(await postedFromQueue([split, refused]), previewed)
  })
})

test('the preview stops at the run pass bound when every window is refused', { skip }, async () => {
  const { db } = await import('@/lib/db')
  await withQueue(1, async () => {
    const refused: string[] = []
    for (let i = 1; i <= 5; i++) refused.push(await seedRefused(`bound-bad${i}`, `2019-01-0${i}`))
    const beyond = await seedWaiting('bound-good', ['2019-01-09'])
    const ids = [...refused, beyond]

    const preview = await freshPreview()
    assert.equal(preview.groupB.shipmentCount, 0)
    assert.equal(preview.refusals?.filter((line) => line.includes('NSR-bound-bad')).length, 5)
    assert.deepEqual(await postedFromQueue(ids), [])

    // With one refusal fewer the last pass reaches it.
    await db.shipment.updateMany({ where: { orderId: refused[0] }, data: { shipmentJournalDate: new Date() } })
    assert.deepEqual((await previewedGoods(ids)).b, [`${beyond} revenue=10 cogs=4`])
  })
})

test('a slot freed by a refused shipment goes to a release the run has still to record', { skip }, async () => {
  await withQueue(1, async () => {
    const refused = await seedRefused('release-bad', '2019-01-01')
    const release = await seedOrder('release-after-bad', ['gift'], {
      revenueDeferredDate: new Date('2026-04-02T12:00:00.000Z'), unearnedRevenueAmount: 10,
      inventoryAllocatedDate: new Date('2026-04-02T12:00:00.000Z'), allocationBatchAmount: 0, paidAt: new Date('2019-01-01T10:00:00.000Z'),
    })
    const previewed = (await previewedGoods([refused, release])).b
    assert.deepEqual(previewed, [`${release} revenue=10 cogs=0`])
    assert.deepEqual(await postedFromQueue([refused, release]), previewed)
  })
})
