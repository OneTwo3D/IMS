import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified (o3d-yvn8)
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { config } from 'dotenv'

// The preview is a server action; the permission check needs a request.
mock.module('@/lib/auth/server', { namedExports: { requirePermission: async () => undefined } })

/**
 * A refund of a PARTLY shipped line, through the real daily batch and refund service against a real Postgres.
 * Ordered 5 at price 10 and cost 4, 3 shipped and journaled, refund 1, then one more unit ships.
 *
 * With a return warehouse the refunded unit is a shipped one. Without one nothing came back, so the never-to-ship unit is
 * booked as unshipped (`bookedUnshippedQty`) and later refunds and the daily batch replay exactly that.
 *
 * Offline: the batch only writes PENDING sync-log rows (marked SYNCED here, standing for the connector) and the refund
 * service only RETURNS its syncs. Gated behind RUN_DB_CONCURRENCY_TESTS=1.
 */

const skip = process.env.RUN_DB_CONCURRENCY_TESTS !== '1'

async function openRig() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  const [{ Prisma, PrismaClient }, { PrismaPg }, { createSalesOrderRefund, retrySalesOrderRefundAccounting, recordRefundTransitFromSync }, { runDailyBatchSync }, { db: appDb }, { trimUnshippedAllocationsForRefundTx }, { applyReturnInboundStockTx }, { receiveReturnAgainstExpectationsTx }, { writeOffReturnExpectationTx }] = await Promise.all([
    import('@/app/generated/prisma/client'),
    import('@prisma/adapter-pg'),
    import('@/lib/domain/sales/refund-service'),
    import('@/lib/connectors/xero/daily-sync'),
    import('@/lib/db'),
    import('@/lib/domain/sales/allocation-service'),
    import('@/lib/domain/sales/refund-service'),
    import('@/lib/domain/sales/return-expectation-receipt'),
    import('@/lib/domain/sales/return-expectation-writeoff'),
  ])
  const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL!, max: 4 }) })
  return { Prisma, db, appDb, createSalesOrderRefund, retrySalesOrderRefundAccounting, recordRefundTransitFromSync, runDailyBatchSync, trimUnshippedAllocationsForRefundTx, applyReturnInboundStockTx, receiveReturnAgainstExpectationsTx, writeOffReturnExpectationTx }
}
type Rig = Awaited<ReturnType<typeof openRig>>

const SETTINGS: Array<[string, string]> = [
  ['xero_sync_enabled', 'true'], ['xero_cogs_account', '5000'], ['xero_inventory_account', '1200'],
  ['xero_allocated_inventory_account', '1210'], ['xero_unearned_revenue_account', '2100'], ['xero_sales_account', '4000'],
  ['xero_transit_account', '1250'],
]
const accountingSettings = {
  connector: 'xero', syncEnabled: true, salesAccount: '4000', shippingAccount: '4010', discountAccount: '', cogsAccount: '5000',
  inventoryRevaluationAccount: '', inventoryAccount: '1200', allocatedInventoryAccount: '1210', unearnedRevenueAccount: '2100',
  transitAccount: '1250', accountsReceivableAccount: '', accountsPayableAccount: '', realisedFxGainLossAccount: '',
  unrealisedFxGainLossAccount: '', manufacturingOverheadAccount: '', euVatIossAccount: '', euVatDdpAccount: '', euFeeAccount: '',
  roundingDifferenceAccount: '', paymentAccountMap: '{}', invoiceUrlTemplate: '', billUrlTemplate: '', reverseChargeSalesTaxType: '',
} as never

type Line = { accountCode: string; debit?: number; credit?: number }
const BATCH_TYPES = ['DAILY_BATCH_REVENUE_DEFERRAL', 'DAILY_BATCH_INVENTORY_ALLOC', 'DAILY_BATCH_GROUP_B'] as const
/** What an arrival and a write-off of goods in transit queue. */
const RETURN_TYPES = ['STOCK_RECEIPT', 'INVENTORY_ADJUSTMENT'] as const
/** Makes Xero the live ledger (for the arrival and write-off journals) and holds refunded goods in transit. */
const TRANSIT_SETTINGS: Array<[string, string]> = [['plugin_xero_enabled', 'true'], ['refund_returns_in_transit_enabled', 'true']]

/** One unit of the line's product: itself (cost 4), or the components of a kit. */
type Part = { factor: number; unitCost: number }
type Options = {
  /** Units the order allocation holds (default: all 5). Fewer = the rest is backordered. */
  allocated?: number
  status?: 'ALLOCATED' | 'PROCESSING'
  kit?: Part[]
}
type RefundOptions = { withReturn?: boolean; storefront?: boolean; chargeback?: boolean }

