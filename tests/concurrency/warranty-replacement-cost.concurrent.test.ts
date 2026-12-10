import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified (o3d-yvn8)
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { config } from 'dotenv'

/**
 * WARRANTY REPLACEMENT COST (lib/domain/accounting/warranty-coupons.ts), through the real daily batch and refund service against a real Postgres.
 *
 * A line stamped `warrantyReplacement` (fully discounted by a configured warranty coupon at import) has its dispatch cost debited to the warranty account (360) instead of COGS,
 * the credit side is unchanged, a return of it credits the warranty account, and a mixed order splits by line. A line with no stamp (the setting empty at import) is exactly as before.
 *
 * Offline: the batch only writes PENDING sync-log rows and the refund service only RETURNS its syncs. Gated behind RUN_DB_CONCURRENCY_TESTS=1.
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
  ['xero_warranty_cost_account', '360'],
]
const accountingSettings = {
  connector: 'xero', syncEnabled: true, salesAccount: '4000', shippingAccount: '4010', discountAccount: '', cogsAccount: '5000', warrantyCostAccount: '360',
  inventoryRevaluationAccount: '', inventoryAccount: '1200', allocatedInventoryAccount: '1210', unearnedRevenueAccount: '2100',
  transitAccount: '', accountsReceivableAccount: '', accountsPayableAccount: '', realisedFxGainLossAccount: '',
  unrealisedFxGainLossAccount: '', manufacturingOverheadAccount: '', euVatIossAccount: '', euVatDdpAccount: '', euFeeAccount: '',
  roundingDifferenceAccount: '', paymentAccountMap: '{}', invoiceUrlTemplate: '', billUrlTemplate: '', reverseChargeSalesTaxType: '',
} as never

type Line = { accountCode: string; debit?: number; credit?: number }
type Journal = { type: string; lines: Line[] }

/**
 * An unpaid order (so the shipment is costed straight out of Inventory on its own journal) with a WARRANTY line (2 units at 100, discounted to nothing, cost 10 a unit)
 * and, optionally, a PAID line (1 unit at 50, cost 7). `stamp: false` models the setting being empty at import: the warranty line carries no stamp.
 */
