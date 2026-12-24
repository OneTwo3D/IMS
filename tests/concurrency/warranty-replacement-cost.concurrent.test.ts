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
async function seed(rig: Rig, suffix: string, opts: { withPaidLine: boolean; stamp: boolean; sameSku?: boolean; paidShipping?: boolean }) {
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
  const paid = opts.withPaidLine ? (opts.sameSku ? { ...warranty } : await mk('B', '7', 1)) : null
  const order = await db.salesOrder.create({
    data: {
      orderNumber: `W-${suffix.slice(0, 8)}`, status: 'ALLOCATED', currency: 'GBP', fxRateToBase: D('1'),
      subtotalForeign: D(opts.withPaidLine || opts.paidShipping ? 50 : 0), totalForeign: D(opts.withPaidLine || opts.paidShipping ? 50 : 0), subtotalBase: D(opts.withPaidLine || opts.paidShipping ? 50 : 0), taxBase: D('0'), totalBase: D(opts.withPaidLine || opts.paidShipping ? 50 : 0),
      accountingInvoiceId: `INV-${suffix}`,
      lines: {
        create: [
          { productId: warranty.productId, description: 'warranty', qty: D(2), unitPriceForeign: D('100'), unitPriceBase: D('100'), discountAmount: D(200), couponDiscountAmount: D(200), taxForeign: D('0'), taxBase: D('0'), totalForeign: D('0'), totalBase: D('0'), warrantyReplacement: opts.stamp },
          ...(paid ? [{ productId: paid.productId, description: 'paid', qty: D(1), unitPriceForeign: D('50'), unitPriceBase: D('50'), taxForeign: D('0'), taxBase: D('0'), totalForeign: D(50), totalBase: D(50) }] : []),
        ],
      },
    },
    select: { id: true, lines: { select: { id: true, productId: true, description: true } } },
  })
  const warrantyLineId = order.lines.find((l) => l.description === 'warranty')!.id
  const paidLineId = order.lines.find((l) => l.description === 'paid')?.id ?? null
  const shipment = await db.shipment.create({
    data: {
      orderId: order.id, warehouseId: main.id, status: 'SHIPPED', shippedAt: new Date(), createdAt: new Date(Date.now() - 60_000),
      lines: {
        create: [
          { lineId: warrantyLineId, productId: warranty.productId, qty: D(2), costLayerSnapshot: [{ costLayerId: warranty.layerId, qty: '2', unitCostBase: '10' }] },
          ...(paid ? [{ lineId: paidLineId!, productId: paid.productId, qty: D(1), costLayerSnapshot: [{ costLayerId: paid.layerId, qty: '1', unitCostBase: opts.sameSku ? '10' : '7' }] }] : []),
        ],
      },
    },
    select: { id: true },
  })
  return { orderId: order.id, mainId: main.id, returnsId: returns.id, warranty, paid, warrantyLineId, paidLineId, shipmentId: shipment.id }
}
type Fixture = Awaited<ReturnType<typeof seed>>