async function scenario(rig: Rig, options: Options) {
  const { Prisma, db } = rig
  const D = (v: string | number) => new Prisma.Decimal(String(v))
  const suffix = randomUUID().replace(/-/g, '').slice(0, 12)
  for (const [key, value] of SETTINGS) await db.setting.upsert({ where: { key }, create: { key, value }, update: { value } })
  await db.accountingSyncLog.deleteMany({ where: { type: { in: [...BATCH_TYPES, ...RETURN_TYPES] } } })
  const ORDERED = 5
  const allocated = options.allocated ?? ORDERED
  const main = await db.warehouse.create({ data: { code: `PM${suffix.slice(0, 8)}`, name: `ps main ${suffix}` }, select: { id: true } })
  const returns = await db.warehouse.create({ data: { code: `PR${suffix.slice(0, 8)}`, name: `ps returns ${suffix}` }, select: { id: true } })
  const product = await db.product.create({ data: { sku: `PS-${suffix}`, name: `ps ${suffix}`, type: options.kit ? 'KIT' : 'SIMPLE' }, select: { id: true } })
  const parts: Array<Part & { productId: string; warehouseId: string; layerId: string; allocationId: string }> = []
  const order = await db.salesOrder.create({
    data: {
      orderNumber: `PS-${suffix.slice(0, 8)}`, status: options.status ?? 'ALLOCATED', currency: 'GBP', fxRateToBase: D(1),
      subtotalForeign: D(50), totalForeign: D(50), subtotalBase: D(50), taxBase: D(0), totalBase: D(50),
      accountingInvoiceId: `INV-${suffix}`, paidAt: new Date(),
      lines: { create: [{ productId: product.id, description: 'ps', qty: D(ORDERED), unitPriceForeign: D(10), unitPriceBase: D(10), taxForeign: D(0), taxBase: D(0), totalForeign: D(50), totalBase: D(50) }] },
    },
    select: { id: true, lines: { select: { id: true } } },
  })
  const lineId = order.lines[0].id
  for (const [index, part] of (options.kit ?? [{ factor: 1, unitCost: 4 }]).entries()) {
    const productId = options.kit
      ? (await db.product.create({ data: { sku: `PC${index}-${suffix}`, name: `pc ${index}`, type: 'SIMPLE' }, select: { id: true } })).id
      : product.id
    if (options.kit) await db.productComponent.create({ data: { productId: product.id, componentId: productId, qty: D(part.factor) } })
    const layer = await db.costLayer.create({ data: { productId, warehouseId: main.id, receivedQty: D(ORDERED * part.factor), remainingQty: D(ORDERED * part.factor), unitCostBase: D(part.unitCost) }, select: { id: true } })
    const allocation = await db.orderAllocation.create({ data: { orderId: order.id, lineId, productId, warehouseId: main.id, qty: D(allocated * part.factor) }, select: { id: true } })
    await db.stockLevel.create({ data: { productId, warehouseId: main.id, quantity: D(ORDERED * part.factor), reservedQty: D(allocated * part.factor) } })
    parts.push({ ...part, productId, warehouseId: main.id, layerId: layer.id, allocationId: allocation.id })
  }
  const productIds = [...new Set([product.id, ...parts.map((part) => part.productId)])]

  const refundJournals: Line[][] = []
  let creditNotes = 0
  let externalRefundId = Math.floor(Math.random() * 1_000_000_000)
  const batch = async () => {
    const run = await rig.runDailyBatchSync()
    assert.deepEqual(run.errors, [], 'the batch ran clean')
    await db.accountingSyncLog.updateMany({ where: { type: { in: [...BATCH_TYPES] } }, data: { status: 'SYNCED' } })
  }
  /** The refund's journals as the caller queues them: the sync rows, and the transit sub-ledger row of a COGS reversal. */
  const queueReversals = async (syncs: unknown) => {
    for (const sync of (syncs ?? []) as Array<{ type: string; referenceType: string; referenceId: string; idempotencyKey?: string; payload: Record<string, unknown> }>) {
      // Every staged journal gets its sync row, as in production: later refunds and the batch read them.
      await db.accountingSyncLog.create({ data: { connector: 'xero', type: sync.type as never, status: 'SYNCED', referenceType: sync.referenceType, referenceId: sync.referenceId, payload: { ...sync.payload, _idempotencyKey: sync.idempotencyKey } as never } })
      if (sync.type === 'COGS_REVERSAL') await rig.recordRefundTransitFromSync(db, sync as never, { queued: true })
    }
  }
  let shipped = 0
  const ship = async (units: number, journalable = true, extra: { snapshot?: boolean; onlyPart?: number } = {}) => {
    await db.shipment.create({
      data: {
        orderId: order.id, warehouseId: main.id, status: journalable ? 'SHIPPED' : 'PICKING', shippedAt: journalable ? new Date() : null,
        createdAt: new Date(Date.now() - 60_000 + shipped * 1000),
        lines: {
          create: parts.filter((_, index) => extra.onlyPart == null || index === extra.onlyPart).map((part) => ({
            lineId, productId: part.productId, qty: D(units * part.factor),
            costLayerSnapshot: extra.snapshot === false ? [] : [{ costLayerId: part.layerId, qty: String(units * part.factor), unitCostBase: String(part.unitCost), orderAllocationId: part.allocationId }],
          })),
        },
      },
    })
    if (extra.onlyPart == null) shipped += units
    if (!journalable) return
    // With no snapshot nothing has been consumed yet: Group B does it.
    for (const part of extra.onlyPart == null && extra.snapshot !== false ? parts : []) {
      await db.costLayer.update({ where: { id: part.layerId }, data: { remainingQty: D((ORDERED - shipped) * part.factor) } })
      await db.stockLevel.update({ where: { productId_warehouseId: { productId: part.productId, warehouseId: main.id } }, data: { quantity: D((ORDERED - shipped) * part.factor), reservedQty: D(Math.max(0, allocated - shipped) * part.factor) } })
    }
  }
  const request = (qty: number, how: RefundOptions = {}, settings: typeof accountingSettings = accountingSettings) => rig.createSalesOrderRefund(db, {
    orderId: order.id,
    lines: [{ lineId, productId: product.id, description: 'ps', qty, totalBase: qty * 10 }],
    reason: 'Customer refund', creditNotePrefix: `PS${suffix.slice(0, 6)}-`,
    ...(how.withReturn ? { returnWarehouseId: returns.id } : {}),
    ...(how.storefront ? { externalRefundId: ++externalRefundId } : {}),
    ...(how.chargeback ? { chargeback: true } : {}),
    accountingSettings: settings, activeAccountingConnector: 'xero',
  })
  const refund = async (qty: number, how: RefundOptions = {}) => {
    const result = await request(qty, how)
    assert.equal(result.success, true, `refund (${result.success ? '' : result.error})`)
    if (!result.success) return
    assert.equal(result.accountingWarning, undefined)
    creditNotes += qty * 10
    for (const sync of result.accountingSyncs) {
      const lines = (sync.payload as { lines?: Line[] }).lines
      if (lines && sync.type !== 'CREDIT_NOTE') refundJournals.push(lines)
    }
    await queueReversals(result.accountingSyncs)
    // Standing for the caller queuing those journals: until then the next refund is refused.
    await db.salesOrderRefund.update({ where: { id: result.createdRefund.id }, data: { accountingRetryRequired: false } })
    return result.createdRefund.id
  }
  /** Ledger balances (DR - CR) over the batch and refund journals, plus COGS and the sales the order ends with. */
  const balances = async () => {
    const all = await ledgerLines()
    const net = (code: string) => Math.round(all.filter((l) => l.accountCode === code).reduce((s, l) => s + (l.debit ?? 0) - (l.credit ?? 0), 0) * 100) / 100
    // Sales: the invoice (CR 50, posted outside these journals), the credit notes, and every journal line on the account.
    return { unearned: net('2100') + 0, allocated: net('1210') + 0, cogs: net('5000') + 0, sales: 50 - creditNotes - net('4000') }
  }
  /** Inventory (DR - CR): A2 credits it with what it allocates; a return debits it. */
  const inventory = () => net('1200')
  /** A refund whose accounting staging fails once (the settings cannot be read), to be retried later. */
  const refundFailingStaging = async (qty: number, how: RefundOptions = {}) => {
    const broken = new Proxy(accountingSettings as object, {
      get: (target, key) => { if (key === 'inventoryAccount' || key === 'unearnedRevenueAccount' || key === 'transitAccount') throw new Error('settings unavailable'); return Reflect.get(target, key) },
    }) as never
    const result = await request(qty, how, broken)
    assert.equal(result.success, true, `refund (${result.success ? '' : result.error})`)
    if (!result.success) throw new Error('unreachable')
    assert.notEqual(result.accountingWarning, undefined, 'the staging failed')
    creditNotes += qty * 10
    return result.createdRefund.id
  }
  const retry = async (refundId: string) => {
    const result = await rig.retrySalesOrderRefundAccounting(db, { refundId, accountingSettings, activeAccountingConnector: 'xero' })
    assert.equal(result.success, true, `retry (${result.success ? '' : result.error})`)
    if (!result.success) return
    for (const sync of result.accountingSyncs ?? []) {
      const lines = (sync.payload as { lines?: Line[] }).lines
      if (lines && sync.type !== 'CREDIT_NOTE') refundJournals.push(lines)
    }
    await queueReversals(result.accountingSyncs)
    await db.salesOrderRefund.update({ where: { id: refundId }, data: { accountingRetryRequired: false } })
  }
  /** A logged parcel of `qty` units booked in through the returns inbox, as the restock does it. */
  const arrive = async (qty: number, productId = product.id) => db.$transaction(async (tx) => {
    const inbox = await tx.wmsReturnsInbox.create({ data: { connector: 'mintsoft', externalReturnId: `PS-${randomUUID()}`, orderId: order.id, productId, qty: D(qty), receivedAt: new Date() }, select: { id: true } })
    const received = await rig.receiveReturnAgainstExpectationsTx(tx, { inboxId: inbox.id, orderId: order.id, productId, qty, arrivedAt: new Date(), accounting: { connector: 'xero', syncEnabled: true } })
    await rig.applyReturnInboundStockTx(tx, { referenceType: 'WmsReturnsInbox', referenceId: inbox.id, warehouseId: returns.id, rows: received.rows, note: 'test arrival' })
    await tx.wmsReturnsInbox.update({ where: { id: inbox.id }, data: { status: 'RESTOCKED', resolvedAt: new Date() } })
  }, { timeout: 30_000 })
  const document = async () => db.returnExpectation.findMany({ where: { orderId: order.id }, orderBy: { createdAt: 'asc' }, include: { lines: true } })
  /** Writes off `qty` units of the order's first return document. */
  const writeOff = async (qty: number) => {
    const [first] = await document()
    await db.$transaction((tx) => rig.writeOffReturnExpectationTx(tx, { expectationId: first.id, requestKey: randomUUID(), userId: null, reason: 'parcel lost in the post', lines: [{ lineId: first.lines[0].id, qty }], accounting: { connector: 'xero', syncEnabled: true } }), { timeout: 30_000 })
  }
  /** Every journal line IMS sends: the batch's, the refunds' and the arrivals' and write-offs'. A shadowed row is never sent. */
  const ledgerLines = async () => {
    const rows = await db.accountingSyncLog.findMany({ where: { type: { in: [...BATCH_TYPES, ...RETURN_TYPES] } }, select: { payload: true, settlementBasis: true } })
    return [...rows.filter((row) => row.settlementBasis !== 'HELD_SHADOW').map((row) => (row.payload as { lines: Line[] }).lines), ...refundJournals].flat()
  }
  const net = async (code: string) => Math.round((await ledgerLines()).filter((l) => l.accountCode === code).reduce((sum, l) => sum + (l.debit ?? 0) - (l.credit ?? 0), 0) * 100) / 100
  /** The value of the order's products on hand, in every warehouse. */
  const stockValue = async () => (await db.costLayer.findMany({ where: { productId: { in: productIds } }, select: { remainingQty: true, unitCostBase: true } }))
    .reduce((sum, layer) => sum + Number(layer.remainingQty) * Number(layer.unitCostBase), 0)
  /** The `bookedUnshippedQty` of each refund line, oldest first. */
  const booked = async () => (await db.salesOrderRefundLine.findMany({ where: { refund: { orderId: order.id } }, orderBy: { refund: { createdAt: 'asc' } }, select: { bookedUnshippedQty: true } }))
    .map((line) => (line.bookedUnshippedQty == null ? null : Number(line.bookedUnshippedQty)))
  const restocked = async () => (await db.costLayer.findMany({ where: { productId: { in: productIds }, warehouseId: returns.id }, select: { receivedQty: true } }))
    .reduce((s, l) => s + Number(l.receivedQty), 0)
  /** What the refund's post-commit release does: give back the reservation of the units that will never ship. */
  const release = () => db.$transaction((tx) => rig.trimUnshippedAllocationsForRefundTx(tx, { orderId: order.id, noDemand: false, userId: null }))

  const clean = async () => {
    const documents = await db.returnExpectation.findMany({ where: { orderId: order.id }, select: { id: true, refundId: true } })
    const refundIds = (await db.salesOrderRefund.findMany({ where: { orderId: order.id }, select: { id: true } })).map((r) => r.id)
    await db.accountingSyncLog.deleteMany({ where: { OR: [{ type: { in: [...BATCH_TYPES, ...RETURN_TYPES] } }, { referenceType: 'SalesOrderRefund', referenceId: { in: refundIds } }] } }).catch(() => {})
    await db.transitSubledgerMovement.deleteMany({ where: { sourceRef: { in: refundIds } } }).catch(() => {})
    await db.cogsSubledgerMovement.deleteMany({ where: { sourceRef: { in: [...refundIds, ...documents.map((d) => d.id)] } } }).catch(() => {})
    await db.returnExpectationWriteOff.deleteMany({ where: { expectationId: { in: documents.map((d) => d.id) } } }).catch(() => {})
    await db.returnExpectationLine.deleteMany({ where: { expectationId: { in: documents.map((d) => d.id) } } }).catch(() => {})
    await db.returnExpectation.deleteMany({ where: { orderId: order.id } }).catch(() => {})
    await db.cogsSubledgerMovement.deleteMany({ where: { OR: [{ idempotencyKey: { startsWith: 'dispatch:' } }, { idempotencyKey: { startsWith: 'refund-unjournaled-return:' } }] } }).catch(() => {})
    // The arrival and COGS-reversal warnings are filed under the refund's id, and other files count them globally.
    await db.activityLog.deleteMany({ where: { entityId: { in: [order.id, ...refundIds] } } }).catch(() => {})
    await db.integrationOutbox.deleteMany({ where: { payloadJson: { path: ['orderId'], equals: order.id } } }).catch(() => {})
    await db.salesOrderRefundInboxAdoption.deleteMany({ where: { refund: { orderId: order.id } } }).catch(() => {})
    await db.wmsReturnsInbox.deleteMany({ where: { orderId: order.id } }).catch(() => {})
    await db.stockMovement.deleteMany({ where: { productId: { in: productIds } } }).catch(() => {})
    await db.costLayerSourceLine.deleteMany({ where: { costLayer: { productId: { in: productIds } } } }).catch(() => {})
    await db.costLayer.deleteMany({ where: { productId: { in: productIds } } }).catch(() => {})
    await db.salesOrderRefundLine.deleteMany({ where: { refund: { orderId: order.id } } }).catch(() => {})
    await db.salesOrderRefund.deleteMany({ where: { orderId: order.id } }).catch(() => {})
    await db.shipmentLine.deleteMany({ where: { shipment: { orderId: order.id } } }).catch(() => {})
    await db.shipment.deleteMany({ where: { orderId: order.id } }).catch(() => {})
    await db.orderAllocation.deleteMany({ where: { orderId: order.id } }).catch(() => {})
    await db.salesOrderLine.deleteMany({ where: { orderId: order.id } }).catch(() => {})
    await db.salesOrder.delete({ where: { id: order.id } }).catch(() => {})
    await db.stockLevel.deleteMany({ where: { productId: { in: productIds } } }).catch(() => {})
    await db.productComponent.deleteMany({ where: { productId: product.id } }).catch(() => {})
    await db.warehouse.deleteMany({ where: { id: { in: [main.id, returns.id] } } }).catch(() => {})
    for (const id of [...productIds].reverse()) await db.product.delete({ where: { id } }).catch(() => {})
  }
  /** A credit note posted outside this rig (a seeded refund). */
  const creditNote = (value: number) => { creditNotes += value }

  /** A journal posted outside this rig (a seeded refund's). */
  const posted = (lines: Line[]) => { refundJournals.push(lines) }

  return { arrive, document, writeOff, net, stockValue, posted, inventory, refundFailingStaging, retry, creditNote, batch, ship, refund, request, balances, booked, restocked, release, clean, db, orderId: order.id, productId: product.id, returnsId: returns.id, parts, rig, lineId }
}
type Scenario = Awaited<ReturnType<typeof scenario>>

async function withOrder(options: Options, body: (s: Scenario) => Promise<void>) {
  const rig = await openRig()
  let s: Scenario | undefined
  try {
    s = await scenario(rig, options)
    await body(s)
  } finally {
    await s?.clean()
    await rig.db.$disconnect()
    await rig.appDb.$disconnect()
  }
}

/** A1 (defers 50) and A2, then 3 of 5 ship and are journaled by Group B (30 recognised). */
async function threeShipped(options: Options, body: (s: Scenario) => Promise<void>) {
  await withOrder(options, async (s) => {
    await s.batch()
    await s.ship(3)
    await s.batch()
    await body(s)
  })
}

const closed = { unearned: 0, allocated: 0, cogs: 16, sales: 40 }

test('refund 1 WITH a return: the shipped unit comes back and the books close', { skip }, async () => {
  await threeShipped({}, async (s) => {
    await s.refund(1, { withReturn: true })
    assert.deepEqual(await s.booked(), [0])
    assert.equal(await s.restocked(), 1, 'one whole unit restocked')
    await s.ship(1)
    await s.batch()
    // 4 shipped, 1 of them returned; the fifth unit is still to ship.
    assert.deepEqual(await s.balances(), { unearned: -10, allocated: 4, cogs: 12, sales: 30 })
    await s.ship(1)
    await s.batch()
    assert.deepEqual(await s.balances(), closed)
  })
})

test('refund 1 WITHOUT a return: the unshipped unit is refunded and the books close when the rest ships', { skip }, async () => {
  await threeShipped({}, async (s) => {
    await s.refund(1)
    assert.deepEqual(await s.booked(), [1])
    await s.ship(1)
    await s.batch()
    assert.deepEqual(await s.balances(), closed)
  })
})

test('two refunds without a return, then the rest in full', { skip }, async () => {
  await threeShipped({}, async (s) => {
    await s.refund(1)
    await s.refund(1)
    assert.deepEqual(await s.booked(), [1, 1])
    assert.deepEqual(await s.balances(), { unearned: 0, allocated: 0, cogs: 12, sales: 30 })
    await s.refund(3)
    assert.deepEqual(await s.balances(), { unearned: 0, allocated: 0, cogs: 12, sales: 0 })
  })
})

