import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified (o3d-yvn8)
import assert from 'node:assert/strict'
import test, { mock } from 'node:test'
import { config } from 'dotenv'

/**
 * OWNER DECISION C against a real database: confirming an operator-asserted UNEARNED_REV_REVERSAL RELEASES the unearned-revenue reversal a
 * refund parked, and the release sizes the figure, queues the journal and clears the park in ONE transaction under the order lock. So a refund
 * staging, or the daily batch, running on the same order at the same moment can never see the journal as confirmed while the park is still
 * set: unearned revenue is reversed at most once.
 *
 * Fixture: one order deferred 100 (the real A1 pass), one operator-asserted UNEARNED_REV_REVERSAL of 30 on it, and one refund PARKED at 70.
 *  1. confirm vs a full refund staging: a staging fired INSIDE the release's enqueue (after the lock is taken) must wait for the release to
 *     commit, and the refund then reverses only what is left (nothing): 30 + 70 + 0 = 100, never 170.
 *  2. confirm vs the daily batch on the same order (shipped, so Group B wants to recognise its deferral): recognised revenue plus what was
 *     reversed never exceeds the 100 deferred.
 *
 * Gated behind RUN_DB_CONCURRENCY_TESTS=1 (`npm run test:concurrency`). Every fixture is created under a unique tag and removed at the end;
 * every assertion is about THIS file's own orders. No network.
 */

const RUN = process.env.RUN_DB_CONCURRENCY_TESTS === '1'
const skip = !RUN && 'set RUN_DB_CONCURRENCY_TESTS=1'

const NO_NETWORK = 'unearned-hold release test: an outbound network call was attempted.'
globalThis.fetch = (async () => { throw new Error(NO_NETWORK) }) as typeof fetch
mock.module('@/lib/security/connector-fetch', {
  namedExports: {
    connectorFetch: async () => { throw new Error(NO_NETWORK) },
    DEFAULT_CONNECTOR_FETCH_TIMEOUT_MS: 30_000,
    DEFAULT_CONNECTOR_FETCH_MAX_RESPONSE_BYTES: 10 * 1024 * 1024,
    isAllAddressesLookup: () => false,
  },
})
mock.module('@/lib/connectors/xero/api', {
  namedExports: {
    xeroGet: async () => ({ ok: true, status: 200, data: { Organisations: [{}] } }),
  },
})

function loadEnv() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_CONCURRENCY_TESTS=1')
}