async function clean(rig: Rig, fx: Fixture | undefined) {
  const { db } = rig
  await db.accountingSyncLog.deleteMany({ where: { referenceType: { in: ['ReturnExpectation', 'SalesOrderRefund'] } } }).catch(() => {})
  await db.accountingSyncLog.deleteMany({ where: { type: { in: ['DAILY_BATCH_REVENUE_DEFERRAL', 'DAILY_BATCH_INVENTORY_ALLOC', 'DAILY_BATCH_GROUP_B', 'DAILY_BATCH_INVENTORY_RECONCILIATION', 'DAILY_BATCH_COGS_RECONCILIATION', 'DAILY_BATCH_TRANSIT_RECONCILIATION'] } } }).catch(() => {})
  await db.cogsSubledgerMovement.deleteMany({ where: { OR: [{ idempotencyKey: { startsWith: 'dispatch:' } }, { idempotencyKey: { startsWith: 'refund-unjournaled-return:' } }, { idempotencyKey: { startsWith: 'sales-order-refund:' } }] } }).catch(() => {})
  if (fx) {
    const productIds = [...new Set([fx.warranty.productId, ...(fx.paid ? [fx.paid.productId] : [])])]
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
        { lineId: fx.paidLineId!, productId: fx.paid!.productId, description: 'paid', qty: 1, totalBase: 50 },
      ],
      reason: 'Customer return', returnWarehouseId: fx.returnsId, creditNotePrefix: `WR${suffix.slice(0, 6)}-`,
      accountingSettings,
    })
    assert.equal(refund.success, true, `refund (${refund.success ? '' : refund.error})`)
    if (!refund.success) return
    const syncs = refund.accountingSyncs as unknown as Array<{ type: string; payload: { lines: Line[]; _cogsReversalBase?: number; _cogsReversalWarrantyBase?: number } }>
    const cogs = syncs.find((s) => s.type === 'COGS_REVERSAL')
    assert.ok(cogs, 'a COGS reversal is owed')
    const reversal: Journal = { type: 'COGS_REVERSAL', lines: cogs!.payload.lines }
    assertBalanced([reversal], 'return reversal')
    assert.equal(net([reversal], '360'), -10, 'CR 360: one returned warranty unit at its 10 cost')
    assert.equal(net([reversal], '5000'), -7, 'CR COGS 7: the paid unit')
    assert.equal(net([reversal], '1200'), 17, 'DR Inventory 17')
    assert.equal(cogs!.payload._cogsReversalBase, 17, 'the base is the full reversal (the transit readers use it)')
    assert.equal(cogs!.payload._cogsReversalWarrantyBase, 10, 'the warranty share is named separately, for the COGS sub-ledger to subtract')
  } finally {
    await clean(rig, fx)
    await close(rig)
  }
})

// ---------------------------------------------------------------------------------------------------
// Round 2
// ---------------------------------------------------------------------------------------------------

const IN_TRANSIT_SWITCH = 'refund_returns_in_transit_enabled'
const transitSettings = { ...(accountingSettings as unknown as Record<string, unknown>), transitAccount: '1250' } as never

type Sync = { type: string; referenceId: string; idempotencyKey?: string; payload: { lines: Line[]; _cogsReversalBase?: number; _cogsReversalWarrantyBase?: number; _returnInTransit?: boolean } }

async function inTransitRefund(rig: Rig, fx: Fixture, suffix: string, lines: Array<{ lineId: string; productId: string; description: string; qty: number; totalBase: number }>) {
  await rig.db.setting.upsert({ where: { key: IN_TRANSIT_SWITCH }, create: { key: IN_TRANSIT_SWITCH, value: 'true' }, update: { value: 'true' } })
  const refund = await rig.createSalesOrderRefund(rig.db, {
    orderId: fx.orderId, lines, reason: 'Customer return', returnWarehouseId: fx.returnsId, creditNotePrefix: `WT${suffix.slice(0, 6)}-`, accountingSettings: transitSettings,
  })
  assert.equal(refund.success, true, `refund (${refund.success ? '' : refund.error})`)
  if (!refund.success) throw new Error('refund failed')
  return { refund, syncs: refund.accountingSyncs as unknown as Sync[] }
}