test('a refund larger than the unshipped quantity splits across both', { skip }, async () => {
  await threeShipped({}, async (s) => {
    await s.refund(3)
    assert.deepEqual(await s.booked(), [2])
    assert.deepEqual(await s.balances(), { unearned: 0, allocated: 0, cogs: 12, sales: 20 })
  })
})

test('a refund booked before the column (NULL, shipped-first) followed by a new one', { skip }, async () => {
  await threeShipped({}, async (s) => {
    // What the old booking of 1 unit without a return left behind: nothing consumed, nothing reversed, no column.
    await s.db.salesOrderRefund.create({
      data: {
        orderId: s.orderId, totalForeign: 10, totalBase: 10, totalsBasis: 'NET', reversalStagingState: 'STAGED', unearnedReversedAmount: 0, allocatedReliefAmount: 0,
        lines: { create: [{ salesOrderLineId: s.lineId, productId: s.productId, description: 'ps', qty: 1, unitPriceBase: 10, totalBase: 10, costLayerSnapshot: [] }] },
      },
    })
    s.creditNote(10) // the old refund's own
    await s.refund(1)
    assert.deepEqual(await s.booked(), [null, 1], 'the old line is not backfilled')
    const after = await s.balances()
    // The old refund line is not rewritten. Its Allocated 4 is closed by the refund that finishes the order; its Unearned by the sweep.
    assert.deepEqual(after, { unearned: 0, allocated: 0, cogs: 12, sales: 30 })
  })
})

test('a return and then a no-return refund on one line', { skip }, async () => {
  await threeShipped({}, async (s) => {
    await s.refund(1, { withReturn: true })
    await s.refund(1)
    assert.deepEqual(await s.booked(), [0, 1])
    await s.ship(1)
    await s.batch()
    assert.deepEqual(await s.balances(), { unearned: 0, allocated: 0, cogs: 12, sales: 30 })
  })
})

test('a no-return refund and then a return of every shipped unit', { skip }, async () => {
  await threeShipped({}, async (s) => {
    await s.refund(1)
    await s.ship(1)
    await s.batch()
    await s.refund(4, { withReturn: true })
    assert.equal(await s.restocked(), 4)
    assert.deepEqual(await s.booked(), [1, 0])
    assert.deepEqual(await s.balances(), { unearned: 0, allocated: 0, cogs: 0, sales: 0 })
  })
})

test('a kit: the unshipped kit is refunded component by component', { skip }, async () => {
  // Cost per kit: 1 x 2 + 2 x 1 = 4, as for the plain product.
  await threeShipped({ kit: [{ factor: 1, unitCost: 2 }, { factor: 2, unitCost: 1 }] }, async (s) => {
    await s.refund(1)
    assert.deepEqual(await s.booked(), [1])
    await s.ship(1)
    await s.batch()
    assert.deepEqual(await s.balances(), closed)
  })
})

test('backordered units (no allocation cost basis): booked as unshipped, Unearned reversed, no Allocated relief, no refusal', { skip }, async () => {
  await threeShipped({ allocated: 3 }, async (s) => {
    await s.refund(1)
    await s.refund(1)
    assert.deepEqual(await s.booked(), [1, 1])
    assert.deepEqual(await s.balances(), { unearned: 0, allocated: 0, cogs: 12, sales: 30 })
  })
})

test('a partly allocated order with nothing shipped: the pinned units still to ship keep their Allocated basis', { skip }, async () => {
  await withOrder({ allocated: 3 }, async (s) => {
    await s.batch()
    await s.refund(1) // one of the two backordered units
    assert.deepEqual(await s.booked(), [1])
    assert.equal((await s.balances()).allocated, 12, 'the three pinned units all still ship')
    await s.ship(3)
    await s.batch()
    // 40 is left to deliver on this order; one unit (10) is still backordered.
    assert.deepEqual(await s.balances(), { unearned: -10, allocated: 0, cogs: 12, sales: 30 })
  })
})

test('a unit picked but not yet journaled keeps its basis for the shipment', { skip }, async () => {
  await threeShipped({}, async (s) => {
    await s.ship(2, false) // picked: committed, so there is nothing free to cancel
    await s.refund(1)
    assert.deepEqual(await s.booked(), [0])
  })
})

test('refund before A2 has run: A2 then debits only what still ships (the release has run)', { skip }, async () => {
  await withOrder({ status: 'PROCESSING' }, async (s) => {
    await s.batch() // A1 only
    await s.refund(1)
    assert.deepEqual(await s.booked(), [1])
    await s.release()
    await s.db.salesOrder.update({ where: { id: s.orderId }, data: { status: 'ALLOCATED' } })
    await s.batch() // A2
    await s.ship(4)
    await s.batch()
    assert.deepEqual(await s.balances(), closed)
  })
})

test('refund before A2 has run and before the release: A2 debits the refunded unit too, and it stays in Allocated', { skip }, async () => {
  await withOrder({ status: 'PROCESSING' }, async (s) => {
    await s.batch()
    await s.refund(1)
    await s.db.salesOrder.update({ where: { id: s.orderId }, data: { status: 'ALLOCATED' } })
    await s.batch()
    await s.ship(4)
    await s.batch()
    // A2 debited the refunded unit too; the last shipment closes the 4 that nothing will ship.
    assert.deepEqual(await s.balances(), closed)
  })
})

test('refund before anything is deferred or journaled: the booking is still recorded, and a later refund replays it', { skip }, async () => {
  await withOrder({}, async (s) => {
    await s.refund(1)
    assert.deepEqual(await s.booked(), [1])
    await s.release()
    await s.batch() // A1 (nets the refund) and A2
    await s.ship(3)
    await s.batch()
    await s.refund(1)
    assert.deepEqual(await s.booked(), [1, 1])
    const after = await s.balances()
    assert.equal(after.unearned, 0)
    assert.equal(after.allocated, 0)
  })
})

test('a storefront refund cancels an unshipped unit first, with and without a return warehouse', { skip }, async () => {
  for (const withReturn of [false, true]) {
    await threeShipped({}, async (s) => {
      await s.refund(1, { storefront: true, withReturn })
      assert.deepEqual(await s.booked(), [1], `withReturn=${withReturn}`)
      await s.ship(1)
      await s.batch()
      // 4 of 5 ship, and nothing came back.
      assert.deepEqual(await s.balances(), { unearned: 0, allocated: 0, cogs: 16, sales: 40 }, `withReturn=${withReturn}`)
    })
  }
})

test('a storefront refund whose returned unit is parked for unknown cost still cancels the unshipped ones', { skip }, async () => {
  await threeShipped({}, async (s) => {
    await s.db.shipmentLine.updateMany({ where: { shipment: { orderId: s.orderId } }, data: { costLayerSnapshot: [] } })
    await s.refund(3, { storefront: true, withReturn: true })
    assert.equal(await s.db.activityLog.count({ where: { entityId: s.orderId, action: 'refund_return_parked_unknown_cost' } }), 1)
    assert.equal(await s.restocked(), 0)
    assert.deepEqual(await s.booked(), [2])
    // Nothing is left to ship. The parked unit's cost stays in COGS until it is known.
    assert.deepEqual(await s.balances(), { unearned: 0, allocated: 0, cogs: 12, sales: 20 })
  })
})

test('a refund that adopts a returns-inbox arrival stays shipped-first, then a no-return refund takes the unshipped unit', { skip }, async () => {
  await threeShipped({}, async (s) => {
    const key = 'refund_returns_in_transit_enabled'
    await s.db.setting.upsert({ where: { key }, create: { key, value: 'true' }, update: { value: 'true' } })
    try {
      const inbox = await s.db.wmsReturnsInbox.create({ data: { connector: 'mintsoft', externalReturnId: `PS-${randomUUID()}`, orderId: s.orderId, productId: s.productId, qty: 1, status: 'RESTOCKED' }, select: { id: true } })
      await s.db.$transaction((tx) => s.rig.applyReturnInboundStockTx(tx, { referenceType: 'WmsReturnsInbox', referenceId: inbox.id, warehouseId: s.returnsId, rows: [{ productId: s.productId, qty: 1, unitCostBase: 4 }], note: 'test restock' }))
      await s.refund(1, { withReturn: true })
      assert.equal(await s.db.salesOrderRefundInboxAdoption.count({ where: { refund: { orderId: s.orderId } } }), 1)
      assert.deepEqual(await s.booked(), [0])
      await s.refund(1)
      assert.deepEqual(await s.booked(), [0, 1])
      // Three shipped, one of them already came back through the adoption: only two can come back now.
      await s.db.setting.deleteMany({ where: { key } })
      assert.deepEqual(await s.balances(), { unearned: -10, allocated: 4, cogs: 12, sales: 20 }, 'one unit still to ship')
      await s.refund(3, { withReturn: true })
      assert.equal(await s.restocked(), 3, 'one adopted arrival plus two')
      // Only the adopted unit's cost is left in COGS (the operator task moves it).
      assert.deepEqual(await s.balances(), { unearned: 0, allocated: 0, cogs: 4, sales: 0 })
    } finally {
      await s.db.setting.deleteMany({ where: { key } })
    }
  })
})

test('a refund with a return warehouse and nothing to return stays shipped-first', { skip }, async () => {
  await withOrder({}, async (s) => {
    await s.batch()
    const result = await s.request(1, { withReturn: true })
    // The operator path refuses a return on a line that shipped nothing: there is no such booking to replay.
    assert.equal(result.success, false)
  })
})

test('a chargeback keeps the shipped-first booking', { skip }, async () => {
  await threeShipped({}, async (s) => {
    const result = await s.rig.createSalesOrderRefund(s.db, {
      orderId: s.orderId, lines: [{ lineId: s.lineId, productId: s.productId, description: 'ps', qty: 1, totalBase: 10 }],
      reason: 'Chargeback', creditNotePrefix: 'PSCB-', chargeback: true, accountingSettings, activeAccountingConnector: 'xero',
    })
    assert.equal(result.success, true, result.success ? '' : result.error)
    assert.deepEqual(await s.booked(), [0])
  })
})

// A REFUND MADE AFTER DISPATCH AND BEFORE THE SHIPMENT IS JOURNALED. The units have left: Group B relieves their Allocated
// Inventory, so no refund may. A returned unit's COGS is reversed (DR Inventory / CR COGS) in the same Group B journal.
async function dispatchedNotJournaled(dispatched: number, body: (s: Scenario) => Promise<void>, options: Options = {}, snapshot = true) {
  await withOrder(options, async (s) => {
    await s.batch()
    await s.ship(dispatched, true, { snapshot })
    await body(s)
  })
}
/** Inventory after A2 moved all 20 to Allocated; a returned unit puts its 4 back. */
const A2_INVENTORY = -20

for (const [name, how] of [['made in IMS', {}], ['from the shop', { storefront: true }], ['as a chargeback', { chargeback: true }]] as const) {
  test(`all 5 dispatched, not journaled, a refund ${name} without a return leaves Allocated to Group B`, { skip }, async () => {
    for (const twice of [false, true]) {
      if (twice && 'chargeback' in how) continue
      await dispatchedNotJournaled(5, async (s) => {
        await s.refund(1, how)
        if (twice) await s.refund(1, how)
        assert.deepEqual(await s.booked(), twice ? [0, 0] : [0])
        await s.batch()
        await s.batch() // a rerun adds nothing
        assert.deepEqual(await s.balances(), { unearned: 0, allocated: 0, cogs: 20, sales: twice ? 30 : 40 }, `twice=${twice}`)
        assert.equal(await s.inventory(), A2_INVENTORY)
      })
    }
  })
}

for (const [name, how] of [['made in IMS', { withReturn: true }], ['from the shop into the default warehouse', { withReturn: true, storefront: true }]] as const) {
  test(`all 5 dispatched, not journaled, a refund ${name} WITH a return: one unit back into stock and out of COGS`, { skip }, async () => {
    await dispatchedNotJournaled(5, async (s) => {
      await s.refund(1, how)
      assert.deepEqual(await s.booked(), [0])
      assert.equal(await s.restocked(), 1)
      await s.batch()
      await s.batch()
      assert.deepEqual(await s.balances(), { unearned: 0, allocated: 0, cogs: 16, sales: 40 })
      assert.equal(await s.inventory(), A2_INVENTORY + 4)
    })
  })
}