const ACCOUNTS = {
  plugin_xero_enabled: 'true',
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
const seededCustomerIds: string[] = []
const previousSettings = new Map<string, string | null>()
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function setSetting(key: string, value: string | null) {
  const { db } = await import('@/lib/db')
  if (!previousSettings.has(key)) previousSettings.set(key, (await db.setting.findUnique({ where: { key } }))?.value ?? null)
  if (value === null) await db.setting.deleteMany({ where: { key } })
  else await db.setting.upsert({ where: { key }, update: { value }, create: { key, value } })
}

async function runBatch() {
  const { runDailyBatchSync } = await import('@/lib/connectors/xero/daily-sync')
  return runDailyBatchSync()
}

/** A single-line order of 100, paid and allocated, deferred by the real A1 pass (unearnedRevenueAmount = 100). */
async function seedDeferredOrder(label: string, options: { shipped: boolean }) {
  const { db } = await import('@/lib/db')
  const tag = `UHR-${label}-${process.pid}-${Date.now()}`
  const warehouse = await db.warehouse.create({ data: { code: tag, name: tag, availableForSale: true, active: true } })
  seededWarehouseIds.push(warehouse.id)
  const customer = await db.customer.create({ data: { firstName: 'UHR', lastName: tag, email: `${tag.toLowerCase()}@example.invalid`, active: true } })
  seededCustomerIds.push(customer.id)
  const product = await db.product.create({ data: {
    sku: tag, name: `product ${tag}`, type: 'SIMPLE', lifecycleStatus: 'ACTIVE', salesPriceBase: 100,
    salesPriceTaxInclusive: false, taxCategory: 'STANDARD', stockUnit: 'pcs', oversellAllowed: false, active: true,
  } })
  seededProductIds.push(product.id)
  const layer = await db.costLayer.create({ data: {
    productId: product.id, warehouseId: warehouse.id, receivedQty: 1, remainingQty: 1, unitCostBase: 4,
    receivedAt: new Date('2026-01-01T00:00:00.000Z'), isOpeningStock: true,
  } })
  const order = await db.salesOrder.create({
    data: {
      orderNumber: `SO-${tag}`, status: 'ALLOCATED', currency: 'GBP', fxRateToBase: 1, customerId: customer.id,
      customerName: 'UHR', customerEmail: customer.email, billingAddress: { country: 'GB' } as never, shippingAddress: { country: 'GB' } as never,
      subtotalForeign: 100, shippingForeign: 0, taxForeign: 0, pricesIncludeVat: false, totalForeign: 100,
      subtotalBase: 100, shippingBase: 0, taxBase: 0, totalBase: 100, shipFromWarehouseId: warehouse.id,
      paidAt: new Date('2026-03-12T10:00:00.000Z'), accountingInvoiceId: `INV-${tag}`,
      lines: { create: [{ productId: product.id, sku: product.sku, description: product.name, qty: 1, unitPriceForeign: 100, unitPriceBase: 100, totalForeign: 100, totalBase: 100, cogsBase: 4 }] },
    },
    include: { lines: true },
  })
  seededOrderIds.push(order.id)
  await db.orderAllocation.create({ data: {
    orderId: order.id, lineId: order.lines[0].id, productId: product.id, warehouseId: warehouse.id, qty: 1, createdAt: new Date('2026-03-12T10:30:00.000Z'),
  } })
  const first = await runBatch()
  assert.deepEqual(first.errors.filter((error) => error.includes(order.id) || error.includes(tag)), [])
  const deferred = await db.salesOrder.findUniqueOrThrow({ where: { id: order.id }, select: { unearnedRevenueAmount: true } })
  assert.equal(Number(deferred.unearnedRevenueAmount), 100, 'A1 deferred the order')
  if (options.shipped) {
    await db.shipment.create({
      data: {
        orderId: order.id, warehouseId: warehouse.id, status: 'SHIPPED', shippedAt: new Date('2026-03-13T09:00:00.000Z'), createdAt: new Date('2026-03-13T09:00:00.000Z'),
        lines: { create: [{ lineId: order.lines[0].id, productId: product.id, qty: 1, costLayerSnapshot: [{ costLayerId: layer.id, qty: '1.000000', unitCostBase: '4.000000' }] as never }] },
      },
    })
    await db.salesOrder.update({ where: { id: order.id }, data: { status: 'SHIPPED', shippedAt: new Date('2026-03-13T09:00:00.000Z') } })
  }
  // The operator-asserted journal (a typed document id, never read) carrying 30 of unearned revenue, and the refund PARKED behind it at 70.
  const asserted = await db.accountingSyncLog.create({
    data: {
      type: 'UNEARNED_REV_REVERSAL', connector: 'xero', status: 'SYNCED', referenceType: 'SalesOrder', referenceId: order.id,
      externalTransactionId: `TYPED-${tag}`, settlementBasis: 'OPERATOR_ASSERTION',
      payload: { date: '2026-03-14', reference: `asserted ${tag}`, narration: 'asserted', lines: [{ accountCode: '830', description: 'Unearned revenue reversal: asserted', debit: 30 }, { accountCode: '200', description: 'Unearned revenue reversal: asserted', credit: 30 }] } as never,
    },
  })
  const parked = await db.salesOrderRefund.create({
    data: {
      orderId: order.id, totalForeign: 1, totalBase: 1, totalsBasis: 'NET', source: 'MANUAL_UI', refundedAt: new Date('2026-03-14T09:00:00.000Z'),
      unearnedReversalParkedAmount: 70, unearnedReversedAmount: 0, reversalStagingState: 'STAGED',
    },
  })
  return { order, asserted, parked, tag }
}

async function confirmDeps(onEnqueue?: () => Promise<void>) {
  const { db } = await import('@/lib/db')
  const { getAccountingSettings, queueAccountingSyncTxWithOutcome } = await import('@/lib/accounting')
  const settings = await getAccountingSettings()
  return {
    client: db,
    settings: { connector: settings.connector, unearnedRevenueAccount: settings.unearnedRevenueAccount, salesAccount: settings.salesAccount },
    queueJournal: async (tx: Parameters<typeof queueAccountingSyncTxWithOutcome>[0], request: Parameters<typeof queueAccountingSyncTxWithOutcome>[1]) => {
      // The release's own transaction holds the order lock here. Whatever the hook fires has to wait for this transaction to commit.
      await onEnqueue?.()
      return queueAccountingSyncTxWithOutcome(tx, { ...request, chartConnector: settings.connector, connector: settings.connector ?? undefined })
    },
  }
}

/** Unearned revenue (account 830) debited by every UNEARNED_REV_REVERSAL journal on the order or its refunds. */
async function unearnedReversalDebits(orderId: string): Promise<{ total: number; releaseRows: number }> {
  const { db } = await import('@/lib/db')
  const refunds = await db.salesOrderRefund.findMany({ where: { orderId }, select: { id: true } })
  const rows = await db.accountingSyncLog.findMany({
    where: { type: 'UNEARNED_REV_REVERSAL', OR: [{ referenceType: 'SalesOrder', referenceId: orderId }, { referenceType: 'SalesOrderRefund', referenceId: { in: refunds.map((r) => r.id) } }] },
    select: { payload: true, referenceType: true },
  })
  let total = 0
  for (const row of rows) {
    const lines = ((row.payload as { lines?: Array<{ accountCode: string; debit?: number }> } | null)?.lines ?? [])
    total += lines.filter((line) => line.accountCode === '830').reduce((sum, line) => sum + (line.debit ?? 0), 0)
  }
  return { total, releaseRows: rows.filter((row) => row.referenceType === 'SalesOrderRefund').length }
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
  const shipments = await db.shipment.findMany({ where: { orderId: { in: seededOrderIds } }, select: { id: true, shipmentJournalBatchRef: true } })
  const orders = await db.salesOrder.findMany({ where: { id: { in: seededOrderIds } }, select: { revenueDeferredBatchRef: true, inventoryAllocatedBatchRef: true } })
  const refunds = await db.salesOrderRefund.findMany({ where: { orderId: { in: seededOrderIds } }, select: { id: true } })
  const refs = [
    ...shipments.map((shipment) => shipment.shipmentJournalBatchRef),
    ...orders.flatMap((order) => [order.revenueDeferredBatchRef, order.inventoryAllocatedBatchRef]),
  ].filter((ref): ref is string => !!ref)
  const shipmentIds = shipments.map((shipment) => shipment.id)
  const syncs = await db.accountingSyncLog.findMany({
    where: { OR: [{ referenceId: { in: [...refs, ...seededOrderIds, ...refunds.map((r) => r.id)] } }] },
    select: { id: true },
  })
  await db.accountingJournalConfirmation.deleteMany({ where: { syncLogId: { in: syncs.map((s) => s.id) } } })
  await db.cogsSubledgerMovement.deleteMany({ where: { sourceRef: { in: shipmentIds } } })
  const events = await db.accountingEvent.findMany({ where: { sourceEntityId: { in: refs } }, select: { id: true } })
  await db.accountingEventLog.deleteMany({ where: { accountingEventId: { in: events.map((event) => event.id) } } })
  await db.accountingEvent.deleteMany({ where: { id: { in: events.map((event) => event.id) } } })
  await db.accountingSyncLog.deleteMany({ where: { id: { in: syncs.map((s) => s.id) } } })
  await db.shipmentLine.deleteMany({ where: { shipmentId: { in: shipmentIds } } })
  await db.shipment.deleteMany({ where: { id: { in: shipmentIds } } })
  await db.salesOrderRefundLine.deleteMany({ where: { refund: { orderId: { in: seededOrderIds } } } })
  await db.salesOrderRefund.deleteMany({ where: { orderId: { in: seededOrderIds } } })
  await db.orderAllocation.deleteMany({ where: { orderId: { in: seededOrderIds } } })
  await db.salesOrderLine.deleteMany({ where: { orderId: { in: seededOrderIds } } })
  await db.salesOrder.deleteMany({ where: { id: { in: seededOrderIds } } })
  await db.costLayer.deleteMany({ where: { productId: { in: seededProductIds } } })
  await db.product.deleteMany({ where: { id: { in: seededProductIds } } })
  await db.warehouse.deleteMany({ where: { id: { in: seededWarehouseIds } } })
  await db.customer.deleteMany({ where: { id: { in: seededCustomerIds } } })
  for (const [key, value] of previousSettings) {
    if (value === null) await db.setting.deleteMany({ where: { key } })
    else await db.setting.upsert({ where: { key }, update: { value }, create: { key, value } })
  }
  await db.$disconnect()
})