for (const mixed of [false, true]) {
  test(`in-transit return of ${mixed ? 'a warranty line and a paid line' : 'an all-warranty refund'}: transit debit, transit row and document link all carry the FULL amount; the arrival clears transit to zero`, { skip }, async () => {
    const rig = await openRig()
    const suffix = randomUUID().replace(/-/g, '').slice(0, 12)
    let fx: Fixture | undefined
    try {
      await clean(rig, undefined)
      await setup(rig)
      for (const [key, value] of [['xero_transit_account', '1250'], ['plugin_xero_enabled', 'true']] as const) await rig.db.setting.upsert({ where: { key }, create: { key, value }, update: { value } })
      fx = await seed(rig, suffix, { withPaidLine: mixed, stamp: true })
      assert.deepEqual((await rig.runDailyBatchSync()).errors, [])
      const lines = [
        { lineId: fx.warrantyLineId, productId: fx.warranty.productId, description: 'warranty', qty: 1, totalBase: 0 },
        ...(mixed ? [{ lineId: fx.paidLineId!, productId: fx.paid!.productId, description: 'paid', qty: 1, totalBase: 50 }] : []),
      ]
      const { refund, syncs } = await inTransitRefund(rig, fx, suffix, lines)
      const sync = syncs.find((s) => s.type === 'COGS_REVERSAL')!
      assert.ok(sync, 'a reversal is staged')
      const full = mixed ? 17 : 10
      const journal: Journal = { type: 'COGS_REVERSAL', lines: sync.payload.lines }
      assertBalanced([journal], 'in-transit reversal')
      assert.equal(net([journal], '1250'), full, 'DR Stock in Transit: the full amount, warranty share included')
      assert.equal(net([journal], '360'), -10, 'CR 360 for the warranty unit')
      assert.equal(net([journal], '5000'), mixed ? -7 : 0, 'CR COGS for the paid unit only')
      assert.equal(sync.payload._cogsReversalBase, full, 'the base the transit readers use is the full amount')
      assert.equal(sync.payload._cogsReversalWarrantyBase, 10)

      const service = await import('@/lib/domain/sales/refund-service')
      const link = service.returnExpectationTransitLinkFromSyncs(syncs as never)
      assert.ok(link, 'an all-warranty refund still has a transit link')
      assert.equal(Number(link!.debitBase), full, 'the document link carries the full debit')
      await service.recordRefundTransitFromSync(rig.db as never, sync as never, { queued: true })
      const transitRows = await rig.db.transitSubledgerMovement.findMany({ where: { sourceType: 'CUSTOMER_RETURN_IN_TRANSIT', sourceRef: refund.createdRefund.id } })
      assert.equal(transitRows.reduce((sum, r) => sum + Number(r.baseDelta), 0), full, 'the transit sub-ledger row is the full amount')
      await service.recordRefundCogsReversalFromSync(rig.db as never, sync as never, true)
      const cogsRows = await rig.db.cogsSubledgerMovement.findMany({ where: { sourceType: 'REFUND_REVERSAL', sourceRef: refund.createdRefund.id } })
      assert.equal(cogsRows.reduce((sum, r) => sum + Number(r.baseDelta), 0), mixed ? -7 : 0, 'the COGS sub-ledger carries the COGS share only')

      // The document was written with the link, so the arrival clears the whole debit and the retry check (priced = link) holds.
      const expectation = await rig.db.returnExpectation.findFirstOrThrow({ where: { orderId: fx.orderId }, include: { lines: true } })
      assert.ok(expectation.transitJournalKey && expectation.transitDebitBase, 'the document records the transit link')
      assert.equal(Number(expectation.transitDebitBase), full)
      const priced = expectation.lines.reduce((sum, l) => sum + (Array.isArray(l.costSnapshot) ? (l.costSnapshot as Array<{ qty: string; unitCostBase: string }>).reduce((s, e) => s + Number(e.qty) * Number(e.unitCostBase), 0) : 0), 0)
      assert.equal(Math.round(priced * 1e6), Math.round(full * 1e6), 'what the document prices equals the link, so a retry does not refuse')

      // The arrival: the refund's journal is a queued row on the recorded key, so the arrival clears the WHOLE transit debit into Inventory.
      await rig.db.accountingSyncLog.create({ data: { connector: 'xero', type: 'COGS_REVERSAL', status: 'SYNCED', referenceType: 'SalesOrderRefund', referenceId: refund.createdRefund.id, payload: { _idempotencyKey: expectation.transitJournalKey, ...sync.payload } as never } })
      const receipt = await import('@/lib/domain/sales/return-expectation-receipt')
      await rig.db.$transaction(async (tx) => {
        // The parcels are logged returns-inbox rows: the arrival clears only the document units the shared parcel ledger assigned to the arriving row.
        const logParcel = async (productId: string) => (await tx.wmsReturnsInbox.create({ data: { connector: 'mintsoft', externalReturnId: `WRC-${randomUUID()}`, orderId: fx!.orderId, productId, qty: 1 }, select: { id: true } })).id
        const inboxId = await logParcel(fx!.warranty.productId)
        const paidInboxId = mixed ? await logParcel(fx!.paid!.productId) : null
        const result = await receipt.receiveReturnAgainstExpectationsTx(tx, { inboxId, orderId: fx!.orderId, productId: fx!.warranty.productId, qty: 1, arrivedAt: new Date(), accounting: { connector: 'xero', syncEnabled: true } })
        const arrivedPaid = mixed ? await receipt.receiveReturnAgainstExpectationsTx(tx, { inboxId: paidInboxId!, orderId: fx!.orderId, productId: fx!.paid!.productId, qty: 1, arrivedAt: new Date(), accounting: { connector: 'xero', syncEnabled: true } }) : null
        assert.ok(result.matchedQty.gt(0) || arrivedPaid?.matchedQty.gt(0))
      }, { timeout: 60000 })
      const after = await rig.db.transitSubledgerMovement.findMany({ where: { sourceRef: refund.createdRefund.id } })
      assert.equal(Math.round(after.reduce((sum, r) => sum + Number(r.baseDelta), 0) * 100), 0, 'transit nets to zero once the goods are in')
      const clearing = await rig.db.accountingSyncLog.findMany({ where: { referenceType: 'ReturnExpectation' }, select: { payload: true } })
      const clearJournal: Journal = { type: 'CLEAR', lines: clearing.flatMap((c) => (c.payload as { lines?: Line[] }).lines ?? []) }
      assert.equal(net([clearJournal], '1200'), full, 'Inventory is debited the full amount on arrival')
      assert.equal(net([clearJournal], '1250'), -full, 'Stock in Transit is credited the full amount on arrival')
    } finally {
      await rig.db.setting.deleteMany({ where: { key: { in: [IN_TRANSIT_SWITCH, 'xero_transit_account', 'plugin_xero_enabled'] } } }).catch(() => {})
      await rig.db.returnExpectationLine.deleteMany({ where: { expectation: { orderId: fx?.orderId } } }).catch(() => {})
      await rig.db.returnExpectation.deleteMany({ where: { orderId: fx?.orderId } }).catch(() => {})
      await rig.db.transitSubledgerMovement.deleteMany({ where: { sourceType: 'CUSTOMER_RETURN_IN_TRANSIT' } }).catch(() => {})
      await clean(rig, fx)
      await close(rig)
    }
  })
}