async function seed(rig: Rig, suffix: string, opts: { withPaidLine: boolean; stamp: boolean }) {
  const { Prisma, db } = rig
  const D = (v: string | number) => new Prisma.Decimal(String(v))
  const main = await db.warehouse.create({ data: { code: `WM${suffix.slice(0, 8)}`, name: `w main ${suffix}` }, select: { id: true } })
  const returns = await db.warehouse.create({ data: { code: `WR${suffix.slice(0, 8)}`, name: `w returns ${suffix}` }, select: { id: true } })
  const mk = async (tag: string, unit: string, units: number) => {
    const product = await db.product.create({ data: { sku: `W${tag}-${suffix}`, name: `w ${tag} ${suffix}`, type: 'SIMPLE' }, select: { id: true } })
    const layer = await db.costLayer.create({ data: { productId: product.id, warehouseId: main.id, receivedQty: D(units), remainingQty: D(0), unitCostBase: D(unit) }, select: { id: true } })
    await db.stockLevel.create({ data: { productId: product.id, warehouseId: main.id, quantity: D('0'), reservedQty: D('0') } })
    return { productId: product.id, layerId: layer.id, unit }
  }
  const warranty = await mk('A', '10', 2)
  const paid = opts.withPaidLine ? await mk('B', '7', 1) : null
  const order = await db.salesOrder.create({
    data: {
      orderNumber: `W-${suffix.slice(0, 8)}`, status: 'ALLOCATED', currency: 'GBP', fxRateToBase: D('1'),
      subtotalForeign: D(opts.withPaidLine ? 50 : 0), totalForeign: D(opts.withPaidLine ? 50 : 0), subtotalBase: D(opts.withPaidLine ? 50 : 0), taxBase: D('0'), totalBase: D(opts.withPaidLine ? 50 : 0),
      accountingInvoiceId: `INV-${suffix}`,
      lines: {
        create: [
          { productId: warranty.productId, description: 'warranty', qty: D(2), unitPriceForeign: D('100'), unitPriceBase: D('100'), discountAmount: D(200), couponDiscountAmount: D(200), taxForeign: D('0'), taxBase: D('0'), totalForeign: D('0'), totalBase: D('0'), warrantyReplacement: opts.stamp },
          ...(paid ? [{ productId: paid.productId, description: 'paid', qty: D(1), unitPriceForeign: D('50'), unitPriceBase: D('50'), taxForeign: D('0'), taxBase: D('0'), totalForeign: D(50), totalBase: D(50) }] : []),
        ],
      },
    },
    select: { id: true, lines: { select: { id: true, productId: true } } },
  })
  const lineOf = (productId: string) => order.lines.find((l) => l.productId === productId)!.id
  const shipment = await db.shipment.create({
    data: {
      orderId: order.id, warehouseId: main.id, status: 'SHIPPED', shippedAt: new Date(), createdAt: new Date(Date.now() - 60_000),
      lines: {
        create: [
          { lineId: lineOf(warranty.productId), productId: warranty.productId, qty: D(2), costLayerSnapshot: [{ costLayerId: warranty.layerId, qty: '2', unitCostBase: '10' }] },
          ...(paid ? [{ lineId: lineOf(paid.productId), productId: paid.productId, qty: D(1), costLayerSnapshot: [{ costLayerId: paid.layerId, qty: '1', unitCostBase: '7' }] }] : []),
        ],
      },
    },
    select: { id: true },
  })
  return { orderId: order.id, mainId: main.id, returnsId: returns.id, warranty, paid, warrantyLineId: lineOf(warranty.productId), shipmentId: shipment.id }
}
type Fixture = Awaited<ReturnType<typeof seed>>

async function clean(rig: Rig, fx: Fixture | undefined) {
  const { db } = rig
  await db.accountingSyncLog.deleteMany({ where: { type: { in: ['DAILY_BATCH_REVENUE_DEFERRAL', 'DAILY_BATCH_INVENTORY_ALLOC', 'DAILY_BATCH_GROUP_B', 'DAILY_BATCH_INVENTORY_RECONCILIATION', 'DAILY_BATCH_COGS_RECONCILIATION', 'DAILY_BATCH_TRANSIT_RECONCILIATION'] } } }).catch(() => {})
  await db.cogsSubledgerMovement.deleteMany({ where: { OR: [{ idempotencyKey: { startsWith: 'dispatch:' } }, { idempotencyKey: { startsWith: 'refund-unjournaled-return:' } }] } }).catch(() => {})
  if (fx) {
    const productIds = [fx.warranty.productId, ...(fx.paid ? [fx.paid.productId] : [])]
    await db.activityLog.deleteMany({ where: { entityId: fx.orderId } }).catch(() => {})
    await db.integrationOutbox.deleteMany({ where: { operation: 'refund.reservation-release', payloadJson: { path: ['orderId'], equals: fx.orderId } } }).catch(() => {})
    await db.stockMovement.deleteMany({ where: { productId: { in: productIds } } }).catch(() => {})
    await db.costLayerSourceLine.deleteMany({ where: { costLayer: { productId: { in: productIds } } } }).catch(() => {})
    await db.costLayer.deleteMany({ where: { productId: { in: productIds } } }).catch(() => {})
    await db.salesOrderRefundLine.deleteMany({ where: { refund: { orderId: fx.orderId } } }).catch(() => {})
    await db.salesOrderRefund.deleteMany({ where: { orderId: fx.orderId } }).catch(() => {})
    await db.shipmentLine.deleteMany({ where: { shipment: { orderId: fx.orderId } } }).catch(() => {})
    await db.shipment.deleteMany({ where: { orderId: fx.orderId } }).catch(() => {})
    await db.salesOrderLine.deleteMany({ where: { orderId: fx.orderId } }).catch(() => {})
    await db.salesOrder.delete({ where: { id: fx.orderId } }).catch(() => {})
    await db.stockLevel.deleteMany({ where: { productId: { in: productIds } } }).catch(() => {})
    await db.warehouse.deleteMany({ where: { id: { in: [fx.mainId, fx.returnsId] } } }).catch(() => {})
    await db.product.deleteMany({ where: { id: { in: productIds } } }).catch(() => {})
  }
}
async function close(rig: Rig) {
  await rig.db.$disconnect()
  await rig.appDb.$disconnect()
}
async function journals(rig: Rig): Promise<Journal[]> {
  const rows = await rig.db.accountingSyncLog.findMany({ where: { type: 'DAILY_BATCH_GROUP_B' }, select: { type: true, payload: true }, orderBy: { createdAt: 'asc' } })
  return rows.map((row) => ({ type: row.type as string, lines: (row.payload as { lines: Line[] }).lines }))
}
const cents = (n: number) => Math.round(n * 100)
function assertBalanced(list: Journal[], label: string) {
  for (const journal of list) {
    const debit = journal.lines.reduce((s, l) => s + (l.debit ?? 0), 0)
    const credit = journal.lines.reduce((s, l) => s + (l.credit ?? 0), 0)
    assert.equal(cents(debit), cents(credit), `${label}: ${journal.type} journal balances (DR ${debit} / CR ${credit})`)
  }
}
function net(list: Journal[], account: string): number {
  return list.flatMap((j) => j.lines).filter((l) => l.accountCode === account).reduce((s, l) => s + (l.debit ?? 0) - (l.credit ?? 0), 0)
}
async function setup(rig: Rig) {
  for (const [key, value] of SETTINGS) await rig.db.setting.upsert({ where: { key }, create: { key, value }, update: { value } })
}

