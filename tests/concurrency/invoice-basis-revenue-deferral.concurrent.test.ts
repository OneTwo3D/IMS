import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified (o3d-yvn8)
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { config } from 'dotenv'

/**
 * Unpaid-invoice deferral (FRS 102 s23.10): an UNPAID order whose AUTHORISED invoice IMS posted after the switch
 * `xero_defer_unpaid_invoiced_revenue_enabled` went on has its unshipped revenue deferred by Group A1, dated on the
 * invoice's document day, and released by Group B on each shipment's day — through the real daily batch and refund
 * service against a real Postgres.
 *
 * Offline: the batch only writes PENDING sync-log rows and the refund service only RETURNS its syncs; nothing reaches
 * Xero. Every test asserts that the journals it produced balance. Gated behind RUN_DB_CONCURRENCY_TESTS=1.
 */

const skip = process.env.RUN_DB_CONCURRENCY_TESTS !== '1'

const SWITCH = 'xero_defer_unpaid_invoiced_revenue_enabled'
const SWITCH_AT = 'xero_defer_unpaid_invoiced_revenue_enabled_at'
const DAY = 24 * 60 * 60 * 1000

async function openRig() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  const [{ Prisma, PrismaClient }, { PrismaPg }, { createSalesOrderRefund }, { runDailyBatchSync }, { db: appDb }, { businessDay }, { completeAccountingDocumentDeletion }, { markInvoiceBasisDeferralUnwindOwed }, { collectAccountingInvariantRows, evaluateAccountingInvariantRows }] = await Promise.all([
    import('@/app/generated/prisma/client'),
    import('@prisma/adapter-pg'),
    import('@/lib/domain/sales/refund-service'),
    import('@/lib/connectors/xero/daily-sync'),
    import('@/lib/db'),
    import('@/lib/domain/accounting/daily-batch-event-date'),
    import('@/lib/domain/accounting/document-delete-service'),
    import('@/lib/domain/accounting/invoice-basis-deferral'),
    import('@/lib/domain/accounting/invariants'),
  ])
  const { cancelSalesOrderFulfillmentState, closeOrderWithoutRefundInTx } = await import('@/lib/domain/sales/allocation-service')
  const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL!, max: 4 }) })
  return { Prisma, db, appDb, createSalesOrderRefund, runDailyBatchSync, businessDay, completeAccountingDocumentDeletion, markInvoiceBasisDeferralUnwindOwed, collectAccountingInvariantRows, evaluateAccountingInvariantRows, cancelSalesOrderFulfillmentState, closeOrderWithoutRefundInTx }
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
type Journal = { type: string; date: string; lines: Line[]; narration: string }

const noonDaysAgo = (days: number) => {
  const d = new Date(Date.now() - days * DAY)
  d.setUTCHours(12, 0, 0, 0)
  return d
}
const ymd = (d: Date) => d.toISOString().slice(0, 10)

/**
 * An order of 4 units at 100 each, allocated 4 from one warehouse, invoiced (`INV-<suffix>`). `invoice` writes the
 * SALES_INVOICE sync row the proof reads: synced `syncedAgoMs` ago, sent in `mode`, with document date `docDay`.
 */
async function seed(rig: Rig, suffix: string, opts: {
  paidAt?: Date
  allocatedAt?: Date
  invoice?: { mode: string; docDay: string; syncedAt: Date } | null
}) {
  const { Prisma, db } = rig
  const D = (v: string | number) => new Prisma.Decimal(String(v))
  const product = await db.product.create({ data: { sku: `IB-${suffix}`, name: `ib ${suffix}`, type: 'SIMPLE' }, select: { id: true } })
  const main = await db.warehouse.create({ data: { code: `IM${suffix.slice(0, 8)}`, name: `ib main ${suffix}` }, select: { id: true } })
  const layer = await db.costLayer.create({
    data: { productId: product.id, warehouseId: main.id, receivedQty: D(4), remainingQty: D(4), unitCostBase: D('10') },
    select: { id: true },
  })
  const order = await db.salesOrder.create({
    data: {
      orderNumber: `IB-${suffix.slice(0, 8)}`, status: 'ALLOCATED', currency: 'GBP', fxRateToBase: D('1'),
      subtotalForeign: D(400), totalForeign: D(400), subtotalBase: D(400), taxBase: D('0'), totalBase: D(400),
      accountingInvoiceId: `INV-${suffix}`,
      ...(opts.paidAt ? { paidAt: opts.paidAt } : {}),
      lines: { create: [{ productId: product.id, description: 'ib', qty: D(4), unitPriceForeign: D('100'), unitPriceBase: D('100'), taxForeign: D('0'), taxBase: D('0'), totalForeign: D(400), totalBase: D(400) }] },
    },
    select: { id: true, lines: { select: { id: true } } },
  })
  const lineId = order.lines[0].id
  await db.orderAllocation.create({ data: { orderId: order.id, lineId, productId: product.id, warehouseId: main.id, qty: D(4), ...(opts.allocatedAt ? { createdAt: opts.allocatedAt } : {}) } })
  await db.stockLevel.create({ data: { productId: product.id, warehouseId: main.id, quantity: D('0'), reservedQty: D('0') } })
  if (opts.invoice) {
    await db.accountingSyncLog.create({
      data: {
        type: 'SALES_INVOICE', status: 'SYNCED', referenceType: 'SalesOrder', referenceId: order.id,
        externalTransactionId: `INV-${suffix}`, syncedAt: opts.invoice.syncedAt,
        payload: { _postingMode: opts.invoice.mode, date: opts.invoice.docDay, invoiceNumber: `INV-${suffix}` },
      },
    })
  }
  const ids = { productId: product.id, mainId: main.id, orderId: order.id, lineId, layerId: layer.id, shipmentIds: [] as string[] }
  const ship = async (units: number, shippedAt: Date = new Date()) => {
    const shipment = await db.shipment.create({
      data: {
        orderId: order.id, warehouseId: main.id, status: 'SHIPPED', shippedAt, createdAt: new Date(Date.now() - 60_000 + ids.shipmentIds.length * 1000),
        lines: { create: [{ lineId, productId: product.id, qty: D(units), costLayerSnapshot: [{ costLayerId: layer.id, qty: String(units), unitCostBase: '10' }] }] },
      },
      select: { id: true },
    })
    await db.costLayer.update({ where: { id: layer.id }, data: { remainingQty: { decrement: D(units) } } })
    ids.shipmentIds.push(shipment.id)
    return shipment.id
  }
  return { ...ids, ship }
}
type Fixture = Awaited<ReturnType<typeof seed>>

const BATCH_TYPES = ['DAILY_BATCH_REVENUE_DEFERRAL', 'DAILY_BATCH_INVENTORY_ALLOC', 'DAILY_BATCH_GROUP_B', 'DAILY_BATCH_INVENTORY_RECONCILIATION', 'DAILY_BATCH_COGS_RECONCILIATION', 'DAILY_BATCH_TRANSIT_RECONCILIATION'] as const

async function clean(rig: Rig, fixtures: Fixture[]) {
  const { db } = rig
  await db.accountingSyncLog.deleteMany({ where: { type: { in: [...BATCH_TYPES] } } }).catch(() => {})
  await db.cogsSubledgerMovement.deleteMany({ where: { OR: [{ idempotencyKey: { startsWith: 'dispatch:' } }, { idempotencyKey: { startsWith: 'refund-unjournaled-return:' } }] } }).catch(() => {})
  await db.setting.deleteMany({ where: { key: { in: [SWITCH, SWITCH_AT, 'plugin_xero_enabled'] } } }).catch(() => {})
  for (const fx of fixtures) {
    await db.accountingSyncLog.deleteMany({ where: { referenceType: 'SalesOrder', referenceId: fx.orderId } }).catch(() => {})
    await db.wmsOperatorTask.deleteMany({ where: { orderId: fx.orderId } }).catch(() => {})
    await db.accountingSyncLog.deleteMany({ where: { referenceType: 'SalesOrderRefund', referenceId: { in: (await db.salesOrderRefund.findMany({ where: { orderId: fx.orderId }, select: { id: true } })).map((r) => r.id) } } }).catch(() => {})
    await db.accountingDocumentDeletion.deleteMany({ where: { documentId: fx.orderId } }).catch(() => {})
    await db.accountingPostingRefusal.deleteMany({ where: { referenceType: 'SalesOrder', referenceId: fx.orderId } }).catch(() => {})
    await db.activityLog.deleteMany({ where: { entityId: fx.orderId } }).catch(() => {})
    await db.integrationOutbox.deleteMany({ where: { operation: 'refund.reservation-release', payloadJson: { path: ['orderId'], equals: fx.orderId } } }).catch(() => {})
    await db.stockMovement.deleteMany({ where: { productId: fx.productId } }).catch(() => {})
    await db.costLayerSourceLine.deleteMany({ where: { costLayer: { productId: fx.productId } } }).catch(() => {})
    await db.salesOrderRefundLine.deleteMany({ where: { refund: { orderId: fx.orderId } } }).catch(() => {})
    await db.salesOrderRefund.deleteMany({ where: { orderId: fx.orderId } }).catch(() => {})
    await db.returnCase.deleteMany({ where: { orderId: fx.orderId } }).catch(() => {})
    await db.shipmentLine.deleteMany({ where: { shipment: { orderId: fx.orderId } } }).catch(() => {})
    await db.shipment.deleteMany({ where: { orderId: fx.orderId } }).catch(() => {})
    await db.wmsOrderPushLink.deleteMany({ where: { orderId: fx.orderId } }).catch(() => {})
    await db.orderAllocation.deleteMany({ where: { orderId: fx.orderId } }).catch(() => {})
    await db.salesOrderLine.deleteMany({ where: { orderId: fx.orderId } }).catch(() => {})
    await db.salesOrder.delete({ where: { id: fx.orderId } }).catch(() => {})
    await db.costLayer.deleteMany({ where: { productId: fx.productId } }).catch(() => {})
    await db.stockLevel.deleteMany({ where: { productId: fx.productId } }).catch(() => {})
    await db.warehouse.deleteMany({ where: { id: fx.mainId } }).catch(() => {})
    await db.product.delete({ where: { id: fx.productId } }).catch(() => {})
  }
}

async function close(rig: Rig) {
  await rig.db.$disconnect()
  await rig.appDb.$disconnect()
}

async function journals(rig: Rig): Promise<Journal[]> {
  const rows = await rig.db.accountingSyncLog.findMany({
    where: { type: { in: ['DAILY_BATCH_REVENUE_DEFERRAL', 'DAILY_BATCH_INVENTORY_ALLOC', 'DAILY_BATCH_GROUP_B', 'ALLOCATION_REVERSAL'] }, status: { not: 'CANCELLED' } },
    select: { type: true, payload: true },
    orderBy: { createdAt: 'asc' },
  })
  return rows.map((row) => {
    const payload = row.payload as { lines: Line[]; date: string; narration: string }
    return { type: row.type as string, date: payload.date, lines: payload.lines, narration: payload.narration }
  })
}
const cents = (n: number) => Math.round(n * 100)
function assertBalanced(list: Journal[], label: string) {
  for (const journal of list) {
    const debit = journal.lines.reduce((s, l) => s + (l.debit ?? 0), 0)
    const credit = journal.lines.reduce((s, l) => s + (l.credit ?? 0), 0)
    assert.equal(cents(debit), cents(credit), `${label}: ${journal.type} journal balances (DR ${debit} / CR ${credit})`)
  }
}
function net(list: Journal[], account: string, type?: string): number {
  return list.filter((j) => !type || j.type === type).flatMap((j) => j.lines).filter((l) => l.accountCode === account).reduce((s, l) => s + (l.debit ?? 0) - (l.credit ?? 0), 0)
}

async function setup(rig: Rig, switchOn: { since: Date } | 'off' | 'value-only') {
  for (const [key, value] of SETTINGS) await rig.db.setting.upsert({ where: { key }, create: { key, value }, update: { value } })
  if (switchOn === 'off') return
  await rig.db.setting.upsert({ where: { key: SWITCH }, create: { key: SWITCH, value: 'true' }, update: { value: 'true' } })
  if (switchOn === 'value-only') return
  const at = switchOn.since.toISOString()
  await rig.db.setting.upsert({ where: { key: SWITCH_AT }, create: { key: SWITCH_AT, value: at }, update: { value: at } })
}

const suffixOf = () => randomUUID().replace(/-/g, '').slice(0, 12)

test('unpaid-invoice deferral: unpaid, unshipped: A1 defers the whole order on the invoice day; each shipment releases its part on the day it ships', { skip }, async () => {
  const rig = await openRig()
  const fixtures: Fixture[] = []
  try {
    await clean(rig, [])
    await setup(rig, { since: new Date(Date.now() - 10 * DAY) })
    const docDay = ymd(noonDaysAgo(5))
    const fx = await seed(rig, suffixOf(), { invoice: { mode: 'submitted', docDay, syncedAt: new Date(Date.now() - 5 * DAY) } })
    fixtures.push(fx)

    const run1 = await rig.runDailyBatchSync()
    assert.deepEqual(run1.errors, [])
    assert.equal(run1.groupA1, 1)
    const afterA1 = await journals(rig)
    assertBalanced(afterA1, 'deferral')
    const a1 = afterA1.filter((j) => j.type === 'DAILY_BATCH_REVENUE_DEFERRAL')
    assert.equal(a1.length, 1)
    assert.equal(a1[0].date, docDay, 'dated on the invoice document day, not today and not a payment day')
    assert.equal(net(a1, '4000'), 400, 'DR Sales 400')
    assert.equal(net(a1, '2100'), -400, 'CR Unearned Revenue 400 (the existing account)')
    const order = await rig.db.salesOrder.findUniqueOrThrow({ where: { id: fx.orderId } })
    assert.equal(order.revenueDeferralBasis, 'INVOICE')
    assert.equal(order.revenueDeferralEventAt?.toISOString().slice(0, 10), docDay)
    assert.equal(order.paidAt, null)
    assert.equal(Number(order.unearnedRevenueAmount), 400)

    // Idempotent: a rerun posts nothing more.
    const rerun = await rig.runDailyBatchSync()
    assert.deepEqual(rerun.errors, [])
    assert.equal(rerun.groupA1, 0)
    assert.equal((await journals(rig)).filter((j) => j.type === 'DAILY_BATCH_REVENUE_DEFERRAL').length, 1)

    // First shipment (2 units) two days ago, still unpaid: released on its own day.
    const ship1Day = noonDaysAgo(2)
    await fx.ship(2, ship1Day)
    const run2 = await rig.runDailyBatchSync()
    assert.deepEqual(run2.errors, [])
    const b1 = (await journals(rig)).filter((j) => j.type === 'DAILY_BATCH_GROUP_B')
    assert.equal(b1.length, 1)
    assert.equal(b1[0].date, rig.businessDay(ship1Day), 'released on the day the goods shipped')
    assert.equal(net(b1, '2100'), 200, 'DR Unearned 200 (half the order)')
    assert.equal(net(b1, '4000'), -200, 'CR Sales 200')
    assert.equal(net(b1, '5000'), 20, 'DR COGS 20')
    assert.equal(net(b1, '1210'), -20, 'CR Allocated Inventory 20 (A2 reclassified it)')

    // The rest ships today; the order completes. Everything nets to zero.
    await fx.ship(2)
    await rig.db.salesOrder.update({ where: { id: fx.orderId }, data: { status: 'SHIPPED' } })
    const run3 = await rig.runDailyBatchSync()
    assert.deepEqual(run3.errors, [])
    const all = await journals(rig)
    assertBalanced(all, 'final')
    assert.equal(net(all, '2100'), 0, 'Unearned Revenue nets to zero')
    assert.equal(net(all, '4000'), 0, 'Sales back where the invoice put it')
    assert.equal(net(all, '1210'), 0, 'Allocated Inventory nets to zero')
    assert.equal(net(all, '5000'), 40, 'COGS once per unit')
  } finally {
    await clean(rig, fixtures)
    await close(rig)
  }
})

test('unpaid-invoice deferral: the batch preview lists the release of an unpaid order with nothing to ship that the same run defers', { skip }, async () => {
  const rig = await openRig()
  const fixtures: Fixture[] = []
  try {
    await clean(rig, [])
    await setup(rig, { since: new Date(Date.now() - 10 * DAY) })
    const fx = await seed(rig, suffixOf(), { invoice: { mode: 'submitted', docDay: ymd(noonDaysAgo(5)), syncedAt: new Date(Date.now() - 5 * DAY) } })
    fixtures.push(fx)
    await rig.db.orderAllocation.deleteMany({ where: { orderId: fx.orderId } })
    await rig.db.product.update({ where: { id: fx.productId }, data: { type: 'NON_INVENTORY' } })
    await rig.db.salesOrder.update({ where: { id: fx.orderId }, data: { status: 'SHIPPED', shippedAt: noonDaysAgo(2) } })

    // The preview is a server action: the permission check needs a request. Restored for the tests that sign in below.
    const auth = mock.module('@/lib/auth/server', { namedExports: { requirePermission: async () => undefined } })
    const preview = await import('@/app/actions/xero-daily-batch')
      .then((actions) => actions.getXeroDailyBatchPreview({ force: true }))
      .finally(() => auth.restore())
    assert.deepEqual(preview.groupB.shipments.filter((row) => row.orderId === fx.orderId).map((row) => row.revenue), [400])

    await rig.runDailyBatchSync()
    const release = await rig.db.shipment.findFirstOrThrow({ where: { orderId: fx.orderId, releaseOnly: true } })
    assert.equal(Number(release.revenueRecognizedAmount), 400)
  } finally {
    await clean(rig, fixtures)
    await close(rig)
  }
})

test('unpaid-invoice deferral: partially shipped before the first run: the shipped part is costed directly and stays in Sales; A1 defers only the unshipped part', { skip }, async () => {
  const rig = await openRig()
  const fixtures: Fixture[] = []
  try {
    await clean(rig, [])
    await setup(rig, { since: new Date(Date.now() - 10 * DAY) })
    const docDay = ymd(noonDaysAgo(4))
    const fx = await seed(rig, suffixOf(), { invoice: { mode: 'submitted', docDay, syncedAt: new Date(Date.now() - 4 * DAY) } })
    fixtures.push(fx)
    await fx.ship(2, noonDaysAgo(3))

    const run = await rig.runDailyBatchSync()
    assert.deepEqual(run.errors, [])
    const all = await journals(rig)
    assertBalanced(all, 'partial')
    const direct = all.filter((j) => j.type === 'DAILY_BATCH_GROUP_B')
    assert.equal(direct.length, 1, 'the direct pass costed the shipment first')
    assert.equal(net(direct, '5000'), 20)
    assert.equal(net(direct, '1200'), -20, 'straight out of Inventory')
    assert.equal(net(direct, '2100') + net(direct, '4000'), 0, 'no revenue leg for the costed shipment')
    const a1 = all.filter((j) => j.type === 'DAILY_BATCH_REVENUE_DEFERRAL')
    assert.equal(a1.length, 1)
    assert.equal(a1[0].date, docDay)
    assert.equal(net(a1, '2100'), -200, 'only the unshipped half is deferred')
    const order = await rig.db.salesOrder.findUniqueOrThrow({ where: { id: fx.orderId } })
    assert.equal(order.revenueDeferralBasis, 'INVOICE')
    assert.equal(Number(order.unearnedRevenueAmount), 400, 'the order keeps the full figure, as for a paid order')
    const a2 = all.filter((j) => j.type === 'DAILY_BATCH_INVENTORY_ALLOC')
    assert.equal(net(a2, '1210'), 20, 'A2 reclassifies only the 2 units still to ship')

    await fx.ship(2)
    await rig.db.salesOrder.update({ where: { id: fx.orderId }, data: { status: 'SHIPPED' } })
    assert.deepEqual((await rig.runDailyBatchSync()).errors, [])
    const final = await journals(rig)
    assertBalanced(final, 'final')
    assert.equal(net(final, '2100'), 0, 'Unearned nets to zero: 200 deferred, 200 released')
    assert.equal(net(final, '1210'), 0)
    assert.equal(net(final, '5000'), 40)
  } finally {
    await clean(rig, fixtures)
    await close(rig)
  }
})

test('unpaid-invoice deferral: deferred from the invoice, shipped, THEN paid: the release is dated the ship day, not the later payment day', { skip }, async () => {
  const rig = await openRig()
  const fixtures: Fixture[] = []
  try {
    await clean(rig, [])
    await setup(rig, { since: new Date(Date.now() - 10 * DAY) })
    const docDay = ymd(noonDaysAgo(6))
    const fx = await seed(rig, suffixOf(), { allocatedAt: noonDaysAgo(6), invoice: { mode: 'submitted', docDay, syncedAt: new Date(Date.now() - 6 * DAY) } })
    fixtures.push(fx)
    assert.deepEqual((await rig.runDailyBatchSync()).errors, [])
    const shipDay = noonDaysAgo(3)
    await fx.ship(4, shipDay)
    await rig.db.salesOrder.update({ where: { id: fx.orderId }, data: { status: 'SHIPPED', paidAt: noonDaysAgo(1) } })
    const run = await rig.runDailyBatchSync()
    assert.deepEqual(run.errors, [])
    const all = await journals(rig)
    assertBalanced(all, 'shipped then paid')
    const b = all.filter((j) => j.type === 'DAILY_BATCH_GROUP_B')
    assert.equal(b.length, 1)
    assert.equal(b[0].date, rig.businessDay(shipDay), 'released on the ship day; the later payment does not delay it')
    const a2 = all.filter((j) => j.type === 'DAILY_BATCH_INVENTORY_ALLOC')
    assert.equal(a2.length, 1)
    assert.equal(a2[0].date, docDay, 'A2 is dated from the invoice deferral and the allocation day, not a payment')
    assert.equal(net(all, '2100'), 0)
    assert.equal(net(all, '1210'), 0)
    const order = await rig.db.salesOrder.findUniqueOrThrow({ where: { id: fx.orderId } })
    assert.equal(order.revenueDeferralBasis, 'INVOICE', 'payment does not change the basis')
  } finally {
    await clean(rig, fixtures)
    await close(rig)
  }
})

/** The journals of one paid-then-shipped order with every id-derived token removed, so two runs can be compared. */
async function paidThenShippedShape(rig: Rig, switchSetting: { since: Date } | 'off') {
  const fixtures: Fixture[] = []
  try {
    await clean(rig, [])
    await setup(rig, switchSetting)
    const paidAt = noonDaysAgo(4)
    const fx = await seed(rig, suffixOf(), { paidAt, invoice: { mode: 'submitted', docDay: ymd(noonDaysAgo(6)), syncedAt: new Date(Date.now() - 6 * DAY) } })
    fixtures.push(fx)
    assert.deepEqual((await rig.runDailyBatchSync()).errors, [])
    await fx.ship(4, noonDaysAgo(2))
    await rig.db.salesOrder.update({ where: { id: fx.orderId }, data: { status: 'SHIPPED' } })
    assert.deepEqual((await rig.runDailyBatchSync()).errors, [])
    const all = await journals(rig)
    assertBalanced(all, 'paid then shipped')
    const order = await rig.db.salesOrder.findUniqueOrThrow({ where: { id: fx.orderId } })
    return {
      journals: all.map((j) => ({ type: j.type, date: j.date, lines: j.lines, narration: j.narration.replace(/[0-9a-f]{8}\b/g, '') })),
      basis: order.revenueDeferralBasis,
      eventAt: order.revenueDeferralEventAt,
      unearned: Number(order.unearnedRevenueAmount),
      paidDay: rig.businessDay(paidAt),
    }
  } finally {
    await clean(rig, fixtures)
  }
}

test('unpaid-invoice deferral: paid then shipped is unchanged by the switch: same journals, same dates (the payment day)', { skip }, async () => {
  const rig = await openRig()
  try {
    const off = await paidThenShippedShape(rig, 'off')
    const on = await paidThenShippedShape(rig, { since: new Date(Date.now() - 10 * DAY) })
    assert.deepEqual(on.journals, off.journals, 'identical journals with the switch on and off')
    const a1 = off.journals.find((j) => j.type === 'DAILY_BATCH_REVENUE_DEFERRAL')
    assert.equal(a1?.date, off.paidDay, 'a paid order is still deferred on its payment day')
    assert.equal(off.basis, null, 'switch off writes no basis')
    assert.equal(on.basis, 'PAID')
    assert.equal(on.eventAt, null)
    assert.equal(on.unearned, off.unearned)
  } finally {
    await close(rig)
  }
})