test('return BEFORE journaling splits by the returned line, not the shipment ratio (only the warranty line back; only the paid line back)', { skip }, async () => {
  for (const back of ['warranty', 'paid'] as const) {
    const rig = await openRig()
    const suffix = randomUUID().replace(/-/g, '').slice(0, 12)
    let fx: Fixture | undefined
    try {
      await clean(rig, undefined)
      await setup(rig)
      fx = await seed(rig, suffix, { withPaidLine: true, stamp: true })
      const refund = await rig.createSalesOrderRefund(rig.db, {
        orderId: fx.orderId,
        lines: [back === 'warranty'
          ? { lineId: fx.warrantyLineId, productId: fx.warranty.productId, description: 'warranty', qty: 1, totalBase: 0 }
          : { lineId: fx.paidLineId!, productId: fx.paid!.productId, description: 'paid', qty: 1, totalBase: 10 }],
        reason: 'Customer return', returnWarehouseId: fx.returnsId, creditNotePrefix: `WB${suffix.slice(0, 6)}-`, accountingSettings,
      })
      assert.equal(refund.success, true, `refund (${refund.success ? '' : refund.error})`)
      assert.deepEqual((await rig.runDailyBatchSync()).errors, [])
      const list = await journals(rig)
      assertBalanced(list, `return ${back} before journaling`)
      // Shipment: warranty 2 x 10 = 20 (360), paid 1 x 7 = 7 (COGS). One unit of the returned line comes back.
      assert.equal(net(list, '360'), back === 'warranty' ? 20 - 10 : 20, `360 net after the ${back} return`)
      assert.equal(net(list, '5000'), back === 'paid' ? 7 - 7 : 7, `COGS net after the ${back} return`)
      assert.equal(net(list, '1200'), back === 'warranty' ? -27 + 10 : -27 + 7, 'Inventory')
      const ledger = await rig.db.cogsSubledgerMovement.findMany({ where: { sourceType: 'REFUND_REVERSAL' } })
      assert.equal(ledger.reduce((sum, r) => sum + Number(r.baseDelta), 0), back === 'paid' ? -7 : 0, 'the COGS sub-ledger follows the same split')
    } finally {
      await clean(rig, fx)
      await close(rig)
    }
  }
})