test('3 of 5 dispatched, not journaled, refund 3 without a return: only the two unshipped units are relieved', { skip }, async () => {
  await dispatchedNotJournaled(3, async (s) => {
    await s.refund(3)
    assert.deepEqual(await s.booked(), [2])
    await s.batch()
    assert.deepEqual(await s.balances(), { unearned: 0, allocated: 0, cogs: 12, sales: 20 })
    assert.equal(await s.inventory(), A2_INVENTORY + 8, 'the two units that will never ship go back out of Allocated')
  })
})

test('3 of 5 dispatched, not journaled, refund 1 with a return, then the rest ships', { skip }, async () => {
  await dispatchedNotJournaled(3, async (s) => {
    await s.refund(1, { withReturn: true })
    assert.deepEqual(await s.booked(), [0])
    await s.batch()
    await s.ship(2)
    await s.batch()
    assert.deepEqual(await s.balances(), { unearned: 0, allocated: 0, cogs: 16, sales: 40 })
    assert.equal(await s.inventory(), A2_INVENTORY + 4)
  })
})

test('a return before journaling cancels nothing: the next refund without a return still takes both unshipped units', { skip }, async () => {
  await dispatchedNotJournaled(3, async (s) => {
    await s.refund(1, { withReturn: true })
    await s.refund(2)
    assert.deepEqual(await s.booked(), [0, 2])
    await s.batch()
    assert.deepEqual(await s.balances(), { unearned: 0, allocated: 0, cogs: 8, sales: 20 })
    assert.equal(await s.inventory(), A2_INVENTORY + 4 + 8)
  })
})

for (const withReturn of [false, true]) {
  test(`staging retried after the batch ran (${withReturn ? 'with' : 'without'} a return): same end state`, { skip }, async () => {
    await dispatchedNotJournaled(5, async (s) => {
      const refundId = await s.refundFailingStaging(1, { withReturn })
      await s.batch()
      await s.retry(refundId)
      await s.batch()
      assert.deepEqual(await s.booked(), [0])
      assert.deepEqual(await s.balances(), { unearned: 0, allocated: 0, cogs: withReturn ? 16 : 20, sales: 40 })
      assert.equal(await s.inventory(), A2_INVENTORY + (withReturn ? 4 : 0))
    })
  })
}

for (const withReturn of [false, true]) {
  test(`a kit, all dispatched and not journaled, refund 1 ${withReturn ? 'with' : 'without'} a return`, { skip }, async () => {
    await dispatchedNotJournaled(5, async (s) => {
      await s.refund(1, { withReturn })
      assert.deepEqual(await s.booked(), [0])
      await s.batch()
      assert.deepEqual(await s.balances(), { unearned: 0, allocated: 0, cogs: withReturn ? 16 : 20, sales: 40 })
      assert.equal(await s.inventory(), A2_INVENTORY + (withReturn ? 4 : 0))
    }, { kit: [{ factor: 1, unitCost: 2 }, { factor: 2, unitCost: 1 }] })
  })
}

test('dispatched with no cost snapshot yet, no return: the units are still left to Group B', { skip }, async () => {
  await dispatchedNotJournaled(5, async (s) => {
    await s.refund(1)
    await s.batch()
    assert.deepEqual(await s.balances(), { unearned: 0, allocated: 0, cogs: 20, sales: 40 })
    assert.equal(await s.inventory(), A2_INVENTORY)
  }, {}, false)
})

// THE BATCH'S OWN PINS NAME NO ALLOCATION ROW. What Group B will still credit for a shipment it costs from them has to be
// read from the price each pin carries, or a full refund credits Allocated for pounds Group B credits again.
test('a FULL refund of dispatched units with no cost snapshot leaves their Allocated debit to Group B', { skip }, async () => {
  await dispatchedNotJournaled(5, async (s) => {
    const refundId = await s.refund(5)
    const refund = await s.db.salesOrderRefund.findUniqueOrThrow({ where: { id: refundId }, select: { allocatedReliefAmount: true, allocationBasisUnresolved: true } })
    assert.deepEqual([Number(refund.allocatedReliefAmount ?? 0), refund.allocationBasisUnresolved], [0, null])
    await s.batch()
    await s.batch()
    assert.deepEqual(await s.balances(), written)
    assert.equal(await s.inventory(), A2_INVENTORY)
  }, {}, false)
})

test('a FULL refund of a dispatched shipment with a late landed cost leaves its Allocated debit to Group B', { skip }, async () => {
  await dispatchedNotJournaled(5, async (s) => {
    const line = await s.db.shipmentLine.findFirstOrThrow({ where: { shipment: { orderId: s.orderId } } })
    const [entry] = line.costLayerSnapshot as Array<Record<string, string>>
    await s.db.shipmentLine.update({ where: { id: line.id }, data: { costLayerSnapshot: [{ ...entry, unitCostBase: '5' }] } })
    await s.db.shipment.update({ where: { id: line.shipmentId }, data: { lateCostShares: [{ costLayerId: entry.costLayerId, purchaseOrderId: 'po-late', amount: 5 }] } })
    const refundId = await s.refund(5)
    const refund = await s.db.salesOrderRefund.findUniqueOrThrow({ where: { id: refundId }, select: { allocatedReliefAmount: true, allocationBasisUnresolved: true } })
    assert.deepEqual([Number(refund.allocatedReliefAmount ?? 0), refund.allocationBasisUnresolved], [0, null])
    await s.batch()
    await s.batch()
    assert.deepEqual([await s.net('1210'), await s.net('1250'), await s.inventory()], [0, -5, A2_INVENTORY])
  })
})

// THE RETURN MOVEMENT IS BOOKED WITH THE STAGING, SO AFTER A FAILED STAGING IT APPEARS ONLY AT THE RETRY.
for (const when of ['before', 'after'] as const) {
  test(`a FULL refund with a return whose staging is retried ${when} the batch ends the same`, { skip }, async () => {
    await dispatchedNotJournaled(5, async (s) => {
      const refundId = await s.refundFailingStaging(5, { withReturn: true })
      assert.equal(await s.restocked(), 0, 'nothing is restocked without its staging')
      if (when === 'after') await s.batch()
      await s.retry(refundId)
      await s.batch()
      await s.batch()
      assert.equal(await s.restocked(), 5)
      assert.deepEqual(await s.balances(), { unearned: 0, allocated: 0, cogs: 0, sales: 0 })
      assert.equal(await s.inventory(), 0)
    })
  })
}

test('dispatched with no cost on record at all, a return is refused: nothing can value the unit', { skip }, async () => {
  await dispatchedNotJournaled(5, async (s) => {
    const result = await s.request(1, { withReturn: true })
    assert.equal(result.success, false)
    assert.match(String(!result.success && result.error), /cost of the shipped units is not on record/)
  }, {}, false)
})

test('an older refund (NULL) that already relieved a dispatched unit is not rewritten, and a new one adds nothing to it', { skip }, async () => {
  await dispatchedNotJournaled(5, async (s) => {
    const [part] = s.parts
    await s.db.salesOrderRefund.create({
      data: {
        orderId: s.orderId, totalForeign: 10, totalBase: 10, totalsBasis: 'NET', reversalStagingState: 'STAGED', unearnedReversedAmount: 10, allocatedReliefAmount: 4,
        lines: { create: [{ salesOrderLineId: s.lineId, productId: s.productId, description: 'ps', qty: 1, unitPriceBase: 10, totalBase: 10, costLayerSnapshot: [{ costLayerId: part.layerId, qty: '1', unitCostBase: '4', orderAllocationId: part.allocationId, source: 'allocation' }] }] },
      },
    })
    // What that refund posted and credited.
    s.creditNote(10)
    s.posted([{ accountCode: '2100', debit: 10 }, { accountCode: '4000', credit: 10 }, { accountCode: '1200', debit: 4 }, { accountCode: '1210', credit: 4 }])
    await s.refund(1)
    assert.deepEqual(await s.booked(), [null, 0])
    await s.batch()
    // The new refund added nothing. The last shipment closes what is still open (16 of the 20 it ships) and takes the
    // 4 the old refund over-relieved back out of Inventory.
    assert.deepEqual(await s.balances(), { unearned: 0, allocated: 0, cogs: 20, sales: 30 })
    assert.equal(await s.inventory(), A2_INVENTORY)
  })
})

test('a kit with one component dispatched and journaled: the refunded kit gives back both components', { skip }, async () => {
  // Kit of A x1 (cost 2) and B x1 (cost 2); 3 A have shipped, no B.
  await withOrder({ kit: [{ factor: 1, unitCost: 2 }, { factor: 1, unitCost: 2 }] }, async (s) => {
    await s.batch()
    await s.ship(3, true, { onlyPart: 0 })
    await s.batch()
    const before = await s.balances()
    assert.deepEqual(before, { unearned: -50, allocated: 14, cogs: 6, sales: 0 })
    await s.refund(1)
    assert.deepEqual(await s.booked(), [1])
    // Still to ship: one A and four B (10). Sales and Unearned: 10 of the deferral is reversed.
    assert.deepEqual(await s.balances(), { unearned: -40, allocated: 10, cogs: 6, sales: 0 })
    assert.equal(await s.inventory(), A2_INVENTORY + 4)
  })
})

for (const goesOn of [false, true]) {
  test(`4 shipped, 1 on a pick, refund 1: the Unearned sweep clears it and the pick ${goesOn ? 'goes on to ship' : 'is cancelled'}`, { skip }, async () => {
    await withOrder({}, async (s) => {
      await s.batch()
      await s.ship(4)
      await s.batch()
      await s.ship(1, false)
      await s.refund(1)
      assert.deepEqual(await s.booked(), [0])
      if (goesOn) {
        await s.db.shipment.updateMany({ where: { orderId: s.orderId, status: 'PICKING' }, data: { status: 'SHIPPED', shippedAt: new Date() } })
        await s.batch()
        assert.deepEqual(await s.balances(), { unearned: 0, allocated: 0, cogs: 20, sales: 40 })
      } else {
        await s.db.shipmentLine.deleteMany({ where: { shipment: { orderId: s.orderId, status: 'PICKING' } } })
        await s.db.shipment.deleteMany({ where: { orderId: s.orderId, status: 'PICKING' } })
        await s.release()
        await s.batch()
        // The refund finished the order (nothing left to ship) and took the 4 still on Allocated back to Inventory.
        assert.deepEqual(await s.balances(), { unearned: 0, allocated: 0, cogs: 16, sales: 40 })
      }
      // Cancelled pick: the unit is still in stock, so Inventory has it back.
      assert.equal(await s.inventory(), goesOn ? A2_INVENTORY : A2_INVENTORY + 4)
    })
  })
}

test('the unearned sweep and the unshipped booking do not both reverse (4 of 5 shipped, refund 1)', { skip }, async () => {
  await withOrder({}, async (s) => {
    await s.batch()
    await s.ship(4)
    await s.batch()
    await s.refund(1)
    assert.deepEqual(await s.booked(), [1])
    assert.deepEqual(await s.balances(), { unearned: 0, allocated: 0, cogs: 16, sales: 40 })
  })
})

test('refund 1 without a return, then 3 with a return, 3 of 5 shipped: 3 restocked and their COGS reversed', { skip }, async () => {
  await threeShipped({}, async (s) => {
    await s.refund(1)
    await s.refund(3, { withReturn: true })
    assert.equal(await s.restocked(), 3)
    assert.deepEqual(await s.booked(), [1, 0])
    // 4 of 5 refunded, so one unit is still to ship; every returned unit's COGS is reversed.
    assert.deepEqual(await s.balances(), { unearned: -10, allocated: 4, cogs: 0, sales: 0 })
  })
})