test('unpaid-invoice deferral: switch OFF (and the refusals with it on): an unpaid invoiced order is never deferred and the batch output is what it was', { skip }, async () => {
  const rig = await openRig()
  const fixtures: Fixture[] = []
  try {
    const cases: Array<{ label: string; switchSetting: { since: Date } | 'off' | 'value-only'; invoice: { mode: string; docDay: string; syncedAt: Date } | null }> = [
      { label: 'switch off', switchSetting: 'off', invoice: { mode: 'submitted', docDay: ymd(noonDaysAgo(2)), syncedAt: new Date() } },
      { label: 'switch on without its switch-on instant', switchSetting: 'value-only', invoice: { mode: 'submitted', docDay: ymd(noonDaysAgo(2)), syncedAt: new Date() } },
      { label: 'invoice posted before switch-on (stays in Sales, no backfill)', switchSetting: { since: new Date() }, invoice: { mode: 'submitted', docDay: ymd(noonDaysAgo(2)), syncedAt: new Date(Date.now() - DAY) } },
      { label: 'DRAFT-mode invoice', switchSetting: { since: new Date(Date.now() - 10 * DAY) }, invoice: { mode: 'draft', docDay: ymd(noonDaysAgo(2)), syncedAt: new Date() } },
      { label: 'no proof row (Xeroom or hand-linked invoice)', switchSetting: { since: new Date(Date.now() - 10 * DAY) }, invoice: null },
    ]
    for (const c of cases) {
      await clean(rig, fixtures.splice(0))
      await setup(rig, c.switchSetting)
      const fx = await seed(rig, suffixOf(), { invoice: c.invoice })
      fixtures.push(fx)
      const run = await rig.runDailyBatchSync()
      assert.deepEqual(run.errors, [], c.label)
      assert.equal(run.groupA1, 0, `${c.label}: nothing deferred`)
      assert.equal((await journals(rig)).length, 0, `${c.label}: no journal`)
      const order = await rig.db.salesOrder.findUniqueOrThrow({ where: { id: fx.orderId } })
      assert.equal(order.revenueDeferredDate, null, c.label)
      assert.equal(order.revenueDeferralBasis, null, c.label)
      // Shipping it takes the existing ACC-H12 path: costed directly, no revenue leg.
      await fx.ship(4)
      assert.deepEqual((await rig.runDailyBatchSync()).errors, [], c.label)
      const after = await journals(rig)
      assert.equal(after.length, 1, `${c.label}: only the direct cost journal`)
      assert.equal(after[0].type, 'DAILY_BATCH_GROUP_B')
      assert.equal(net(after, '2100') + net(after, '4000'), 0, `${c.label}: no revenue leg`)
    }
  } finally {
    await clean(rig, fixtures)
    await close(rig)
  }
})

test('unpaid-invoice deferral: refunds of an invoice-deferred unpaid order: a pre-batch refund is netted (dated from the invoice day), a later refund reverses Unearned, a full refund clears the basis', { skip }, async () => {
  const rig = await openRig()
  const fixtures: Fixture[] = []
  try {
    await clean(rig, [])
    await setup(rig, { since: new Date(Date.now() - 10 * DAY) })
    const docDay = ymd(noonDaysAgo(5))
    const fx = await seed(rig, suffixOf(), { invoice: { mode: 'submitted', docDay, syncedAt: new Date(Date.now() - 5 * DAY) } })
    fixtures.push(fx)

    // 1. A refund of one unit entered BEFORE the first run (a cancelled line on an unpaid order).
    const pre = await rig.createSalesOrderRefund(rig.db, {
      orderId: fx.orderId,
      lines: [{ lineId: fx.lineId, productId: fx.productId, description: 'ib', qty: 1, totalBase: 100 }],
      reason: 'Cancelled line', creditNotePrefix: `IB${fx.orderId.slice(-6)}a-`,
      accountingSettings, activeAccountingConnector: 'xero',
    })
    assert.equal(pre.success, true, `pre-batch refund (${pre.success ? '' : pre.error})`)
    const run1 = await rig.runDailyBatchSync()
    assert.deepEqual(run1.errors, [])
    const a1 = (await journals(rig)).filter((j) => j.type === 'DAILY_BATCH_REVENUE_DEFERRAL')
    assertBalanced(a1, 'deferral + adjustment')
    const paidDay = a1.find((j) => !/adjustment/i.test(j.narration))
    const adjustment = a1.find((j) => /adjustment/i.test(j.narration))
    assert.ok(paidDay && adjustment, 'the invoice-day deferral and the refund adjustment')
    assert.equal(paidDay!.date, docDay)
    assert.equal(net([paidDay!], '2100'), -400, 'the deferral journal carries the gross 400')
    assert.equal(net([adjustment!], '2100'), 100, 'the pre-batch refund comes back out of Unearned')
    assert.ok(adjustment!.date >= docDay, 'never dated before the invoice deferral it adjusts')
    let order = await rig.db.salesOrder.findUniqueOrThrow({ where: { id: fx.orderId } })
    assert.equal(order.revenueDeferralBasis, 'INVOICE')
    assert.equal(Number(order.unearnedRevenueAmount), 300)

    // 2. A refund of another unit after the deferral: the refund service reverses Unearned for it.
    await rig.db.accountingSyncLog.updateMany({
      where: { type: { in: ['DAILY_BATCH_REVENUE_DEFERRAL', 'DAILY_BATCH_INVENTORY_ALLOC', 'DAILY_BATCH_GROUP_B'] } },
      data: { status: 'SYNCED', syncedAt: new Date(), externalTransactionId: `JNL-${fx.orderId.slice(-6)}` },
    })
    const post = await rig.createSalesOrderRefund(rig.db, {
      orderId: fx.orderId,
      lines: [{ lineId: fx.lineId, productId: fx.productId, description: 'ib', qty: 3, totalBase: 300 }],
      reason: 'Order cancelled', creditNotePrefix: `IB${fx.orderId.slice(-6)}b-`,
      accountingSettings, activeAccountingConnector: 'xero',
    })
    assert.equal(post.success, true, `post-deferral refund (${post.success ? '' : post.error})`)
    if (!post.success) return
    const syncs = post.accountingSyncs as unknown as Array<{ type: string; payload: { lines: Line[] } }>
    const reversal = syncs.find((s) => s.type === 'UNEARNED_REV_REVERSAL')
    assert.ok(reversal, 'an invoice-basis deferral is unwound by the same refund reversal a paid one is')
    const reversalJournal: Journal = { type: 'UNEARNED_REV_REVERSAL', date: '', narration: '', lines: reversal!.payload.lines }
    assertBalanced([reversalJournal], 'reversal')
    const lifetime = [...(await journals(rig)), reversalJournal]
    assert.equal(net(lifetime, '2100'), 0, 'Unearned Revenue nets to zero across deferral, adjustment and reversal')
    assert.equal(net(lifetime, '1210'), 0, 'Allocated Inventory nets to zero')

    // 3. Fully refunded: the deferral stamp and its basis go together.
    order = await rig.db.salesOrder.findUniqueOrThrow({ where: { id: fx.orderId } })
    assert.equal(order.refundStatus, 'FULL')
    assert.equal(order.revenueDeferredDate, null)
    assert.equal(order.revenueDeferralBasis, null)
    assert.equal(order.revenueDeferralEventAt, null)
    // And a further run never re-defers it.
    assert.deepEqual((await rig.runDailyBatchSync()).errors, [])
    assert.equal((await journals(rig)).filter((j) => j.type === 'DAILY_BATCH_REVENUE_DEFERRAL').length, 2)
  } finally {
    await clean(rig, fixtures)
    await close(rig)
  }
})

test('unpaid-invoice deferral: a cancelled unpaid order is never deferred, even with a proved invoice', { skip }, async () => {
  const rig = await openRig()
  const fixtures: Fixture[] = []
  try {
    await clean(rig, [])
    await setup(rig, { since: new Date(Date.now() - 10 * DAY) })
    const fx = await seed(rig, suffixOf(), { invoice: { mode: 'submitted', docDay: ymd(noonDaysAgo(2)), syncedAt: new Date() } })
    fixtures.push(fx)
    await rig.db.salesOrder.update({ where: { id: fx.orderId }, data: { status: 'CANCELLED' } })
    const run = await rig.runDailyBatchSync()
    assert.deepEqual(run.errors, [])
    assert.equal(run.groupA1, 0)
    assert.equal((await journals(rig)).length, 0)
  } finally {
    await clean(rig, fixtures)
    await close(rig)
  }
})

/** Settle every batch journal as posted (the refund and unwind paths ask whether the deferral reached the ledger). */
async function settleBatchJournals(rig: Rig, tag: string) {
  await rig.db.accountingSyncLog.updateMany({
    where: { type: { in: ['DAILY_BATCH_REVENUE_DEFERRAL', 'DAILY_BATCH_INVENTORY_ALLOC', 'DAILY_BATCH_GROUP_B'] }, status: 'PENDING' },
    data: { status: 'SYNCED', syncedAt: new Date(), externalTransactionId: `JNL-${tag}` },
  })
}

async function strandedFindings(rig: Rig, orderId: string) {
  const rows = await rig.collectAccountingInvariantRows(rig.db as never)
  return rig.evaluateAccountingInvariantRows(rows).filter((f) => f.code === 'invoice_basis_deferral_stranded' && f.orderId === orderId)
}

test('unpaid-invoice deferral: the IMS document delete of the invoice owes the unwind in the same transaction; the batch reverses the open deferral and the books net to zero', { skip }, async () => {
  const rig = await openRig()
  const fixtures: Fixture[] = []
  try {
    await clean(rig, [])
    await setup(rig, { since: new Date(Date.now() - 10 * DAY) })
    const docDay = ymd(noonDaysAgo(4))
    const suffix = suffixOf()
    const fx = await seed(rig, suffix, { invoice: { mode: 'submitted', docDay, syncedAt: new Date(Date.now() - 4 * DAY) } })
    fixtures.push(fx)
    assert.deepEqual((await rig.runDailyBatchSync()).errors, [])
    await settleBatchJournals(rig, suffix)
    assert.equal(net(await journals(rig), '2100'), -400, 'deferred 400')

    // The delete was requested and Xero has voided the document: IMS completes the unwind.
    await rig.db.accountingDocumentDeletion.create({
      data: { kind: 'SALES_INVOICE', referenceType: 'SalesOrder', referenceId: fx.orderId, documentId: fx.orderId, externalDocumentId: `INV-${suffix}`, originalNumber: `INV-${suffix}`, releasedNumber: `INV-${suffix}-X`, targetStatus: 'VOIDED' },
    })
    assert.equal(await rig.completeAccountingDocumentDeletion(`INV-${suffix}`), 'completed')
    let order = await rig.db.salesOrder.findUniqueOrThrow({ where: { id: fx.orderId } })
    assert.equal(order.accountingInvoiceId, null)
    assert.ok(order.revenueDeferralUnwindOwedAt, 'the unwind is owed, recorded with the delete')
    assert.equal(order.revenueDeferralUnwindReason, 'INVOICE_DELETED')
    assert.equal((await strandedFindings(rig, fx.orderId)).length, 1, 'the invariant reports the open deferral until the unwind posts')

    const run = await rig.runDailyBatchSync()
    assert.deepEqual(run.errors, [])
    const all = await journals(rig)
    assertBalanced(all, 'unwind')
    const unwind = all.filter((j) => /unwind/i.test(j.narration))
    assert.equal(unwind.length, 1)
    assert.equal(net(unwind, '2100'), 400, 'DR Unearned 400')
    assert.equal(net(unwind, '4000'), -400, 'CR Sales 400')
    assert.equal(net(all, '2100'), 0, 'Unearned Revenue nets to zero')
    assert.equal(net(all, '4000'), 0, 'the deferral and its unwind cancel in Sales; the void took the invoice credit back')
    order = await rig.db.salesOrder.findUniqueOrThrow({ where: { id: fx.orderId } })
    assert.equal(Number(order.revenueDeferralUnwoundAmount), 400)
    assert.ok(order.revenueDeferralUnwindRef)
    assert.equal((await strandedFindings(rig, fx.orderId)).length, 0)

    // Idempotent.
    assert.deepEqual((await rig.runDailyBatchSync()).errors, [])
    assert.equal((await journals(rig)).length, all.length, 'a rerun posts no second unwind')
    // And the order cancelled afterwards stays clean.
    await rig.db.salesOrder.update({ where: { id: fx.orderId }, data: { status: 'CANCELLED' } })
    assert.equal((await strandedFindings(rig, fx.orderId)).length, 0)
  } finally {
    await clean(rig, fixtures)
    await close(rig)
  }
})

test('unpaid-invoice deferral: a VOIDED invoice on a partially shipped order unwinds only what is still open; later shipments release nothing more', { skip }, async () => {
  const rig = await openRig()
  const fixtures: Fixture[] = []
  try {
    await clean(rig, [])
    await setup(rig, { since: new Date(Date.now() - 10 * DAY) })
    const suffix = suffixOf()
    const fx = await seed(rig, suffix, { invoice: { mode: 'submitted', docDay: ymd(noonDaysAgo(5)), syncedAt: new Date(Date.now() - 5 * DAY) } })
    fixtures.push(fx)
    assert.deepEqual((await rig.runDailyBatchSync()).errors, [])
    await fx.ship(2, noonDaysAgo(2))
    assert.deepEqual((await rig.runDailyBatchSync()).errors, [])
    await settleBatchJournals(rig, suffix)
    assert.equal(net(await journals(rig), '2100'), -200, '200 still deferred after the first shipment released 200')

    // What the payment poller does for an ACCREC invoice Xero reports VOIDED.
    assert.equal(await rig.markInvoiceBasisDeferralUnwindOwed(rig.db, { accountingInvoiceIds: [`INV-${suffix}`] }, 'INVOICE_VOIDED'), 1)
    assert.equal(await rig.markInvoiceBasisDeferralUnwindOwed(rig.db, { accountingInvoiceIds: [`INV-${suffix}`] }, 'INVOICE_VOIDED'), 0, 'idempotent')
    assert.equal((await strandedFindings(rig, fx.orderId)).length, 1)
    assert.deepEqual((await rig.runDailyBatchSync()).errors, [])
    let all = await journals(rig)
    assertBalanced(all, 'void')
    assert.equal(net(all.filter((j) => /unwind/i.test(j.narration)), '2100'), 200, 'only the open 200 is unwound')
    assert.equal(net(all, '2100'), 0, 'Unearned Revenue nets to zero')
    assert.equal((await strandedFindings(rig, fx.orderId)).length, 0)

    // The rest still ships (stock left): COGS from Allocated as A2 reclassified it, and no revenue is released.
    await fx.ship(2)
    await rig.db.salesOrder.update({ where: { id: fx.orderId }, data: { status: 'SHIPPED' } })
    assert.deepEqual((await rig.runDailyBatchSync()).errors, [])
    all = await journals(rig)
    assertBalanced(all, 'after the rest shipped')
    assert.equal(net(all, '2100'), 0, 'Unearned stays at zero: nothing is released twice')
    assert.equal(net(all, '1210'), 0, 'Allocated Inventory nets to zero')
    assert.equal(net(all, '5000'), 40, 'COGS once per unit')
  } finally {
    await clean(rig, fixtures)
    await close(rig)
  }
})

test('unpaid-invoice deferral: a deferral journal proven never sent is rebuilt first and the unwind follows it (never alone), and a PAID-basis order is never marked', { skip }, async () => {
  const rig = await openRig()
  const fixtures: Fixture[] = []
  try {
    await clean(rig, [])
    await setup(rig, { since: new Date(Date.now() - 10 * DAY) })
    const suffix = suffixOf()
    const fx = await seed(rig, suffix, { invoice: { mode: 'submitted', docDay: ymd(noonDaysAgo(3)), syncedAt: new Date(Date.now() - 3 * DAY) } })
    fixtures.push(fx)
    const paidSuffix = suffixOf()
    const paid = await seed(rig, paidSuffix, { paidAt: noonDaysAgo(2), invoice: { mode: 'submitted', docDay: ymd(noonDaysAgo(3)), syncedAt: new Date(Date.now() - 3 * DAY) } })
    fixtures.push(paid)
    assert.deepEqual((await rig.runDailyBatchSync()).errors, [])
    // Both deferral journals proven never sent.
    await rig.db.accountingSyncLog.updateMany({
      where: { type: 'DAILY_BATCH_REVENUE_DEFERRAL', status: 'PENDING' },
      data: { status: 'CANCELLED', abandonedBeforeRemoteCall: true },
    })
    assert.equal(await rig.markInvoiceBasisDeferralUnwindOwed(rig.db, { accountingInvoiceIds: [`INV-${suffix}`, `INV-${paidSuffix}`] }, 'INVOICE_VOIDED'), 1, 'only the INVOICE-basis order')
    assert.deepEqual((await rig.runDailyBatchSync()).errors, [])
    const live = (await rig.db.accountingSyncLog.findMany({ where: { type: 'DAILY_BATCH_REVENUE_DEFERRAL', status: { not: 'CANCELLED' } }, select: { payload: true } }))
      .map((row) => row.payload as { lines: Line[]; narration: string })
    const liveJournals = live.map((p) => ({ type: 'DAILY_BATCH_REVENUE_DEFERRAL', date: '', lines: p.lines, narration: p.narration }))
    assert.ok(liveJournals.some((j) => /Recreated/.test(j.narration)), 'the lost deferral journal was rebuilt')
    const unwound = liveJournals.filter((j) => /unwind/i.test(j.narration))
    assert.equal(unwound.length, 1)
    assert.equal(net(unwound, '2100'), 400)
    const order = await rig.db.salesOrder.findUniqueOrThrow({ where: { id: fx.orderId } })
    assert.equal(Number(order.revenueDeferralUnwoundAmount), 400)
    const paidOrder = await rig.db.salesOrder.findUniqueOrThrow({ where: { id: paid.orderId } })
    assert.equal(paidOrder.revenueDeferralUnwindOwedAt, null, 'a PAID-basis deferral is left to the refund and chargeback paths')
  } finally {
    await clean(rig, fixtures)
    await close(rig)
  }
})

test('unpaid-invoice deferral: a CANCELLED order still holding an open deferral is reported (cancelled orders included)', { skip }, async () => {
  const rig = await openRig()
  const fixtures: Fixture[] = []
  try {
    await clean(rig, [])
    await setup(rig, { since: new Date(Date.now() - 10 * DAY) })
    const fx = await seed(rig, suffixOf(), { invoice: { mode: 'submitted', docDay: ymd(noonDaysAgo(3)), syncedAt: new Date(Date.now() - 3 * DAY) } })
    fixtures.push(fx)
    assert.deepEqual((await rig.runDailyBatchSync()).errors, [])
    assert.equal((await strandedFindings(rig, fx.orderId)).length, 0, 'an ordinary deferred order is not reported')
    await rig.db.salesOrder.update({ where: { id: fx.orderId }, data: { status: 'CANCELLED' } })
    const findings = await strandedFindings(rig, fx.orderId)
    assert.equal(findings.length, 1)
    assert.match(findings[0].message, /cancelled/)
  } finally {
    await clean(rig, fixtures)
    await close(rig)
  }
})

/** The REAL cancel path, as the status action runs it: its own transaction, the order lock, allocation teardown. */
async function cancelOrder(rig: Rig, orderId: string, opts: { automated?: boolean } = {}) {
  // The allocation reversal is pinned to the ACTIVE accounting connector; enable the Xero plugin for this rig.
  await rig.db.setting.upsert({ where: { key: 'plugin_xero_enabled' }, create: { key: 'plugin_xero_enabled', value: 'true' }, update: { value: 'true' } })
  await rig.db.stockLevel.updateMany({ where: { product: { salesOrderLines: { some: { orderId } } } }, data: { quantity: 4, reservedQty: 4 } })
  return rig.appDb.$transaction((tx) => rig.cancelSalesOrderFulfillmentState(tx as never, { orderId, automated: opts.automated }), { timeout: 30_000 })
}

function allocStranded(rig: Rig, rows: Awaited<ReturnType<Rig['collectAccountingInvariantRows']>>, orderId: string) {
  return rig.evaluateAccountingInvariantRows(rows).filter((f) => f.orderId === orderId && /^invoice_basis_/.test(f.code)).map((f) => f.code)
}

test('unpaid-invoice deferral: invoice deleted, then cancelled through the REAL cancel path without a refund: Allocated, Unearned and Sales all net to zero', { skip }, async () => {
  const rig = await openRig()
  const fixtures: Fixture[] = []
  try {
    await clean(rig, [])
    await setup(rig, { since: new Date(Date.now() - 10 * DAY) })
    const docDay = ymd(noonDaysAgo(4))
    const suffix = suffixOf()
    const fx = await seed(rig, suffix, { allocatedAt: noonDaysAgo(4), invoice: { mode: 'submitted', docDay, syncedAt: new Date(Date.now() - 4 * DAY) } })
    fixtures.push(fx)
    assert.deepEqual((await rig.runDailyBatchSync()).errors, [])
    await settleBatchJournals(rig, suffix)
    assert.equal(net(await journals(rig), '1210'), 40, 'A2 reclassified the 4 units')

    await rig.db.accountingDocumentDeletion.create({
      data: { kind: 'SALES_INVOICE', referenceType: 'SalesOrder', referenceId: fx.orderId, documentId: fx.orderId, externalDocumentId: `INV-${suffix}`, originalNumber: `INV-${suffix}`, releasedNumber: `INV-${suffix}-X`, targetStatus: 'VOIDED' },
    })
    assert.equal(await rig.completeAccountingDocumentDeletion(`INV-${suffix}`), 'completed')
    assert.deepEqual((await rig.runDailyBatchSync()).errors, [])
    const unwind = (await journals(rig)).filter((j) => /unwind/i.test(j.narration))
    assert.equal(unwind.length, 1)
    assert.equal(unwind[0].date, docDay, "the unwind is dated on the deferral journal's own day")

    // A MANUAL operator cancel: no refund is demanded, because there is no invoice left to credit.
    const cancelled = await cancelOrder(rig, fx.orderId)
    assert.equal(cancelled.previousStatus, 'ALLOCATED')
    const order = await rig.db.salesOrder.findUniqueOrThrow({ where: { id: fx.orderId } })
    assert.equal(order.status, 'CANCELLED')
    assert.equal(Number(order.allocationReversalAmount), 40, 'the whole open A2 debit was reversed at cancel')
    const all = await journals(rig)
    assertBalanced(all, 'cancelled')
    assert.equal(net(all, '1210'), 0, 'Allocated Inventory nets to zero')
    assert.equal(net(all, '2100'), 0, 'Unearned Revenue nets to zero')
    assert.equal(net(all, '4000'), 0, 'Sales nets to zero (the deleted invoice took its own credit back)')
    assert.equal(net(all, '1200'), 0, 'Inventory is whole again')
    assert.deepEqual(allocStranded(rig, await rig.collectAccountingInvariantRows(rig.db as never), fx.orderId), [])
  } finally {
    await clean(rig, fixtures)
    await close(rig)
  }
})

test('unpaid-invoice deferral: cancelled (automated, invoice still standing) and THEN voided: the unwind also reverses the open Allocated debit; all three accounts net to zero', { skip }, async () => {
  const rig = await openRig()
  const fixtures: Fixture[] = []
  try {
    await clean(rig, [])
    await setup(rig, { since: new Date(Date.now() - 10 * DAY) })
    const suffix = suffixOf()
    const fx = await seed(rig, suffix, { allocatedAt: noonDaysAgo(4), invoice: { mode: 'submitted', docDay: ymd(noonDaysAgo(4)), syncedAt: new Date(Date.now() - 4 * DAY) } })
    fixtures.push(fx)
    assert.deepEqual((await rig.runDailyBatchSync()).errors, [])
    await settleBatchJournals(rig, suffix)
    // A manual cancel is still refused while the invoice stands.
    await assert.rejects(cancelOrder(rig, fx.orderId), /invoice/i)
    // The storefront's own cancel lands and keeps the A2 debit, as before.
    await cancelOrder(rig, fx.orderId, { automated: true })
    assert.equal(net(await journals(rig), '1210'), 40, 'A2 debit kept at the automated cancel')
    assert.deepEqual(allocStranded(rig, await rig.collectAccountingInvariantRows(rig.db as never), fx.orderId), ['invoice_basis_deferral_stranded'], 'cancelled with the deferral open')

    assert.equal(await rig.markInvoiceBasisDeferralUnwindOwed(rig.db, { accountingInvoiceIds: [`INV-${suffix}`] }, 'INVOICE_VOIDED'), 1)
    const run = await rig.runDailyBatchSync()
    assert.deepEqual(run.errors, [])
    const all = await journals(rig)
    assertBalanced(all, 'void after cancel')
    assert.equal(net(all, '1210'), 0, 'Allocated Inventory nets to zero')
    assert.equal(net(all, '2100'), 0, 'Unearned Revenue nets to zero')
    assert.equal(net(all, '4000'), 0, 'Sales nets to zero (the void took the invoice credit back)')
    assert.deepEqual(allocStranded(rig, await rig.collectAccountingInvariantRows(rig.db as never), fx.orderId), [])
  } finally {
    await clean(rig, fixtures)
    await close(rig)
  }
})