test('staged refund: same SKU on a warranty line and a paid line is attributed by the order line whose cost was consumed', { skip }, async () => {
  const rig = await openRig()
  const suffix = randomUUID().replace(/-/g, '').slice(0, 12)
  let fx: Fixture | undefined
  try {
    await clean(rig, undefined)
    await setup(rig)
    fx = await seed(rig, suffix, { withPaidLine: true, stamp: true, sameSku: true })
    assert.deepEqual((await rig.runDailyBatchSync()).errors, [])
    // A refund line naming the PAID line draws the paid line's shipped unit (10): COGS, not the warranty account.
    const paid = await rig.createSalesOrderRefund(rig.db, {
      orderId: fx.orderId, lines: [{ lineId: fx.paidLineId!, productId: fx.paid!.productId, description: 'paid', qty: 1, totalBase: 50 }],
      reason: 'Customer return', returnWarehouseId: fx.returnsId, creditNotePrefix: `WS${suffix.slice(0, 6)}-`, accountingSettings,
    })
    assert.equal(paid.success, true, `refund (${paid.success ? '' : paid.error})`)
    if (!paid.success) return
    const reversal: Journal = { type: 'COGS_REVERSAL', lines: (paid.accountingSyncs as unknown as Sync[]).find((s) => s.type === 'COGS_REVERSAL')!.payload.lines }
    assert.equal(net([reversal], '5000') + net([reversal], '360'), -10, 'one unit at 10 comes back')
    assert.equal(net([reversal], '5000'), -10, 'the paid line\'s unit credits COGS')
    assert.equal(net([reversal], '360'), 0, 'nothing to the warranty account')
  } finally {
    await clean(rig, fx)
    await close(rig)
  }
})

test('a warranty-only shipment day and an all-warranty refund do not make the COGS sub-ledger cross-check inconclusive', { skip }, async () => {
  const rig = await openRig()
  const suffix = randomUUID().replace(/-/g, '').slice(0, 12)
  let fx: Fixture | undefined
  try {
    await clean(rig, undefined)
    await setup(rig)
    await rig.db.accountingSyncLog.deleteMany({ where: { type: 'COGS_REVERSAL' } }).catch(() => {})
    const { COGS_CROSS_CHECK_FLOWS, crossCheckSubledgerAgainstQueuedJournals } = await import('@/lib/domain/accounting/subledger-journal-cross-check')
    const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10)
    const window = { accountCode: '5000', openingExclusive: day(-2), closingInclusive: day(1), ...COGS_CROSS_CHECK_FLOWS }
    // The shared test database may hold other tests' journals: only what THIS test adds is judged.
    const baseline = await crossCheckSubledgerAgainstQueuedJournals(window, 'cogs')
    fx = await seed(rig, suffix, { withPaidLine: false, stamp: true })
    assert.deepEqual((await rig.runDailyBatchSync()).errors, [])
    const refund = await rig.createSalesOrderRefund(rig.db, {
      orderId: fx.orderId, lines: [{ lineId: fx.warrantyLineId, productId: fx.warranty.productId, description: 'warranty', qty: 1, totalBase: 0 }],
      reason: 'Customer return', returnWarehouseId: fx.returnsId, creditNotePrefix: `WX${suffix.slice(0, 6)}-`, accountingSettings,
    })
    assert.equal(refund.success, true, `refund (${refund.success ? '' : refund.error})`)
    if (!refund.success) return
    const sync = (refund.accountingSyncs as unknown as Sync[]).find((s) => s.type === 'COGS_REVERSAL')!
    await rig.db.accountingSyncLog.create({ data: { connector: 'xero', type: 'COGS_REVERSAL', status: 'PENDING', referenceType: 'SalesOrderRefund', referenceId: sync.referenceId, payload: { ...sync.payload, date: new Date().toISOString().slice(0, 10) } as never } })
    const result = await crossCheckSubledgerAgainstQueuedJournals(window, 'cogs')
    assert.equal(result.otherAccountJournalCount, baseline.otherAccountJournalCount, 'journals whose only cost line is a warranty line are not counted as a re-bound account')
    assert.equal(result.inconclusive, baseline.inconclusive)
  } finally {
    await rig.db.accountingSyncLog.deleteMany({ where: { type: 'COGS_REVERSAL' } }).catch(() => {})
    await clean(rig, fx)
    await close(rig)
  }
})