// A CHARGEBACK (payment reversed) ON THE WHOLE ORDER: stop sending the rest and release the unsent units' Unearned and
// Allocated amounts. What shipped stays in COGS and nothing is restocked.
async function chargedBack(s: Scenario, expected: { cogs: number; unsent: number }) {
  const refundId = await s.refund(5, { chargeback: true })
  assert.deepEqual(await s.booked(), [expected.unsent])
  await s.release()
  await s.batch()
  await s.batch() // a rerun adds nothing
  // Sales 0: the 50 invoiced is credited in full. COGS is what left, and is the loss.
  assert.deepEqual(await s.balances(), { unearned: 0, allocated: 0, cogs: expected.cogs, sales: 0 })
  assert.equal(await s.inventory(), -20 + 4 * expected.unsent, 'only the unsent units\' cost goes back to Inventory')
  assert.equal(await s.restocked(), 0, 'no stock added')
  for (const part of s.parts) {
    const level = await s.db.stockLevel.findUniqueOrThrow({ where: { productId_warehouseId: { productId: part.productId, warehouseId: part.warehouseId } } })
    assert.equal(Number(level.reservedQty), 0, 'nothing stays reserved')
    assert.equal(Number(level.quantity), expected.cogs / 4 * -part.factor + 5 * part.factor, 'on-hand stock is only what did not leave')
  }
  const { findExternalFulfillmentShortfall } = await import('@/lib/fulfillment/external-fulfillment')
  assert.deepEqual(await findExternalFulfillmentShortfall(s.orderId), [], 'nothing unsent is still asked of a warehouse dispatch')
  return refundId
}

test('chargeback, ordered 5, 3 shipped and journaled: the 2 unsent are released', { skip }, async () => {
  await threeShipped({}, async (s) => { await chargedBack(s, { cogs: 12, unsent: 2 }) })
})

test('chargeback on a partly shipped order whose rest is backordered: released, not refused', { skip }, async () => {
  await threeShipped({ allocated: 3 }, async (s) => { await chargedBack(s, { cogs: 12, unsent: 2 }) })
})

test('chargeback on a fully shipped order: all cost stays in COGS', { skip }, async () => {
  await withOrder({}, async (s) => {
    await s.batch()
    await s.ship(5)
    await s.batch()
    await chargedBack(s, { cogs: 20, unsent: 0 })
  })
})

test('chargeback on a never-shipped order: everything is released', { skip }, async () => {
  await withOrder({}, async (s) => {
    await s.batch()
    await chargedBack(s, { cogs: 0, unsent: 5 })
  })
})

test('chargeback on a partly shipped kit', { skip }, async () => {
  await threeShipped({ kit: [{ factor: 1, unitCost: 2 }, { factor: 2, unitCost: 1 }] }, async (s) => { await chargedBack(s, { cogs: 12, unsent: 2 }) })
})

test('chargeback while 3 units are dispatched and not journaled: deferred by the poller path, then the same end state', { skip }, async () => {
  await dispatchedNotJournaled(3, async (s) => {
    const { raiseChargebackForReversedOrder } = await import('@/app/actions/sales')
    const { INTERNAL_ACTION_BYPASS } = await import('@/lib/internal-action-bypass')
    const deferred = await raiseChargebackForReversedOrder(s.orderId, { internalBypassToken: INTERNAL_ACTION_BYPASS })
    assert.equal(deferred.raised, false)
    assert.match(deferred.error ?? '', /not yet journaled/)
    assert.deepEqual(await s.booked(), [])
    await s.batch()
    await chargedBack(s, { cogs: 12, unsent: 2 })
  })
})

test('partly shipped is counted in whole line units, kits included', { skip }, async () => {
  const kit: Part[] = [{ factor: 1, unitCost: 2 }, { factor: 2, unitCost: 1 }]
  for (const options of [{}, { kit }]) {
    await threeShipped(options, async (s) => {
      const { isOrderPartlyShipped } = await import('@/lib/domain/sales/refund-partly-shipped')
      assert.equal(await isOrderPartlyShipped(s.db, s.orderId), true)
      await s.ship(2)
      assert.equal(await isOrderPartlyShipped(s.db, s.orderId), false)
    })
  }
})

// A REFUND OF EVERY UNIT OF A BACKORDERED LINE: the units never allocated have no cost basis, and must not fail it.
for (const [name, how] of [
  ['with a return', { withReturn: true }],
  ['from the shop with a return', { storefront: true, withReturn: true }],
  ['from the shop without a return', { storefront: true }],
] as const) {
  for (const kit of [undefined, [{ factor: 1, unitCost: 2 }, { factor: 2, unitCost: 1 }]]) {
    test(`backordered rest, full refund ${name}${kit ? ' (kit)' : ''}: it books`, { skip }, async () => {
      await threeShipped({ allocated: 3, kit }, async (s) => {
        await s.refund(5, how)
        const back = 'withReturn' in how
        // A kit's restock writes back only its first component (an older fault, the same on a fully shipped kit): not judged here.
        if (!kit) assert.equal(await s.restocked(), back ? 3 : 0)
        assert.deepEqual(await s.balances(), { unearned: 0, allocated: 0, cogs: back ? 0 : 12, sales: 0 })
      })
    })
  }
}

for (const trimmed of [false, true]) {
  test(`a stuck full refund of a backordered line books on retry${trimmed ? ' after the reservation release' : ''}`, { skip }, async () => {
    await threeShipped({ allocated: 3 }, async (s) => {
      const refundId = await s.refundFailingStaging(5, { storefront: true, withReturn: true })
      if (trimmed) await s.release()
      await s.retry(refundId)
      assert.deepEqual(await s.balances(), { unearned: 0, allocated: 0, cogs: 0, sales: 0 })
    })
  })
}

for (const [name, how] of [['chargeback', { chargeback: true }], ['refund with a return', { withReturn: true }], ['refund without a return', {}]] as const) {
  test(`a lost allocation snapshot is still reported on a ${name}`, { skip }, async () => {
    await threeShipped({}, async (s) => {
      await s.db.orderAllocation.updateMany({ where: { orderId: s.orderId }, data: { costLayerSnapshot: [] } })
      const result = await s.request(5, how)
      assert.equal(result.success, true)
      assert.match((result.success && result.accountingWarning) || '', /allocation cost basis/)
    })
  })
}

test('several lines: a backordered line books beside a fully allocated one', { skip }, async () => {
  await withOrder({ allocated: 3 }, async (s) => {
    const { Prisma } = s.rig
    const D = (v: number) => new Prisma.Decimal(v)
    const suffix = randomUUID().slice(0, 8)
    const warehouseId = s.parts[0].warehouseId
    const product = await s.db.product.create({ data: { sku: `PS2-${suffix}`, name: `ps2 ${suffix}`, type: 'SIMPLE' }, select: { id: true } })
    const line = await s.db.salesOrderLine.create({ data: { orderId: s.orderId, productId: product.id, description: 'ps2', qty: D(2), unitPriceForeign: D(10), unitPriceBase: D(10), taxForeign: D(0), taxBase: D(0), totalForeign: D(20), totalBase: D(20) }, select: { id: true } })
    await s.db.salesOrder.update({ where: { id: s.orderId }, data: { subtotalForeign: D(70), totalForeign: D(70), subtotalBase: D(70), totalBase: D(70) } })
    await s.db.costLayer.create({ data: { productId: product.id, warehouseId, receivedQty: D(2), remainingQty: D(2), unitCostBase: D(3) } })
    await s.db.orderAllocation.create({ data: { orderId: s.orderId, lineId: line.id, productId: product.id, warehouseId, qty: D(2) } })
    await s.db.stockLevel.create({ data: { productId: product.id, warehouseId, quantity: D(2), reservedQty: D(2) } })
    try {
      await s.batch()
      await s.ship(3)
      // The second line has sent one of its two units.
      const layer = await s.db.costLayer.findFirstOrThrow({ where: { productId: product.id }, select: { id: true } })
      const allocation = await s.db.orderAllocation.findFirstOrThrow({ where: { lineId: line.id }, select: { id: true } })
      await s.db.shipment.create({ data: { orderId: s.orderId, warehouseId, status: 'SHIPPED', shippedAt: new Date(), lines: { create: [{ lineId: line.id, productId: product.id, qty: D(1), costLayerSnapshot: [{ costLayerId: layer.id, qty: '1', unitCostBase: '3', orderAllocationId: allocation.id }] }] } } })
      await s.db.costLayer.update({ where: { id: layer.id }, data: { remainingQty: D(1) } })
      await s.db.stockLevel.update({ where: { productId_warehouseId: { productId: product.id, warehouseId } }, data: { quantity: D(1), reservedQty: D(1) } })
      await s.batch()
      const result = await s.rig.createSalesOrderRefund(s.db, {
        orderId: s.orderId,
        lines: [{ lineId: s.lineId, productId: s.productId, description: 'ps', qty: 5, totalBase: 50 }, { lineId: line.id, productId: product.id, description: 'ps2', qty: 2, totalBase: 20 }],
        reason: 'Customer refund', creditNotePrefix: `PS2${suffix}-`, returnWarehouseId: s.returnsId, accountingSettings, activeAccountingConnector: 'xero',
      })
      assert.equal(result.success, true, result.success ? '' : result.error)
      assert.equal(result.success && result.accountingWarning, undefined)
      const snapshots = await s.db.salesOrderRefundLine.findMany({ where: { refund: { orderId: s.orderId } }, select: { salesOrderLineId: true, costLayerSnapshot: true } })
      const units = (lineId: string) => (snapshots.find((row) => row.salesOrderLineId === lineId)!.costLayerSnapshot as Array<{ source: string; qty: string }>).map((entry) => `${entry.source}:${Number(entry.qty)}`)
      assert.deepEqual(units(s.lineId), ['shipment:3'])
      assert.deepEqual(units(line.id), ['shipment:1', 'allocation:1'])
    } finally {
      await s.db.salesOrderRefundLine.deleteMany({ where: { salesOrderLineId: line.id } })
      await s.db.shipmentLine.deleteMany({ where: { lineId: line.id } })
      await s.db.orderAllocation.deleteMany({ where: { lineId: line.id } })
      await s.db.salesOrderLine.delete({ where: { id: line.id } })
      await s.db.costLayer.deleteMany({ where: { productId: product.id } })
      await s.db.stockLevel.deleteMany({ where: { productId: product.id } })
      await s.db.stockMovement.deleteMany({ where: { productId: product.id } })
      await s.db.product.delete({ where: { id: product.id } }).catch(() => {})
    }
  })
})

test('an in-transit return counts nothing as cancelled: the unsent units still make the order partly shipped', { skip }, async () => {
  await threeShipped({}, async (s) => {
    const { isOrderPartlyShipped } = await import('@/lib/domain/sales/refund-partly-shipped')
    const key = 'refund_returns_in_transit_enabled'
    await s.db.setting.upsert({ where: { key }, create: { key, value: 'true' }, update: { value: 'true' } })
    try {
      const transit = { ...(accountingSettings as object), transitAccount: '1220' } as never
      const first = await s.request(2, { withReturn: true }, transit)
      assert.equal(first.success && first.accountingWarning, undefined)
      if (first.success) await s.db.salesOrderRefund.update({ where: { id: first.createdRefund.id }, data: { accountingRetryRequired: false } })
      assert.equal((await s.db.salesOrderRefund.findFirst({ where: { orderId: s.orderId }, select: { returnInTransit: true } }))?.returnInTransit, true)
      assert.equal(await isOrderPartlyShipped(s.db, s.orderId), true)
      await s.request(2, {}, transit)
      assert.equal(await isOrderPartlyShipped(s.db, s.orderId), false, 'the two unsent units are cancelled')
    } finally {
      // The in-transit document would block the rig's clean-up, and a left-over order is batched by the next test.
      const documents = await s.db.returnExpectation.findMany({ where: { orderId: s.orderId }, select: { id: true } })
      await s.db.returnExpectationLine.deleteMany({ where: { expectationId: { in: documents.map((row) => row.id) } } })
      await s.db.returnExpectation.deleteMany({ where: { orderId: s.orderId } })
      await s.db.setting.deleteMany({ where: { key } })
    }
  })
})