test('unpaid-invoice deferral: deleted and then RE-ISSUED: the new invoice re-defers what the unwind took out, and shipping releases it', { skip }, async () => {
  const rig = await openRig()
  const fixtures: Fixture[] = []
  try {
    await clean(rig, [])
    await setup(rig, { since: new Date(Date.now() - 10 * DAY) })
    const suffix = suffixOf()
    const fx = await seed(rig, suffix, { allocatedAt: noonDaysAgo(5), invoice: { mode: 'submitted', docDay: ymd(noonDaysAgo(5)), syncedAt: new Date(Date.now() - 5 * DAY) } })
    fixtures.push(fx)
    assert.deepEqual((await rig.runDailyBatchSync()).errors, [])
    await settleBatchJournals(rig, suffix)
    await rig.db.accountingDocumentDeletion.create({
      data: { kind: 'SALES_INVOICE', referenceType: 'SalesOrder', referenceId: fx.orderId, documentId: fx.orderId, externalDocumentId: `INV-${suffix}`, originalNumber: `INV-${suffix}`, releasedNumber: `INV-${suffix}-X`, targetStatus: 'VOIDED' },
    })
    assert.equal(await rig.completeAccountingDocumentDeletion(`INV-${suffix}`), 'completed')
    assert.deepEqual((await rig.runDailyBatchSync()).errors, [])
    assert.equal(net(await journals(rig), '2100'), 0, 'unwound')

    // Re-issued: a new AUTHORISED invoice posted for the order after the unwind was owed.
    const newDay = ymd(noonDaysAgo(1))
    await rig.db.salesOrder.update({ where: { id: fx.orderId }, data: { accountingInvoiceId: `INV2-${suffix}` } })
    await rig.db.accountingSyncLog.create({
      data: { type: 'SALES_INVOICE', status: 'SYNCED', referenceType: 'SalesOrder', referenceId: fx.orderId, externalTransactionId: `INV2-${suffix}`, syncedAt: new Date(), payload: { _postingMode: 'submitted', date: newDay } },
    })
    assert.deepEqual((await rig.runDailyBatchSync()).errors, [])
    const redefer = (await journals(rig)).filter((j) => /re-deferral/i.test(j.narration))
    assert.equal(redefer.length, 1)
    assert.equal(redefer[0].date, newDay, "dated the new invoice's document day")
    assert.equal(net(redefer, '2100'), -400, 'CR Unearned 400 again')
    let order = await rig.db.salesOrder.findUniqueOrThrow({ where: { id: fx.orderId } })
    assert.equal(order.revenueDeferralUnwoundAmount, null)
    assert.equal(order.revenueDeferralUnwindOwedAt, null)
    assert.deepEqual((await rig.runDailyBatchSync()).errors, [])
    assert.equal((await journals(rig)).filter((j) => /re-deferral/i.test(j.narration)).length, 1, 'idempotent')

    await fx.ship(4)
    await rig.db.salesOrder.update({ where: { id: fx.orderId }, data: { status: 'SHIPPED' } })
    assert.deepEqual((await rig.runDailyBatchSync()).errors, [])
    const all = await journals(rig)
    assertBalanced(all, 're-issued and shipped')
    assert.equal(net(all, '2100'), 0, 'Unearned nets to zero: deferred, unwound, re-deferred, released')
    assert.equal(net(all, '1210'), 0)
    order = await rig.db.salesOrder.findUniqueOrThrow({ where: { id: fx.orderId } })
    assert.equal(order.revenueDeferralBasis, 'INVOICE')
  } finally {
    await clean(rig, fixtures)
    await close(rig)
  }
})

test('unpaid-invoice deferral: cancelled, then voided, and the Allocated reversal is REFUSED: the Unearned unwind is still posted and stamped, the reversal is its own obligation retried every night, and credited exactly once when the cause is fixed', { skip }, async () => {
  const rig = await openRig()
  const fixtures: Fixture[] = []
  try {
    await clean(rig, [])
    await setup(rig, { since: new Date(Date.now() - 10 * DAY) })
    const suffix = suffixOf()
    const fx = await seed(rig, suffix, { allocatedAt: noonDaysAgo(4), invoice: { mode: 'submitted', docDay: ymd(noonDaysAgo(4)), syncedAt: new Date(Date.now() - 4 * DAY) } })
    fixtures.push(fx)
    assert.deepEqual((await rig.runDailyBatchSync()).errors, [])
    await settleBatchJournals(rig, suffix)
    await cancelOrder(rig, fx.orderId, { automated: true })
    assert.equal(await rig.markInvoiceBasisDeferralUnwindOwed(rig.db, { accountingInvoiceIds: [`INV-${suffix}`] }, 'INVOICE_VOIDED'), 1)

    // The cause: no accounting connector is active, so the Allocated reversal cannot be proved or raised.
    await rig.db.setting.deleteMany({ where: { key: 'plugin_xero_enabled' } })
    const night1 = await rig.runDailyBatchSync()
    const refusal1 = night1.errors.filter((error) => /Group A1 Allocated reversal: order/.test(error))
    assert.equal(refusal1.length, 1, JSON.stringify(night1.errors))
    assert.match(refusal1[0], /retries it every night until it is raised/)
    assert.match(refusal1[0], /do NOT post the reversal by hand/)
    const order = await rig.db.salesOrder.findUniqueOrThrow({ where: { id: fx.orderId } })
    assert.equal(Number(order.revenueDeferralUnwoundAmount), 400, 'the Unearned Revenue unwind is stamped whatever the Allocated reversal answered')
    const afterNight1 = await journals(rig)
    assert.equal(net(afterNight1, '2100'), 0, 'Unearned nets to zero: the deferral unwind posted')
    assert.equal(net(afterNight1, '1210'), 40, 'the Allocated debit still stands')
    assert.equal(Number(order.allocationReversalAmount ?? 0), 0)

    // Night 2: the retry runs for the unwound order, is refused again and is reported again, once; no second unwind.
    const night2 = await rig.runDailyBatchSync()
    assert.equal(night2.errors.filter((error) => /Group A1 Allocated reversal: order/.test(error)).length, 1, JSON.stringify(night2.errors))
    assert.equal((await journals(rig)).filter((j) => /unwind/i.test(j.narration)).length, 1, 'the deferral unwind posted once')

    // The cause is fixed: the next nightly run raises the reversal, exactly once.
    await rig.db.setting.upsert({ where: { key: 'plugin_xero_enabled' }, create: { key: 'plugin_xero_enabled', value: 'true' }, update: { value: 'true' } })
    const fixed = await rig.runDailyBatchSync()
    assert.deepEqual(fixed.errors, [])
    const all = await journals(rig)
    assertBalanced(all, 'retry after the cause was fixed')
    assert.equal(net(all, '1210'), 0, 'Allocated Inventory nets to zero')
    assert.equal(Number((await rig.db.salesOrder.findUniqueOrThrow({ where: { id: fx.orderId } })).allocationReversalAmount), 40)
    assert.deepEqual((await rig.runDailyBatchSync()).errors, [])
    assert.equal(net(await journals(rig), '1210'), 0, 'a further night credits nothing again')
  } finally {
    await clean(rig, fixtures)
    await close(rig)
  }
})

test('unpaid-invoice deferral: a MIXED batch of two cancelled, voided orders, one whose Allocated reversal is refused: the good one journals and stamps in full, the refused one is stamped for Unearned and retried', { skip }, async () => {
  const rig = await openRig()
  const fixtures: Fixture[] = []
  try {
    await clean(rig, [])
    await setup(rig, { since: new Date(Date.now() - 10 * DAY) })
    const a = suffixOf()
    const fxA = await seed(rig, a, { allocatedAt: noonDaysAgo(4), invoice: { mode: 'submitted', docDay: ymd(noonDaysAgo(4)), syncedAt: new Date(Date.now() - 4 * DAY) } })
    fixtures.push(fxA)
    const b = suffixOf()
    const fxB = await seed(rig, b, { allocatedAt: noonDaysAgo(4), invoice: { mode: 'submitted', docDay: ymd(noonDaysAgo(4)), syncedAt: new Date(Date.now() - 4 * DAY) } })
    fixtures.push(fxB)
    assert.deepEqual((await rig.runDailyBatchSync()).errors, [])
    await settleBatchJournals(rig, a)
    await settleBatchJournals(rig, b)
    await cancelOrder(rig, fxA.orderId, { automated: true })
    await cancelOrder(rig, fxB.orderId, { automated: true })
    // Order B's A2 debit is no longer proved posted: its reversal is refused.
    const orderB = await rig.db.salesOrder.findUniqueOrThrow({ where: { id: fxB.orderId } })
    assert.ok(orderB.allocationBatchSyncLogId, 'fixture: B had an A2 journal recorded')
    await rig.db.salesOrder.update({ where: { id: fxB.orderId }, data: { allocationBatchSyncLogId: 'missing-a2-journal', allocationBatchPasses: [] } })
    assert.equal(await rig.markInvoiceBasisDeferralUnwindOwed(rig.db, { accountingInvoiceIds: [`INV-${a}`, `INV-${b}`] }, 'INVOICE_VOIDED'), 2)

    const run = await rig.runDailyBatchSync()
    const refused = run.errors.filter((error) => /Group A1 Allocated reversal: order/.test(error))
    assert.equal(refused.length, 1, JSON.stringify(run.errors))
    const stampedA = await rig.db.salesOrder.findUniqueOrThrow({ where: { id: fxA.orderId } })
    const stampedB = await rig.db.salesOrder.findUniqueOrThrow({ where: { id: fxB.orderId } })
    assert.equal(Number(stampedA.revenueDeferralUnwoundAmount), 400, 'the good order is stamped')
    assert.equal(Number(stampedA.allocationReversalAmount), 40, 'and its Allocated debit is reversed')
    assert.equal(Number(stampedB.revenueDeferralUnwoundAmount), 400, 'the refused order is stamped for Unearned too')
    assert.equal(Number(stampedB.allocationReversalAmount ?? 0), 0, 'but its Allocated reversal is not raised')
    assert.equal(net(await journals(rig), '2100'), 0, 'both deferral unwinds posted')
  } finally {
    await clean(rig, fixtures)
    await close(rig)
  }
})