// ---------------------------------------------------------------------------------------------------
// Round 3
// ---------------------------------------------------------------------------------------------------

for (const mixed of [false, true]) {
  test(`refund delete is refused once the batch has booked a return recorded before journaling (${mixed ? 'warranty and paid line' : 'all-warranty: its COGS row is zero'})`, { skip }, async () => {
    const rig = await openRig()
    const suffix = randomUUID().replace(/-/g, '').slice(0, 12)
    let fx: Fixture | undefined
    try {
      await clean(rig, undefined)
      await setup(rig)
      fx = await seed(rig, suffix, { withPaidLine: mixed, stamp: true, paidShipping: !mixed })
      const refund = await rig.createSalesOrderRefund(rig.db, {
        orderId: fx.orderId,
        lines: [
          { lineId: fx.warrantyLineId, productId: fx.warranty.productId, description: 'warranty', qty: 1, totalBase: 0 },
          ...(mixed ? [{ lineId: fx.paidLineId!, productId: fx.paid!.productId, description: 'paid', qty: 1, totalBase: 10 }] : []),
        ],
        reason: 'Customer return', returnWarehouseId: fx.returnsId, creditNotePrefix: `WD${suffix.slice(0, 6)}-`, accountingSettings,
      })
      assert.equal(refund.success, true, `refund (${refund.success ? '' : refund.error})`)
      if (!refund.success) return
      const refundId = refund.createdRefund.id
      assert.deepEqual((await rig.runDailyBatchSync()).errors, [])
      const list = await journals(rig)
      assert.equal(net(list, '360'), mixed ? 10 : 10, 'the batch booked the return: 360 net of the returned warranty unit')
      const rowCount = await rig.db.cogsSubledgerMovement.count({ where: { sourceRef: refundId, idempotencyKey: { startsWith: 'refund-unjournaled-return:' } } })
      assert.equal(rowCount, mixed ? 1 : 0, 'an all-warranty return writes no COGS sub-ledger row (zero), a mixed one does')
      const { deleteSalesOrderRefund } = await import('@/lib/domain/sales/refund-delete-service')
      const result = await deleteSalesOrderRefund(rig.db as never, { refundId, actorUserId: null, reason: 'entered twice' })
      assert.equal(result.success, false, 'the delete is refused')
      assert.match(result.success ? '' : result.error, /already booked by the daily batch/)
      assert.equal(await rig.db.salesOrderRefund.count({ where: { id: refundId } }), 1, 'the refund is untouched')
    } finally {
      await clean(rig, fx)
      await close(rig)
    }
  })
}