test('confirm vs a full refund staging on the same order: the staging waits for the release, and unearned revenue is reversed once', { skip }, async () => {
  const { db } = await import('@/lib/db')
  const { confirmAssertedUnearnedReversal } = await import('@/lib/domain/sales/refund-unearned-hold')
  const { createSalesOrderRefund } = await import('@/lib/domain/sales/refund-service')
  const fx = await seedDeferredOrder('refund', { shipped: false })

  let staging: ReturnType<typeof createSalesOrderRefund> | null = null
  let stagingSettled = false
  let settledDuringEnqueue: boolean | null = null
  const deps = await confirmDeps(async () => {
    staging = createSalesOrderRefund(db, {
      orderId: fx.order.id,
      lines: [{ lineId: fx.order.lines[0].id, productId: fx.order.lines[0].productId, description: 'l', qty: 1, totalForeign: 99, totalBase: 99, lineKind: 'sale' }],
      reason: 'full refund racing the release', creditNotePrefix: `CNUHR${process.pid}-`,
    } as never)
    void staging.then(() => { stagingSettled = true }, () => { stagingSettled = true })
    await sleep(1500)
    settledDuringEnqueue = stagingSettled
  })
  const result = await confirmAssertedUnearnedReversal({ syncLogId: fx.asserted.id, amount: 30, userId: 'uhr-test-user' }, deps as never)
  assert.ok(result.ok, result.ok ? '' : result.error)
  assert.deepEqual(result.released, [{ refundId: fx.parked.id, amount: 70 }], 'the parked 70 is released (30 + 70 = the 100 deferred)')
  assert.equal(settledDuringEnqueue, false, 'a staging fired inside the release must wait for the order lock the release holds until it commits')
  const refunded = await staging!
  assert.equal(refunded.success, true, refunded.success ? '' : refunded.error)

  const refunds = await db.salesOrderRefund.findMany({ where: { orderId: fx.order.id }, select: { id: true, unearnedReversalParkedAmount: true, unearnedReversedAmount: true } })
  assert.ok(refunds.every((r) => r.unearnedReversalParkedAmount == null), 'nothing is left parked')
  const reversedByRefunds = refunds.reduce((sum, r) => sum + Number(r.unearnedReversedAmount ?? 0), 0)
  assert.equal(reversedByRefunds, 70, 'the staged refund found the balance already taken and reversed none')
  const debits = await unearnedReversalDebits(fx.order.id)
  assert.equal(debits.total, 100, 'asserted 30 + released 70 = the 100 deferred; the racing refund added nothing')
  assert.equal(debits.releaseRows, 1, 'one release journal')
})