test('unpaid-invoice deferral: the Allocated reversal retry reports an order whose retry fails and still retries the next one', { skip }, async () => {
  const rig = await openRig()
  const fixtures: Fixture[] = []
  try {
    await clean(rig, [])
    await setup(rig, { since: new Date(Date.now() - 10 * DAY) })
    const a = suffixOf()
    const fxA = await seed(rig, a, { allocatedAt: noonDaysAgo(4), invoice: { mode: 'submitted', docDay: ymd(noonDaysAgo(4)), syncedAt: new Date(Date.now() - 4 * DAY) } })
    fixtures.push(fxA)
    const b = suffixOf()
    const fxB = await seed(rig, b, { allocatedAt: noonDaysAgo(4), invoice: { mode: 'submitted', docDay: ymd(noonDaysAgo(4)), syncedAt: new Date(Date.now() - 4 * DAY) } })
    fixtures.push(fxB)
    assert.deepEqual((await rig.runDailyBatchSync()).errors, [])
    await settleBatchJournals(rig, a)
    await settleBatchJournals(rig, b)
    await cancelOrder(rig, fxA.orderId, { automated: true })
    await cancelOrder(rig, fxB.orderId, { automated: true })
    assert.equal(await rig.markInvoiceBasisDeferralUnwindOwed(rig.db, { accountingInvoiceIds: [`INV-${a}`, `INV-${b}`] }, 'INVOICE_VOIDED'), 2)
    // Both unwind (Unearned) with the ledger down, so both Allocated reversals are refused and left for the retry pass.
    await rig.db.setting.deleteMany({ where: { key: 'plugin_xero_enabled' } })
    await rig.runDailyBatchSync()
    // The retry pass walks orders by id: make the FIRST one throw (a trigger rejects the reversal's write), the second is healthy.
    const [first, second] = [fxA.orderId, fxB.orderId].sort()
    await rig.db.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION t_retry_poison() RETURNS trigger AS $f$ BEGIN IF NEW.id = '${first}' AND NEW.accounting_allocation_reversal_amount IS NOT NULL THEN RAISE EXCEPTION 'poisoned order'; END IF; RETURN NEW; END $f$ LANGUAGE plpgsql`)
    await rig.db.$executeRawUnsafe('CREATE TRIGGER t_retry_poison BEFORE UPDATE ON sales_orders FOR EACH ROW EXECUTE FUNCTION t_retry_poison()')
    await rig.db.setting.upsert({ where: { key: 'plugin_xero_enabled' }, create: { key: 'plugin_xero_enabled', value: 'true' }, update: { value: 'true' } })
    const run = await rig.runDailyBatchSync()
    assert.ok(run.errors.some((error) => /Group A1 Allocated reversal: order/.test(error)), `the failing order is reported by name: ${JSON.stringify(run.errors)}`)
    assert.equal(Number((await rig.db.salesOrder.findUniqueOrThrow({ where: { id: second } })).allocationReversalAmount), 40, 'the next order was still retried and credited')
  } finally {
    await rig.db.$executeRawUnsafe('DROP TRIGGER IF EXISTS t_retry_poison ON sales_orders')
    await rig.db.$executeRawUnsafe('DROP FUNCTION IF EXISTS t_retry_poison()')
    await clean(rig, fixtures)
    await close(rig)
  }
})

test('unpaid-invoice deferral: refund, then Xero void, then the REAL cancel: the A2 reversal is capped by the refund relief; 1210, 1200, 2100 and 4000 all net to zero', { skip }, async () => {
  const rig = await openRig()
  const fixtures: Fixture[] = []
  try {
    await clean(rig, [])
    await setup(rig, { since: new Date(Date.now() - 10 * DAY) })
    const suffix = suffixOf()
    const fx = await seed(rig, suffix, { allocatedAt: noonDaysAgo(4), invoice: { mode: 'submitted', docDay: ymd(noonDaysAgo(4)), syncedAt: new Date(Date.now() - 4 * DAY) } })
    fixtures.push(fx)
    assert.deepEqual((await rig.runDailyBatchSync()).errors, [])
    await settleBatchJournals(rig, suffix)

    // A refund of one (unshipped) unit after the deferral: its reversal takes 100 out of Unearned and 10 out of Allocated.
    await rig.db.setting.upsert({ where: { key: 'plugin_xero_enabled' }, create: { key: 'plugin_xero_enabled', value: 'true' }, update: { value: 'true' } })
    const refund = await rig.createSalesOrderRefund(rig.db, {
      orderId: fx.orderId,
      lines: [{ lineId: fx.lineId, productId: fx.productId, description: 'ib', qty: 1, totalBase: 100 }],
      reason: 'Line cancelled', creditNotePrefix: `IB${suffix.slice(0, 6)}r-`,
      accountingSettings, activeAccountingConnector: 'xero',
    })
    assert.equal(refund.success, true, `refund (${refund.success ? '' : refund.error})`)
    if (!refund.success) return
    const refundJournals: Journal[] = (refund.accountingSyncs as unknown as Array<{ type: string; payload: { lines: Line[] } }>)
      .filter((sync) => sync.type === 'UNEARNED_REV_REVERSAL' || sync.type === 'ALLOCATION_REVERSAL')
      .map((sync) => ({ type: sync.type, date: '', narration: '', lines: sync.payload.lines }))
    // The refund service RETURNS its syncs; the action queues them and clears the retry flag. Stand in for that hand-off.
    await rig.db.salesOrderRefund.update({ where: { id: refund.createdRefund.id }, data: { accountingRetryRequired: false } })
    const refundRow = await rig.db.salesOrderRefund.findUniqueOrThrow({ where: { id: refund.createdRefund.id } })
    assert.equal(Number(refundRow.allocatedReliefAmount), 10, 'the refund relieved 10 of Allocated Inventory')
    assert.equal(net(refundJournals, '1210'), -10)
    assert.equal(net(refundJournals, '2100'), 100)

    // Xero voids the invoice; the batch unwinds what is still open (300).
    assert.equal(await rig.markInvoiceBasisDeferralUnwindOwed(rig.db, { accountingInvoiceIds: [`INV-${suffix}`] }, 'INVOICE_VOIDED'), 1)
    assert.deepEqual((await rig.runDailyBatchSync()).errors, [])
    assert.equal(net((await journals(rig)).filter((j) => /unwind/i.test(j.narration)), '2100'), 300)

    // A manual cancel needs no refund: the order still names only the voided invoice. The A2 reversal is 40 - 10 = 30.
    await cancelOrder(rig, fx.orderId)
    const order = await rig.db.salesOrder.findUniqueOrThrow({ where: { id: fx.orderId } })
    assert.equal(order.status, 'CANCELLED')
    assert.equal(Number(order.allocationReversalAmount), 30, 'capped by the refund relief, not the whole recorded debit')
    // o3d-04dyj MED-4: the reversal SUCCEEDED (30 of the 40, the other 10 relieved by the refund); recorded debit less reversals alone
    // would read 10 still open, but nothing stands, so no standing-debit warning (with refund advice) is filed.
    assert.equal(await rig.db.activityLog.count({ where: { entityId: fx.orderId, action: 'allocation_debit_standing_on_cancel' } }), 0, 'no false standing-debit record after a successful reversal with relief')
    const all = [...await journals(rig), ...refundJournals]
    assertBalanced(all, 'refund, void, cancel')
    assert.equal(net(all, '1210'), 0, 'Allocated Inventory nets to zero, never below')
    assert.equal(net(all, '1200'), 0, 'Inventory nets to zero')
    assert.equal(net(all, '2100'), 0, 'Unearned Revenue nets to zero')
    assert.equal(net(all, '4000'), 0, 'Sales: the deferral, the refund reversal and the unwind cancel out (the credit note and the void are Xero documents)')
    assert.deepEqual(allocStranded(rig, await rig.collectAccountingInvariantRows(rig.db as never), fx.orderId), [])
  } finally {
    await clean(rig, fixtures)
    await close(rig)
  }
})

test('unpaid-invoice deferral: a RE-ISSUED live invoice cannot be cancelled without a refund, even while the old unwind is recorded', { skip }, async () => {
  const rig = await openRig()
  const fixtures: Fixture[] = []
  try {
    await clean(rig, [])
    await setup(rig, { since: new Date(Date.now() - 10 * DAY) })
    const suffix = suffixOf()
    const fx = await seed(rig, suffix, { allocatedAt: noonDaysAgo(4), invoice: { mode: 'submitted', docDay: ymd(noonDaysAgo(4)), syncedAt: new Date(Date.now() - 4 * DAY) } })
    fixtures.push(fx)
    assert.deepEqual((await rig.runDailyBatchSync()).errors, [])
    await settleBatchJournals(rig, suffix)
    await rig.db.accountingDocumentDeletion.create({
      data: { kind: 'SALES_INVOICE', referenceType: 'SalesOrder', referenceId: fx.orderId, documentId: fx.orderId, externalDocumentId: `INV-${suffix}`, originalNumber: `INV-${suffix}`, releasedNumber: `INV-${suffix}-X`, targetStatus: 'VOIDED' },
    })
    assert.equal(await rig.completeAccountingDocumentDeletion(`INV-${suffix}`), 'completed')
    let order = await rig.db.salesOrder.findUniqueOrThrow({ where: { id: fx.orderId } })
    assert.equal(order.revenueDeferralUnwindInvoiceId, `INV-${suffix}`, 'the unwind names the invoice it is for')
    // Re-issued before the batch has run: a new, live AUTHORISED invoice.
    await rig.db.salesOrder.update({ where: { id: fx.orderId }, data: { accountingInvoiceId: `INV2-${suffix}` } })
    await rig.db.accountingSyncLog.create({
      data: { type: 'SALES_INVOICE', status: 'SYNCED', referenceType: 'SalesOrder', referenceId: fx.orderId, externalTransactionId: `INV2-${suffix}`, syncedAt: new Date(), payload: { _postingMode: 'submitted', date: ymd(noonDaysAgo(1)) } },
    })
    await assert.rejects(cancelOrder(rig, fx.orderId), /invoice/i, 'the live re-issued invoice must be credited by a refund')
    order = await rig.db.salesOrder.findUniqueOrThrow({ where: { id: fx.orderId } })
    assert.notEqual(order.status, 'CANCELLED')
    assert.equal(order.allocationReversalAmount, null, 'no A2 reversal was raised')
  } finally {
    await clean(rig, fixtures)
    await close(rig)
  }
})

async function voidInvoice(rig: Rig, suffix: string) {
  assert.equal(await rig.markInvoiceBasisDeferralUnwindOwed(rig.db, { accountingInvoiceIds: [`INV-${suffix}`] }, 'INVOICE_VOIDED'), 1)
}

async function reissue(rig: Rig, fx: Fixture, suffix: string) {
  await rig.db.salesOrder.update({ where: { id: fx.orderId }, data: { accountingInvoiceId: `INV2-${suffix}` } })
  await rig.db.accountingSyncLog.create({
    data: { type: 'SALES_INVOICE', status: 'SYNCED', referenceType: 'SalesOrder', referenceId: fx.orderId, externalTransactionId: `INV2-${suffix}`, syncedAt: new Date(), payload: { _postingMode: 'submitted', date: ymd(noonDaysAgo(0)) } },
  })
}

async function seedUnwoundAfterOneShipment(rig: Rig, fixtures: Fixture[]) {
  await clean(rig, [])
  await setup(rig, { since: new Date(Date.now() - 10 * DAY) })
  const suffix = suffixOf()
  const fx = await seed(rig, suffix, { allocatedAt: noonDaysAgo(5), invoice: { mode: 'submitted', docDay: ymd(noonDaysAgo(5)), syncedAt: new Date(Date.now() - 5 * DAY) } })
  fixtures.push(fx)
  assert.deepEqual((await rig.runDailyBatchSync()).errors, [])
  await settleBatchJournals(rig, suffix)
  await fx.ship(1, noonDaysAgo(3))
  assert.deepEqual((await rig.runDailyBatchSync()).errors, [])
  await settleBatchJournals(rig, suffix)
  assert.equal(net(await journals(rig), '2100'), -300, '300 still deferred after the first unit released 100')
  await voidInvoice(rig, suffix)
  assert.deepEqual((await rig.runDailyBatchSync()).errors, [])
  await settleBatchJournals(rig, suffix)
  const order = await rig.db.salesOrder.findUniqueOrThrow({ where: { id: fx.orderId } })
  assert.equal(Number(order.revenueDeferralUnwoundAmount), 300)
  assert.ok(order.revenueDeferralUnwoundAt, 'the instant the unwind was posted is recorded')
  assert.equal(net(await journals(rig), '2100'), 0)
  return { fx, suffix }
}

test('o3d-04dyj MED-3: a PARTLY shipped order with a shipment journaled while unwound is restored IN FULL (that shipment stamped nothing released), and the later shipments and the true-up release it: Unearned nets to zero', { skip }, async () => {
  const rig = await openRig()
  const fixtures: Fixture[] = []
  try {
    const { fx, suffix } = await seedUnwoundAfterOneShipment(rig, fixtures)
    // A second unit ships while the deferral is unwound: it journals, and releases nothing (there is nothing left to release).
    await fx.ship(1)
    assert.deepEqual((await rig.runDailyBatchSync()).errors, [])
    await settleBatchJournals(rig, suffix)
    assert.equal(net(await journals(rig), '2100'), 0, 'the shipment released nothing from Unearned Revenue')
    const stamped = await rig.db.shipment.findMany({ where: { orderId: fx.orderId, shipmentJournalDate: { not: null } }, select: { revenueRecognizedAmount: true }, orderBy: { createdAt: 'asc' } })
    assert.deepEqual(stamped.map((row) => Number(row.revenueRecognizedAmount)), [100, 0], 'the premise: a shipment journaled while unwound stamps 0 recognised')

    await reissue(rig, fx, suffix)
    assert.deepEqual((await rig.runDailyBatchSync()).errors, [], 'partly shipped: restored, nothing reported')
    const redefer = (await journals(rig)).filter((j) => /re-deferral/i.test(j.narration))
    assert.equal(redefer.length, 1)
    assert.equal(net(redefer, '2100'), -300, 'the whole unwound figure goes back')
    await settleBatchJournals(rig, suffix)

    // The remaining two units ship and the order completes: the final true-up releases everything left.
    await fx.ship(2)
    await rig.db.salesOrder.update({ where: { id: fx.orderId }, data: { status: 'SHIPPED' } })
    assert.deepEqual((await rig.runDailyBatchSync()).errors, [])
    const all = await journals(rig)
    assertBalanced(all, 'partly shipped, re-deferred')
    assert.equal(net(all, '2100'), 0, 'nothing is stranded in Unearned Revenue')
    assert.equal(net(all, '1210'), 0, 'Allocated Inventory nets to zero')
  } finally {
    await clean(rig, fixtures)
    await close(rig)
  }
})

test('o3d-04dyj MED-3 / LOW-1: a FULLY shipped order with a shipment journaled while unwound is withheld silently, marked final, and never a candidate again', { skip }, async () => {
  const rig = await openRig()
  const fixtures: Fixture[] = []
  try {
    const { fx, suffix } = await seedUnwoundAfterOneShipment(rig, fixtures)
    await fx.ship(3)
    await rig.db.salesOrder.update({ where: { id: fx.orderId }, data: { status: 'SHIPPED' } })
    assert.deepEqual((await rig.runDailyBatchSync()).errors, [])
    await settleBatchJournals(rig, suffix)
    await reissue(rig, fx, suffix)
    assert.deepEqual((await rig.runDailyBatchSync()).errors, [], 'nothing is left to defer: no noise')
    assert.equal((await journals(rig)).filter((j) => /re-deferral/i.test(j.narration)).length, 0, 'no re-deferral journal')
    const order = await rig.db.salesOrder.findUniqueOrThrow({ where: { id: fx.orderId } })
    assert.equal(Number(order.revenueDeferralUnwoundAmount), 300, 'stays unwound')
    assert.ok(order.revenueRedeferralWithheldAt, 'terminal marker set')
    const { INVOICE_BASIS_REDEFER_WHERE } = await import('@/lib/domain/accounting/invoice-basis-deferral')
    assert.equal(await rig.db.salesOrder.count({ where: { ...INVOICE_BASIS_REDEFER_WHERE, id: fx.orderId } }), 0, 'no longer a re-deferral candidate (does not consume the run limit)')
    const all = await journals(rig)
    assert.equal(net(all, '2100'), 0)
    assert.equal(net(all, '1210'), 0, 'Allocated Inventory nets to zero')
  } finally {
    await clean(rig, fixtures)
    await close(rig)
  }
})

test('o3d-04dyj MED-1: a refund made while the deferral is unwound withholds the re-deferral (its share is not recorded): reported ONCE, marked final, no hand-post advice, nothing restored', { skip }, async () => {
  const rig = await openRig()
  const fixtures: Fixture[] = []
  try {
    const { fx, suffix } = await seedUnwoundAfterOneShipment(rig, fixtures)
    await rig.db.setting.upsert({ where: { key: 'plugin_xero_enabled' }, create: { key: 'plugin_xero_enabled', value: 'true' }, update: { value: 'true' } })
    const refund = await rig.createSalesOrderRefund(rig.db, {
      orderId: fx.orderId,
      lines: [{ lineId: fx.lineId, productId: fx.productId, description: 'ib', qty: 1, totalBase: 100 }],
      reason: 'Line cancelled', creditNotePrefix: `IB${suffix.slice(0, 6)}m-`,
      accountingSettings, activeAccountingConnector: 'xero',
    })
    assert.equal(refund.success, true, `refund (${refund.success ? '' : refund.error})`)
    if (!refund.success) return
    await rig.db.salesOrderRefund.update({ where: { id: refund.createdRefund.id }, data: { accountingRetryRequired: false } })
    const refundRow = await rig.db.salesOrderRefund.findUniqueOrThrow({ where: { id: refund.createdRefund.id } })
    assert.equal(Number(refundRow.unearnedReversedAmount ?? 0), 0, 'the premise: the refund could reverse nothing from the unwound deferral')

    await reissue(rig, fx, suffix)
    const run = await rig.runDailyBatchSync()
    assert.equal(run.errors.filter((e) => /re-deferral/.test(e) && /refund was made while its deferral was unwound/.test(e)).length, 1, `reported: ${run.errors.join(' | ')}`)
    assert.ok(!run.errors.some((e) => /by hand for the unshipped/i.test(e)), 'no hand-post advice that would create the stranding it warns about')
    assert.equal((await journals(rig)).filter((j) => /re-deferral/i.test(j.narration)).length, 0, 'nothing restored')
    const order = await rig.db.salesOrder.findUniqueOrThrow({ where: { id: fx.orderId } })
    assert.equal(Number(order.revenueDeferralUnwoundAmount), 300)
    assert.ok(order.revenueRedeferralWithheldAt, 'final')
    assert.deepEqual((await rig.runDailyBatchSync()).errors, [], 'not repeated the next night')
    assert.equal(net(await journals(rig), '2100'), 0, 'Unearned Revenue is not overstated')
  } finally {
    await clean(rig, fixtures)
    await close(rig)
  }
})

test('o3d-04dyj MED-R3-2: with NO shipment journaled while unwound, the re-deferral still restores the unwound figure and clears the unwound instant', { skip }, async () => {
  const rig = await openRig()
  const fixtures: Fixture[] = []
  try {
    await clean(rig, [])
    await setup(rig, { since: new Date(Date.now() - 10 * DAY) })
    const suffix = suffixOf()
    const fx = await seed(rig, suffix, { allocatedAt: noonDaysAgo(5), invoice: { mode: 'submitted', docDay: ymd(noonDaysAgo(5)), syncedAt: new Date(Date.now() - 5 * DAY) } })
    fixtures.push(fx)
    assert.deepEqual((await rig.runDailyBatchSync()).errors, [])
    await settleBatchJournals(rig, suffix)
    await fx.ship(1, noonDaysAgo(3))
    assert.deepEqual((await rig.runDailyBatchSync()).errors, [])
    await settleBatchJournals(rig, suffix)
    await voidInvoice(rig, suffix)
    assert.deepEqual((await rig.runDailyBatchSync()).errors, [])
    await settleBatchJournals(rig, suffix)
    await reissue(rig, fx, suffix)
    assert.deepEqual((await rig.runDailyBatchSync()).errors, [])
    const redefer = (await journals(rig)).filter((j) => /re-deferral/i.test(j.narration))
    assert.equal(redefer.length, 1)
    assert.equal(net(redefer, '2100'), -300, 'exactly what was unwound goes back')
    const order = await rig.db.salesOrder.findUniqueOrThrow({ where: { id: fx.orderId } })
    assert.equal(order.revenueDeferralUnwoundAmount, null)
    assert.equal(order.revenueDeferralUnwoundAt, null)
    await settleBatchJournals(rig, suffix)
    await fx.ship(3)
    await rig.db.salesOrder.update({ where: { id: fx.orderId }, data: { status: 'SHIPPED' } })
    assert.deepEqual((await rig.runDailyBatchSync()).errors, [])
    assert.equal(net(await journals(rig), '2100'), 0, 'deferred, released, unwound, re-deferred, released: nets to zero')
  } finally {
    await clean(rig, fixtures)
    await close(rig)
  }
})

test('o3d-04dyj MED-R3-4: a PARTLY SHIPPED voided order (not cancelled) whose unshipped units still hold Group A2 debit is reported, with the relief-aware open figure; it clears when the rest ships', { skip }, async () => {
  const rig = await openRig()
  const fixtures: Fixture[] = []
  try {
    await clean(rig, [])
    await setup(rig, { since: new Date(Date.now() - 10 * DAY) })
    const suffix = suffixOf()
    const fx = await seed(rig, suffix, { allocatedAt: noonDaysAgo(5), invoice: { mode: 'submitted', docDay: ymd(noonDaysAgo(5)), syncedAt: new Date(Date.now() - 5 * DAY) } })
    fixtures.push(fx)
    assert.deepEqual((await rig.runDailyBatchSync()).errors, [])
    await settleBatchJournals(rig, suffix)
    assert.equal(net(await journals(rig), '1210'), 40, 'A2 reclassified the 4 units')
    await fx.ship(2, noonDaysAgo(3))
    assert.deepEqual((await rig.runDailyBatchSync()).errors, [])
    await settleBatchJournals(rig, suffix)
    await voidInvoice(rig, suffix)
    assert.deepEqual((await rig.runDailyBatchSync()).errors, [])
    await settleBatchJournals(rig, suffix)

    const order = await rig.db.salesOrder.findUniqueOrThrow({ where: { id: fx.orderId } })
    assert.equal(order.status, 'ALLOCATED', 'not cancelled')
    const findings = rig.evaluateAccountingInvariantRows(await rig.collectAccountingInvariantRows(rig.db as never)).filter((f) => f.orderId === fx.orderId && f.code === 'invoice_basis_allocation_stranded')
    assert.equal(findings.length, 1)
    assert.equal((findings[0].details as { openAllocated: number }).openAllocated, 20, 'recorded 40, less the 20 the shipment relieved')

    await fx.ship(2)
    await rig.db.salesOrder.update({ where: { id: fx.orderId }, data: { status: 'SHIPPED' } })
    assert.deepEqual((await rig.runDailyBatchSync()).errors, [])
    assert.deepEqual(allocStranded(rig, await rig.collectAccountingInvariantRows(rig.db as never), fx.orderId).filter((c) => c === 'invoice_basis_allocation_stranded'), [])
  } finally {
    await clean(rig, fixtures)
    await close(rig)
  }
})

test('o3d-04dyj R4-2: marking several voided invoices is one statement per kind, and each order records its OWN invoice', { skip }, async () => {
  const rig = await openRig()
  const fixtures: Fixture[] = []
  try {
    await clean(rig, [])
    await setup(rig, { since: new Date(Date.now() - 10 * DAY) })
    const a = suffixOf()
    const b = suffixOf()
    const c = suffixOf()
    const fa = await seed(rig, a, { invoice: { mode: 'submitted', docDay: ymd(noonDaysAgo(5)), syncedAt: new Date(Date.now() - 5 * DAY) } })
    const fb = await seed(rig, b, { invoice: { mode: 'submitted', docDay: ymd(noonDaysAgo(5)), syncedAt: new Date(Date.now() - 5 * DAY) } })
    const fc = await seed(rig, c, { invoice: { mode: 'submitted', docDay: ymd(noonDaysAgo(5)), syncedAt: new Date(Date.now() - 5 * DAY) } })
    fixtures.push(fa, fb, fc)
    assert.deepEqual((await rig.runDailyBatchSync()).errors, [])
    assert.equal(await rig.markInvoiceBasisDeferralUnwindOwed(rig.db, { accountingInvoiceIds: [`INV-${a}`, `INV-${b}`] }, 'INVOICE_VOIDED'), 2)
    const updatedBefore = (await rig.db.salesOrder.findUniqueOrThrow({ where: { id: fc.orderId }, select: { updatedAt: true } })).updatedAt
    await new Promise((resolve) => setTimeout(resolve, 20))
    // LOW-5: the same order listed twice with different invoices picks the LOWEST invoice id, deterministically (not an arbitrary join row).
    assert.equal(await rig.markInvoiceBasisDeferralUnwindOwed(rig.db, { orders: [{ orderId: fc.orderId, invoiceId: 'INV-zzz-later' }, { orderId: fc.orderId, invoiceId: `INV-${c}` }, { orderId: fa.orderId, invoiceId: `INV-${a}` }] }, 'INVOICE_DELETED'), 1, 'only the order not already marked')
    assert.ok((await rig.db.salesOrder.findUniqueOrThrow({ where: { id: fc.orderId }, select: { updatedAt: true } })).updatedAt.getTime() > updatedBefore.getTime(), 'the raw UPDATE bumps updatedAt')
    for (const [fx, s] of [[fa, a], [fb, b], [fc, c]] as const) {
      const row = await rig.db.salesOrder.findUniqueOrThrow({ where: { id: fx.orderId } })
      assert.equal(row.revenueDeferralUnwindInvoiceId, `INV-${s}`)
      assert.ok(row.revenueDeferralUnwindOwedAt)
    }
    assert.equal((await rig.db.salesOrder.findUniqueOrThrow({ where: { id: fa.orderId } })).revenueDeferralUnwindReason, 'INVOICE_VOIDED')
    assert.equal((await rig.db.salesOrder.findUniqueOrThrow({ where: { id: fc.orderId } })).revenueDeferralUnwindReason, 'INVOICE_DELETED')
  } finally {
    await clean(rig, fixtures)
    await close(rig)
  }
})

test('o3d-04dyj R3-3: a cancel whose Allocated reversal is REFUSED (no active accounting connector) still files the standing-debit record before the allocation rows are deleted', { skip }, async () => {
  const rig = await openRig()
  const fixtures: Fixture[] = []
  try {
    await clean(rig, [])
    await setup(rig, { since: new Date(Date.now() - 10 * DAY) })
    const suffix = suffixOf()
    const fx = await seed(rig, suffix, { allocatedAt: noonDaysAgo(4), invoice: { mode: 'submitted', docDay: ymd(noonDaysAgo(4)), syncedAt: new Date(Date.now() - 4 * DAY) } })
    fixtures.push(fx)
    assert.deepEqual((await rig.runDailyBatchSync()).errors, [])
    await settleBatchJournals(rig, suffix)
    await rig.db.accountingDocumentDeletion.create({
      data: { kind: 'SALES_INVOICE', referenceType: 'SalesOrder', referenceId: fx.orderId, documentId: fx.orderId, externalDocumentId: `INV-${suffix}`, originalNumber: `INV-${suffix}`, releasedNumber: `INV-${suffix}-X`, targetStatus: 'VOIDED' },
    })
    assert.equal(await rig.completeAccountingDocumentDeletion(`INV-${suffix}`), 'completed')
    assert.deepEqual((await rig.runDailyBatchSync()).errors, [])

    // The Xero plugin is NOT enabled here, so the reversal has no ledger to be raised on and refuses.
    await rig.db.setting.deleteMany({ where: { key: 'plugin_xero_enabled' } })
    await rig.db.stockLevel.updateMany({ where: { product: { salesOrderLines: { some: { orderId: fx.orderId } } } }, data: { quantity: 4, reservedQty: 4 } })
    await rig.appDb.$transaction((tx) => rig.cancelSalesOrderFulfillmentState(tx as never, { orderId: fx.orderId }), { timeout: 30_000 })
    const standing = await rig.db.activityLog.findMany({ where: { entityId: fx.orderId, action: 'allocation_debit_standing_on_cancel' } })
    assert.equal(standing.length, 1, 'the record of which layers and units stood was filed')
    assert.match(String(standing[0].description), /do NOT post the reversal by hand/i, 'invoice-gone wording: the nightly run retries it, no hand-post and no refund advice')
    assert.equal(await rig.db.orderAllocation.count({ where: { orderId: fx.orderId } }), 0, 'and the rows it describes are gone')
  } finally {
    await clean(rig, fixtures)
    await close(rig)
  }
})

// ---------------------------------------------------------------------------------------------------------------------
// No-refund close of a PARTLY SHIPPED order whose invoice is gone (owner ruling: COMPLETED, reservation released).
// ---------------------------------------------------------------------------------------------------------------------

/** 4 units allocated (A2 debited 40), 2 shipped and journaled (Group B relieved 20), then the invoice is deleted (deferral unwound) or voided (unwind owed). */
async function partlyShippedInvoiceGone(rig: Rig, fixtures: Fixture[], how: 'deleted-and-unwound' | 'voided-unwind-owed' | 'invoice-stands') {
  await clean(rig, [])
  await setup(rig, { since: new Date(Date.now() - 10 * DAY) })
  const suffix = suffixOf()
  const fx = await seed(rig, suffix, { allocatedAt: noonDaysAgo(5), invoice: { mode: 'submitted', docDay: ymd(noonDaysAgo(5)), syncedAt: new Date(Date.now() - 5 * DAY) } })
  fixtures.push(fx)
  assert.deepEqual((await rig.runDailyBatchSync()).errors, [])
  await settleBatchJournals(rig, suffix)
  await fx.ship(2, noonDaysAgo(2))
  assert.deepEqual((await rig.runDailyBatchSync()).errors, [])
  await settleBatchJournals(rig, suffix)
  assert.equal(net(await journals(rig), '1210'), 20, 'A2 debited 40, the shipment relieved 20: 20 is open')
  if (how === 'deleted-and-unwound') {
    await rig.db.accountingDocumentDeletion.create({
      data: { kind: 'SALES_INVOICE', referenceType: 'SalesOrder', referenceId: fx.orderId, documentId: fx.orderId, externalDocumentId: `INV-${suffix}`, originalNumber: `INV-${suffix}`, releasedNumber: `INV-${suffix}-X`, targetStatus: 'VOIDED' },
    })
    assert.equal(await rig.completeAccountingDocumentDeletion(`INV-${suffix}`), 'completed')
    assert.deepEqual((await rig.runDailyBatchSync()).errors, [])
  } else if (how === 'voided-unwind-owed') {
    await voidInvoice(rig, suffix)
  }
  // The shipped 2 units are gone from stock; the other 2 are still reserved.
  await rig.db.stockLevel.updateMany({ where: { productId: fx.productId }, data: { quantity: 2, reservedQty: 2 } })
  await rig.db.setting.upsert({ where: { key: 'plugin_xero_enabled' }, create: { key: 'plugin_xero_enabled', value: 'true' }, update: { value: 'true' } })
  return { fx, suffix }
}

function closeOrder(rig: Rig, orderId: string) {
  return rig.appDb.$transaction((tx) => rig.closeOrderWithoutRefundInTx(tx as never, { orderId, userId: null }), { timeout: 30_000 })
}

test('no-refund close: partly shipped, invoice deleted: COMPLETED, reservation released, only the UNSHIPPED part of Allocated reversed, no refund, stranded check clears', { skip }, async () => {
  const rig = await openRig()
  const fixtures: Fixture[] = []
  try {
    const { fx } = await partlyShippedInvoiceGone(rig, fixtures, 'deleted-and-unwound')
    const before = rig.evaluateAccountingInvariantRows(await rig.collectAccountingInvariantRows(rig.db as never)).filter((f) => f.orderId === fx.orderId && f.code === 'invoice_basis_allocation_stranded')
    assert.equal(before.length, 1, 'before the close the partly shipped order is reported as holding a stranded Allocated debit')

    const result = await closeOrder(rig, fx.orderId)
    assert.equal(result.outcome, 'closed')
    const order = await rig.db.salesOrder.findUniqueOrThrow({ where: { id: fx.orderId } })
    assert.equal(order.status, 'COMPLETED')
    assert.equal(Number(order.allocationReversalAmount), 20, 'capped by the shipment relief: only the unshipped 2 units x 10')
    const all = await journals(rig)
    assertBalanced(all, 'closed')
    assert.equal(net(all, '1210'), 0, 'Allocated Inventory nets to zero')
    assert.equal(await rig.db.salesOrderRefund.count({ where: { orderId: fx.orderId } }), 0, 'no refund')
    assert.equal(await rig.db.accountingSyncLog.count({ where: { referenceType: 'SalesOrder', referenceId: fx.orderId, type: { in: ['CREDIT_NOTE', 'CREDIT_NOTE_ALLOCATION'] } } }), 0, 'no credit note')
    const stock = await rig.db.stockLevel.findFirstOrThrow({ where: { productId: fx.productId } })
    assert.equal(Number(stock.reservedQty), 0, 'the unshipped reservation was released')
    const rows = await rig.db.orderAllocation.findMany({ where: { orderId: fx.orderId } })
    assert.equal(rows.reduce((sum, row) => sum + Number(row.qty), 0), 2, 'the allocation row keeps only what the dispatched shipment covers')
    assert.equal(await rig.db.activityLog.count({ where: { entityId: fx.orderId, action: 'closed_without_refund_invoice_gone' } }), 1, 'activity entry')
    assert.equal(await rig.db.activityLog.count({ where: { entityId: fx.orderId, action: 'allocation_debit_standing_on_cancel' } }), 0)
    assert.deepEqual(allocStranded(rig, await rig.collectAccountingInvariantRows(rig.db as never), fx.orderId), [], 'the stranded-Allocated check no longer reports the order')
    assert.equal(rig.evaluateAccountingInvariantRows(await rig.collectAccountingInvariantRows(rig.db as never)).filter((f) => f.orderId === fx.orderId && f.code === 'invoice_basis_allocation_stranded').length, 0)
  } finally {
    await clean(rig, fixtures)
    await close(rig)
  }
})

test('no-refund close: a case still to be decided, approved "do not send" afterwards, holds nothing and owes nothing', { skip }, async () => {
  const rig = await openRig()
  const fixtures: Fixture[] = []
  try {
    const { fx } = await partlyShippedInvoiceGone(rig, fixtures, 'deleted-and-unwound')
    const service = await import('@/lib/domain/returns/service')
    await rig.db.setting.upsert({ where: { key: 'return_cases_enabled' }, create: { key: 'return_cases_enabled', value: 'true' }, update: { value: 'true' } })
    const opened = await service.openReturnCase({ orderId: fx.orderId, kind: 'RETURN', idempotencyKey: `nrc-${fx.orderId}`, lines: [{ salesOrderLineId: fx.lineId, qty: 2 }] }, 'SUPPORT', new Date(), rig.appDb as never)
    const lines = await rig.db.returnCaseLine.findMany({ where: { caseId: opened.id }, select: { id: true } })
    const caseRow = () => rig.db.returnCase.findUniqueOrThrow({ where: { id: opened.id }, select: { stage: true, outcome: true } })
    assert.equal((await closeOrder(rig, fx.orderId)).outcome, 'closed')
    assert.equal((await caseRow()).stage, 'TO_DECIDE')
    await service.approveReturnCase(opened.id, { actorId: null, lines: lines.map((line) => ({ caseLineId: line.id, route: 'CANCEL' as const })) }, new Date(), rig.appDb as never)
    assert.deepEqual(await caseRow(), { stage: 'CLOSED', outcome: 'NO_REFUND' })
    assert.equal((await rig.db.salesOrder.findUniqueOrThrow({ where: { id: fx.orderId } })).returnHoldAt, null)
  } finally {
    await rig.db.setting.deleteMany({ where: { key: 'return_cases_enabled' } })
    await clean(rig, fixtures)
    await close(rig)
  }
})

test('no-refund close: refused while an EU withdrawal request is undecided, and allowed once it is approved', { skip }, async () => {
  const rig = await openRig()
  const fixtures: Fixture[] = []
  try {
    const { fx } = await partlyShippedInvoiceGone(rig, fixtures, 'deleted-and-unwound')
    const before = (await rig.db.salesOrder.findUniqueOrThrow({ where: { id: fx.orderId }, select: { status: true } })).status
    await rig.db.salesOrder.update({ where: { id: fx.orderId }, data: { withdrawalHoldAt: new Date() } })
    await assert.rejects(closeOrder(rig, fx.orderId), /EU withdrawal hold.*cannot be closed without a refund/)
    const order = await rig.db.salesOrder.findUniqueOrThrow({ where: { id: fx.orderId }, select: { status: true, noRefundClosedAt: true } })
    assert.deepEqual(order, { status: before, noRefundClosedAt: null })
    assert.equal(Number((await rig.db.stockLevel.findFirstOrThrow({ where: { productId: fx.productId } })).reservedQty), 2, 'nothing was released')
    await rig.db.salesOrder.update({ where: { id: fx.orderId }, data: { withdrawalApprovedAt: new Date() } })
    assert.equal((await closeOrder(rig, fx.orderId)).outcome, 'closed')
  } finally {
    await clean(rig, fixtures)
    await close(rig)
  }
})

test('no-refund close: two concurrent closes and a repeat: exactly one closes, one reversal is raised, the rest are no-ops', { skip }, async () => {
  const rig = await openRig()
  const fixtures: Fixture[] = []
  try {
    const { fx } = await partlyShippedInvoiceGone(rig, fixtures, 'deleted-and-unwound')
    const results = await Promise.all([closeOrder(rig, fx.orderId), closeOrder(rig, fx.orderId)])
    assert.deepEqual(results.map((r) => r.outcome).sort(), ['already_closed', 'closed'])
    assert.deepEqual((await closeOrder(rig, fx.orderId)).outcome, 'already_closed', 'a later repeat is a no-op too')
    const reversals = await rig.db.accountingSyncLog.count({ where: { type: 'ALLOCATION_REVERSAL', referenceId: fx.orderId, status: { not: 'CANCELLED' } } })
    assert.equal(reversals, 1, 'one Allocated reversal only')
    const order = await rig.db.salesOrder.findUniqueOrThrow({ where: { id: fx.orderId } })
    assert.equal(Number(order.allocationReversalAmount), 20)
    assert.equal(await rig.db.activityLog.count({ where: { entityId: fx.orderId, action: 'closed_without_refund_invoice_gone' } }), 1)
    assert.equal(net(await journals(rig), '1210'), 0)
  } finally {
    await clean(rig, fixtures)
    await close(rig)
  }
})

test('no-refund close: invoice voided, unwind STILL OWED: the close reverses the unshipped debit, then the nightly unwind posts the deferral unwind and does NOT credit Allocated again', { skip }, async () => {
  const rig = await openRig()
  const fixtures: Fixture[] = []
  try {
    const { fx } = await partlyShippedInvoiceGone(rig, fixtures, 'voided-unwind-owed')
    assert.equal((await closeOrder(rig, fx.orderId)).outcome, 'closed')
    assert.equal(net(await journals(rig), '1210'), 0, 'reversed at the close')
    const run = await rig.runDailyBatchSync()
    assert.deepEqual(run.errors, [])
    const all = await journals(rig)
    assertBalanced(all, 'close then unwind')
    assert.equal(net(all, '1210'), 0, 'the unwind capped its own Allocated reversal at what is open (nothing): no double credit')
    assert.equal(net(all, '2100'), 0, 'Unearned Revenue nets to zero')
    assert.equal(net(all, '4000'), 0, 'Sales nets to zero')
    const order = await rig.db.salesOrder.findUniqueOrThrow({ where: { id: fx.orderId } })
    assert.equal(Number(order.allocationReversalAmount), 20)
    assert.deepEqual(allocStranded(rig, await rig.collectAccountingInvariantRows(rig.db as never), fx.orderId), [])
  } finally {
    await clean(rig, fixtures)
    await close(rig)
  }
})

test('no-refund close: reversal REFUSED (no ledger) while the unwind is owed: no hand-post advice anywhere; the nightly unwind then reverses it for the COMPLETED order', { skip }, async () => {
  const rig = await openRig()
  const fixtures: Fixture[] = []
  try {
    const { fx } = await partlyShippedInvoiceGone(rig, fixtures, 'voided-unwind-owed')
    await rig.db.setting.deleteMany({ where: { key: 'plugin_xero_enabled' } })
    const result = await closeOrder(rig, fx.orderId)
    assert.equal(result.outcome, 'closed')
    if (result.outcome === 'closed') assert.equal(result.reversal, 'not_reversed')
    const order = await rig.db.salesOrder.findUniqueOrThrow({ where: { id: fx.orderId } })
    assert.equal(order.status, 'COMPLETED', 'closed and released all the same')
    const rows = await rig.db.activityLog.findMany({ where: { entityId: fx.orderId, action: { in: ['allocation_reversal_unproved', 'allocation_debit_standing_on_cancel', 'closed_without_refund_invoice_gone'] } } })
    assert.ok(rows.some((row) => row.action === 'allocation_debit_standing_on_cancel'), 'the standing-debit record is filed')
    const handPost = /Post (CR|DR) [^.]* by hand|Post the DR Inventory \/ CR Allocated Inventory reversal by hand|Reverse by hand|post the journal by hand/
    for (const row of rows) assert.doesNotMatch(String(row.description), handPost, `${row.action}: no hand-post instruction while the unwind is owed`)
    assert.match(String(rows.find((row) => row.action === 'allocation_debit_standing_on_cancel')?.description), /£20\.00/, 'the record carries the unshipped part only (2 x 10), not the whole 40')

    await rig.db.setting.upsert({ where: { key: 'plugin_xero_enabled' }, create: { key: 'plugin_xero_enabled', value: 'true' }, update: { value: 'true' } })
    assert.deepEqual((await rig.runDailyBatchSync()).errors, [])
    const all = await journals(rig)
    assert.equal(net(all, '1210'), 0, 'the unwind reversed the open Allocated debit of the COMPLETED order')
    assert.equal(Number((await rig.db.salesOrder.findUniqueOrThrow({ where: { id: fx.orderId } })).allocationReversalAmount), 20)
  } finally {
    await clean(rig, fixtures)
    await close(rig)
  }
})

test('no-refund close: refused when the invoice still stands, and when nothing has shipped', { skip }, async () => {
  const rig = await openRig()
  const fixtures: Fixture[] = []
  try {
    const { fx } = await partlyShippedInvoiceGone(rig, fixtures, 'invoice-stands')
    await assert.rejects(closeOrder(rig, fx.orderId), /invoice still stands.*refund/)
    const order = await rig.db.salesOrder.findUniqueOrThrow({ where: { id: fx.orderId } })
    assert.equal(order.status, 'ALLOCATED')
    assert.equal(order.allocationReversalAmount, null, 'nothing reversed')
    assert.equal(Number((await rig.db.stockLevel.findFirstOrThrow({ where: { productId: fx.productId } })).reservedQty), 2, 'nothing released')
  } finally {
    await clean(rig, fixtures)
    await close(rig)
  }
  const rig2 = await openRig()
  const fixtures2: Fixture[] = []
  try {
    await clean(rig2, [])
    await setup(rig2, { since: new Date(Date.now() - 10 * DAY) })
    const suffix = suffixOf()
    const fx = await seed(rig2, suffix, { allocatedAt: noonDaysAgo(4), invoice: { mode: 'submitted', docDay: ymd(noonDaysAgo(4)), syncedAt: new Date(Date.now() - 4 * DAY) } })
    fixtures2.push(fx)
    assert.deepEqual((await rig2.runDailyBatchSync()).errors, [])
    await voidInvoice(rig2, suffix)
    await assert.rejects(closeOrder(rig2, fx.orderId), /Nothing on this order has shipped.*cancelled/)
  } finally {
    await clean(rig2, fixtures2)
    await close(rig2)
  }
})

test('no-refund close H1: an ORDINARY order whose invoice was voided, whose last shipment goes out and which Woo completes (status COMPLETED, no marker) is NOT reversed by the unwind: Group B relieves Allocated once', { skip }, async () => {
  const rig = await openRig()
  const fixtures: Fixture[] = []
  try {
    await clean(rig, [])
    await setup(rig, { since: new Date(Date.now() - 10 * DAY) })
    const suffix = suffixOf()
    const fx = await seed(rig, suffix, { allocatedAt: noonDaysAgo(5), invoice: { mode: 'submitted', docDay: ymd(noonDaysAgo(5)), syncedAt: new Date(Date.now() - 5 * DAY) } })
    fixtures.push(fx)
    assert.deepEqual((await rig.runDailyBatchSync()).errors, [])
    await settleBatchJournals(rig, suffix)
    assert.equal(net(await journals(rig), '1210'), 40)
    await voidInvoice(rig, suffix) // the unwind is owed, not yet run
    await rig.db.setting.upsert({ where: { key: 'plugin_xero_enabled' }, create: { key: 'plugin_xero_enabled', value: 'true' }, update: { value: 'true' } })
    await fx.ship(4) // the whole order ships; the batch has not journaled it
    await rig.db.salesOrder.update({ where: { id: fx.orderId }, data: { status: 'COMPLETED' } }) // Woo completed
    const run = await rig.runDailyBatchSync()
    assert.deepEqual(run.errors, [])
    const all = await journals(rig)
    assertBalanced(all, 'ordinary completed')
    assert.equal(net(all, '1210'), 0, 'Allocated credited once (by Group B), not twice')
    const order = await rig.db.salesOrder.findUniqueOrThrow({ where: { id: fx.orderId } })
    assert.equal(order.allocationReversalAmount, null, 'the unwind raised no Allocated reversal for an ordinary COMPLETED order')
    assert.equal(order.noRefundClosedAt, null)
  } finally {
    await clean(rig, fixtures)
    await close(rig)
  }
})

test('no-refund close H1: the whole-open-debit reversal REFUSES while a dispatched shipment is not yet journaled (the cancel path is protected too)', { skip }, async () => {
  const rig = await openRig()
  const fixtures: Fixture[] = []
  try {
    const { fx } = await partlyShippedInvoiceGone(rig, fixtures, 'voided-unwind-owed')
    await fx.ship(1, noonDaysAgo(0)) // dispatched after the last batch: not journaled
    const { reverseOrphanedAllocationPosting } = await import('@/lib/domain/sales/allocation-service')
    const outcome = await rig.appDb.$transaction((tx) => reverseOrphanedAllocationPosting(tx as never, fx.orderId, [], { why: 'test' }), { timeout: 30_000 })
    assert.equal(outcome, 'not_reversed')
    const order = await rig.db.salesOrder.findUniqueOrThrow({ where: { id: fx.orderId } })
    assert.equal(order.allocationReversalAmount, null)
    assert.match(String((await rig.db.activityLog.findFirst({ where: { entityId: fx.orderId, action: 'allocation_reversal_unproved' } }))?.description), /not been journaled yet/)
    assert.match(String((await rig.db.activityLog.findFirst({ where: { entityId: fx.orderId, action: 'allocation_reversal_unproved' } }))?.description), /wait for the daily batch to journal it.*Do NOT post/)
    assert.doesNotMatch(String((await rig.db.activityLog.findFirst({ where: { entityId: fx.orderId, action: 'allocation_reversal_unproved' } }))?.description), /by hand for what is still open/)
  } finally {
    await clean(rig, fixtures)
    await close(rig)
  }
})

test('no-refund close H2: refused while the warehouse still holds a live order for it; a cancelled push link does not block', { skip }, async () => {
  const rig = await openRig()
  const fixtures: Fixture[] = []
  try {
    const { fx } = await partlyShippedInvoiceGone(rig, fixtures, 'deleted-and-unwound')
    await rig.db.wmsOrderPushLink.create({ data: { orderId: fx.orderId, connector: 'mintsoft', externalOrderId: 'MS-1', state: 'SYNCED' } })
    await assert.rejects(closeOrder(rig, fx.orderId), /has not finished despatching/)
    assert.equal((await rig.db.salesOrder.findUniqueOrThrow({ where: { id: fx.orderId } })).status, 'ALLOCATED')
    await rig.db.wmsOrderPushLink.update({ where: { orderId: fx.orderId }, data: { state: 'CANCELLED' } })
    assert.equal((await closeOrder(rig, fx.orderId)).outcome, 'closed')
  } finally {
    await rig.db.wmsOrderPushLink.deleteMany({ where: { connector: 'mintsoft', externalOrderId: 'MS-1' } }).catch(() => {})
    await clean(rig, fixtures)
    await close(rig)
  }
})

/** Records that the warehouse's own despatch drove these shipments to SHIPPED (what the close accepts as proof). */
async function recordWmsDespatch(rig: Rig, linkId: string, scopeVersion: number, shipmentIds: string[], key: string) {
  // Stamped with the link's current warehouse order, as the writer does: a whole-order link counts only the applications of its current warehouse order.
  const { externalOrderId } = await rig.db.wmsOrderPushLink.findUniqueOrThrow({ where: { id: linkId }, select: { externalOrderId: true } })
  await rig.db.wmsDespatchApplication.create({ data: { linkId, scopeVersion, idempotencyKey: key, shipmentIds, externalOrderId } })
}

test('no-refund close M-A/M-B (mixed scope): only the despatch application\'s shipments count; DEAD_LETTER only when no create was ever dispatched', { skip }, async () => {
  const rig = await openRig()
  const fixtures: Fixture[] = []
  try {
    const { fx } = await partlyShippedInvoiceGone(rig, fixtures, 'deleted-and-unwound')
    const shipment = await rig.db.shipment.findFirstOrThrow({ where: { orderId: fx.orderId, status: 'SHIPPED' }, select: { id: true, warehouseId: true } })
    const link = await rig.db.wmsOrderPushLink.create({ data: { orderId: fx.orderId, connector: 'mintsoft', externalOrderId: 'MS-1', state: 'SYNCED', attempts: 1, pushedAt: new Date(), scopeMode: 'MIXED', scopeVersion: 1, pushWarehouseId: shipment.warehouseId, despatchSettledAt: new Date() } })
    // The warehouse was sent all 4 units but only 2 have shipped: undespatched even with the settled stamp and the application -> refused.
    await rig.db.wmsOrderPushScopeLine.create({ data: { linkId: link.id, scopeVersion: 1, orderLineId: fx.lineId, sku: 'x', quantity: 4 } })
    await recordWmsDespatch(rig, link.id, 1, [shipment.id], `${link.id}:1`)
    await assert.rejects(closeOrder(rig, fx.orderId), /Check with the warehouse first/)
    // Plain SYNCED (not settled, nothing proven) is refused.
    await rig.db.wmsOrderPushScopeLine.updateMany({ where: { linkId: link.id }, data: { quantity: 2 } })
    await rig.db.wmsDespatchApplication.deleteMany({ where: { linkId: link.id } })
    await assert.rejects(closeOrder(rig, fx.orderId), /Check with the warehouse first/)
    await rig.db.wmsOrderPushLink.update({ where: { id: link.id }, data: { despatchSettledAt: null } })
    await assert.rejects(closeOrder(rig, fx.orderId), /has not finished despatching/)
    // DEAD_LETTER with an id recorded, or with a create dispatched: refused.
    await rig.db.wmsOrderPushLink.update({ where: { id: link.id }, data: { state: 'DEAD_LETTER' } })
    await assert.rejects(closeOrder(rig, fx.orderId), /Check with the warehouse first/)
    await rig.db.wmsOrderPushLink.update({ where: { id: link.id }, data: { state: 'DEAD_LETTER', externalOrderId: null, pushedAt: null, attempts: 2, dispatchedCallFloor: 2 } })
    await assert.rejects(closeOrder(rig, fx.orderId), /Check with the warehouse first/)
    // Never dispatched: allowed.
    await rig.db.wmsOrderPushLink.update({ where: { id: link.id }, data: { attempts: 0, dispatchedCallFloor: 0 } })
    assert.equal((await closeOrder(rig, fx.orderId)).outcome, 'closed')
  } finally {
    await clean(rig, fixtures)
    await close(rig)
  }
})

test('no-refund close M-B (mixed scope): a scope the application\'s shipments cover exactly lets the close through; a hand shipment from the same warehouse does not count', { skip }, async () => {
  const rig = await openRig()
  const fixtures: Fixture[] = []
  try {
    const { fx } = await partlyShippedInvoiceGone(rig, fixtures, 'deleted-and-unwound')
    const shipment = await rig.db.shipment.findFirstOrThrow({ where: { orderId: fx.orderId, status: 'SHIPPED' }, select: { id: true, warehouseId: true } })
    const link = await rig.db.wmsOrderPushLink.create({ data: { orderId: fx.orderId, connector: 'mintsoft', externalOrderId: 'MS-2', state: 'SYNCED', attempts: 1, pushedAt: new Date(), scopeMode: 'MIXED', scopeVersion: 1, pushWarehouseId: shipment.warehouseId, despatchSettledAt: new Date() } })
    await rig.db.wmsOrderPushScopeLine.create({ data: { linkId: link.id, scopeVersion: 1, orderLineId: fx.lineId, sku: 'x', quantity: 2 } })
    // The 2 shipped units were a manual IMS shipment from the same warehouse: the application names none -> refused.
    await recordWmsDespatch(rig, link.id, 1, [], `${link.id}:1`)
    await assert.rejects(closeOrder(rig, fx.orderId), /Check with the warehouse first/)
    await rig.db.wmsDespatchApplication.deleteMany({ where: { linkId: link.id } })
    await recordWmsDespatch(rig, link.id, 1, [shipment.id], `${link.id}:1`)
    assert.equal((await closeOrder(rig, fx.orderId)).outcome, 'closed')
  } finally {
    await clean(rig, fixtures)
    await close(rig)
  }
})

test('no-refund close: an unsafe line snapshot (create with no trusted read-back) blocks only until the whole sent scope is despatched; partial despatch and a live amend lease still refuse', { skip }, async () => {
  const rig = await openRig()
  const fixtures: Fixture[] = []
  try {
    const { fx } = await partlyShippedInvoiceGone(rig, fixtures, 'deleted-and-unwound')
    const shipment = await rig.db.shipment.findFirstOrThrow({ where: { orderId: fx.orderId, status: 'SHIPPED' }, select: { id: true, warehouseId: true } })
    const link = await rig.db.wmsOrderPushLink.create({
      data: { orderId: fx.orderId, connector: 'mintsoft', externalOrderId: 'MS-U', state: 'SYNCED', attempts: 1, pushedAt: new Date(), scopeMode: 'MIXED', scopeVersion: 1, pushWarehouseId: shipment.warehouseId, despatchSettledAt: new Date(), lineSnapshotUnsafeAt: new Date() },
    })
    // Partial: the warehouse was sent 4 units, 2 despatched -> still refused with the unsafe mark.
    await rig.db.wmsOrderPushScopeLine.create({ data: { linkId: link.id, scopeVersion: 1, orderLineId: fx.lineId, sku: 'x', quantity: 4 } })
    await recordWmsDespatch(rig, link.id, 1, [shipment.id], `${link.id}:1`)
    await assert.rejects(closeOrder(rig, fx.orderId), /Check with the warehouse first/)
    // Full sent scope despatched, but an amend lease is live -> refused.
    await rig.db.wmsOrderPushScopeLine.updateMany({ where: { linkId: link.id }, data: { quantity: 2 } })
    await rig.db.wmsOrderPushLink.update({ where: { id: link.id }, data: { amendLeaseOwner: 'amend-1', amendLeaseExpiresAt: new Date(Date.now() + 600_000), lineSnapshotToken: 'amend-1' } })
    await assert.rejects(closeOrder(rig, fx.orderId), /Check with the warehouse first/)
    // An amend of unknown outcome (token kept, lease expired) still refuses.
    await rig.db.wmsOrderPushLink.update({ where: { id: link.id }, data: { amendLeaseExpiresAt: new Date(Date.now() - 600_000) } })
    await assert.rejects(closeOrder(rig, fx.orderId), /Check with the warehouse first/)
    // The create's mark only (no token, no lease), everything sent despatched -> allowed.
    await rig.db.wmsOrderPushLink.update({ where: { id: link.id }, data: { amendLeaseOwner: null, amendLeaseExpiresAt: null, lineSnapshotToken: null } })
    assert.equal((await closeOrder(rig, fx.orderId)).outcome, 'closed')
  } finally {
    await clean(rig, fixtures)
    await close(rig)
  }
})

/** A partly shipped order with a SECOND line the warehouse was never sent and IMS never shipped; line 1 (4 units) is fully shipped across two shipments, both journaled. */
async function fullScopePartlySent(rig: Rig, fixtures: Fixture[]) {
  const { fx } = await partlyShippedInvoiceGone(rig, fixtures, 'deleted-and-unwound')
  await rig.db.salesOrderLine.create({ data: { orderId: fx.orderId, productId: fx.productId, description: 'unsent', qty: 3, unitPriceForeign: 10, unitPriceBase: 10, taxForeign: 0, taxBase: 0, totalForeign: 30, totalBase: 30 } })
  await fx.ship(2, noonDaysAgo(1))
  assert.deepEqual((await rig.runDailyBatchSync()).errors, [])
  await settleBatchJournals(rig, 'full')
  const shipments = await rig.db.shipment.findMany({ where: { orderId: fx.orderId, status: 'SHIPPED' }, select: { id: true, warehouseId: true } })
  assert.equal(shipments.length, 2)
  const link = await rig.db.wmsOrderPushLink.create({
    data: { orderId: fx.orderId, connector: 'mintsoft', externalOrderId: 'MS-F', state: 'SYNCED', attempts: 1, pushedAt: new Date(), pushWarehouseId: shipments[0].warehouseId, sentLineSkus: { [fx.lineId]: { own: 'x', sent: 'x' } } },
  })
  return { fx, link, shipments }
}

test('no-refund close MED-1: a whole-order (FULL scope) link, partly sent, with all SENT units despatched by recorded warehouse despatches, lets the close through', { skip }, async () => {
  const rig = await openRig()
  const fixtures: Fixture[] = []
  try {
    const { fx, link, shipments } = await fullScopePartlySent(rig, fixtures)
    await recordWmsDespatch(rig, link.id, link.scopeVersion, [shipments[0].id], `${link.id}:shipment:${shipments[0].id}`)
    await recordWmsDespatch(rig, link.id, link.scopeVersion, [shipments[1].id], `${link.id}:shipment:${shipments[1].id}`)
    assert.equal((await closeOrder(rig, fx.orderId)).outcome, 'closed')
  } finally {
    await clean(rig, fixtures)
    await close(rig)
  }
})

test('no-refund close: scope-dirty on a whole-order link (every despatch sets it) does not refuse a close the despatch records support; a frozen scope, a live amend lease or an unsafe snapshot left by an amend of unknown outcome still does; on a MIXED link dirty still refuses', { skip }, async () => {
  const rig = await openRig()
  const fixtures: Fixture[] = []
  try {
    const { fx, link, shipments } = await fullScopePartlySent(rig, fixtures)
    await recordWmsDespatch(rig, link.id, link.scopeVersion, [shipments[0].id], `${link.id}:shipment:${shipments[0].id}`)
    await recordWmsDespatch(rig, link.id, link.scopeVersion, [shipments[1].id], `${link.id}:shipment:${shipments[1].id}`)
    const set = (data: Record<string, unknown>) => rig.db.wmsOrderPushLink.update({ where: { id: link.id }, data: data as never })
    const dirty = new Date()
    // Frozen scope (a change the warehouse refused): refused even with everything despatched.
    await set({ scopeDirtyAt: dirty, scopeFrozenAt: dirty, scopeFrozenReason: 'NOT_NEW' })
    await assert.rejects(closeOrder(rig, fx.orderId), /Check with the warehouse first/)
    // Unsafe snapshot of an amend of unknown outcome (it keeps its token): refused. (The create's own mark, no token, is covered by its own test.)
    await set({ scopeFrozenAt: null, scopeFrozenReason: null, lineSnapshotUnsafeAt: dirty, lineSnapshotToken: 'amend-unknown' })
    await assert.rejects(closeOrder(rig, fx.orderId), /Check with the warehouse first/)
    await set({ lineSnapshotUnsafeAt: null, lineSnapshotToken: null, amendLeaseOwner: 'amend-pass', amendLeaseExpiresAt: new Date(Date.now() + 10 * 60_000) })
    await assert.rejects(closeOrder(rig, fx.orderId), /Check with the warehouse first/)
    // A MIXED link keeps the rule: the amend pass still examines it, so dirty means the part sent may be stale.
    await set({ amendLeaseOwner: null, amendLeaseExpiresAt: null, scopeMode: 'MIXED' })
    await assert.rejects(closeOrder(rig, fx.orderId), /Check with the warehouse first/)
    // Whole-order link, only the dirty mark set (the despatch's own): closes.
    await set({ scopeMode: null })
    assert.equal((await closeOrder(rig, fx.orderId)).outcome, 'closed')
  } finally {
    await clean(rig, fixtures)
    await close(rig)
  }
})

test('no-refund close MED-1: a whole-order link with sent units undespatched, or only a hand shipment from the same warehouse, or no recorded despatch, is refused', { skip }, async () => {
  const rig = await openRig()
  const fixtures: Fixture[] = []
  try {
    const { fx, link, shipments } = await fullScopePartlySent(rig, fixtures)
    // No recorded warehouse despatch at all: the shipments could be hand shipments from the push warehouse.
    await assert.rejects(closeOrder(rig, fx.orderId), /Check with the warehouse first|has not finished despatching/)
    // One despatch recorded: 2 of the 4 sent units.
    await recordWmsDespatch(rig, link.id, link.scopeVersion, [shipments[0].id], `${link.id}:shipment:${shipments[0].id}`)
    await assert.rejects(closeOrder(rig, fx.orderId), /Check with the warehouse first|has not finished despatching/)
    assert.equal((await rig.db.salesOrder.findUniqueOrThrow({ where: { id: fx.orderId } })).status, 'ALLOCATED')
    // Both shipments recorded, then the order is pushed again (a new warehouse order on the same link): the earlier order's records prove nothing.
    await recordWmsDespatch(rig, link.id, link.scopeVersion, [shipments[1].id], `${link.id}:shipment:${shipments[1].id}`)
    await rig.db.wmsOrderPushLink.update({ where: { id: link.id }, data: { externalOrderId: 'MS-F-REPUSH' } })
    await assert.rejects(closeOrder(rig, fx.orderId), /Check with the warehouse first|has not finished despatching/)
  } finally {
    await clean(rig, fixtures)
    await close(rig)
  }
})

test('no-refund close M1/M2: a re-issued invoice after the close is NOT re-deferred, and the marker survives COMPLETED -> DELIVERED (repeat is a no-op)', { skip }, async () => {
  const rig = await openRig()
  const fixtures: Fixture[] = []
  try {
    const { fx, suffix } = await partlyShippedInvoiceGone(rig, fixtures, 'deleted-and-unwound')
    assert.equal((await closeOrder(rig, fx.orderId)).outcome, 'closed')
    assert.ok((await rig.db.salesOrder.findUniqueOrThrow({ where: { id: fx.orderId } })).noRefundClosedAt, 'the durable marker is set')
    await reissue(rig, fx, suffix)
    assert.deepEqual((await rig.runDailyBatchSync()).errors, [])
    assert.equal((await journals(rig)).filter((j) => /re-deferral/i.test(j.narration)).length, 0, 'no re-deferral for a closed order')
    await rig.db.salesOrder.update({ where: { id: fx.orderId }, data: { status: 'DELIVERED' } })
    assert.equal((await closeOrder(rig, fx.orderId)).outcome, 'already_closed')
  } finally {
    await clean(rig, fixtures)
    await close(rig)
  }
})

test('no-refund close L9: a partial refund of an unshipped unit first: the reversal is capped by shipment AND refund relief (40 - 20 - the refund recorded relief)', { skip }, async () => {
  const rig = await openRig()
  const fixtures: Fixture[] = []
  try {
    await clean(rig, [])
    await setup(rig, { since: new Date(Date.now() - 10 * DAY) })
    const suffix = suffixOf()
    const fx = await seed(rig, suffix, { allocatedAt: noonDaysAgo(5), invoice: { mode: 'submitted', docDay: ymd(noonDaysAgo(5)), syncedAt: new Date(Date.now() - 5 * DAY) } })
    fixtures.push(fx)
    assert.deepEqual((await rig.runDailyBatchSync()).errors, [])
    await settleBatchJournals(rig, suffix)
    await fx.ship(2, noonDaysAgo(2))
    assert.deepEqual((await rig.runDailyBatchSync()).errors, [])
    await settleBatchJournals(rig, suffix)
    await rig.db.setting.upsert({ where: { key: 'plugin_xero_enabled' }, create: { key: 'plugin_xero_enabled', value: 'true' }, update: { value: 'true' } })
    const refund = await rig.createSalesOrderRefund(rig.db, {
      orderId: fx.orderId,
      lines: [{ lineId: fx.lineId, productId: fx.productId, description: 'ib', qty: 1, totalBase: 100 }],
      reason: 'Line cancelled', creditNotePrefix: `IB${suffix.slice(0, 6)}r-`,
      accountingSettings, activeAccountingConnector: 'xero',
    })
    assert.equal(refund.success, true)
    if (!refund.success) return
    await rig.db.salesOrderRefund.update({ where: { id: refund.createdRefund.id }, data: { accountingRetryRequired: false } })
    const refundRelief = Number((await rig.db.salesOrderRefund.findUniqueOrThrow({ where: { id: refund.createdRefund.id } })).allocatedReliefAmount ?? 0)
    await voidInvoice(rig, suffix)
    assert.deepEqual((await rig.runDailyBatchSync()).errors, [])
    await rig.db.stockLevel.updateMany({ where: { productId: fx.productId }, data: { quantity: 2, reservedQty: 2 } })
    assert.equal((await closeOrder(rig, fx.orderId)).outcome, 'closed')
    const order = await rig.db.salesOrder.findUniqueOrThrow({ where: { id: fx.orderId } })
    assert.equal(Number(order.allocationReversalAmount), 20 - refundRelief, 'capped by the shipment relief (20) and whatever relief the refund recorded')
    assert.equal(order.status, 'COMPLETED')
  } finally {
    await clean(rig, fixtures)
    await close(rig)
  }
})

test('no-refund close L6: an order whose goods have all shipped has nothing to release: refused, nothing changed', { skip }, async () => {
  const rig = await openRig()
  const fixtures: Fixture[] = []
  try {
    await clean(rig, [])
    await setup(rig, { since: new Date(Date.now() - 10 * DAY) })
    const suffix = suffixOf()
    const fx = await seed(rig, suffix, { allocatedAt: noonDaysAgo(5), invoice: { mode: 'submitted', docDay: ymd(noonDaysAgo(5)), syncedAt: new Date(Date.now() - 5 * DAY) } })
    fixtures.push(fx)
    assert.deepEqual((await rig.runDailyBatchSync()).errors, [])
    await settleBatchJournals(rig, suffix)
    await fx.ship(4, noonDaysAgo(2))
    assert.deepEqual((await rig.runDailyBatchSync()).errors, [])
    await voidInvoice(rig, suffix)
    await assert.rejects(closeOrder(rig, fx.orderId), /Nothing is left on this order to release/)
    const order = await rig.db.salesOrder.findUniqueOrThrow({ where: { id: fx.orderId } })
    assert.equal(order.status, 'ALLOCATED')
    assert.equal(order.noRefundClosedAt, null)
  } finally {
    await clean(rig, fixtures)
    await close(rig)
  }
})

// ---------------------------------------------------------------------------------------------------------------------------------
// A TRIM'S ALLOCATION REVERSAL IS CAPPED AT THE TRUE OPEN BALANCE: A2's debit less Group B's shipment relief, every earlier refund's
// relief and earlier reversals (the shared `allocationOpenBalanceFromSources`), not only the earlier reversals.
// ---------------------------------------------------------------------------------------------------------------------------------

/** Re-allocation orphaned 3 units whose A2 record says 10 each (30), on an order whose open balance is lower. */
async function trimOrphaning(rig: Rig, orderId: string, layerId: string) {
  const { lockSalesOrder, reverseOrphanedAllocationPosting } = await import('@/lib/domain/sales/allocation-service')
  const orphaned = [{ costLayerId: layerId, qty: '3', unitCostBase: '10', postedUnitCostBase: '10' }]
  return rig.appDb.$transaction(async (tx) => {
    await lockSalesOrder(tx as never, orderId)
    return reverseOrphanedAllocationPosting(tx as never, orderId, orphaned as never)
  }, { timeout: 30_000 })
}

const trimReversalCredits = async (rig: Rig, orderId: string) => (await rig.db.accountingSyncLog.findMany({ where: { type: 'ALLOCATION_REVERSAL', referenceType: 'SalesOrder', referenceId: orderId } }))
  .map((row) => ((row.payload as { lines: Array<{ accountCode: string; credit?: number }> }).lines.find((line) => line.credit != null)?.credit ?? 0))

test('a shrink after a PART DISPATCH credits the true open balance (A2 40 less Group B 20 = 20), not the 30 the orphaned units carried nor 40 less reversals', { skip }, async () => {
  const rig = await openRig()
  const fixtures: Fixture[] = []
  try {
    const { fx } = await partlyShippedInvoiceGone(rig, fixtures, 'invoice-stands')
    const outcome = await trimOrphaning(rig, fx.orderId, fx.layerId)
    assert.equal(outcome, 'reversed')
    assert.deepEqual(await trimReversalCredits(rig, fx.orderId), [20], 'capped at what Group B left open')
    assert.equal(Number((await rig.db.salesOrder.findUniqueOrThrow({ where: { id: fx.orderId } })).allocationReversalAmount), 20)
    assert.equal(await trimOrphaning(rig, fx.orderId, fx.layerId), 'nothing_open', 'and a second shrink finds nothing left to credit')
  } finally {
    await clean(rig, fixtures)
    await close(rig)
  }
})

test('a shrink after a dispatch AND a refund nets both reliefs (40 - 20 - 5 = 15)', { skip }, async () => {
  const rig = await openRig()
  const fixtures: Fixture[] = []
  try {
    const { fx } = await partlyShippedInvoiceGone(rig, fixtures, 'invoice-stands')
    await rig.db.salesOrderRefund.create({
      data: { orderId: fx.orderId, totalForeign: 5, totalBase: 5, allocatedReliefAmount: 5, reversalStagingState: 'NOT_STAGED' },
    })
    assert.equal(await trimOrphaning(rig, fx.orderId, fx.layerId), 'reversed')
    assert.deepEqual(await trimReversalCredits(rig, fx.orderId), [15])
  } finally {
    await clean(rig, fixtures)
    await close(rig)
  }
})

test('a shrink counts a RETRY-OWING refund\'s recorded relief (40 - 20 - 15 = 5), never more than without it', { skip }, async () => {
  const rig = await openRig()
  const fixtures: Fixture[] = []
  try {
    const { fx } = await partlyShippedInvoiceGone(rig, fixtures, 'invoice-stands')
    await rig.db.salesOrderRefund.create({
      data: { orderId: fx.orderId, totalForeign: 15, totalBase: 15, allocatedReliefAmount: 15, accountingRetryRequired: true, reversalStagingState: 'NOT_STAGED' },
    })
    assert.equal(await trimOrphaning(rig, fx.orderId, fx.layerId), 'reversed')
    assert.deepEqual(await trimReversalCredits(rig, fx.orderId), [5], 'the recorded 15 is netted although the refund still owes its accounting')
  } finally {
    await clean(rig, fixtures)
    await close(rig)
  }
})

// ---------------------------------------------------------------------------------------------------------------------------------
// The Allocated reversal's exception-inbox rows on an INVOICE-basis order: the nightly unwind is the ONLY path, so no row it owns can
// be marked handled or claimed for a hand-post, and every row clears itself once the debit is reversed or is found not open.
// ---------------------------------------------------------------------------------------------------------------------------------

/** What a refusing site writes: the posting key is the one the enqueue derives from the same payload. */
async function refuseReversal(rig: Rig, orderId: string, kind: 'allocation_reversal_unwind' | 'allocation_reversal_trim' | 'allocation_reversal', unwindRetry: boolean) {
  const { accountingPostingKey } = await import('@/lib/accounting/posting-key')
  const { recordAccountingPostingRefusal } = await import('@/lib/domain/accounting/posting-refusal-inbox')
  const posting = accountingPostingKey({ type: 'ALLOCATION_REVERSAL', referenceType: 'SalesOrder', referenceId: orderId, payload: { _reversalToken: randomUUID(), ...(unwindRetry ? { _unwindRetry: true } : {}) } } as never)
  return recordAccountingPostingRefusal(rig.appDb as never, posting, {
    kind, chartConnector: 'xero', activeConnector: 'xero', reason: 'pinned_ledger_not_serviced',
    committed: 'the order is committed in IMS', remedy: 'fix the cause',
  })
}

const reversalRefusals = (rig: Rig, orderId: string) => rig.db.accountingPostingRefusal.findMany({ where: { type: 'ALLOCATION_REVERSAL', referenceType: 'SalesOrder', referenceId: orderId }, orderBy: { scope: 'asc' } })

/** A cancelled INVOICE-basis order, A2 debit 40 posted and settled, its unwind owed: the shape the nightly retry owns. */
async function cancelledUnwindOwed(rig: Rig, fixtures: Fixture[]) {
  await clean(rig, [])
  await setup(rig, { since: new Date(Date.now() - 10 * DAY) })
  const suffix = suffixOf()
  const fx = await seed(rig, suffix, { allocatedAt: noonDaysAgo(4), invoice: { mode: 'submitted', docDay: ymd(noonDaysAgo(4)), syncedAt: new Date(Date.now() - 4 * DAY) } })
  fixtures.push(fx)
  assert.deepEqual((await rig.runDailyBatchSync()).errors, [])
  await settleBatchJournals(rig, suffix)
  await cancelOrder(rig, fx.orderId, { automated: true })
  await voidInvoice(rig, suffix)
  return fx
}

test('allocated reversal inbox: a second night\'s refusal REOPENS the same unwind row (one per order), and the later queue clears it', { skip }, async () => {
  const rig = await openRig()
  const fixtures: Fixture[] = []
  try {
    const fx = await cancelledUnwindOwed(rig, fixtures)
    await rig.db.setting.deleteMany({ where: { key: 'plugin_xero_enabled' } })
    assert.equal((await rig.runDailyBatchSync()).errors.filter((e) => /Group A1 Allocated reversal: order/.test(e)).length, 1)
    assert.deepEqual(await refuseReversal(rig, fx.orderId, 'allocation_reversal_unwind', true), { recorded: true })
    const first = await reversalRefusals(rig, fx.orderId)
    assert.equal(first.length, 1)
    assert.equal(first[0].scope, 'reversal-unwind')
    assert.equal(first[0].kind, 'allocation_reversal_unwind')

    assert.equal((await rig.runDailyBatchSync()).errors.filter((e) => /Group A1 Allocated reversal: order/.test(e)).length, 1)
    await refuseReversal(rig, fx.orderId, 'allocation_reversal_unwind', true)
    const second = await reversalRefusals(rig, fx.orderId)
    assert.equal(second.length, 1, 'the second night reopens the same inbox row')
    assert.equal(second[0].id, first[0].id)
    assert.equal(second[0].refusedCount, 2)
    assert.equal(second[0].resolvedAt, null)

    await rig.db.setting.upsert({ where: { key: 'plugin_xero_enabled' }, create: { key: 'plugin_xero_enabled', value: 'true' }, update: { value: 'true' } })
    assert.deepEqual((await rig.runDailyBatchSync()).errors, [])
    const cleared = await reversalRefusals(rig, fx.orderId)
    assert.equal(cleared.length, 1)
    assert.equal(cleared[0].resolution, 'queued', 'the retry that queued the reversal cleared the row')
    assert.ok(cleared[0].resolvedAt)
  } finally {
    await clean(rig, fixtures)
    await close(rig)
  }
})

test('allocated reversal inbox: the unwind row clears when the retry finds NOTHING OPEN (the debit was relieved some other way)', { skip }, async () => {
  const rig = await openRig()
  const fixtures: Fixture[] = []
  try {
    const fx = await cancelledUnwindOwed(rig, fixtures)
    await refuseReversal(rig, fx.orderId, 'allocation_reversal_unwind', true)
    assert.equal((await reversalRefusals(rig, fx.orderId))[0].resolvedAt, null, 'PRECONDITION: the row is open')
    // Relieved otherwise: the whole of A2's 40 is recorded as reversed.
    await rig.db.salesOrder.update({ where: { id: fx.orderId }, data: { allocationReversalAmount: 40 } })
    const { lockSalesOrder, reverseOrphanedAllocationPosting } = await import('@/lib/domain/sales/allocation-service')
    const outcome = await rig.appDb.$transaction(async (tx) => {
      await lockSalesOrder(tx as never, fx.orderId)
      return reverseOrphanedAllocationPosting(tx as never, fx.orderId, [], { why: 'test', retriedByUnwind: true })
    }, { timeout: 30_000 })
    assert.equal(outcome, 'nothing_open')
    const rows = await reversalRefusals(rig, fx.orderId)
    assert.equal(rows.length, 1)
    assert.ok(rows[0].resolvedAt, 'nothing_open clears the row')
    assert.equal(rows[0].resolution, 'queued')
  } finally {
    await clean(rig, fixtures)
    await close(rig)
  }
})

test('allocated reversal inbox: an INVOICE-basis trim\'s refused row clears when the order\'s whole-open reversal QUEUES or returns nothing_open; an unclaimed manual row clears too, a CLAIMED one never', { skip }, async () => {
  const rig = await openRig()
  const fixtures: Fixture[] = []
  try {
    const fx = await cancelledUnwindOwed(rig, fixtures)
    const { lockSalesOrder, reverseOrphanedAllocationPosting } = await import('@/lib/domain/sales/allocation-service')
    const wholeOpen = () => rig.appDb.$transaction(async (tx) => {
      await lockSalesOrder(tx as never, fx.orderId)
      return reverseOrphanedAllocationPosting(tx as never, fx.orderId, [], { why: 'test' })
    }, { timeout: 30_000 })

    await refuseReversal(rig, fx.orderId, 'allocation_reversal_trim', false)
    await refuseReversal(rig, fx.orderId, 'allocation_reversal_trim', false)
    await refuseReversal(rig, fx.orderId, 'allocation_reversal', false)
    await refuseReversal(rig, fx.orderId, 'allocation_reversal', false)
    const manual = (await reversalRefusals(rig, fx.orderId)).filter((r) => r.kind === 'allocation_reversal')
    await rig.db.accountingPostingRefusal.update({ where: { id: manual[0].id }, data: { handPostClaimedAt: new Date(), handPostClaimedBy: 'someone' } })
    const open = await reversalRefusals(rig, fx.orderId)
    assert.equal(open.length, 4, 'PRECONDITION: two trim rows (a token each), one claimed manual row and one unclaimed manual row')
    assert.equal(open.filter((r) => r.resolvedAt === null).length, 4)

    assert.equal(await wholeOpen(), 'reversed', 'the whole open debit is queued')
    const afterQueue = await reversalRefusals(rig, fx.orderId)
    assert.deepEqual(afterQueue.filter((r) => r.kind === 'allocation_reversal_trim').map((r) => r.resolution), ['queued', 'queued'], 'both trim rows cleared by the queue')
    assert.equal(afterQueue.find((r) => r.id === manual[0].id)?.resolvedAt, null, 'a row an operator claimed for a hand-post is never cleared')
    assert.equal(afterQueue.find((r) => r.id === manual[1].id)?.resolution, 'queued', 'the unclaimed manual row is covered by the whole-open reversal (any basis)')

    await refuseReversal(rig, fx.orderId, 'allocation_reversal_trim', false)
    assert.equal(await wholeOpen(), 'nothing_open', 'the debit is now fully reversed')
    const afterNothing = await reversalRefusals(rig, fx.orderId)
    assert.equal(afterNothing.filter((r) => r.kind === 'allocation_reversal_trim' && r.resolvedAt === null).length, 0, 'nothing_open clears the trim row')
    assert.equal(afterNothing.find((r) => r.id === manual[0].id)?.resolvedAt, null)
  } finally {
    await clean(rig, fixtures)
    await close(rig)
  }
})

test('allocated reversal inbox: the REAL nightly run clears the rows of an order that fails the open-debit pre-filter, as not_open, and leaves a claimed row', { skip }, async () => {
  const rig = await openRig()
  const fixtures: Fixture[] = []
  try {
    const fx = await cancelledUnwindOwed(rig, fixtures)
    assert.deepEqual((await rig.runDailyBatchSync()).errors, [], 'the unwind runs and the whole open debit is reversed')
    assert.equal(Number((await rig.db.salesOrder.findUniqueOrThrow({ where: { id: fx.orderId } })).allocationReversalAmount), 40)
    await refuseReversal(rig, fx.orderId, 'allocation_reversal_unwind', true)
    await refuseReversal(rig, fx.orderId, 'allocation_reversal_trim', false)
    await refuseReversal(rig, fx.orderId, 'allocation_reversal', false)
    const rows = await reversalRefusals(rig, fx.orderId)
    const claimed = rows.find((r) => r.kind === 'allocation_reversal')!
    await rig.db.accountingPostingRefusal.update({ where: { id: claimed.id }, data: { handPostClaimedAt: new Date(), handPostClaimedBy: 'someone' } })
    await refuseReversal(rig, fx.orderId, 'allocation_reversal', false)
    assert.equal((await reversalRefusals(rig, fx.orderId)).filter((r) => r.resolvedAt === null).length, 4, 'PRECONDITION: four open rows, the order has nothing open')

    assert.deepEqual((await rig.runDailyBatchSync()).errors, [])
    const after = await reversalRefusals(rig, fx.orderId)
    assert.equal(after.find((r) => r.id === claimed.id)?.resolvedAt, null, 'the claimed row stands')
    const cleared = after.filter((r) => r.id !== claimed.id)
    assert.equal(cleared.length, 3)
    assert.deepEqual(cleared.map((r) => r.resolution), ['not_open', 'not_open', 'not_open'], 'nothing was queued: the rows say the debit was not open')
  } finally {
    await clean(rig, fixtures)
    await close(rig)
  }
})

test('allocated reversal inbox: a FULL refund that credits the whole open Allocated residue clears the order\'s trim rows', { skip }, async () => {
  const rig = await openRig()
  const fixtures: Fixture[] = []
  try {
    await clean(rig, [])
    await setup(rig, { since: new Date(Date.now() - 10 * DAY) })
    const suffix = suffixOf()
    const fx = await seed(rig, suffix, { allocatedAt: noonDaysAgo(4), invoice: { mode: 'submitted', docDay: ymd(noonDaysAgo(4)), syncedAt: new Date(Date.now() - 4 * DAY) } })
    fixtures.push(fx)
    assert.deepEqual((await rig.runDailyBatchSync()).errors, [])
    await settleBatchJournals(rig, suffix)
    await rig.db.setting.upsert({ where: { key: 'plugin_xero_enabled' }, create: { key: 'plugin_xero_enabled', value: 'true' }, update: { value: 'true' } })
    await refuseReversal(rig, fx.orderId, 'allocation_reversal_trim', false)
    assert.equal((await reversalRefusals(rig, fx.orderId))[0].resolvedAt, null, 'PRECONDITION: the trim row is open')
    const refund = await rig.createSalesOrderRefund(rig.db, {
      orderId: fx.orderId,
      lines: [{ lineId: fx.lineId, productId: fx.productId, description: 'ib', qty: 4, totalBase: 400 }],
      reason: 'Full refund', creditNotePrefix: `IB${suffix.slice(0, 6)}f-`,
      accountingSettings, activeAccountingConnector: 'xero',
    })
    assert.equal(refund.success, true, `refund (${refund.success ? '' : refund.error})`)
    assert.equal((await rig.db.salesOrder.findUniqueOrThrow({ where: { id: fx.orderId } })).refundStatus, 'FULL', 'PRECONDITION: a full refund')
    const rows = await reversalRefusals(rig, fx.orderId)
    assert.equal(rows.length, 1)
    assert.ok(rows[0].resolvedAt, 'the full refund credited the whole open residue: the trim row is cleared')
    assert.equal(rows[0].resolution, 'refund_staged', 'cleared by the refund\'s staging, not by a queued reversal')
  } finally {
    await clean(rig, fixtures)
    await close(rig)
  }
})

// ---------------------------------------------------------------------------------------------------------------------------------
// A COMPLETED INVOICE-basis order whose re-allocation trim's reversal was refused: the nightly run retries it (owner ruling), capped and
// idempotent, and clears the row; plus the clear's follow-ups (activity line per manual row, 'refund_staged', refund/rollback keeps rows).
// ---------------------------------------------------------------------------------------------------------------------------------

/** A COMPLETED order deferred from its invoice: A2 debited 40, one shipment relieved 20, the other 20 is the refused trim's open pounds. */
async function completedWithOpenTrim(rig: Rig, fixtures: Fixture[], opts: { row: boolean; undispatched?: boolean }) {
  const { fx } = await partlyShippedInvoiceGone(rig, fixtures, 'invoice-stands')
  await rig.db.salesOrder.update({ where: { id: fx.orderId }, data: { status: 'COMPLETED' } })
  // The trim removed the 2 unshipped units from the order: nothing is left to ship (unless the test says units are still allocated).
  if (!opts.undispatched) await rig.db.orderAllocation.updateMany({ where: { orderId: fx.orderId }, data: { qty: 2 } })
  assert.equal((await rig.db.salesOrder.findUniqueOrThrow({ where: { id: fx.orderId } })).revenueDeferralBasis, 'INVOICE', 'PRECONDITION: deferred from its invoice')
  if (opts.row) await refuseReversal(rig, fx.orderId, 'allocation_reversal_trim', false)
  return fx
}
const reversalJournals = (rig: Rig, orderId: string) => rig.db.accountingSyncLog.count({ where: { type: 'ALLOCATION_REVERSAL', referenceType: 'SalesOrder', referenceId: orderId, status: { not: 'CANCELLED' } } })

test('completed-order trim retry: the nightly run reverses the refused trim of a COMPLETED INVOICE-basis order once, clears the row, and a second night adds nothing', { skip }, async () => {
  const rig = await openRig()
  const fixtures: Fixture[] = []
  try {
    const fx = await completedWithOpenTrim(rig, fixtures, { row: true })
    // Refused first (no active connector): reported by name, the row stands, nothing is credited.
    await rig.db.setting.deleteMany({ where: { key: 'plugin_xero_enabled' } })
    assert.equal((await rig.runDailyBatchSync()).errors.filter((e) => /Group A1 Allocated reversal: order/.test(e)).length, 1, 'the refused retry is reported')
    assert.equal(await reversalJournals(rig, fx.orderId), 0)
    assert.equal((await reversalRefusals(rig, fx.orderId)).filter((r) => r.resolvedAt === null).length >= 1, true, 'the trim row stands while refused')

    await rig.db.setting.upsert({ where: { key: 'plugin_xero_enabled' }, create: { key: 'plugin_xero_enabled', value: 'true' }, update: { value: 'true' } })
    assert.deepEqual((await rig.runDailyBatchSync()).errors, [])
    assert.equal(Number((await rig.db.salesOrder.findUniqueOrThrow({ where: { id: fx.orderId } })).allocationReversalAmount), 20, 'capped at what is open: the unshipped 2 x 10')
    assert.equal(await reversalJournals(rig, fx.orderId), 1)
    const all = await journals(rig)
    assertBalanced(all, 'completed trim retry')
    assert.equal(net(all, '1210'), 0, 'Allocated Inventory nets to zero')
    assert.equal((await reversalRefusals(rig, fx.orderId)).filter((r) => r.resolvedAt === null).length, 0, 'every trim row is cleared')

    assert.deepEqual((await rig.runDailyBatchSync()).errors, [])
    assert.equal(await reversalJournals(rig, fx.orderId), 1, 'idempotent: a second night credits nothing more')
    assert.equal(Number((await rig.db.salesOrder.findUniqueOrThrow({ where: { id: fx.orderId } })).allocationReversalAmount), 20)
  } finally {
    await clean(rig, fixtures)
    await close(rig)
  }
})

for (const status of ['DELIVERED'] as const) {
  test(`trim-row retry: a ${status} order of ANY revenue basis with an open trim-kind row is reversed once by the nightly run (capped), the row clears, a second night adds nothing`, { skip }, async () => {
    const rig = await openRig()
    const fixtures: Fixture[] = []
    try {
      const fx = await completedWithOpenTrim(rig, fixtures, { row: true })
      // Not an invoice-basis order any more, and no longer COMPLETED: only the trim-row branch can select it.
      await rig.db.salesOrder.update({ where: { id: fx.orderId }, data: { status, revenueDeferralBasis: null, revenueDeferralUnwoundAmount: null } })
      assert.deepEqual((await rig.runDailyBatchSync()).errors, [])
      assert.equal(Number((await rig.db.salesOrder.findUniqueOrThrow({ where: { id: fx.orderId } })).allocationReversalAmount), 20, 'capped at what is open')
      assert.equal(await reversalJournals(rig, fx.orderId), 1)
      const all = await journals(rig)
      assertBalanced(all, `${status} trim-row retry`)
      assert.equal(net(all, '1210'), 0, 'Allocated Inventory nets to zero')
      assert.equal((await reversalRefusals(rig, fx.orderId)).filter((r) => r.resolvedAt === null).length, 0, 'the row is cleared')
      assert.deepEqual((await rig.runDailyBatchSync()).errors, [])
      assert.equal(await reversalJournals(rig, fx.orderId), 1, 'idempotent: no second credit')
    } finally {
      await clean(rig, fixtures)
      await close(rig)
    }
  })
}

test('trim-row retry: a CANCELLED non-INVOICE order is NOT selected (its cancel entry advises a hand-post, so no automatic reversal on top): nothing reversed, the row stands', { skip }, async () => {
  const rig = await openRig()
  const fixtures: Fixture[] = []
  try {
    const fx = await completedWithOpenTrim(rig, fixtures, { row: true })
    await rig.db.salesOrder.update({ where: { id: fx.orderId }, data: { status: 'CANCELLED', revenueDeferralBasis: null, revenueDeferralUnwoundAmount: null } })
    await rig.runDailyBatchSync()
    assert.equal(await reversalJournals(rig, fx.orderId), 0, 'nothing reversed automatically')
    assert.equal(Number((await rig.db.salesOrder.findUniqueOrThrow({ where: { id: fx.orderId } })).allocationReversalAmount ?? 0), 0)
    assert.equal((await reversalRefusals(rig, fx.orderId)).filter((r) => r.resolvedAt === null).length, 1, 'the row stands')
  } finally {
    await clean(rig, fixtures)
    await close(rig)
  }
})

test('trim-row retry: a DELIVERED order that still holds undispatched units WAITS (nothing reversed), like a COMPLETED one', { skip }, async () => {
  const rig = await openRig()
  const fixtures: Fixture[] = []
  try {
    const fx = await completedWithOpenTrim(rig, fixtures, { row: true, undispatched: true })
    await rig.db.salesOrder.update({ where: { id: fx.orderId }, data: { status: 'DELIVERED', revenueDeferralBasis: null } })
    const errors = (await rig.runDailyBatchSync()).errors
    assert.equal(errors.filter((e) => /still holds allocated units/.test(e)).length, 1, 'reported as waiting')
    assert.equal(await reversalJournals(rig, fx.orderId), 0, 'nothing reversed while units are left to ship')
  } finally {
    await clean(rig, fixtures)
    await close(rig)
  }
})

test('completed-order trim retry: a COMPLETED INVOICE-basis order WITHOUT an open trim row is left alone, and one whose row is claimed for a hand-post is never retried', { skip }, async () => {
  const rig = await openRig()
  const fixtures: Fixture[] = []
  try {
    const fx = await completedWithOpenTrim(rig, fixtures, { row: false })
    assert.deepEqual((await rig.runDailyBatchSync()).errors, [])
    assert.equal(await reversalJournals(rig, fx.orderId), 0, 'no row, no retry: an ordinary completed order is the shipments\' business')
    await refuseReversal(rig, fx.orderId, 'allocation_reversal', false)
    const [manual] = await reversalRefusals(rig, fx.orderId)
    await rig.db.accountingPostingRefusal.update({ where: { id: manual.id }, data: { handPostClaimedAt: new Date(), handPostClaimedBy: 'someone' } })
    assert.deepEqual((await rig.runDailyBatchSync()).errors, [])
    assert.equal(await reversalJournals(rig, fx.orderId), 0, 'a manual (non-INVOICE kind) row is not a retry trigger')
  } finally {
    await clean(rig, fixtures)
    await close(rig)
  }
})

test('completed-order trim retry: a COMPLETED order whose open debit was relieved some other way has its trim row cleared as not_open, nothing credited', { skip }, async () => {
  const rig = await openRig()
  const fixtures: Fixture[] = []
  try {
    const fx = await completedWithOpenTrim(rig, fixtures, { row: true })
    await rig.db.salesOrder.update({ where: { id: fx.orderId }, data: { allocationReversalAmount: 20 } })
    assert.deepEqual((await rig.runDailyBatchSync()).errors, [])
    assert.equal(await reversalJournals(rig, fx.orderId), 0)
    const rows = await reversalRefusals(rig, fx.orderId)
    assert.deepEqual(rows.map((r) => r.resolution), ['not_open'])
  } finally {
    await clean(rig, fixtures)
    await close(rig)
  }
})

test('allocated reversal inbox LOW-b: the nightly not-open threshold matches the inner reversal (> 0): a one-penny residue is retried, not cleared as not_open', { skip }, async () => {
  const rig = await openRig()
  const fixtures: Fixture[] = []
  try {
    const fx = await cancelledUnwindOwed(rig, fixtures)
    assert.deepEqual((await rig.runDailyBatchSync()).errors, [])
    await rig.db.salesOrder.update({ where: { id: fx.orderId }, data: { allocationReversalAmount: 39.99 } })
    await refuseReversal(rig, fx.orderId, 'allocation_reversal_unwind', true)
    assert.deepEqual((await rig.runDailyBatchSync()).errors, [])
    assert.equal(Number((await rig.db.salesOrder.findUniqueOrThrow({ where: { id: fx.orderId } })).allocationReversalAmount), 40, 'the penny was reversed')
    assert.deepEqual((await reversalRefusals(rig, fx.orderId)).map((r) => r.resolution), ['queued'], 'cleared by a queue, not as not_open')
  } finally {
    await clean(rig, fixtures)
    await close(rig)
  }
})

test('allocated reversal inbox LOW-a: clearing an unclaimed MANUAL row writes an activity line naming it; a claimed row writes none', { skip }, async () => {
  const rig = await openRig()
  const fixtures: Fixture[] = []
  try {
    const fx = await cancelledUnwindOwed(rig, fixtures)
    const { clearOrderAllocatedReversalRefusals } = await import('@/lib/domain/accounting/posting-refusal-inbox')
    await refuseReversal(rig, fx.orderId, 'allocation_reversal', false)
    await refuseReversal(rig, fx.orderId, 'allocation_reversal', false)
    await refuseReversal(rig, fx.orderId, 'allocation_reversal_trim', false)
    const [claimed] = (await reversalRefusals(rig, fx.orderId)).filter((r) => r.kind === 'allocation_reversal')
    await rig.db.accountingPostingRefusal.update({ where: { id: claimed.id }, data: { handPostClaimedAt: new Date(), handPostClaimedBy: 'someone' } })
    await rig.appDb.$transaction(async (tx) => { await clearOrderAllocatedReversalRefusals(tx as never, fx.orderId) }, { timeout: 30_000 })
    const lines = await rig.db.activityLog.findMany({ where: { entityId: fx.orderId, action: 'allocation_reversal_manual_row_cleared' } })
    assert.equal(lines.length, 1, 'one line per manual row cleared: the claimed one is not cleared, the trim row is not manual')
    assert.match(lines[0].description, /hand|manual/i)
  } finally {
    await clean(rig, fixtures)
    await close(rig)
  }
})

test('allocated reversal inbox LOW-e: a clear inside a transaction that rolls back leaves the rows open', { skip }, async () => {
  const rig = await openRig()
  const fixtures: Fixture[] = []
  try {
    const fx = await cancelledUnwindOwed(rig, fixtures)
    const { clearOrderAllocatedReversalRefusals } = await import('@/lib/domain/accounting/posting-refusal-inbox')
    await refuseReversal(rig, fx.orderId, 'allocation_reversal_trim', false)
    await refuseReversal(rig, fx.orderId, 'allocation_reversal', false)
    await assert.rejects(rig.appDb.$transaction(async (tx) => {
      await clearOrderAllocatedReversalRefusals(tx as never, fx.orderId)
      throw new Error('boom')
    }, { timeout: 30_000 }), /boom/)
    assert.equal((await reversalRefusals(rig, fx.orderId)).filter((r) => r.resolvedAt === null).length, 2, 'both rows still open')
    assert.equal(await rig.db.activityLog.count({ where: { entityId: fx.orderId, action: 'allocation_reversal_manual_row_cleared' } }), 0, 'the audit line rolled back with the clear')
  } finally {
    await clean(rig, fixtures)
    await close(rig)
  }
})

test('allocated reversal inbox LOW-e/LOW-d: a PARTIAL refund keeps the trim row; a FULL refund with an unresolved basis keeps the rows', { skip }, async () => {
  const rig = await openRig()
  const fixtures: Fixture[] = []
  try {
    await clean(rig, [])
    await setup(rig, { since: new Date(Date.now() - 10 * DAY) })
    const suffix = suffixOf()
    const fx = await seed(rig, suffix, { allocatedAt: noonDaysAgo(4), invoice: { mode: 'submitted', docDay: ymd(noonDaysAgo(4)), syncedAt: new Date(Date.now() - 4 * DAY) } })
    fixtures.push(fx)
    assert.deepEqual((await rig.runDailyBatchSync()).errors, [])
    await settleBatchJournals(rig, suffix)
    await rig.db.setting.upsert({ where: { key: 'plugin_xero_enabled' }, create: { key: 'plugin_xero_enabled', value: 'true' }, update: { value: 'true' } })
    await refuseReversal(rig, fx.orderId, 'allocation_reversal_trim', false)
    const refund = (lines: number, total: number, tag: string) => rig.createSalesOrderRefund(rig.db, {
      orderId: fx.orderId,
      lines: [{ lineId: fx.lineId, productId: fx.productId, description: 'ib', qty: lines, totalBase: total }],
      reason: tag, creditNotePrefix: `IB${suffix.slice(0, 6)}${tag}-`,
      accountingSettings, activeAccountingConnector: 'xero',
    })
    const partial = await refund(1, 100, 'p')
    assert.equal(partial.success, true, `partial refund (${partial.success ? '' : partial.error})`)
    assert.equal((await rig.db.salesOrder.findUniqueOrThrow({ where: { id: fx.orderId } })).refundStatus, 'PARTIAL', 'PRECONDITION: partial')
    assert.equal((await reversalRefusals(rig, fx.orderId)).filter((r) => r.resolvedAt === null).length, 1, 'a partial refund keeps the row')

    // The A2 journal is no longer proved posted: the full refund cannot resolve its Allocated basis, credits nothing, and the rows stand.
    await rig.db.accountingSyncLog.updateMany({ where: { type: 'DAILY_BATCH_INVENTORY_ALLOC' }, data: { status: 'CANCELLED' } })
    await rig.db.salesOrderRefund.updateMany({ where: { orderId: fx.orderId }, data: { accountingRetryRequired: false } })
    const unresolved = await refund(3, 300, 'u')
    assert.equal(unresolved.success, true, `full refund (${unresolved.success ? '' : unresolved.error})`)
    assert.equal((await rig.db.salesOrder.findUniqueOrThrow({ where: { id: fx.orderId } })).refundStatus, 'FULL')
    const refunds = await rig.db.salesOrderRefund.findMany({ where: { orderId: fx.orderId }, orderBy: { createdAt: 'desc' } })
    assert.ok(refunds[0].allocationBasisUnresolved, 'PRECONDITION: the basis is unresolved')
    assert.equal((await reversalRefusals(rig, fx.orderId)).filter((r) => r.resolvedAt === null).length, 1, 'an unresolved basis credits nothing: the row stands')
  } finally {
    await clean(rig, fixtures)
    await close(rig)
  }
})

test('completed-order trim retry HIGH-1: a COMPLETED order with units still allocated and not dispatched is NOT reversed (it waits, reported); once they ship Allocated is credited exactly once overall', { skip }, async () => {
  const rig = await openRig()
  const fixtures: Fixture[] = []
  try {
    const fx = await completedWithOpenTrim(rig, fixtures, { row: true, undispatched: true })
    await rig.db.setting.upsert({ where: { key: 'plugin_xero_enabled' }, create: { key: 'plugin_xero_enabled', value: 'true' }, update: { value: 'true' } })
    const first = await rig.runDailyBatchSync()
    assert.equal(first.errors.filter((e) => /Group A1 Allocated reversal: order .*waits/.test(e)).length, 1, 'reported as waiting')
    assert.equal(await reversalJournals(rig, fx.orderId), 0, 'nothing reversed while units are still allocated')
    assert.equal(Number((await rig.db.salesOrder.findUniqueOrThrow({ where: { id: fx.orderId } })).allocationReversalAmount ?? 0), 0)
    assert.equal((await reversalRefusals(rig, fx.orderId)).filter((r) => r.resolvedAt === null).length, 1, 'the row stands')

    await fx.ship(2)
    // The night the shipment is dispatched, Group B stages its journal; the whole-open reversal refuses while a dispatched shipment is not yet journaled.
    await rig.runDailyBatchSync()
    assert.equal(await reversalJournals(rig, fx.orderId), 0, 'never reversed while the dispatch is unjournaled')
    await settleBatchJournals(rig, 'x')
    assert.deepEqual((await rig.runDailyBatchSync()).errors, [])
    assert.equal(await reversalJournals(rig, fx.orderId), 0, 'the dispatch relieved them: still no reversal')
    const all = await journals(rig)
    assertBalanced(all, 'completed undispatched')
    assert.equal(net(all, '1210'), 0, 'Allocated Inventory credited exactly once overall')
  } finally {
    await clean(rig, fixtures)
    await close(rig)
  }
})

test('completed-order trim retry: a stale PENDING draft makes the order wait, the wait does NOT use up the batch limit, and a cancelled order later in id order is still retried', { skip }, async () => {
  const rig = await openRig()
  const fixtures: Fixture[] = []
  const priorLimit = process.env.XERO_DAILY_BATCH_LIMIT
  try {
    // The completed order is created FIRST so it sorts ahead of the cancelled one (ids are cuids, ordered by creation). Until its trim row exists it is ignored.
    const suffixA = suffixOf()
    await clean(rig, [])
    await setup(rig, { since: new Date(Date.now() - 10 * DAY) })
    const stale = await seed(rig, suffixA, { allocatedAt: noonDaysAgo(6), invoice: null })
    fixtures.push(stale)
    const cancelled = await cancelledUnwindOwed(rig, fixtures)
    assert.ok(stale.orderId < cancelled.orderId, 'PRECONDITION: the waiting order sorts first')
    // The completed order: deferred from its invoice, A2 debit recorded, 2 units shipped, and a never-dispatched PENDING draft left behind.
    await stale.ship(2)
    await rig.db.salesOrder.update({ where: { id: stale.orderId }, data: { status: 'COMPLETED', revenueDeferralBasis: 'INVOICE', allocationBatchAmount: 40, inventoryAllocatedDate: new Date() } })
    await rig.db.shipment.create({ data: { orderId: stale.orderId, warehouseId: stale.mainId, status: 'PENDING', lines: { create: [{ lineId: stale.lineId, productId: stale.productId, qty: 2, costLayerSnapshot: [] }] } } })
    await refuseReversal(rig, stale.orderId, 'allocation_reversal_trim', false)

    process.env.XERO_DAILY_BATCH_LIMIT = '1'
    const run = await rig.runDailyBatchSync()
    assert.equal(run.errors.filter((e) => /Group A1 Allocated reversal: order .*waits/.test(e)).length, 1, 'the stale draft order is reported as waiting')
    assert.match(run.errors.find((e) => /waits/.test(e)) ?? '', /needs a person: the order still holds allocated units or an undispatched shipment/)
    assert.equal(await reversalJournals(rig, stale.orderId), 0, 'nothing reversed for the waiting order')
    assert.equal(Number((await rig.db.salesOrder.findUniqueOrThrow({ where: { id: cancelled.orderId } })).allocationReversalAmount), 40, 'the cancelled order behind it was still retried within the limit of 1')
    assert.equal(await reversalJournals(rig, cancelled.orderId), 1)
  } finally {
    if (priorLimit === undefined) delete process.env.XERO_DAILY_BATCH_LIMIT
    else process.env.XERO_DAILY_BATCH_LIMIT = priorLimit
    await clean(rig, fixtures)
    await close(rig)
  }
})

/** A COMPLETED invoice-deferred order: A2 debited 40 (journaled), 2 units shipped and journaled, 2 still allocated and reserved, a stale PENDING draft of those 2, the refused trim row open. */
async function staleCompleted(rig: Rig, fixtures: Fixture[]) {
  const { fx } = await partlyShippedInvoiceGone(rig, fixtures, 'invoice-stands')
  await rig.db.salesOrder.update({ where: { id: fx.orderId }, data: { status: 'COMPLETED' } })
  await rig.db.shipment.create({ data: { orderId: fx.orderId, warehouseId: fx.mainId, status: 'PENDING', lines: { create: [{ lineId: fx.lineId, productId: fx.productId, qty: 2, costLayerSnapshot: [] }] } } })
  await refuseReversal(rig, fx.orderId, 'allocation_reversal_trim', false)
  return fx
}
const waitsErrors = (errors: string[]) => errors.filter((e) => /Group A1 Allocated reversal: order .*waits/.test(e)).length

// The actions module is loaded once and keeps the first mock's binding, so the session it reads is one shared object that each run re-points.
const releaseSession = { user: { id: '', role: 'MANAGER' } }

/** Runs `fn` with the order-page release actions acting as a MANAGER (the role gate itself is pinned by the security tests). */
async function asManager<T>(rig: Rig, fn: (actions: typeof import('@/app/actions/allocation')) => Promise<T>): Promise<T> {
  const { mock } = await import('node:test')
  const realAuth = await import('@/lib/auth/server')
  const actor = await rig.db.user.create({ data: { email: `${suffixOf()}@release.test`, name: 'release tester', role: 'MANAGER', active: true, passwordHash: 'x' }, select: { id: true } })
  releaseSession.user.id = actor.id
  const mocked = mock.module('@/lib/auth/server', { namedExports: { ...realAuth, requireRole: async () => releaseSession } })
  const mockedCache = mock.module('next/cache', { namedExports: { revalidatePath: () => {}, revalidateTag: () => {}, unstable_cache: (fn2: unknown) => fn2 } })
  try {
    return await fn(await import('@/app/actions/allocation'))
  } finally {
    mocked.restore()
    mockedCache.restore()
    await rig.db.activityLog.deleteMany({ where: { userId: actor.id } })
    await rig.db.user.delete({ where: { id: actor.id } })
  }
}

/** The confirm is bound to the previewed plan, so the tests that are not about that bind it the way the dialog does: preview, then confirm with its fingerprint. */
async function releaseWithFreshPlan(actions: typeof import('@/app/actions/allocation'), orderId: string, reason: string, acknowledge = false) {
  const preview = await actions.getCompletedOrderLeftovers(orderId)
  return actions.releaseCompletedOrderLeftovers(orderId, reason, acknowledge, preview.success && preview.view ? preview.view.planFingerprint : '')
}

test('completed-order release action: a DELIVERED order with leftovers previews and releases like a COMPLETED one', { skip }, async () => {
  const rig = await openRig()
  const fixtures: Fixture[] = []
  try {
    const fx = await staleCompleted(rig, fixtures)
    await rig.db.salesOrder.update({ where: { id: fx.orderId }, data: { status: 'DELIVERED' } })
    await asManager(rig, async (actions) => {
      const preview = await actions.getCompletedOrderLeftovers(fx.orderId)
      assert.ok(preview.success && preview.view, 'the preview is available on a DELIVERED order')
      const done = await releaseWithFreshPlan(actions, fx.orderId, 'delivered order leftovers')
      assert.equal(done.success, true, done.error)
      assert.equal(await rig.db.activityLog.count({ where: { entityId: fx.orderId, action: 'completed_order_allocation_released' } }), 1, 'the release ran and was audited')
    })
  } finally {
    await clean(rig, fixtures)
    await close(rig)
  }
})

test('completed-order release action: the confirm is bound to the previewed plan; a change between preview and confirm refuses and changes nothing, an unchanged plan goes through', { skip }, async () => {
  const rig = await openRig()
  const fixtures: Fixture[] = []
  try {
    const fx = await staleCompleted(rig, fixtures)
    // A PACKED shipment of 1 unit: the dialog lists it as KEPT (allocation 4, 2 shipped + 1 packed = 3 committed; release 1) and the draft as deleted.
    const packed = await rig.db.shipment.create({ data: { orderId: fx.orderId, warehouseId: fx.mainId, status: 'PACKED', lines: { create: [{ lineId: fx.lineId, productId: fx.productId, qty: 1, costLayerSnapshot: [] }] } } })
    await asManager(rig, async (actions) => {
      const preview = await actions.getCompletedOrderLeftovers(fx.orderId)
      assert.ok(preview.success && preview.view)
      const stale = preview.view.planFingerprint
      assert.deepEqual(preview.view.plan.blockedShipments.map((b) => b.status), ['PACKED'])
      const same = await actions.getCompletedOrderLeftovers(fx.orderId)
      assert.ok(same.success && same.view)
      assert.equal(same.view.planFingerprint, stale, 'the fingerprint is stable for an unchanged order')

      // Between preview and confirm the packed shipment is reopened for repack: it becomes a draft the confirm would now delete.
      // (Applied directly: the real reopen refuses on an order that has a dispatched sibling shipment; this is the state it leaves.)
      await rig.db.shipment.update({ where: { id: packed.id }, data: { status: 'PENDING' } })
      const refused = await actions.releaseCompletedOrderLeftovers(fx.orderId, 'confirm after the order changed', false, stale)
      assert.equal(refused.success, false)
      assert.match(refused.error ?? '', /order changed since you opened this dialog/)
      assert.equal(await rig.db.shipment.count({ where: { orderId: fx.orderId, status: 'PENDING' } }), 2, 'both drafts are still there: nothing was deleted')
      assert.equal(Number((await rig.db.orderAllocation.findFirstOrThrow({ where: { orderId: fx.orderId } })).qty), 4, 'nothing was released')
      assert.equal(await rig.db.activityLog.count({ where: { entityId: fx.orderId, action: 'completed_order_allocation_released' } }), 0)
      // A missing fingerprint is refused the same way.
      const noFingerprint = await actions.releaseCompletedOrderLeftovers(fx.orderId, 'no fingerprint sent')
      assert.equal(noFingerprint.success, false)
      assert.match(noFingerprint.error ?? '', /order changed since you opened this dialog/)
      assert.equal(await rig.db.shipment.count({ where: { orderId: fx.orderId, status: 'PENDING' } }), 2, 'nothing was deleted')
      assert.equal(Number((await rig.db.orderAllocation.findFirstOrThrow({ where: { orderId: fx.orderId } })).qty), 4, 'nothing was released')

      // Reviewed again: the new plan goes through.
      const fresh = await actions.getCompletedOrderLeftovers(fx.orderId)
      assert.ok(fresh.success && fresh.view)
      assert.notEqual(fresh.view.planFingerprint, stale)
      const done = await actions.releaseCompletedOrderLeftovers(fx.orderId, 'confirmed after reviewing again', false, fresh.view.planFingerprint)
      assert.equal(done.success, true, JSON.stringify(done))
      assert.equal(done.discardedDraftCount, 2)
    })
  } finally {
    await clean(rig, fixtures)
    await close(rig)
  }
})

test('completed-order release action: stale draft + stale allocation (journaled shipment, A2 debit posted) -> release queues the reversal -> the nightly retry no longer waits and Allocated nets to zero exactly once', { skip }, async () => {
  const rig = await openRig()
  const fixtures: Fixture[] = []
  try {
    const fx = await staleCompleted(rig, fixtures)
    const before = await rig.runDailyBatchSync()
    assert.equal(waitsErrors(before.errors), 1, 'PRECONDITION: the retry waits')
    assert.equal(await reversalJournals(rig, fx.orderId), 0)

    await asManager(rig, async (actions) => {
      const preview = await actions.getCompletedOrderLeftovers(fx.orderId)
      assert.ok(preview.success && preview.view, 'the preview has something to show')
      assert.equal(preview.view.plan.drafts.length, 1)
      assert.equal(preview.view.plan.releases[0].releaseQty, '2')
      assert.equal(preview.view.plan.warehouseRefusal, null)

      assert.equal((await releaseWithFreshPlan(actions, fx.orderId, 'x')).success, false, 'a reason is required')
      const released = await releaseWithFreshPlan(actions, fx.orderId, 'stale draft left after partial dispatch')
      assert.equal(released.success, true, released.error)
      assert.equal(released.discardedDraftCount, 1)
      assert.equal(released.releasedQty, '2')

      const again = await releaseWithFreshPlan(actions, fx.orderId, 'repeat of the same release')
      assert.deepEqual([again.success, again.discardedDraftCount, again.releasedRowCount], [true, 0, 0], 'idempotent: nothing left, nothing written')
      assert.equal(await rig.db.activityLog.count({ where: { entityId: fx.orderId, action: 'completed_order_allocation_released' } }), 1, 'one audit row, none for the repeat')
      assert.equal(await rig.db.activityLog.count({ where: { entityId: fx.orderId, action: 'completed_order_drafts_discarded' } }), 1)
    })
    assert.equal(await rig.db.shipment.count({ where: { orderId: fx.orderId, status: 'PENDING' } }), 0, 'the draft is gone')
    assert.equal(Number((await rig.db.orderAllocation.findFirstOrThrow({ where: { orderId: fx.orderId } })).qty), 2, 'allocation is down to what shipped')
    assert.equal(await rig.db.shipment.count({ where: { orderId: fx.orderId, status: 'SHIPPED' } }), 1, 'the shipped shipment is untouched')
    assert.equal(Number((await rig.db.stockLevel.findFirstOrThrow({ where: { productId: fx.productId, warehouseId: fx.mainId } })).reservedQty), 0, 'the reservation went back')

    // THE MONEY PATH: the release itself raised the reversal of the released units' Allocated debit (2 x 10).
    const amountAfterRelease = Number((await rig.db.salesOrder.findUniqueOrThrow({ where: { id: fx.orderId } })).allocationReversalAmount ?? 0)
    const journalsAfterRelease = await reversalJournals(rig, fx.orderId)
    assert.equal(amountAfterRelease, 20, 'the release itself recorded the reversal of the 2 released units x 10')
    assert.equal(journalsAfterRelease, 1, 'and queued the ALLOCATION_REVERSAL journal')

    const after = await rig.runDailyBatchSync()
    assert.equal(waitsErrors(after.errors), 0, 'the retry no longer waits')
    assert.equal(Number((await rig.db.salesOrder.findUniqueOrThrow({ where: { id: fx.orderId } })).allocationReversalAmount), 20, 'exactly the 2 released units x 10 are reversed')
    assert.equal(await reversalJournals(rig, fx.orderId), 1, 'the nightly retry added no second reversal')
    const all = await journals(rig)
    assertBalanced(all, 'release then retry')
    assert.equal(net(all, '1210'), 0, 'Allocated Inventory nets to zero: the open debit is relieved exactly once')

    const night3 = await rig.runDailyBatchSync()
    assert.equal(waitsErrors(night3.errors), 0)
    assert.equal(await reversalJournals(rig, fx.orderId), 1, 'a further night credits nothing more')
    assert.equal(net(await journals(rig), '1210'), 0)
  } finally {
    await clean(rig, fixtures)
    await close(rig)
  }
})

test('completed-order release action: a warehouse order that may still pick goods refuses the WHOLE action (drafts and allocation); a finished one does not', { skip }, async () => {
  const rig = await openRig()
  const fixtures: Fixture[] = []
  try {
    const fx = await staleCompleted(rig, fixtures)
    const link = (state: string, extra: Record<string, unknown> = {}) => rig.db.wmsOrderPushLink.upsert({
      where: { orderId: fx.orderId },
      create: { orderId: fx.orderId, connector: 'mintsoft', state: state as never, ...extra },
      update: { state: state as never, externalOrderId: null, pushedAt: null, cancelledAt: null, attempts: 0, dispatchedCallFloor: 0, scopeDirtyAt: null, ...extra },
    })
    const untouched = async () => {
      assert.equal(await rig.db.shipment.count({ where: { orderId: fx.orderId, status: 'PENDING' } }), 1, 'the draft stays')
      assert.equal(Number((await rig.db.orderAllocation.findFirstOrThrow({ where: { orderId: fx.orderId } })).qty), 4, 'the allocation stays')
    }
    await asManager(rig, async (actions) => {
      // SYNCED, a warehouse order exists, nothing despatched through IMS: the warehouse can still pick it.
      await link('SYNCED', { externalOrderId: 'WX1', pushedAt: new Date(), attempts: 1 })
      let refused = await releaseWithFreshPlan(actions, fx.orderId, 'the warehouse still has it')
      assert.equal(refused.success, false)
      assert.match(refused.error ?? '', /could still pick goods/)
      await untouched()
      // A create in flight, and one of unknown outcome.
      await link('PENDING_CREATE', { attempts: 1, dispatchedCallFloor: 1 })
      refused = await releaseWithFreshPlan(actions, fx.orderId, 'in flight')
      assert.equal(refused.success, false)
      await untouched()
      await link('AMBIGUOUS_CREATE', { attempts: 1, dispatchedCallFloor: 1 })
      assert.equal((await releaseWithFreshPlan(actions, fx.orderId, 'ambiguous')).success, false)
      await untouched()
      const preview = await actions.getCompletedOrderLeftovers(fx.orderId)
      assert.ok(preview.success && preview.view && preview.view.plan.warehouseRefusal, 'the preview says why')

      // The warehouse order is finished (cancelled there): the release goes ahead.
      await link('CANCELLED', { externalOrderId: 'WX1', pushedAt: new Date(), attempts: 1, cancelledAt: new Date() })
      const done = await releaseWithFreshPlan(actions, fx.orderId, 'warehouse order cancelled')
      assert.equal(done.success, true, JSON.stringify(done))
      assert.equal(done.discardedDraftCount, 1)
      assert.equal(done.releasedQty, '2')
    })
    // The finished link was not re-opened by the release (no scope change is sent for goods that were never part of it).
    assert.equal((await rig.db.wmsOrderPushLink.findUniqueOrThrow({ where: { orderId: fx.orderId } })).scopeDirtyAt, null)
  } finally {
    await clean(rig, fixtures)
    await close(rig)
  }
})

test('completed-order release action: a PACKED shipment keeps its committed units (allocation behind it stays, the shipment is untouched) and the rest is released', { skip }, async () => {
  const rig = await openRig()
  const fixtures: Fixture[] = []
  try {
    const fx = await staleCompleted(rig, fixtures)
    await rig.db.shipment.deleteMany({ where: { orderId: fx.orderId, status: 'PENDING' } })
    const packed = await rig.db.shipment.create({ data: { orderId: fx.orderId, warehouseId: fx.mainId, status: 'PACKED', lines: { create: [{ lineId: fx.lineId, productId: fx.productId, qty: 1, costLayerSnapshot: [] }] } } })
    await asManager(rig, async (actions) => {
      const preview = await actions.getCompletedOrderLeftovers(fx.orderId)
      assert.ok(preview.success && preview.view)
      assert.deepEqual(preview.view.plan.blockedShipments.map((b) => b.status), ['PACKED'])
      assert.equal(preview.view.plan.releases[0].releaseQty, '1', '4 allocated, 3 committed (2 shipped + 1 packed)')
      const released = await releaseWithFreshPlan(actions, fx.orderId, 'one unit is stale, one is packed')
      assert.equal(released.success, true, JSON.stringify(released))
      assert.equal(released.releasedQty, '1')
    })
    assert.equal(Number((await rig.db.orderAllocation.findFirstOrThrow({ where: { orderId: fx.orderId } })).qty), 3, 'keeps everything committed, packed included')
    assert.equal((await rig.db.shipment.findUniqueOrThrow({ where: { id: packed.id } })).status, 'PACKED', 'the packed shipment is untouched')
    assert.equal(Number((await rig.db.stockLevel.findFirstOrThrow({ where: { productId: fx.productId, warehouseId: fx.mainId } })).reservedQty), 1, 'the packed unit stays reserved')
    assert.equal(waitsErrors((await rig.runDailyBatchSync()).errors), 1, 'the retry still waits on the packed shipment')
  } finally {
    await clean(rig, fixtures)
    await close(rig)
  }
})

test('completed-order release action: reservation drift refuses with a plain message and changes nothing, never taking another order\'s reservation', { skip }, async () => {
  const rig = await openRig()
  const fixtures: Fixture[] = []
  try {
    const fx = await staleCompleted(rig, fixtures)
    // Another open order holds 2 of the same product at the same warehouse; the aggregate (2) covers only one of the two holders: drift.
    const other = await rig.db.salesOrder.create({
      data: {
        orderNumber: `IBO-${suffixOf().slice(0, 8)}`, status: 'ALLOCATED', currency: 'GBP', fxRateToBase: 1,
        subtotalForeign: 200, totalForeign: 200, subtotalBase: 200, taxBase: 0, totalBase: 200,
        lines: { create: [{ productId: fx.productId, description: 'other', qty: 2, unitPriceForeign: 100, unitPriceBase: 100, taxForeign: 0, taxBase: 0, totalForeign: 200, totalBase: 200 }] },
      },
      select: { id: true, lines: { select: { id: true } } },
    })
    await rig.db.orderAllocation.create({ data: { orderId: other.id, lineId: other.lines[0].id, productId: fx.productId, warehouseId: fx.mainId, qty: 2 } })
    try {
      await asManager(rig, async (actions) => {
        const refused = await releaseWithFreshPlan(actions, fx.orderId, 'drift check')
        assert.equal(refused.success, false)
        assert.match(refused.error ?? '', /would take stock they rely on/)
        assert.match(refused.error ?? '', /engineer must correct/)
        assert.doesNotMatch(refused.error ?? '', /o3d-/)
        assert.match(refused.error ?? '', /Nothing was changed/)
      })
      assert.equal(await rig.db.shipment.count({ where: { orderId: fx.orderId, status: 'PENDING' } }), 1, 'the draft stays')
      assert.equal(Number((await rig.db.orderAllocation.findFirstOrThrow({ where: { orderId: fx.orderId } })).qty), 4)
      assert.equal(Number((await rig.db.stockLevel.findFirstOrThrow({ where: { productId: fx.productId, warehouseId: fx.mainId } })).reservedQty), 2, 'the reservation is exactly as it was')
    } finally {
      await rig.db.orderAllocation.deleteMany({ where: { orderId: other.id } })
      await rig.db.salesOrderLine.deleteMany({ where: { orderId: other.id } })
      await rig.db.salesOrder.delete({ where: { id: other.id } })
    }
  } finally {
    await clean(rig, fixtures)
    await close(rig)
  }
})

test('completed-order release action: a SYNCED link dirtied by a REAL despatch is finished once everything sent is despatched; a pending amend still refuses', { skip }, async () => {
  const rig = await openRig()
  const fixtures: Fixture[] = []
  try {
    const fx = await staleCompleted(rig, fixtures)
    // The stale draft (2 units) becomes a PACKED shipment of 1 unit that is then DESPATCHED for real; 1 unit stays stale.
    await rig.db.shipment.deleteMany({ where: { orderId: fx.orderId, status: 'PENDING' } })
    const packed = await rig.db.shipment.create({ data: { orderId: fx.orderId, warehouseId: fx.mainId, status: 'PACKED', lines: { create: [{ lineId: fx.lineId, productId: fx.productId, qty: 1, costLayerSnapshot: [] }] } } })
    await rig.db.shipment.create({ data: { orderId: fx.orderId, warehouseId: fx.mainId, status: 'PENDING', lines: { create: [{ lineId: fx.lineId, productId: fx.productId, qty: 1, costLayerSnapshot: [] }] } } })
    await rig.db.stockLevel.updateMany({ where: { productId: fx.productId, warehouseId: fx.mainId }, data: { quantity: 3, reservedQty: 2 } })
    const link = await rig.db.wmsOrderPushLink.create({ data: { orderId: fx.orderId, connector: 'mintsoft', state: 'SYNCED' as never, externalOrderId: 'WX9', pushedAt: new Date(), attempts: 1, scopeDirtyAt: null, sentLineSkus: { [fx.lineId]: { own: 'S', sent: 'S', qty: 3 } } } })
    const { transitionShipmentStatus } = await import('@/lib/domain/sales/shipment-service')
    const shipped = await transitionShipmentStatus(rig.appDb as never, { shipmentId: packed.id, targetStatus: 'SHIPPED' })
    assert.ok(shipped, 'the despatch went through')
    assert.notEqual((await rig.db.wmsOrderPushLink.findUniqueOrThrow({ where: { id: link.id } })).scopeDirtyAt, null, 'PRECONDITION: the real despatch marked the link dirty')
    // The warehouse's own despatch record covers all 3 units sent (the 2 shipped earlier and this one).
    const shippedIds = (await rig.db.shipment.findMany({ where: { orderId: fx.orderId, status: 'SHIPPED' }, select: { id: true } })).map((row) => row.id)
    await rig.db.wmsDespatchApplication.create({ data: { linkId: link.id, scopeVersion: 0, idempotencyKey: `k-${suffixOf()}`, shipmentIds: shippedIds, externalOrderId: 'WX9' } })

    await asManager(rig, async (actions) => {
      // An amend lease still live: an amend or push is in flight, so the warehouse picture may still change.
      await rig.db.wmsOrderPushLink.update({ where: { id: link.id }, data: { amendLeaseOwner: 'tok', amendLeaseExpiresAt: new Date(Date.now() + 10 * 60_000) } })
      let refused = await releaseWithFreshPlan(actions, fx.orderId, 'amend in flight')
      assert.equal(refused.success, false)
      assert.match(refused.error ?? '', /could still pick goods/)
      assert.equal(await rig.db.shipment.count({ where: { orderId: fx.orderId, status: 'PENDING' } }), 1, 'nothing changed')
      // An amend of unknown outcome.
      await rig.db.wmsOrderPushLink.update({ where: { id: link.id }, data: { amendLeaseOwner: null, amendLeaseExpiresAt: null, lineSnapshotUnsafeAt: new Date(), lineSnapshotToken: 'tok' } })
      refused = await releaseWithFreshPlan(actions, fx.orderId, 'amend unknown')
      assert.equal(refused.success, false)
      // Nothing pending: the dirty mark left by the despatch means nothing on a completed, non-mixed link.
      await rig.db.wmsOrderPushLink.update({ where: { id: link.id }, data: { lineSnapshotUnsafeAt: null, lineSnapshotToken: null } })
      const done = await releaseWithFreshPlan(actions, fx.orderId, 'warehouse order fully despatched')
      assert.equal(done.success, true, JSON.stringify(done))
      assert.equal(done.discardedDraftCount, 1)
      assert.equal(done.releasedQty, '1')
    })
  } finally {
    await clean(rig, fixtures)
    await close(rig)
  }
})

test('completed-order release action: no IMS link while warehouse writes are held needs the operator acknowledgement, recorded with the reason; it never overrides a link-state refusal', { skip }, async () => {
  const rig = await openRig()
  const fixtures: Fixture[] = []
  try {
    const fx = await staleCompleted(rig, fixtures)
    await rig.db.shipmentLine.updateMany({ where: { shipment: { orderId: fx.orderId, status: 'PENDING' } }, data: { qty: 2 } })
    await rig.db.outboundShadowWrite.create({ data: { destination: 'mintsoft', operation: 'order.create', subjectType: 'SalesOrder', subjectId: fx.orderId, payloadDigest: 'a'.repeat(64), reason: 'held', owner: 'plugin', phase: 'P1', grantState: 'none' } })
    await asManager(rig, async (actions) => {
      const preview = await actions.getCompletedOrderLeftovers(fx.orderId)
      assert.ok(preview.success && preview.view && preview.view.plan.warehouseAcknowledgeable, 'the preview offers the acknowledgement')
      const refused = await releaseWithFreshPlan(actions, fx.orderId, 'no acknowledgement given')
      assert.equal(refused.success, false)
      assert.match(refused.error ?? '', /Check the warehouse system/)
      assert.equal(await rig.db.shipment.count({ where: { orderId: fx.orderId, status: 'PENDING' } }), 1, 'nothing changed')

      // An IMS link state refusal is never overridden by the acknowledgement.
      await rig.db.wmsOrderPushLink.create({ data: { orderId: fx.orderId, connector: 'mintsoft', state: 'SYNCED' as never, externalOrderId: 'WX7', pushedAt: new Date(), attempts: 1 } })
      const stillRefused = await releaseWithFreshPlan(actions, fx.orderId, 'acknowledged but the link says open', true)
      assert.equal(stillRefused.success, false)
      assert.match(stillRefused.error ?? '', /could still pick goods/)
      await rig.db.wmsOrderPushLink.delete({ where: { orderId: fx.orderId } })

      const done = await releaseWithFreshPlan(actions, fx.orderId, 'checked in the warehouse system', true)
      assert.equal(done.success, true, JSON.stringify(done))
      const audit = await rig.db.activityLog.findFirstOrThrow({ where: { entityId: fx.orderId, action: 'completed_order_allocation_released' } })
      assert.match(audit.description, /checked in the warehouse system/)
      assert.match(audit.description, /I have checked the warehouse system/)
      assert.equal((audit.metadata as { warehouseCheckedAcknowledged?: boolean }).warehouseCheckedAcknowledged, true)
    })
    await rig.db.outboundShadowWrite.deleteMany({ where: { subjectId: fx.orderId } })
  } finally {
    await clean(rig, fixtures)
    await close(rig)
  }
})

test('completed-order release action: drift check also protects this order\'s own kept (packed) holding', { skip }, async () => {
  const rig = await openRig()
  const fixtures: Fixture[] = []
  try {
    const fx = await staleCompleted(rig, fixtures)
    await rig.db.shipment.deleteMany({ where: { orderId: fx.orderId, status: 'PENDING' } })
    await rig.db.shipment.create({ data: { orderId: fx.orderId, warehouseId: fx.mainId, status: 'PACKED', lines: { create: [{ lineId: fx.lineId, productId: fx.productId, qty: 1, costLayerSnapshot: [] }] } } })
    // 4 allocated, 2 shipped, 1 packed: the release frees 1 and the packed unit must stay reserved, but the aggregate holds only 1.
    await rig.db.stockLevel.updateMany({ where: { productId: fx.productId, warehouseId: fx.mainId }, data: { reservedQty: 1 } })
    await asManager(rig, async (actions) => {
      const refused = await releaseWithFreshPlan(actions, fx.orderId, 'packed unit must stay reserved')
      assert.equal(refused.success, false)
      assert.match(refused.error ?? '', /picked or packed units/)
    })
    assert.equal(Number((await rig.db.orderAllocation.findFirstOrThrow({ where: { orderId: fx.orderId } })).qty), 4)
    assert.equal(Number((await rig.db.stockLevel.findFirstOrThrow({ where: { productId: fx.productId, warehouseId: fx.mainId } })).reservedQty), 1)
  } finally {
    await clean(rig, fixtures)
    await close(rig)
  }
})

/** What a release leaves behind, for comparing two runs of the same fixture. */
async function releaseOutcome(rig: Rig, fx: Fixture) {
  const credits = (await rig.db.accountingSyncLog.findMany({ where: { type: 'ALLOCATION_REVERSAL', referenceType: 'SalesOrder', referenceId: fx.orderId, status: { not: 'CANCELLED' } } }))
    .map((row) => ((row.payload as { lines: Array<{ accountCode: string; credit?: number }> }).lines.find((line) => line.credit != null)?.credit ?? 0))
  return {
    allocations: (await rig.db.orderAllocation.findMany({ where: { orderId: fx.orderId }, orderBy: { id: 'asc' } })).map((row) => Number(row.qty)),
    reservedQty: Number((await rig.db.stockLevel.findFirstOrThrow({ where: { productId: fx.productId, warehouseId: fx.mainId } })).reservedQty),
    reversalAmount: Number((await rig.db.salesOrder.findUniqueOrThrow({ where: { id: fx.orderId } })).allocationReversalAmount ?? 0),
    reversalCredits: credits,
    drafts: await rig.db.shipment.count({ where: { orderId: fx.orderId, status: 'PENDING' } }),
    shipped: await rig.db.shipment.count({ where: { orderId: fx.orderId, status: 'SHIPPED' } }),
  }
}

test('completed-order release action = the shared refund trim (no demand) with accounting reversal: same fixture, same reservation, rows and reversal; the refund option stays out of the books', { skip }, async () => {
  const rig = await openRig()
  const fixtures: Fixture[] = []
  try {
    const { lockSalesOrder, trimUnshippedAllocationsForRefundTx } = await import('@/lib/domain/sales/allocation-service')
    const trimDirect = (orderId: string, reverseAccounting: boolean) => rig.appDb.$transaction(async (tx) => {
      await lockSalesOrder(tx as never, orderId)
      return trimUnshippedAllocationsForRefundTx(tx as never, { orderId, noDemand: true, userId: null, reverseAccounting, markWmsDirty: false, perRowFloor: true })
    }, { timeout: 30_000 })

    // Run 1: the operator action on the stale-completed fixture.
    const first = await staleCompleted(rig, fixtures)
    let viaAction: Awaited<ReturnType<typeof releaseOutcome>> | null = null
    await asManager(rig, async (actions) => {
      const released = await releaseWithFreshPlan(actions, first.orderId, 'equivalence: through the action')
      assert.equal(released.success, true, JSON.stringify(released))
      viaAction = await releaseOutcome(rig, first)
    })
    assert.deepEqual(viaAction, { allocations: [2], reservedQty: 0, reversalAmount: 20, reversalCredits: [20], drafts: 0, shipped: 1 })
    await clean(rig, fixtures)
    fixtures.length = 0

    // Run 2: the identical fixture, the shared trim called directly with the options the action uses.
    const second = await staleCompleted(rig, fixtures)
    await trimDirect(second.orderId, true)
    assert.deepEqual(await releaseOutcome(rig, second), viaAction, 'the action and the shared trim leave the order, the reservation and the reversal identical')
    await clean(rig, fixtures)
    fixtures.length = 0

    // Run 3: the refund's use of the same trim (no accounting option): the SAME rows and reservation, and the books untouched (the refund's own reversal owns them).
    const third = await staleCompleted(rig, fixtures)
    await trimDirect(third.orderId, false)
    const refundShaped = await releaseOutcome(rig, third)
    assert.deepEqual({ ...refundShaped, reversalAmount: 0, reversalCredits: [] }, { ...(viaAction as object), reversalAmount: 0, reversalCredits: [] })
    assert.equal(refundShaped.reversalAmount, 0)
    assert.deepEqual(refundShaped.reversalCredits, [])
  } finally {
    await clean(rig, fixtures)
    await close(rig)
  }
})

test('completed-order release action releases every row the old per-row action did: a sibling row of a component the line does not name, is not skipped', { skip }, async () => {
  const rig = await openRig()
  const fixtures: Fixture[] = []
  try {
    const fx = await staleCompleted(rig, fixtures)
    // Stale-pin shape: a sibling row for a product the (simple) line's recipe does not name, in another warehouse, still holding 1 reserved unit.
    // The per-warehouse over-shipment that pooling mishandles cannot be written through the integrity check, so it is pinned in the planner unit test.
    const sibling = await rig.db.product.create({ data: { sku: `IBX-${suffixOf()}`, name: 'stale pin', type: 'SIMPLE' }, select: { id: true } })
    const other = await rig.db.warehouse.create({ data: { code: `IW${suffixOf().slice(0, 8)}`, name: 'ib other' }, select: { id: true } })
    await rig.db.orderAllocation.create({ data: { orderId: fx.orderId, lineId: fx.lineId, productId: sibling.id, warehouseId: other.id, qty: 1 } })
    await rig.db.stockLevel.create({ data: { productId: sibling.id, warehouseId: other.id, quantity: 1, reservedQty: 1 } })
    await asManager(rig, async (actions) => {
      const preview = await actions.getCompletedOrderLeftovers(fx.orderId)
      assert.ok(preview.success && preview.view)
      // The OLD per-row plan (allocated less committed per row): the main row (2) and the sibling row (1), the over-shipped row nothing. Hard-coded from that arithmetic, not from the shared planner.
      assert.deepEqual(preview.view.plan.releases.map((r) => [r.warehouseId, r.productId, r.releaseQty]), [[fx.mainId, fx.productId, '2'], [other.id, sibling.id, '1']])
      const released = await releaseWithFreshPlan(actions, fx.orderId, 'old per-row result on a stale-pin and multi-warehouse order')
      assert.equal(released.success, true, JSON.stringify(released))
      assert.equal(released.releasedQty, '3')
      const again = await actions.getCompletedOrderLeftovers(fx.orderId)
      assert.ok(again.success && again.view === null, 'nothing is left to release, so the nightly wait rule has nothing to wait on')
    })
    const rows = await rig.db.orderAllocation.findMany({ where: { orderId: fx.orderId }, select: { productId: true, warehouseId: true, qty: true } })
    const qtyAt = (productId: string, warehouseId: string) => Number(rows.find((r) => r.productId === productId && r.warehouseId === warehouseId)?.qty)
    assert.equal(qtyAt(fx.productId, fx.mainId), 2)
    assert.equal(rows.some((r) => r.productId === sibling.id), false, 'the stale-pin sibling row was released, not skipped')
    assert.equal(Number((await rig.db.stockLevel.findFirstOrThrow({ where: { productId: fx.productId, warehouseId: fx.mainId } })).reservedQty), 0)
    assert.equal(Number((await rig.db.salesOrder.findUniqueOrThrow({ where: { id: fx.orderId } })).allocationReversalAmount ?? 0), 20, 'reversal = 2 released units x 10, as the old action posted')
    // Equivalence with the refund trim stays pinned where the two planners agree (the single-row fixture above).
    await rig.db.orderAllocation.deleteMany({ where: { orderId: fx.orderId, warehouseId: other.id } })
  } finally {
    await clean(rig, fixtures)
    await close(rig)
  }
})

test('completed-order release action: a link with NO record of the lines sent is refused with a plain message that names what to check; the acknowledgement does not override it', { skip }, async () => {
  const rig = await openRig()
  const fixtures: Fixture[] = []
  try {
    const fx = await staleCompleted(rig, fixtures)
    await rig.db.wmsOrderPushLink.create({ data: { orderId: fx.orderId, connector: 'mintsoft', state: 'SYNCED' as never, externalOrderId: 'WX-OLD', pushedAt: new Date(), attempts: 1 } })
    await asManager(rig, async (actions) => {
      for (const acknowledge of [false, true]) {
        const refused = await releaseWithFreshPlan(actions, fx.orderId, 'link made before the sent record existed', acknowledge)
        assert.equal(refused.success, false)
        assert.match(refused.error ?? '', /no record of which lines were sent/)
        assert.match(refused.error ?? '', /Check in the warehouse system/)
        assert.match(refused.error ?? '', /ask an engineer/)
        assert.doesNotMatch(refused.error ?? '', /o3d-/)
      }
      const preview = await actions.getCompletedOrderLeftovers(fx.orderId)
      assert.ok(preview.success && preview.view && preview.view.plan.warehouseRefusal && !preview.view.plan.warehouseAcknowledgeable)
    })
    assert.equal(await rig.db.shipment.count({ where: { orderId: fx.orderId, status: 'PENDING' } }), 1, 'nothing changed')
    assert.equal(Number((await rig.db.orderAllocation.findFirstOrThrow({ where: { orderId: fx.orderId } })).qty), 4)
  } finally {
    await clean(rig, fixtures)
    await close(rig)
  }
})

test('completed-order trim retry LOW-1: allocated vs shipped is keyed by (line, product, warehouse): a sibling component shipped over its allocation does not hide a scope still holding units', { skip }, async () => {
  const rig = await openRig()
  const fixtures: Fixture[] = []
  try {
    const fx = await completedWithOpenTrim(rig, fixtures, { row: true })
    // Scope 1 (line, product, main): allocated 2, only 1 dispatched. Scope 2 (the same line, a sibling product in another warehouse): allocated 1, 2 dispatched.
    // Summed per line that is 3 allocated against 3 dispatched and nothing seems left; per scope, scope 1 still holds a unit.
    await rig.db.shipmentLine.updateMany({ where: { shipment: { orderId: fx.orderId } }, data: { qty: 1 } })
    const sibling = await rig.db.product.create({ data: { sku: `IBS-${suffixOf()}`, name: 'sibling', type: 'SIMPLE' }, select: { id: true } })
    const other = await rig.db.warehouse.create({ data: { code: `IO${suffixOf().slice(0, 8)}`, name: 'ib other' }, select: { id: true } })
    await rig.db.orderAllocation.create({ data: { orderId: fx.orderId, lineId: fx.lineId, productId: sibling.id, warehouseId: other.id, qty: 1 } })
    await rig.db.shipment.create({ data: { orderId: fx.orderId, warehouseId: other.id, status: 'SHIPPED', shippedAt: new Date(), lines: { create: [{ lineId: fx.lineId, productId: sibling.id, qty: 2, costLayerSnapshot: [] }] } } })
    await rig.db.setting.upsert({ where: { key: 'plugin_xero_enabled' }, create: { key: 'plugin_xero_enabled', value: 'true' }, update: { value: 'true' } })

    const run = await rig.runDailyBatchSync()
    assert.equal(run.errors.filter((e) => /Group A1 Allocated reversal: order .*waits/.test(e)).length, 1, 'waits: scope 1 still holds an allocated unit')
    assert.equal(await reversalJournals(rig, fx.orderId), 0, 'nothing reversed')
    assert.equal(Number((await rig.db.salesOrder.findUniqueOrThrow({ where: { id: fx.orderId } })).allocationReversalAmount ?? 0), 0)
  } finally {
    await clean(rig, fixtures)
    await close(rig)
  }
})