test('warranty line dispatched: cost DR 360 (not COGS), CR Inventory as usual; the COGS sub-ledger carries none of it', { skip }, async () => {
  const rig = await openRig()
  const suffix = randomUUID().replace(/-/g, '').slice(0, 12)
  let fx: Fixture | undefined
  try {
    await clean(rig, undefined)
    await setup(rig)
    fx = await seed(rig, suffix, { withPaidLine: false, stamp: true })
    const run = await rig.runDailyBatchSync()
    assert.deepEqual(run.errors, [], 'the batch ran clean')
    const list = await journals(rig)
    assert.equal(list.length, 1)
    assertBalanced(list, 'warranty dispatch')
    assert.equal(net(list, '360'), 20, 'DR 360 = FIFO cost of the dispatched units (2 x 10)')
    assert.equal(net(list, '5000'), 0, 'no COGS')
    assert.equal(net(list, '1200'), -20, 'CR Inventory 20 as usual')
    const ledger = await rig.db.cogsSubledgerMovement.findMany({ where: { idempotencyKey: `dispatch:${fx.shipmentId}` } })
    assert.equal(ledger.length, 0, 'the COGS sub-ledger (reconciled against the COGS account) records nothing for the warranty cost')
    const stamped = await rig.db.shipment.findUniqueOrThrow({ where: { id: fx.shipmentId } })
    assert.equal(Number(stamped.cogsRelievedFromInventoryAmount), 20, 'the shipment still records the full cost it relieved')
    assert.deepEqual((await rig.runDailyBatchSync()).errors, [])
    assert.equal((await journals(rig)).length, 1, 'a rerun books nothing more')
  } finally {
    await clean(rig, fx)
    await close(rig)
  }
})