// THE WAREHOUSE DESPATCHES AFTER THE UNSENT UNITS WERE CANCELLED: accepted, and a person is asked to check unless its figures prove only booked units went.
for (const [name, how, refunded, reported, warns] of [
  ['chargeback, no figures', { chargeback: true }, 5, null, true],
  ['chargeback, warehouse reports all 5', { chargeback: true }, 5, 5, true],
  ['chargeback, warehouse reports the 3 sent earlier', { chargeback: true }, 5, 3, false],
  ['full refund without a return', {}, 5, null, true],
] as const) {
  test(`despatch after a ${name}: ${warns ? 'a warning' : 'no warning'}`, { skip }, async () => {
    await threeShipped({}, async (s) => {
      await s.refund(refunded, how)
      const { applyExternalFulfillmentUpdate } = await import('@/lib/fulfillment/external-fulfillment')
      const sku = (await s.db.product.findUniqueOrThrow({ where: { id: s.productId }, select: { sku: true } })).sku
      const outcome = await applyExternalFulfillmentUpdate({
        source: 'mintsoft', lookup: { orderId: s.orderId }, targetShipmentStatus: 'SHIPPED',
        ...(reported === null ? {} : { reportedQuantities: [{ sku, qty: reported }] }),
      })
      assert.equal(outcome.success, true, outcome.success ? '' : outcome.error)
      const rows = await s.db.activityLog.findMany({ where: { entityId: s.orderId, action: 'external_fulfillment_cancelled_units_check' }, select: { level: true, description: true } })
      assert.equal(rows.length, warns ? 1 : 0, JSON.stringify(rows))
      if (warns) {
        assert.equal(rows[0].level, 'WARNING')
        assert.match(rows[0].description, /did these units leave/i)
      }
    })
  })
}

// A FULL REFUND WITHOUT A RETURN AFTER DISPATCH, BEFORE THE BATCH: the goods left, so their cost is still COGS.
const written = { unearned: 0, allocated: 0, cogs: 20, sales: 0 }

for (const [name, how] of [['made in IMS', {}], ['from the shop', { storefront: true }], ['as a chargeback', { chargeback: true }]] as const) {
  test(`all 5 dispatched, not journaled, a FULL refund ${name} without a return still books COGS`, { skip }, async () => {
    await dispatchedNotJournaled(5, async (s) => {
      await s.refund(5, how)
      await s.batch()
      await s.batch()
      assert.deepEqual(await s.balances(), written)
      assert.equal(await s.inventory(), -20)
    })
  })
}

// A BACKORDER FILLED AFTER THE ALLOCATION BATCH: re-allocation grows the row in place and keeps A2's amount and pin (for 3
// units of 5). The two later units were never debited, so they are not a lost cost basis.
/** The row growing when stock arrives, as re-allocation does it: the order goes back to the allocation batch for the increment. */
async function backorderFilled(s: Scenario) {
  await s.db.salesOrder.update({ where: { id: s.orderId }, data: { inventoryAllocatedDate: null, inventoryAllocatedBatchRef: null } })
  for (const part of s.parts) {
    await s.db.orderAllocation.update({ where: { id: part.allocationId }, data: { qty: 5 * part.factor } })
    await s.db.stockLevel.update({ where: { productId_warehouseId: { productId: part.productId, warehouseId: part.warehouseId } }, data: { reservedQty: { increment: 2 * part.factor } } })
  }
}
const KIT = [{ factor: 1, unitCost: 2 }, { factor: 2, unitCost: 1 }]

test('backorder filled, nothing shipped, refund 1 without a return, then the other 4 ship', { skip }, async () => {
  await withOrder({ allocated: 3 }, async (s) => {
    await s.batch()
    await backorderFilled(s)
    await s.refund(1)
    await s.release()
    await s.ship(4)
    await s.batch()
    assert.deepEqual(await s.balances(), { unearned: 0, allocated: 0, cogs: 16, sales: 40 })
    assert.equal(await s.inventory(), -16)
  })
})

for (const [name, shipped, qty, how, cogs] of [
  ['full refund without a return', 0, 5, {}, 0],
  ['full refund without a return', 3, 5, {}, 12],
  ['refund of 1 without a return', 3, 1, {}, 12],
  ['full refund with a return', 3, 5, { withReturn: true }, 0],
  ['full chargeback', 3, 5, { chargeback: true }, 12],
] as const) {
  for (const kit of [undefined, KIT]) {
    test(`backorder filled, ${shipped} shipped, ${name}${kit ? ' (kit)' : ''}: it books`, { skip }, async () => {
      await withOrder({ allocated: 3, kit }, async (s) => {
        await s.batch()
        if (shipped) { await s.ship(shipped); await s.batch() }
        await backorderFilled(s)
        await s.refund(qty, how)
        // A part refund leaves one unit to send.
        if (qty < 5) { await s.release(); await s.ship(1); await s.batch() }
        assert.deepEqual(await s.balances(), { unearned: 0, allocated: 0, cogs: qty < 5 ? cogs + 4 : cogs, sales: 50 - qty * 10 })
      })
    })
  }
}

test('backorder filled and part of the pin lost: still reported', { skip }, async () => {
  await withOrder({ allocated: 3 }, async (s) => {
    await s.batch()
    await backorderFilled(s)
    await s.db.orderAllocation.update({ where: { id: s.parts[0].allocationId }, data: { costLayerSnapshot: [{ costLayerId: s.parts[0].layerId, qty: '1', unitCostBase: '4', postedUnitCostBase: '4' }] } })
    const result = await s.request(5)
    assert.equal(result.success, true)
    assert.match((result.success && result.accountingWarning) || '', /allocation cost basis/)
  })
})

// A KIT IS COMPARED IN COMPONENT UNITS, however the warehouse lists it.
for (const [name, reported, warns] of [
  ['the 3 kits sent, by kit SKU', { kit: 3 }, false],
  ['the 3 kits sent, by components', { parts: 3 }, false],
  ['all 5 kits, by kit SKU', { kit: 5 }, true],
  ['all 5 kits, by components', { parts: 5 }, true],
] as const) {
  test(`despatch of a kit after a chargeback, warehouse reports ${name}: ${warns ? 'a warning' : 'no warning'}`, { skip }, async () => {
    await threeShipped({ kit: KIT }, async (s) => {
      // The recipe as allocation pins it on the line.
      await s.db.salesOrderLine.update({ where: { id: s.lineId }, data: { sku: null, fulfillmentRequirements: { version: 1, productId: s.productId, requirements: s.parts.map((part) => ({ productId: part.productId, factor: String(part.factor) })), graphVersion: 0 } as never } })
      await s.refund(5, { chargeback: true })
      const skuOf = async (id: string) => (await s.db.product.findUniqueOrThrow({ where: { id }, select: { sku: true } })).sku
      const quantities = 'kit' in reported
        ? [{ sku: await skuOf(s.productId), qty: reported.kit }]
        : await Promise.all(s.parts.map(async (part) => ({ sku: await skuOf(part.productId), qty: reported.parts * part.factor })))
      const { applyExternalFulfillmentUpdate } = await import('@/lib/fulfillment/external-fulfillment')
      const outcome = await applyExternalFulfillmentUpdate({ source: 'mintsoft', lookup: { orderId: s.orderId }, targetShipmentStatus: 'SHIPPED', reportedQuantities: quantities })
      assert.equal(outcome.success, true, outcome.success ? '' : outcome.error)
      const rows = await s.db.activityLog.findMany({ where: { entityId: s.orderId, action: 'external_fulfillment_cancelled_units_check' }, select: { description: true } })
      assert.equal(rows.length, warns ? 1 : 0, JSON.stringify(rows))
      if (warns) assert.match(rows[0].description, new RegExp(`2 x ${await skuOf(s.productId)}`), 'named by the product, never the line id')
    })
  })
}
test('refund 1 then the other 4, all dispatched and not journaled', { skip }, async () => {
  await dispatchedNotJournaled(5, async (s) => {
    await s.refund(1)
    await s.refund(4)
    await s.batch()
    assert.deepEqual(await s.balances(), written)
    assert.equal(await s.inventory(), -20)
  })
})

test('3 of 5 dispatched, not journaled, then a full refund: COGS is the three that left', { skip }, async () => {
  await dispatchedNotJournaled(3, async (s) => {
    await s.refund(5)
    await s.batch()
    assert.deepEqual(await s.balances(), { ...written, cogs: 12 })
    assert.equal(await s.inventory(), -12)
  })
})

test('3 journaled and 2 dispatched not journaled, then a full refund', { skip }, async () => {
  await threeShipped({}, async (s) => {
    await s.ship(2)
    await s.refund(5)
    await s.batch()
    assert.deepEqual(await s.balances(), written)
    assert.equal(await s.inventory(), -20)
  })
})

test('a full refund WITH a return, all dispatched and not journaled: everything back', { skip }, async () => {
  await dispatchedNotJournaled(5, async (s) => {
    await s.refund(5, { withReturn: true })
    await s.batch()
    await s.batch()
    assert.equal(await s.restocked(), 5)
    assert.deepEqual(await s.balances(), { unearned: 0, allocated: 0, cogs: 0, sales: 0 })
    assert.equal(await s.inventory(), 0)
  })
})

test('a full refund of an order that never shipped releases everything', { skip }, async () => {
  await withOrder({}, async (s) => {
    await s.batch()
    await s.refund(5)
    await s.batch()
    assert.deepEqual(await s.balances(), { unearned: 0, allocated: 0, cogs: 0, sales: 0 })
    assert.equal(await s.inventory(), 0)
  })
})

test('a full refund after dispatch and before the batch ever ran: costed straight out of Inventory', { skip }, async () => {
  await withOrder({}, async (s) => {
    await s.ship(5)
    await s.refund(5)
    await s.batch()
    await s.batch()
    assert.deepEqual(await s.balances(), written)
    assert.equal(await s.inventory(), -20)
  })
})

test('a full refund whose staging failed and was retried after the batch', { skip }, async () => {
  await dispatchedNotJournaled(5, async (s) => {
    const refundId = await s.refundFailingStaging(5)
    await s.batch()
    await s.retry(refundId)
    await s.batch()
    assert.deepEqual(await s.balances(), written)
    assert.equal(await s.inventory(), -20)
  })
})

/** The Group B rows the preview lists for this order, as `revenue/cogs`. */
async function previewedShipments(orderId: string) {
  const { getXeroDailyBatchPreview } = await import('@/app/actions/xero-daily-batch')
  const preview = await getXeroDailyBatchPreview({ force: true })
  return preview.groupB.shipments.filter((shipment) => shipment.orderId === orderId).map((shipment) => `${shipment.revenue}/${shipment.cogs}`)
}

test('the preview lists the dispatched units of a fully refunded order as the batch books them', { skip }, async () => {
  // Deferred and allocated first (the paid pass).
  await dispatchedNotJournaled(5, async (s) => {
    await s.refund(5)
    assert.deepEqual(await previewedShipments(s.orderId), ['0/20'])
    await s.batch()
    assert.deepEqual(await previewedShipments(s.orderId), [])
    assert.deepEqual(await s.balances(), written)
  })
  // Refunded before the batch ever deferred it (the direct pass).
  await withOrder({}, async (s) => {
    await s.ship(5)
    await s.refund(5)
    assert.deepEqual(await previewedShipments(s.orderId), ['0/20'])
    await s.batch()
    assert.deepEqual(await s.balances(), written)
  })
})

/** The status a wholly dispatched order carries is what makes Group B's true-up look at it. */
const dispatchedStatus = (s: Scenario) => s.db.salesOrder.update({ where: { id: s.orderId }, data: { status: 'SHIPPED' } })

/** A refund whose staging committed but whose journals never reached the sync log (the process died in between). */
async function stagedNotQueued(s: Scenario, qty: number) {
  const result = await s.request(qty)
  assert.equal(result.success, true, `refund (${result.success ? '' : result.error})`)
  if (!result.success) throw new Error('unreachable')
  assert.equal(result.accountingWarning, undefined)
  s.creditNote(qty * 10)
  return result.createdRefund.id
}

