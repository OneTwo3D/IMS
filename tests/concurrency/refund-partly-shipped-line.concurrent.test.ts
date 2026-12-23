import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified (o3d-yvn8)
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { config } from 'dotenv'

/**
 * A refund of a PARTLY shipped line, through the real daily batch and refund service against a real Postgres.
 * Ordered 5 at price 10 and cost 4, 3 shipped and journaled, refund 1, then one more unit ships.
 *
 * With a return warehouse the refunded unit is a shipped one. WITHOUT one nothing came back, yet it is still booked as a
 * shipped unit, so its Unearned (10) and Allocated (4) stay stranded: that case is marked `todo` until the booking takes
 * unshipped units first.
 *
 * Offline: the batch only writes PENDING sync-log rows (marked SYNCED here, standing for the connector) and the refund
 * service only RETURNS its syncs. Gated behind RUN_DB_CONCURRENCY_TESTS=1.
 */

const skip = process.env.RUN_DB_CONCURRENCY_TESTS !== '1'

async function openRig() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  const [{ Prisma, PrismaClient }, { PrismaPg }, { createSalesOrderRefund }, { runDailyBatchSync }, { db: appDb }] = await Promise.all([
    import('@/app/generated/prisma/client'),
    import('@prisma/adapter-pg'),
    import('@/lib/domain/sales/refund-service'),
    import('@/lib/connectors/xero/daily-sync'),
    import('@/lib/db'),
  ])
  const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL!, max: 4 }) })
  return { Prisma, db, appDb, createSalesOrderRefund, runDailyBatchSync }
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

async function scenario(rig: Rig, withReturn: boolean) {
  const { Prisma, db } = rig
  const D = (v: string | number) => new Prisma.Decimal(String(v))
  const suffix = randomUUID().replace(/-/g, '').slice(0, 12)
  for (const [key, value] of SETTINGS) await db.setting.upsert({ where: { key }, create: { key, value }, update: { value } })
  await db.accountingSyncLog.deleteMany({ where: { type: { in: [...BATCH_TYPES] } } })
  const product = await db.product.create({ data: { sku: `PS-${suffix}`, name: `ps ${suffix}`, type: 'SIMPLE' }, select: { id: true } })
  const main = await db.warehouse.create({ data: { code: `PM${suffix.slice(0, 8)}`, name: `ps main ${suffix}` }, select: { id: true } })
  const returns = await db.warehouse.create({ data: { code: `PR${suffix.slice(0, 8)}`, name: `ps returns ${suffix}` }, select: { id: true } })
  const layer = await db.costLayer.create({ data: { productId: product.id, warehouseId: main.id, receivedQty: D(5), remainingQty: D(5), unitCostBase: D(4) }, select: { id: true } })
  const order = await db.salesOrder.create({
    data: {
      orderNumber: `PS-${suffix.slice(0, 8)}`, status: 'ALLOCATED', currency: 'GBP', fxRateToBase: D(1),
      subtotalForeign: D(50), totalForeign: D(50), subtotalBase: D(50), taxBase: D(0), totalBase: D(50),
      accountingInvoiceId: `INV-${suffix}`, paidAt: new Date(),
      lines: { create: [{ productId: product.id, description: 'ps', qty: D(5), unitPriceForeign: D(10), unitPriceBase: D(10), taxForeign: D(0), taxBase: D(0), totalForeign: D(50), totalBase: D(50) }] },
    },
    select: { id: true, lines: { select: { id: true } } },
  })
  const lineId = order.lines[0].id
  const allocation = await db.orderAllocation.create({ data: { orderId: order.id, lineId, productId: product.id, warehouseId: main.id, qty: D(5) }, select: { id: true } })
  await db.stockLevel.create({ data: { productId: product.id, warehouseId: main.id, quantity: D(5), reservedQty: D(5) } })

  const refundJournals: Line[][] = []
  let creditNotes = 0
  const batch = async () => {
    const run = await rig.runDailyBatchSync()
    assert.deepEqual(run.errors, [], 'the batch ran clean')
    await db.accountingSyncLog.updateMany({ where: { type: { in: [...BATCH_TYPES] } }, data: { status: 'SYNCED' } })
  }
  let shipped = 0
  const ship = async (units: number) => {
    await db.shipment.create({
      data: {
        orderId: order.id, warehouseId: main.id, status: 'SHIPPED', shippedAt: new Date(), createdAt: new Date(Date.now() - 60_000 + shipped * 1000),
        lines: { create: [{ lineId, productId: product.id, qty: D(units), costLayerSnapshot: [{ costLayerId: layer.id, qty: String(units), unitCostBase: '4', orderAllocationId: allocation.id }] }] },
      },
    })
    shipped += units
    await db.costLayer.update({ where: { id: layer.id }, data: { remainingQty: D(5 - shipped) } })
    await db.stockLevel.update({ where: { productId_warehouseId: { productId: product.id, warehouseId: main.id } }, data: { quantity: D(5 - shipped), reservedQty: D(5 - shipped) } })
  }
  const refund = async (qty: number) => {
    const result = await rig.createSalesOrderRefund(db, {
      orderId: order.id,
      lines: [{ lineId, productId: product.id, description: 'ps', qty, totalBase: qty * 10 }],
      reason: 'Customer refund', creditNotePrefix: `PS${suffix.slice(0, 6)}-`,
      ...(withReturn ? { returnWarehouseId: returns.id } : {}),
      accountingSettings, activeAccountingConnector: 'xero',
    })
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
  }
  /** Ledger balances (DR - CR) over the batch and refund journals, plus COGS and the sales the order ends with. */
  const balances = async () => {
    const rows = await db.accountingSyncLog.findMany({ where: { type: { in: [...BATCH_TYPES] } }, select: { payload: true } })
    const all = [...rows.map((row) => (row.payload as { lines: Line[] }).lines), ...refundJournals].flat()
    const net = (code: string) => Math.round(all.filter((l) => l.accountCode === code).reduce((s, l) => s + (l.debit ?? 0) - (l.credit ?? 0), 0) * 100) / 100
    // Sales: the invoice (CR 50, posted outside these journals), the credit notes, and every journal line on the account.
    return { unearned: net('2100'), allocated: net('1210'), cogs: net('5000'), sales: 50 - creditNotes - net('4000') }
  }
  const restocked = async () => (await db.costLayer.findMany({ where: { productId: product.id, warehouseId: returns.id }, select: { receivedQty: true } }))
    .reduce((s, l) => s + Number(l.receivedQty), 0)

  const clean = async () => {
    await db.accountingSyncLog.deleteMany({ where: { type: { in: [...BATCH_TYPES] } } }).catch(() => {})
    await db.cogsSubledgerMovement.deleteMany({ where: { idempotencyKey: { startsWith: 'dispatch:' } } }).catch(() => {})
    await db.activityLog.deleteMany({ where: { entityId: order.id } }).catch(() => {})
    await db.integrationOutbox.deleteMany({ where: { operation: 'refund.reservation-release', payloadJson: { path: ['orderId'], equals: order.id } } }).catch(() => {})
    await db.stockMovement.deleteMany({ where: { productId: product.id } }).catch(() => {})
    await db.costLayerSourceLine.deleteMany({ where: { costLayer: { productId: product.id } } }).catch(() => {})
    await db.costLayer.deleteMany({ where: { productId: product.id } }).catch(() => {})
    await db.salesOrderRefundLine.deleteMany({ where: { refund: { orderId: order.id } } }).catch(() => {})
    await db.salesOrderRefund.deleteMany({ where: { orderId: order.id } }).catch(() => {})
    await db.shipmentLine.deleteMany({ where: { shipment: { orderId: order.id } } }).catch(() => {})
    await db.shipment.deleteMany({ where: { orderId: order.id } }).catch(() => {})
    await db.orderAllocation.deleteMany({ where: { orderId: order.id } }).catch(() => {})
    await db.salesOrderLine.deleteMany({ where: { orderId: order.id } }).catch(() => {})
    await db.salesOrder.delete({ where: { id: order.id } }).catch(() => {})
    await db.stockLevel.deleteMany({ where: { productId: product.id } }).catch(() => {})
    await db.warehouse.deleteMany({ where: { id: { in: [main.id, returns.id] } } }).catch(() => {})
    await db.product.delete({ where: { id: product.id } }).catch(() => {})
  }
  return { batch, ship, refund, balances, restocked, clean }
}