test('mixed order: the warranty line goes to 360, the paid line stays in COGS, one balanced journal', { skip }, async () => {
  const rig = await openRig()
  const suffix = randomUUID().replace(/-/g, '').slice(0, 12)
  let fx: Fixture | undefined
  try {
    await clean(rig, undefined)
    await setup(rig)
    fx = await seed(rig, suffix, { withPaidLine: true, stamp: true })
    assert.deepEqual((await rig.runDailyBatchSync()).errors, [])
    const list = await journals(rig)
    assert.equal(list.length, 1)
    assertBalanced(list, 'mixed')
    assert.equal(net(list, '360'), 20, 'warranty line 2 x 10 to 360')
    assert.equal(net(list, '5000'), 7, 'paid line 1 x 7 stays COGS')
    assert.equal(net(list, '1200'), -27, 'CR Inventory for both')
    const ledger = await rig.db.cogsSubledgerMovement.findUniqueOrThrow({ where: { idempotencyKey: `dispatch:${fx.shipmentId}` } })
    assert.equal(Number(ledger.baseDelta), 7, 'the COGS sub-ledger carries the paid line only')
  } finally {
    await clean(rig, fx)
    await close(rig)
  }
})

test('no stamp (warranty setting empty at import): the same order books to COGS exactly as before', { skip }, async () => {
  const rig = await openRig()
  const suffix = randomUUID().replace(/-/g, '').slice(0, 12)
  let fx: Fixture | undefined
  try {
    await clean(rig, undefined)
    await setup(rig)
    fx = await seed(rig, suffix, { withPaidLine: false, stamp: false })
    assert.deepEqual((await rig.runDailyBatchSync()).errors, [])
    const list = await journals(rig)
    assertBalanced(list, 'unchanged')
    assert.equal(net(list, '5000'), 20, 'COGS DR 20')
    assert.equal(net(list, '360'), 0, 'nothing to the warranty account')
    const ledger = await rig.db.cogsSubledgerMovement.findUniqueOrThrow({ where: { idempotencyKey: `dispatch:${fx.shipmentId}` } })
    assert.equal(Number(ledger.baseDelta), 20)
  } finally {
    await clean(rig, fx)
    await close(rig)
  }
})

test('return of a warranty line reverses to 360 (CR 360, DR Inventory); a return of a normal line still credits COGS', { skip }, async () => {
  const rig = await openRig()
  const suffix = randomUUID().replace(/-/g, '').slice(0, 12)
  let fx: Fixture | undefined
  try {
    await clean(rig, undefined)
    await setup(rig)
    fx = await seed(rig, suffix, { withPaidLine: true, stamp: true })
    assert.deepEqual((await rig.runDailyBatchSync()).errors, [])

    const refund = await rig.createSalesOrderRefund(rig.db, {
      orderId: fx.orderId,
      lines: [
        { lineId: fx.warrantyLineId, productId: fx.warranty.productId, description: 'warranty', qty: 1, totalBase: 0 },
        { lineId: (await rig.db.salesOrderLine.findFirstOrThrow({ where: { orderId: fx.orderId, productId: fx.paid!.productId } })).id, productId: fx.paid!.productId, description: 'paid', qty: 1, totalBase: 50 },
      ],
      reason: 'Customer return', returnWarehouseId: fx.returnsId, creditNotePrefix: `WR${suffix.slice(0, 6)}-`,
      accountingSettings,
    })
    assert.equal(refund.success, true, `refund (${refund.success ? '' : refund.error})`)
    if (!refund.success) return
    const syncs = refund.accountingSyncs as unknown as Array<{ type: string; payload: { lines: Line[]; _cogsReversalBase?: number } }>
    const cogs = syncs.find((s) => s.type === 'COGS_REVERSAL')
    assert.ok(cogs, 'a COGS reversal is owed')
    const reversal: Journal = { type: 'COGS_REVERSAL', lines: cogs!.payload.lines }
    assertBalanced([reversal], 'return reversal')
    assert.equal(net([reversal], '360'), -10, 'CR 360: one returned warranty unit at its 10 cost')
    assert.equal(net([reversal], '5000'), -7, 'CR COGS 7: the paid unit')
    assert.equal(net([reversal], '1200'), 17, 'DR Inventory 17')
    assert.equal(cogs!.payload._cogsReversalBase, 7, 'the COGS sub-ledger base carries the COGS share only')
  } finally {
    await clean(rig, fx)
    await close(rig)
  }
})