for (const [name, qty, previewed, sales] of [['a full refund', 5, '0/20', 0], ['a refund of 1', 1, '40/20', 40]] as const) {
  test(`${name} staged but not yet queued: the batch does not recognise what the refund will reverse`, { skip }, async () => {
    await dispatchedNotJournaled(5, async (s) => {
      await dispatchedStatus(s)
      const refundId = await stagedNotQueued(s, qty)
      assert.deepEqual(await previewedShipments(s.orderId), [previewed])
      await s.batch()
      await s.retry(refundId)
      await s.batch()
      assert.deepEqual(await s.balances(), { ...written, sales })
    })
  })
}

/** Seeds what a refund made before the return was recorded on it looks like. */
async function withoutReturnRecord(s: Scenario) {
  const { Prisma } = s.rig
  await s.db.salesOrderRefund.updateMany({ where: { orderId: s.orderId }, data: { returnCostSplit: Prisma.DbNull, returnShipmentQty: Prisma.DbNull } })
  await s.db.salesOrderRefundLine.updateMany({ where: { refund: { orderId: s.orderId } }, data: { costLayerSnapshot: Prisma.DbNull } })
}
const notCosted = async (s: Scenario) => ({
  journaled: await s.db.shipment.count({ where: { orderId: s.orderId, shipmentJournalDate: { not: null } } }),
  warnings: await s.db.activityLog.count({ where: { entityId: s.orderId, action: 'daily_batch_full_refund_return_not_costed' } }),
})

test('an old full refund whose goods were restocked, with no record of the return: not costed, and reported once', { skip }, async () => {
  await withOrder({}, async (s) => {
    await s.ship(5)
    await s.refund(5, { withReturn: true })
    await withoutReturnRecord(s)
    assert.deepEqual(await previewedShipments(s.orderId), [])
    await s.batch()
    await s.batch()
    assert.deepEqual(await s.balances(), { unearned: 0, allocated: 0, cogs: 0, sales: 0 })
    assert.equal(await s.stockValue(), 20, 'the goods are back')
    assert.deepEqual(await notCosted(s), { journaled: 0, warnings: 1 })
  })
})

test('an old in-transit full refund, with no early credit: not costed, and reported', { skip }, async () => {
  await inTransit(() => withOrder({}, async (s) => {
    await s.ship(5)
    // Not queued and stripped of its staged snapshot: what the earlier code wrote booked nothing for unjournaled units.
    const result = await s.request(5, { withReturn: true })
    assert.equal(result.success, true)
    s.creditNote(50)
    await s.db.salesOrderRefund.updateMany({ where: { orderId: s.orderId }, data: { accountingRetryRequired: false } })
    await s.db.salesOrderRefundLine.updateMany({ where: { refund: { orderId: s.orderId } }, data: { costLayerSnapshot: s.rig.Prisma.DbNull } })
    await s.batch()
    assert.deepEqual([await s.net('5000'), await s.inventory(), await s.net('1250')], [0, 0, 0])
    assert.deepEqual(await notCosted(s), { journaled: 0, warnings: 1 })
  }))
})

test('in transit: an invoice that arrives after a full refund does not cost the returned goods', { skip }, async () => {
  await inTransit(() => withOrder({}, async (s) => {
    await s.db.salesOrder.update({ where: { id: s.orderId }, data: { accountingInvoiceId: null } })
    await s.ship(5)
    await s.refund(5, { withReturn: true })
    await s.db.salesOrder.update({ where: { id: s.orderId }, data: { accountingInvoiceId: `INV-late-${s.orderId}` } })
    await s.batch()
    await s.arrive(5)
    assert.deepEqual([await s.net('5000'), await s.inventory(), await s.net('1250')], [0, 0, 0])
    assert.equal(await s.stockValue(), 20)
    assert.deepEqual(await notCosted(s), { journaled: 0, warnings: 1 })
  }))
})


// A REFUND THAT RETURNED NOTHING SAYS SO: no split, and a claim list naming no shipment still waiting. It must not hold the
// order's cost back.
test('a refund of no units with a return warehouse does not stop a full refund being costed', { skip }, async () => {
  await withOrder({}, async (s) => {
    await s.ship(5)
    const nothing = await s.rig.createSalesOrderRefund(s.db, {
      orderId: s.orderId, lines: [{ lineId: s.lineId, productId: s.productId, description: 'ps', qty: 0, totalBase: 10 }],
      reason: 'Goodwill', creditNotePrefix: `PZ${s.orderId.slice(-8)}-`, returnWarehouseId: s.returnsId, accountingSettings, activeAccountingConnector: 'xero',
    })
    assert.equal(nothing.success, true, nothing.success ? '' : nothing.error)
    s.creditNote(10)
    await s.db.salesOrderRefund.updateMany({ where: { orderId: s.orderId }, data: { accountingRetryRequired: false } })
    const rest = await s.rig.createSalesOrderRefund(s.db, {
      orderId: s.orderId, lines: [{ lineId: s.lineId, productId: s.productId, description: 'ps', qty: 5, totalBase: 40 }],
      reason: 'Customer refund', creditNotePrefix: `PY${s.orderId.slice(-8)}-`, accountingSettings, activeAccountingConnector: 'xero',
    })
    assert.equal(rest.success, true, rest.success ? '' : rest.error)
    s.creditNote(40)
    await s.batch()
    assert.equal(await s.net('5000'), 20)
    assert.equal((await notCosted(s)).warnings, 0)
  })
})

test('an earlier return from journaled shipments that left no split does not stop the later shipment being costed', { skip }, async () => {
  await withOrder({}, async (s) => {
    await s.db.salesOrder.update({ where: { id: s.orderId }, data: { paidAt: null } })
    await s.ship(3)
    await s.batch()
    await s.refund(2, { withReturn: true })
    // What earlier code left: the claim list, and no split.
    await s.db.salesOrderRefund.updateMany({ where: { orderId: s.orderId }, data: { returnCostSplit: s.rig.Prisma.DbNull } })
    await s.ship(2)
    await s.refund(3)
    await s.batch()
    assert.equal(await s.net('5000'), 12, '12 journaled, 8 returned, 8 more dispatched')
    assert.equal((await notCosted(s)).warnings, 0)
  })
})

test('in transit: a full refund still waiting for its retry is not reported as never costed, and is costed after it', { skip }, async () => {
  await inTransit(() => withOrder({}, async (s) => {
    await s.ship(5)
    const refundId = await s.refundFailingStaging(5, { withReturn: true })
    await s.batch()
    assert.deepEqual(await notCosted(s), { journaled: 0, warnings: 0 })
    await s.retry(refundId)
    await s.batch()
    assert.deepEqual(await notCosted(s), { journaled: 1, warnings: 0 })
  }))
})

test('a full order that kept its allocation stamp but not its revenue stamp is named: neither pass will cost it', { skip }, async () => {
  await withOrder({}, async (s) => {
    await s.ship(5)
    await s.db.salesOrder.update({ where: { id: s.orderId }, data: { refundStatus: 'FULL', inventoryAllocatedDate: new Date() } })
    await s.batch()
    await s.batch()
    assert.deepEqual(await notCosted(s), { journaled: 0, warnings: 1 })
  })
})

test('a full refund of a wholly dispatched order in status SHIPPED: the true-up recognises no revenue', { skip }, async () => {
  await dispatchedNotJournaled(5, async (s) => {
    await dispatchedStatus(s)
    await s.refund(5)
    await s.batch()
    await s.batch()
    assert.deepEqual(await s.balances(), written)
    assert.equal(await s.inventory(), -20)
  })
  await threeShipped({}, async (s) => {
    await s.ship(2)
    await dispatchedStatus(s)
    await s.refund(5)
    await s.batch()
    assert.deepEqual(await s.balances(), written)
    assert.equal(await s.inventory(), -20)
  })
})

/** Refunded goods are held in transit for the duration of `body`. */
async function inTransit(body: () => Promise<void>) {
  const rig = await openRig()
  try {
    for (const [key, value] of TRANSIT_SETTINGS) await rig.db.setting.upsert({ where: { key }, create: { key, value }, update: { value } })
    await body()
  } finally {
    await rig.db.setting.deleteMany({ where: { key: { in: TRANSIT_SETTINGS.map(([key]) => key) } } })
    await rig.db.$disconnect()
    await rig.appDb.$disconnect()
  }
}
const setHolding = (s: Scenario, on: boolean) => s.db.setting.update({ where: { key: 'refund_returns_in_transit_enabled' }, data: { value: String(on) } })

/** The end state, with the stock on hand set against what the ledger holds for it (the order's 5 units started at 20). */
async function assertClosed(s: Scenario, expected: { cogs: number; inventory: number; allocated?: number }) {
  const allocated = expected.allocated ?? 0
  assert.equal(await s.net('5000'), expected.cogs, 'COGS')
  assert.equal(await s.inventory(), expected.inventory, 'Inventory')
  assert.equal(await s.net('1210'), allocated, 'Allocated Inventory')
  assert.equal(await s.net('1250'), 0, 'Stock in Transit')
  assert.equal(await s.stockValue(), 20 + expected.inventory + allocated, 'stock on hand equals what the ledger holds')
}
const oneBack = { cogs: 16, inventory: -16 }

test('in transit: refund, batch, arrival', { skip }, async () => {
  await inTransit(() => dispatchedNotJournaled(5, async (s) => {
    await s.refund(1, { withReturn: true })
    assert.deepEqual([await s.net('5000'), await s.net('1250')], [-4, 4], 'credited early, held in transit')
    await s.batch()
    await s.batch()
    assert.deepEqual([await s.net('5000'), await s.net('1250')], [16, 4])
    await s.arrive(1)
    await assertClosed(s, oneBack)
  }))
})

test('in transit: refund, arrival, batch', { skip }, async () => {
  await inTransit(() => dispatchedNotJournaled(5, async (s) => {
    await s.refund(1, { withReturn: true })
    await s.arrive(1)
    await s.batch()
    await assertClosed(s, oneBack)
  }))
})

test('in transit: batch, refund, arrival (journaled, unchanged)', { skip }, async () => {
  await inTransit(() => dispatchedNotJournaled(5, async (s) => {
    await s.batch()
    await s.refund(1, { withReturn: true })
    await s.arrive(1)
    await assertClosed(s, oneBack)
  }))
})

test('in transit: refunded before the batch ever deferred the order (costed straight out of Inventory)', { skip }, async () => {
  await inTransit(() => withOrder({}, async (s) => {
    await s.ship(5)
    await s.refund(1, { withReturn: true })
    await s.batch()
    await s.batch()
    await s.arrive(1)
    await assertClosed(s, oneBack)
  }))
})

test('in transit: two refunds', { skip }, async () => {
  await inTransit(() => dispatchedNotJournaled(5, async (s) => {
    await s.refund(1, { withReturn: true })
    await s.refund(2, { withReturn: true })
    await s.batch()
    await s.arrive(1)
    await s.arrive(2)
    await assertClosed(s, { cogs: 8, inventory: -8 })
  }))
})

test('in transit: a shop refund with a return warehouse', { skip }, async () => {
  await inTransit(() => dispatchedNotJournaled(5, async (s) => {
    await s.refund(1, { withReturn: true, storefront: true })
    await s.batch()
    await s.arrive(1)
    await assertClosed(s, oneBack)
  }))
})

test('in transit: 3 journaled and 2 not, 4 returned: the document covers all 4', { skip }, async () => {
  await inTransit(() => threeShipped({}, async (s) => {
    await s.ship(2)
    await s.refund(4, { withReturn: true })
    const [document] = await s.document()
    assert.equal(document.lines.reduce((sum, line) => sum + Number(line.qty), 0), 4)
    assert.equal(Number(document.transitDebitBase), 16)
    await s.batch()
    await s.arrive(4)
    await assertClosed(s, { cogs: 4, inventory: -4 })
  }))
})