// TWO LINES OF ONE SKU ON ONE COST LAYER, ONE OF THEM A WARRANTY LINE, RETURNED IN TRANSIT BEFORE THE BATCH: each returned unit
// comes off its own line's account.
for (const { warrantyIs, returned, expected } of [
  { warrantyIs: 2, returned: [2], expected: { cogs: 12, warranty: 0 } },
  { warrantyIs: 1, returned: [2], expected: { cogs: 0, warranty: 12 } },
  { warrantyIs: 1, returned: [1, 2], expected: { cogs: 0, warranty: 0 } },
] as const) {
  test(`in-transit return before the batch, same SKU on two lines, line ${warrantyIs} warranty, line(s) ${returned.join(' and ')} returned: each account gives back its own`, { skip }, async () => {
    const rig = await openRig()
    const suffix = randomUUID().replace(/-/g, '').slice(0, 12)
    let fx: Fixture | undefined
    try {
      await clean(rig, undefined)
      await setup(rig)
      for (const [key, value] of [['xero_transit_account', '1250'], ['plugin_xero_enabled', 'true']] as const) await rig.db.setting.upsert({ where: { key }, create: { key, value }, update: { value } })
      fx = await seed(rig, suffix, { withPaidLine: false, stamp: warrantyIs === 1 })
      // Line 1 is the seeded line, now 3 units at 4; line 2 is 2 more units of the same product from the same layer.
      const { Prisma, db } = rig
      const D = (v: number) => new Prisma.Decimal(v)
      await db.costLayer.update({ where: { id: fx.warranty.layerId }, data: { receivedQty: D(5), unitCostBase: D(4) } })
      await db.salesOrderLine.update({ where: { id: fx.warrantyLineId }, data: { qty: D(3), totalForeign: D(30), totalBase: D(30), discountAmount: D(0), couponDiscountAmount: D(0) } })
      const second = await db.salesOrderLine.create({
        data: { orderId: fx.orderId, productId: fx.warranty.productId, description: 'second', qty: D(2), unitPriceForeign: D(10), unitPriceBase: D(10), taxForeign: D(0), taxBase: D(0), totalForeign: D(20), totalBase: D(20), warrantyReplacement: warrantyIs === 2 },
        select: { id: true },
      })
      await db.salesOrder.update({ where: { id: fx.orderId }, data: { subtotalForeign: D(50), totalForeign: D(50), subtotalBase: D(50), totalBase: D(50) } })
      await db.shipmentLine.deleteMany({ where: { shipmentId: fx.shipmentId } })
      for (const [lineId, qty] of [[fx.warrantyLineId, 3], [second.id, 2]] as const) {
        await db.shipmentLine.create({ data: { shipmentId: fx.shipmentId, lineId, productId: fx.warranty.productId, qty: D(qty), costLayerSnapshot: [{ costLayerId: fx.warranty.layerId, qty: String(qty), unitCostBase: '4' }] } })
      }
      const lines = returned.map((which) => ({ lineId: which === 1 ? fx!.warrantyLineId : second.id, productId: fx!.warranty.productId, description: `line ${which}`, qty: which === 1 ? 3 : 2, totalBase: which === 1 ? 30 : 20 }))
      const { syncs } = await inTransitRefund(rig, fx, suffix, lines)
      assert.deepEqual((await rig.runDailyBatchSync()).errors, [])
      const all = [...await journals(rig), ...syncs.filter((sync) => sync.type === 'COGS_REVERSAL').map((sync) => ({ type: sync.type, lines: sync.payload.lines }))]
      assert.deepEqual({ cogs: net(all, '5000'), warranty: net(all, '360') }, expected)
    } finally {
      await rig.db.setting.deleteMany({ where: { key: { in: [IN_TRANSIT_SWITCH, 'xero_transit_account', 'plugin_xero_enabled'] } } }).catch(() => {})
      await rig.db.returnExpectationLine.deleteMany({ where: { expectation: { orderId: fx?.orderId } } }).catch(() => {})
      await rig.db.returnExpectation.deleteMany({ where: { orderId: fx?.orderId } }).catch(() => {})
      await rig.db.transitSubledgerMovement.deleteMany({ where: { sourceType: 'CUSTOMER_RETURN_IN_TRANSIT' } }).catch(() => {})
      await clean(rig, fx)
      await close(rig)
    }
  })
}
