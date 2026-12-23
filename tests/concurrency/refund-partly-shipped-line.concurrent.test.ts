import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified (o3d-yvn8)
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { config } from 'dotenv'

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
  const [{ Prisma, PrismaClient }, { PrismaPg }, { createSalesOrderRefund }, { runDailyBatchSync }, { db: appDb }, { trimUnshippedAllocationsForRefundTx }, { applyReturnInboundStockTx }] = await Promise.all([
    import('@/app/generated/prisma/client'),
    import('@prisma/adapter-pg'),
    import('@/lib/domain/sales/refund-service'),
    import('@/lib/connectors/xero/daily-sync'),
    import('@/lib/db'),
    import('@/lib/domain/sales/allocation-service'),
    import('@/lib/domain/sales/refund-service'),
  ])
  const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL!, max: 4 }) })
  return { Prisma, db, appDb, createSalesOrderRefund, runDailyBatchSync, trimUnshippedAllocationsForRefundTx, applyReturnInboundStockTx }
}
type Rig = Awaited<ReturnType<typeof openRig>>

const SETTINGS: Array<[string, string]> = [
  ['xero_sync_enabled', 'true'], ['xero_cogs_account', '5000'], ['xero_inventory_account', '1200'],
  ['xero_allocated_inventory_account', '1210'], ['xero_unearned_revenue_account', '2100'], ['xero_sales_account', '4000'],
]
const accountingSettings = {
  connector: 'xero', syncEnabled: true, salesAccount: '4000', shippingAccount: '4010', discountAccount: '', cogsAccount: '5000',
  inventoryRevaluationAccount: '', inventoryAccount: '1200', allocatedInventoryAccount: '1210', unearnedRevenueAccount: '2100',
  transitAccount: '', accountsReceivableAccount: '', accountsPayableAccount: '', realisedFxGainLossAccount: '',
  unrealisedFxGainLossAccount: '', manufacturingOverheadAccount: '', euVatIossAccount: '', euVatDdpAccount: '', euFeeAccount: '',
  roundingDifferenceAccount: '', paymentAccountMap: '{}', invoiceUrlTemplate: '', billUrlTemplate: '', reverseChargeSalesTaxType: '',
} as never

type Line = { accountCode: string; debit?: number; credit?: number }
const BATCH_TYPES = ['DAILY_BATCH_REVENUE_DEFERRAL', 'DAILY_BATCH_INVENTORY_ALLOC', 'DAILY_BATCH_GROUP_B'] as const

/** One unit of the line's product: itself (cost 4), or the components of a kit. */
type Part = { factor: number; unitCost: number }
type Options = {
  /** Units the order allocation holds (default: all 5). Fewer = the rest is backordered. */
  allocated?: number
  status?: 'ALLOCATED' | 'PROCESSING'
  kit?: Part[]
}
type RefundOptions = { withReturn?: boolean; storefront?: boolean }