test('in transit: a full refund with return', { skip }, async () => {
  await inTransit(() => dispatchedNotJournaled(5, async (s) => {
    await s.refund(5, { withReturn: true })
    await s.batch()
    await s.batch()
    await s.arrive(5)
    await assertClosed(s, { cogs: 0, inventory: 0 })
    assert.equal((await s.balances()).sales, 0)
  }))
})

test('in transit: written off before the batch', { skip }, async () => {
  await inTransit(() => dispatchedNotJournaled(5, async (s) => {
    await s.refund(1, { withReturn: true })
    await s.writeOff(1)
    await s.batch()
    await assertClosed(s, { cogs: 20, inventory: -20 })
  }))
})

test('in transit: written off after the batch', { skip }, async () => {
  await inTransit(() => dispatchedNotJournaled(5, async (s) => {
    await s.refund(1, { withReturn: true })
    await s.batch()
    await s.writeOff(1)
    await assertClosed(s, { cogs: 20, inventory: -20 })
  }))
})

for (const when of ['before', 'after'] as const) {
  test(`in transit: failed staging retried ${when} the batch`, { skip }, async () => {
    await inTransit(() => dispatchedNotJournaled(5, async (s) => {
      const refundId = await s.refundFailingStaging(1, { withReturn: true })
      if (when === 'after') await s.batch()
      await assert.rejects(() => s.arrive(1), /awaiting_refund/, 'the parcel is held until the debit is queued')
      await s.retry(refundId)
      await s.batch()
      await s.arrive(1)
      await assertClosed(s, oneBack)
    }))
  })
}

test('in transit: an order never deferred, staging retried before the batch', { skip }, async () => {
  await inTransit(() => withOrder({}, async (s) => {
    await s.ship(5)
    const refundId = await s.refundFailingStaging(1, { withReturn: true })
    await s.retry(refundId)
    await s.batch()
    await s.arrive(1)
    await assertClosed(s, oneBack)
  }))
})

test('in transit: a shadowed reversal and batch send nothing, and the arrival only books the stock', { skip }, async () => {
  await inTransit(() => dispatchedNotJournaled(5, async (s) => {
    await s.refund(1, { withReturn: true })
    await s.batch()
    const [document] = await s.document()
    await s.db.accountingSyncLog.updateMany({ where: { OR: [{ type: 'DAILY_BATCH_GROUP_B' }, { type: 'COGS_REVERSAL', referenceId: document.refundId }] }, data: { status: 'CANCELLED', settlementBasis: 'HELD_SHADOW' } })
    await s.arrive(1)
    assert.equal(await s.db.accountingSyncLog.count({ where: { type: 'STOCK_RECEIPT' } }), 0, 'no clearing journal for a debit IMS never sent')
    assert.equal(await s.stockValue(), 4)
  }))
})

test('in transit: a kit, per component', { skip }, async () => {
  await inTransit(() => withOrder({ kit: [{ factor: 2, unitCost: 1 }, { factor: 1, unitCost: 2 }] }, async (s) => {
    await s.batch()
    await s.ship(5)
    await s.refund(1, { withReturn: true })
    await s.batch()
    await s.arrive(2, s.parts[0].productId)
    await s.arrive(1, s.parts[1].productId)
    await assertClosed(s, oneBack)
  }))
})

test('the setting switched off between the refund and the batch: not credited twice', { skip }, async () => {
  await inTransit(() => dispatchedNotJournaled(5, async (s) => {
    await s.refund(1, { withReturn: true })
    await setHolding(s, false)
    await s.batch()
    await s.batch()
    await s.arrive(1)
    await assertClosed(s, oneBack)
  }))
})

test('the setting switched on between the refund and the batch: the restocked unit is still reversed, once', { skip }, async () => {
  await inTransit(() => dispatchedNotJournaled(5, async (s) => {
    await setHolding(s, false)
    await s.refund(1, { withReturn: true })
    await setHolding(s, true)
    await s.batch()
    await s.batch()
    assert.equal((await s.document()).length, 0)
    await assertClosed(s, oneBack)
  }))
})

test('in transit: after a refund that booked an unshipped unit', { skip }, async () => {
  await inTransit(() => dispatchedNotJournaled(3, async (s) => {
    await s.refund(1)
    await s.refund(1, { withReturn: true })
    assert.deepEqual(await s.booked(), [1, 0])
    await s.batch()
    await s.arrive(1)
    // 3 left and 1 came back; 1 of the 2 unshipped units is still to ship.
    await assertClosed(s, { cogs: 8, inventory: -12, allocated: 4 })
  }))
})

test('in transit: a landed cost that lands between the refund and the batch stays in COGS, as for a journaled unit', { skip }, async () => {
  await inTransit(() => dispatchedNotJournaled(5, async (s) => {
    await s.refund(1, { withReturn: true })
    // What a revaluation does to an unjournaled shipment: the snapshot is re-priced and the difference recorded for Transit.
    const line = await s.db.shipmentLine.findFirstOrThrow({ where: { shipment: { orderId: s.orderId } } })
    const [entry] = line.costLayerSnapshot as Array<Record<string, string>>
    await s.db.shipmentLine.update({ where: { id: line.id }, data: { costLayerSnapshot: [{ ...entry, unitCostBase: '5' }] } })
    await s.db.shipment.update({ where: { id: line.shipmentId }, data: { lateCostShares: [{ costLayerId: entry.costLayerId, purchaseOrderId: 'po-late', amount: 5 }] } })
    await s.batch()
    await s.arrive(1)
    assert.deepEqual([await s.net('5000'), await s.net('1210'), await s.inventory()], [21, 0, -16])
    assert.equal(await s.net('1250'), -5, 'only the late cost share, which the supplier bill debits')
    assert.equal(await s.stockValue(), 4)
  }))
})

test('in transit: an order IMS has not invoiced is never journaled, so nothing is credited', { skip }, async () => {
  await inTransit(() => withOrder({}, async (s) => {
    await s.db.salesOrder.update({ where: { id: s.orderId }, data: { accountingInvoiceId: null } })
    await s.ship(5)
    await s.refund(1, { withReturn: true })
    await s.batch()
    await s.arrive(1)
    assert.deepEqual([await s.net('5000'), await s.inventory(), await s.net('1250')], [0, 0, 0])
  }))
})

/** A return in transit refunded while the order had no invoice: nothing is credited, and the invoice comes later. */
async function uncreditedReturn(body: (s: Scenario) => Promise<void>) {
  await inTransit(() => withOrder({}, async (s) => {
    await s.db.salesOrder.update({ where: { id: s.orderId }, data: { accountingInvoiceId: null } })
    await s.ship(5)
    await s.refund(1, { withReturn: true })
    await s.db.salesOrder.update({ where: { id: s.orderId }, data: { accountingInvoiceId: `INV-late-${s.orderId}` } })
    await body(s)
  }))
}
const uncreditedWarnings = async (s: Scenario) => (await s.db.activityLog.findMany({ where: { entityId: s.orderId, action: 'daily_batch_in_transit_return_cogs_not_credited' } }))
  .map((entry) => ({ text: entry.description, amounts: (entry.metadata as { refunds: Array<{ amount: string | null }> }).refunds.map((refund) => refund.amount) }))

test('in transit: an invoice after a partial return: one warning with the journal, and the arrival posts nothing', { skip }, async () => {
  await uncreditedReturn(async (s) => {
    await s.batch()
    await s.batch()
    const [warning, ...more] = await uncreditedWarnings(s)
    assert.equal(more.length, 0, 'once')
    assert.deepEqual(warning.amounts, ['4.00'])
    assert.match(warning.text, /DR Stock in Transit \(1250\) \/ CR COGS \(5000\) for 4\.00/)
    assert.match(warning.text, /posts nothing when it arrives/)
    assert.match(warning.text, /^BEFORE acting on this/)
    await s.arrive(1)
    // Neither Inventory nor Stock in Transit moved: the correction is the operator's two journals, and nothing repeats them.
    assert.deepEqual([await s.net('5000'), await s.net('1250'), await s.inventory()], [20, 0, -20])
    assert.equal(await s.db.accountingSyncLog.count({ where: { type: 'STOCK_RECEIPT' } }), 0)
    assert.equal((await s.document())[0].transitJournalKey, null)
    await s.batch()
    assert.equal((await uncreditedWarnings(s)).length, 1)
  })
})

test('in transit: an invoice after a partial return that has arrived: the warning debits Inventory', { skip }, async () => {
  await uncreditedReturn(async (s) => {
    await s.arrive(1)
    await s.batch()
    const [warning] = await uncreditedWarnings(s)
    assert.match(warning.text, /DR Inventory \(1200\) \/ CR COGS \(5000\) for 4\.00/)
  })
})

test('in transit: a partial return written off before a late invoice needs no journal', { skip }, async () => {
  await uncreditedReturn(async (s) => {
    await s.writeOff(1)
    await s.batch()
    const [warning] = await uncreditedWarnings(s)
    assert.match(warning.text, /journal nothing/)
    assert.equal(await s.db.accountingSyncLog.count({ where: { type: 'INVENTORY_ADJUSTMENT' } }), 0)
  })
})

test('in transit: a credited return, and one whose retry will credit it, are not warned about', { skip }, async () => {
  await inTransit(() => withOrder({}, async (s) => {
    await s.batch()
    await s.ship(5)
    await s.refund(1, { withReturn: true })
    const refundId = await s.refundFailingStaging(1, { withReturn: true })
    await s.batch()
    assert.deepEqual(await uncreditedWarnings(s), [])
    await s.retry(refundId)
    assert.equal(await s.net('5000'), 12)
  }))
})

test('in transit: a shipment with no cost on record cannot take a return', { skip }, async () => {
  await inTransit(() => withOrder({}, async (s) => {
    await s.batch()
    await s.ship(5, true, { snapshot: false })
    const result = await s.request(1, { withReturn: true })
    assert.equal(result.success, false)
    assert.match(result.success ? '' : result.error, /cost/)
  }))
})

test('in transit: a shipment costed only by its dispatch entries (no snapshot) is not credited, and says so', { skip }, async () => {
  await inTransit(() => withOrder({}, async (s) => {
    await s.batch()
    await s.ship(5, true, { snapshot: false })
    const line = await s.db.shipmentLine.findFirstOrThrow({ where: { shipment: { orderId: s.orderId } } })
    await s.db.stockMovement.create({
      data: {
        type: 'SALE_DISPATCH', productId: s.productId, qty: 5, idempotencyKey: `SALE_DISPATCH:shipmentLine:${line.id}`,
        cogsEntries: { create: [{ costLayerId: s.parts[0].layerId, qty: 5, unitCostBase: 4, totalCostBase: 20 }] },
      },
    })
    const result = await s.request(1, { withReturn: true })
    assert.equal(result.success, true, result.success ? '' : result.error)
    if (!result.success) return
    assert.deepEqual(result.accountingSyncs.filter((sync) => sync.type === 'COGS_REVERSAL'), [])
    assert.equal(await s.db.activityLog.count({ where: { entityId: s.orderId, action: 'refund_in_transit_cogs_not_reversed' } }), 1)
    await s.db.cogsEntry.deleteMany({ where: { costLayerId: s.parts[0].layerId } })
  }))
})

test('a lost A2 journal of a fully refunded order that keeps its stamps for Group B is rebuilt', { skip }, async () => {
  for (const when of ['before', 'after'] as const) {
    await dispatchedNotJournaled(5, async (s) => {
      await s.refund(5)
      if (when === 'after') await s.batch()
      const { count } = await s.db.accountingSyncLog.deleteMany({ where: { type: 'DAILY_BATCH_INVENTORY_ALLOC' } })
      assert.equal(count, 1, 'the journal is lost')
      await s.batch()
      await s.batch()
      assert.equal(await s.db.accountingSyncLog.count({ where: { type: 'DAILY_BATCH_INVENTORY_ALLOC' } }), 1, `rebuilt once (lost ${when} Group B)`)
      assert.deepEqual(await s.balances(), written)
      assert.equal(await s.inventory(), -20)
    })
  }
})