test('confirm vs the daily batch on the same order: recognised revenue plus reversals never exceed the deferral', { skip }, async () => {
  const { db } = await import('@/lib/db')
  const { confirmAssertedUnearnedReversal } = await import('@/lib/domain/sales/refund-unearned-hold')
  const fx = await seedDeferredOrder('batch', { shipped: true })

  let batch: ReturnType<typeof runBatch> | null = null
  const deps = await confirmDeps(async () => {
    batch = runBatch()
    void batch.catch(() => undefined)
    await sleep(1500)
  })
  const result = await confirmAssertedUnearnedReversal({ syncLogId: fx.asserted.id, amount: 30, userId: 'uhr-test-user' }, deps as never)
  assert.ok(result.ok, result.ok ? '' : result.error)
  assert.deepEqual(result.released, [{ refundId: fx.parked.id, amount: 70 }])
  const outcome = await batch!
  assert.deepEqual(outcome.errors.filter((error) => error.includes(fx.order.id) || error.includes(fx.tag)), [])
  // And once more, now that nothing is held: the order is settled, nothing more is recognised past the deferral.
  await runBatch()

  const order = await db.salesOrder.findUniqueOrThrow({ where: { id: fx.order.id }, select: { unearnedRevenueAmount: true, shipments: { select: { revenueRecognizedAmount: true } } } })
  const recognised = order.shipments.reduce((sum, s) => sum + Number(s.revenueRecognizedAmount ?? 0), 0)
  const debits = await unearnedReversalDebits(fx.order.id)
  assert.ok(
    recognised + debits.total <= Number(order.unearnedRevenueAmount) + 0.005,
    `unearned revenue taken twice: recognised ${recognised} + reversed ${debits.total} > deferred ${Number(order.unearnedRevenueAmount)}`,
  )
  assert.equal(debits.releaseRows, 1, 'one release journal')
})