async function scenario(rig: Rig, options: Options) {
  const { Prisma, db } = rig
  const D = (v: string | number) => new Prisma.Decimal(String(v))
  const suffix = randomUUID().replace(/-/g, '').slice(0, 12)
  for (const [key, value] of SETTINGS) await db.setting.upsert({ where: { key }, create: { key, value }, update: { value } })
  await db.accountingSyncLog.deleteMany({ where: { type: { in: [...BATCH_TYPES] } } })
  const ORDERED = 5
  const allocated = options.allocated ?? ORDERED
  const main = await db.warehouse.create({ data: { code: `PM${suffix.slice(0, 8)}`, name: `ps main ${suffix}` }, select: { id: true } })
  const returns = await db.warehouse.create({ data: { code: `PR${suffix.slice(0, 8)}`, name: `ps returns ${suffix}` }, select: { id: true } })
  const product = await db.product.create({ data: { sku: `PS-${suffix}`, name: `ps ${suffix}`, type: options.kit ? 'KIT' : 'SIMPLE' }, select: { id: true } })
  const parts: Array<Part & { productId: string; layerId: string; allocationId: string }> = []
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
    parts.push({ ...part, productId, layerId: layer.id, allocationId: allocation.id })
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
  let shipped = 0
  const ship = async (units: number, journalable = true) => {
    await db.shipment.create({
      data: {
        orderId: order.id, warehouseId: main.id, status: journalable ? 'SHIPPED' : 'PICKING', shippedAt: journalable ? new Date() : null,
        createdAt: new Date(Date.now() - 60_000 + shipped * 1000),
        lines: {
          create: parts.map((part) => ({
            lineId, productId: part.productId, qty: D(units * part.factor),
            costLayerSnapshot: [{ costLayerId: part.layerId, qty: String(units * part.factor), unitCostBase: String(part.unitCost), orderAllocationId: part.allocationId }],
          })),
        },
      },
    })
    shipped += units
    if (!journalable) return
    for (const part of parts) {
      await db.costLayer.update({ where: { id: part.layerId }, data: { remainingQty: D((ORDERED - shipped) * part.factor) } })
      await db.stockLevel.update({ where: { productId_warehouseId: { productId: part.productId, warehouseId: main.id } }, data: { quantity: D((ORDERED - shipped) * part.factor), reservedQty: D(Math.max(0, allocated - shipped) * part.factor) } })
    }
  }
  const request = (qty: number, how: RefundOptions = {}) => rig.createSalesOrderRefund(db, {
    orderId: order.id,
    lines: [{ lineId, productId: product.id, description: 'ps', qty, totalBase: qty * 10 }],
    reason: 'Customer refund', creditNotePrefix: `PS${suffix.slice(0, 6)}-`,
    ...(how.withReturn ? { returnWarehouseId: returns.id } : {}),
    ...(how.storefront ? { externalRefundId: ++externalRefundId } : {}),
    accountingSettings, activeAccountingConnector: 'xero',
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
    // Standing for the caller queuing those journals: until then the next refund is refused.
    await db.salesOrderRefund.update({ where: { id: result.createdRefund.id }, data: { accountingRetryRequired: false } })
    return result.createdRefund.id
  }
  /** Ledger balances (DR - CR) over the batch and refund journals, plus COGS and the sales the order ends with. */
  const balances = async () => {
    const rows = await db.accountingSyncLog.findMany({ where: { type: { in: [...BATCH_TYPES] } }, select: { payload: true } })
    const all = [...rows.map((row) => (row.payload as { lines: Line[] }).lines), ...refundJournals].flat()
    const net = (code: string) => Math.round(all.filter((l) => l.accountCode === code).reduce((s, l) => s + (l.debit ?? 0) - (l.credit ?? 0), 0) * 100) / 100
    // Sales: the invoice (CR 50, posted outside these journals), the credit notes, and every journal line on the account.
    return { unearned: net('2100') + 0, allocated: net('1210') + 0, cogs: net('5000') + 0, sales: 50 - creditNotes - net('4000') }
  }
  /** The `bookedUnshippedQty` of each refund line, oldest first. */
  const booked = async () => (await db.salesOrderRefundLine.findMany({ where: { refund: { orderId: order.id } }, orderBy: { refund: { createdAt: 'asc' } }, select: { bookedUnshippedQty: true } }))
    .map((line) => (line.bookedUnshippedQty == null ? null : Number(line.bookedUnshippedQty)))
  const restocked = async () => (await db.costLayer.findMany({ where: { productId: { in: productIds }, warehouseId: returns.id }, select: { receivedQty: true } }))
    .reduce((s, l) => s + Number(l.receivedQty), 0)
  /** What the refund's post-commit release does: give back the reservation of the units that will never ship. */
  const release = () => db.$transaction((tx) => rig.trimUnshippedAllocationsForRefundTx(tx, { orderId: order.id, noDemand: false, userId: null }))

  const clean = async () => {
    await db.accountingSyncLog.deleteMany({ where: { type: { in: [...BATCH_TYPES] } } }).catch(() => {})
    await db.cogsSubledgerMovement.deleteMany({ where: { OR: [{ idempotencyKey: { startsWith: 'dispatch:' } }, { idempotencyKey: { startsWith: 'refund-unjournaled-return:' } }] } }).catch(() => {})
    await db.activityLog.deleteMany({ where: { entityId: order.id } }).catch(() => {})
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

  return { creditNote, batch, ship, refund, request, balances, booked, restocked, release, clean, db, orderId: order.id, productId: product.id, returnsId: returns.id, parts, rig, lineId }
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
    // The old unit's Allocated 4 stays stranded (nothing is rewritten); its Unearned is taken by the sweep.
    assert.deepEqual(after, { unearned: 0, allocated: 4, cogs: 12, sales: 30 })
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
    assert.deepEqual(await s.balances(), { ...closed, allocated: 4 })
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

test('a storefront refund keeps the shipped-first booking, with and without a return warehouse', { skip }, async () => {
  for (const withReturn of [false, true]) {
    await threeShipped({}, async (s) => {
      await s.refund(1, { storefront: true, withReturn })
      assert.deepEqual(await s.booked(), [0], `withReturn=${withReturn}`)
      await s.ship(1)
      await s.batch()
      await s.ship(1)
      await s.batch()
      // All 5 ship; a returned unit is out of COGS.
      assert.deepEqual(await s.balances(), { unearned: 0, allocated: 0, cogs: withReturn ? 16 : 20, sales: 40 }, `withReturn=${withReturn}`)
    })
  }
})

test('a storefront refund whose shipped unit is parked for unknown cost stays shipped-first', { skip }, async () => {
  await threeShipped({}, async (s) => {
    await s.db.shipmentLine.updateMany({ where: { shipment: { orderId: s.orderId } }, data: { costLayerSnapshot: [] } })
    await s.refund(1, { storefront: true, withReturn: true })
    assert.equal(await s.db.activityLog.count({ where: { entityId: s.orderId, action: 'refund_return_parked_unknown_cost' } }), 1)
    assert.equal(await s.restocked(), 0)
    assert.deepEqual(await s.booked(), [0])
    assert.deepEqual(await s.balances(), { unearned: -20, allocated: 8, cogs: 12, sales: 20 }, 'two units still to ship')
    await s.ship(2)
    await s.batch()
    // The parked unit's cost stays in COGS until it is known.
    assert.deepEqual(await s.balances(), { unearned: 0, allocated: 0, cogs: 20, sales: 40 })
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

test('refund 1 WITH a return before the shipment is journaled', { skip }, async () => {
  await withOrder({}, async (s) => {
    await s.batch()
    await s.ship(3)
    await s.refund(1, { withReturn: true })
    assert.equal(await s.restocked(), 1, 'one whole unit restocked')
    await s.batch()
    await s.ship(1)
    await s.batch()
    await s.ship(1)
    await s.batch()
    // Allocated ends 4 below zero: a return booked before its shipment is journaled relieves Allocated for a unit that
    // Group B then relieves again. That ordering behaved so before this change and is not altered by it.
    assert.deepEqual(await s.balances(), { unearned: 0, allocated: -4, cogs: 16, sales: 40 })
  })
})

test('a return before journaling cancels nothing: the next refund without a return still takes both unshipped units', { skip }, async () => {
  await withOrder({}, async (s) => {
    await s.batch()
    await s.ship(3)
    await s.refund(1, { withReturn: true })
    await s.refund(2)
    assert.equal((await s.booked())[1], 2)
    await s.batch()
    assert.deepEqual(await s.balances(), { unearned: 0, allocated: -4, cogs: 8, sales: 20 })
  })
})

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