async function run(withReturn: boolean, body: (s: Awaited<ReturnType<typeof scenario>>) => Promise<void>) {
  const rig = await openRig()
  let s: Awaited<ReturnType<typeof scenario>> | undefined
  try {
    s = await scenario(rig, withReturn)
    await s.batch() // A1 defers 50, A2 reclassifies 20
    await s.ship(3)
    await s.batch() // Group B: recognises 30, COGS 12
    await body(s)
  } finally {
    await s?.clean()
    await rig.db.$disconnect()
    await rig.appDb.$disconnect()
  }
}

test('partly shipped line, refund 1 WITH a return: the shipped unit comes back and the books close', { skip }, async () => {
  await run(true, async (s) => {
    await s.refund(1)
    assert.equal(await s.restocked(), 1, 'one whole unit restocked')
    await s.ship(1)
    await s.batch()
    // 4 shipped, 1 of them returned; the fifth unit is still to ship.
    assert.deepEqual(await s.balances(), { unearned: -10, allocated: 4, cogs: 12, sales: 30 })
    await s.ship(1)
    await s.batch()
    assert.deepEqual(await s.balances(), { unearned: 0, allocated: 0, cogs: 16, sales: 40 })
  })
})

test('partly shipped line, refund 1 WITHOUT a return: the unshipped unit is refunded', { skip, todo: 'booking still takes shipped units first' }, async () => {
  await run(false, async (s) => {
    await s.refund(1)
    await s.ship(1)
    await s.batch()
    assert.deepEqual(await s.balances(), { unearned: 0, allocated: 0, cogs: 16, sales: 40 })
  })
})

test('partly shipped line, two refunds without a return, then the rest in full', { skip, todo: 'booking still takes shipped units first' }, async () => {
  await run(false, async (s) => {
    await s.refund(1)
    await s.refund(1)
    assert.deepEqual(await s.balances(), { unearned: 0, allocated: 0, cogs: 12, sales: 30 })
    await s.refund(3)
    assert.deepEqual(await s.balances(), { unearned: 0, allocated: 0, cogs: 12, sales: 0 })
  })
})
