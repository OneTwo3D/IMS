import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { after, mock } from 'node:test'
import { config } from 'dotenv'

/**
 * ACC-M6 AGAINST A REAL POSTGRES: the Allocated Inventory LEVEL (order amounts read per journal over every order, hand postings by posting date and
 * instant), the open item carried across a clean night and closed only by an acknowledgement (one OPEN item per account, enforced by the database),
 * and the shipped-order residue scan over real rows (pages of 2, bounded list).
 * Gated on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1: tests/db/allocated-inventory-gl-reconciliation.test.ts would have been skipped.')
}

const RUN = randomUUID().slice(0, 8)
const CODE = `ALC${RUN}`

let loaded: ReturnType<typeof loadOnce> | undefined
const load = () => (loaded ??= loadOnce())
async function loadOnce() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
  const settings = { inventoryAccount: `INV${RUN}`, allocatedInventoryAccount: CODE }
  mock.module('@/lib/base-currency', { namedExports: { getBaseCurrencyCode: async () => 'GBP' } })
  mock.module('@/lib/accounting', { namedExports: { getActiveAccountingConnectorInfo: async () => ({ id: 'xero' }), getAccountingSettingsFor: async () => settings, getAccountingSettings: async () => settings } })
  const { db } = await import('../../lib/db')
  const mod = await import('../../lib/domain/accounting/allocated-inventory-gl-reconciliation')
  return { db, mod }
}

after(async () => { if (loaded) await (await loaded).db.$disconnect() })

test('[db] level: order amounts read per journal (lifetime), the open item is carried and acknowledged, one OPEN item per account, hand postings are summed by instant', { skip }, async (t) => {
  const { db } = await load()
  const lvl = await import('../../lib/domain/accounting/allocated-level')
  const orderIds: string[] = []
  const logIds: string[] = []
  t.after(async () => {
    await db.outboundShadowWrite.deleteMany({ where: { payloadDigest: 'a'.repeat(64), subjectType: 'SalesOrderRefund' } })
    await db.salesOrderRefund.deleteMany({ where: { orderId: { in: orderIds } } })
    await db.shipment.deleteMany({ where: { orderId: { in: orderIds } } })
    await db.salesOrder.deleteMany({ where: { id: { in: orderIds } } })
    await db.accountingSyncLog.deleteMany({ where: { id: { in: logIds } } })
    await db.allocatedLevelItem.deleteMany({ where: { accountCode: CODE } })
    await db.allocatedHandPosting.deleteMany({ where: { accountCode: CODE } })
  })
  const BALANCE_DATE = '2031-05-10'
  const fetchedAt = new Date('2031-05-11T01:00:00Z')
  // The scan reads EVERY order in the database, so the test measures what its own rows add.
  const before = await lvl.scanOrderLevel({ balanceDate: BALANCE_DATE, fetchedAt, batchSize: 2 })
  const journal = async (status: string, syncedAt: string | null, settlementBasis: string | null = null, attemptedAt: string | null = null) => {
    const row = await db.accountingSyncLog.create({ data: { connector: 'xero', type: 'DAILY_BATCH_INVENTORY_ALLOC', status: status as never, settlementBasis, referenceType: 'DailyBatch', referenceId: `${RUN}-${randomUUID()}`, payload: { date: '2031-05-09', lines: [] }, syncedAt: syncedAt ? new Date(syncedAt) : null, remoteAttemptedAt: attemptedAt ? new Date(attemptedAt) : null, createdAt: new Date('2031-05-09T20:00:00Z') } as never, select: { id: true } })
    logIds.push(row.id)
    return row.id
  }
  const order = async (label: string, debit: number, logId: string, relief?: { amount: number; logId: string; shippedLongAgo?: boolean; status?: string }) => {
    const row = await db.salesOrder.create({
      data: {
        orderNumber: `${RUN}-${label}`, status: 'COMPLETED', currency: 'GBP', subtotalForeign: 10, totalForeign: 12, subtotalBase: 10, totalBase: 12,
        allocationBatchAmount: debit, allocationBatchSyncLogId: logId,
        allocationBatchPasses: [{ amount: String(debit), syncLogId: logId, connector: 'xero', accountCode: CODE, batchRef: 'A2-x', at: null }],
      } as never,
      select: { id: true },
    })
    orderIds.push(row.id)
    if (relief) {
      const wh = await db.warehouse.findFirst({ select: { id: true } }) ?? await db.warehouse.create({ data: { name: `w ${RUN}`, code: `W${RUN}` }, select: { id: true } })
      await db.shipment.create({ data: { orderId: row.id, warehouseId: wh.id, status: (relief.status ?? 'SHIPPED') as never, shipmentJournalDate: new Date(Date.now() - (relief.shippedLongAgo ? 400 : 1) * 86_400_000), allocatedReliefAmount: relief.amount, allocatedReliefSyncLogId: relief.logId, allocatedReliefConnector: 'xero', allocatedReliefAccountCode: CODE } as never })
    }
  }
  const ok = await journal('SYNCED', '2031-05-09T23:00:00Z')
  const okRelief = await journal('SYNCED', '2031-05-09T23:30:00Z')
  const queued = await journal('PENDING', null)
  const shadowed = await journal('CANCELLED', null, 'HELD_SHADOW')
  const lateRead = await journal('SYNCED', '2031-05-11T03:00:00Z', null, '2031-05-11T02:59:00Z') // posted after the balance was read
  await order('unshipped', 100, ok)                                          // no shipment: open 100 on an unshipped order
  await order('spread', 100, ok, { amount: 90, logId: okRelief, shippedLongAgo: true }) // a shipped-order spread, journaled 400 days ago: still read, 10 (but its lines are empty so it reads as unshipped)
  const okRelief2 = await journal('SYNCED', '2031-05-09T23:40:00Z')
  await order('journaledNotShipped', 50, ok, { amount: 20, logId: okRelief2, status: 'PACKED' }) // journaled by Group B though not SHIPPED (M5): its relief counts, 30 left
  await order('queued', 40, queued)
  await order('shadowed', 30, shadowed)
  await order('late', 20, lateRead)
  const after = await lvl.scanOrderLevel({ balanceDate: BALANCE_DATE, fetchedAt, batchSize: 2 }) // pages of 2 over many orders
  const added = Math.round((after.openOnUnshippedOrders + after.shippedSpread - before.openOnUnshippedOrders - before.shippedSpread) * 100) / 100
  assert.equal(added, 140, 'only the proven postings count: 100 (unshipped) + 10 (90 relieved of 100) + 30 (a journaled, not SHIPPED shipment relieves 20 of 50)')
  assert.equal(after.journalsLeftOut - before.journalsLeftOut, 3, 'the queued, shadowed and late debits are left out and counted')

  // Hand postings: by posting date and by the instant against the balance read.
  const t0 = async (amount: number, postingDate: string, postedAt: string) => lvl.recordAllocatedHandPosting({ connector: 'xero', accountCode: CODE, amount, postingDate, postedAt: new Date(postedAt), userId: null })
  await t0(-100, '2031-05-09', '2031-05-09T16:00:00Z')
  await t0(25.5, '2031-05-10', '2031-05-10T10:00:00Z')
  await t0(-7, '2031-05-10', '2031-05-11T08:00:00Z') // posted after the read
  await t0(-3, '2031-05-12', '2031-05-09T10:00:00Z') // dated after the balance date
  const rows = await db.allocatedHandPosting.findMany({ where: { accountCode: CODE }, select: { amount: true, postingDate: true, postedAt: true } })
  assert.deepEqual(lvl.handPostingsInBalance(rows, { balanceDate: BALANCE_DATE, fetchedAt }), { net: -74.5, count: 2 })

  // H-A: a credit-note shadow names the refund but is not the inventory journal's: the refund's recorded relief still counts once its journal row has expired.
  const wh = await db.warehouse.findFirst({ select: { id: true } })
  void wh
  const refundOrder = await db.salesOrder.create({ data: { orderNumber: `${RUN}-refundorder`, status: 'COMPLETED', currency: 'GBP', subtotalForeign: 10, totalForeign: 12, subtotalBase: 10, totalBase: 12 } as never, select: { id: true } })
  orderIds.push(refundOrder.id)
  const refund = await db.salesOrderRefund.create({ data: { orderId: refundOrder.id, totalForeign: 1, totalBase: 1, reason: 'x', allocatedReliefAmount: 25, accountingRetryRequired: false } as never, select: { id: true } })
  const shadow = (operation: string) => db.outboundShadowWrite.create({ data: { destination: 'xero', operation, subjectType: 'SalesOrderRefund', subjectId: refund.id, payloadDigest: 'a'.repeat(64), reason: 'x', owner: 'xeroom', phase: 'P1', grantState: 'none' } })
  const creditNote = await shadow('sales.credit-note')
  const reversals = async () => (await lvl.computeAllocatedLevel({ connector: 'xero', accountCode: CODE, balanceDate: BALANCE_DATE, fetchedAt })) as { kind: 'compared'; breakdown: { refundsAssumedPostedIds: string[] } }
  const firstLevel = await lvl.computeAllocatedLevel({ connector: 'xero', accountCode: CODE, balanceDate: BALANCE_DATE, fetchedAt })
  assert.equal(firstLevel.kind, 'compared', JSON.stringify(firstLevel))
  assert.ok((await reversals()).breakdown.refundsAssumedPostedIds.includes(refund.id), 'the credit-note shadow does not drop the relief')
  await db.outboundShadowWrite.delete({ where: { id: creditNote.id } })
  await shadow('inventory.journals')
  assert.ok(!(await reversals()).breakdown.refundsAssumedPostedIds.includes(refund.id), 'the inventory-journal shadow does')

  // The open item: one OPEN per account (the partial unique index), carried over a clean night, closed only by an acknowledgement.
  const record = (balanceDate: string, gl: number) => lvl.recordAllocatedLevelObservation({ connector: 'xero', accountCode: CODE, balanceDate, glBalance: gl, expected: 0, details: { test: true } })
  const first = await record('2031-05-10', 50)
  assert.equal(first.kind, 'open')
  const second = await record('2031-05-11', 0) // a clean night
  assert.equal(second.kind, 'open')
  const items = await db.allocatedLevelItem.findMany({ where: { accountCode: CODE } })
  assert.equal(items.length, 1)
  assert.equal(items[0]!.status, 'OPEN')
  assert.equal(items[0]!.observationCount, 2)
  assert.equal(Number(items[0]!.peakAbsDifference), 50)
  assert.equal(items[0]!.firstBalanceDate.toISOString().slice(0, 10), '2031-05-10')
  await assert.rejects(
    db.allocatedLevelItem.create({ data: { connector: 'xero', accountCode: CODE, status: 'OPEN', firstBalanceDate: new Date('2031-05-12'), lastBalanceDate: new Date('2031-05-12'), glBalance: 1, expectedBalance: 0, difference: 1, peakAbsDifference: 1 } }),
    (error: { code?: string }) => error.code === 'P2002',
    'a second OPEN item for the same account is refused by the database',
  )
  const stale = await lvl.acknowledgeAllocatedLevelItem({ itemId: items[0]!.id, expectedDifference: 50, note: 'acknowledging a figure that moved', userId: null })
  assert.equal(stale.ok, false, 'the open item now stands at 0 (the latest night), not the 50 shown')
  const ack = await lvl.acknowledgeAllocatedLevelItem({ itemId: items[0]!.id, expectedDifference: 0, note: 'stray posting reversed by the bank', userId: null })
  assert.equal(ack.ok, true)
  assert.equal((await db.allocatedLevelItem.findUniqueOrThrow({ where: { id: items[0]!.id } })).status, 'ACKNOWLEDGED')
  const reopened = await record('2031-05-12', 80)
  assert.equal(reopened.kind, 'open', 'a new difference after an acknowledgement is a new open item')
  assert.equal(await db.allocatedLevelItem.count({ where: { accountCode: CODE, status: 'OPEN' } }), 1)
})

test('[db] residue scan pages over real rows, excludes shadowed and refunded orders, and bounds its list', { skip }, async (t) => {
  const { db, mod } = await load()
  const orderIds: string[] = []
  const logIds: string[] = []
  t.after(async () => {
    await db.salesOrderRefund.deleteMany({ where: { orderId: { in: orderIds } } })
    await db.shipment.deleteMany({ where: { orderId: { in: orderIds } } })
    await db.salesOrder.deleteMany({ where: { id: { in: orderIds } } })
    await db.accountingSyncLog.deleteMany({ where: { id: { in: logIds } } })
  })
  const syncRow = async (status: string, settlementBasis: string | null = null) => {
    const row = await db.accountingSyncLog.create({ data: { connector: 'xero', type: 'DAILY_BATCH_INVENTORY_ALLOC', status: status as never, settlementBasis, referenceType: 'DailyBatch', referenceId: `${RUN}-${randomUUID()}`, payload: {} } as never, select: { id: true } })
    logIds.push(row.id)
    return row.id
  }
  const order = async (label: string, debit: number, relief: number, opts: { shadow?: boolean; daysAgo?: number } = {}) => {
    const a2 = await syncRow(opts.shadow ? 'CANCELLED' : 'SYNCED', opts.shadow ? 'HELD_SHADOW' : null)
    const b = await syncRow('SYNCED')
    const row = await db.salesOrder.create({
      data: {
        orderNumber: `${RUN}-${label}`, status: 'COMPLETED', currency: 'GBP', subtotalForeign: 10, totalForeign: 12, subtotalBase: 10, totalBase: 12,
        allocationBatchAmount: debit, allocationBatchPasses: [{ amount: String(debit), syncLogId: a2, connector: 'xero', accountCode: 'x', batchRef: 'A2-x', at: null }],
      } as never,
      select: { id: true },
    })
    orderIds.push(row.id)
    const wh = await db.warehouse.findFirst({ select: { id: true } }) ?? await db.warehouse.create({ data: { name: `w ${RUN}`, code: `W${RUN}` }, select: { id: true } })
    await db.shipment.create({ data: { orderId: row.id, warehouseId: wh.id, status: 'SHIPPED', shipmentJournalDate: new Date(Date.now() - (opts.daysAgo ?? 5) * 86_400_000), allocatedReliefAmount: relief, allocatedReliefSyncLogId: b } as never })
    return row.id
  }
  await order('a', 100, 90, { daysAgo: 1 })   // 10 stranded
  await order('b', 100, 108, { daysAgo: 2 })  // 8 over-credited
  await order('c', 100, 100)                  // clean
  await order('d', 100, 90, { shadow: true }) // A2 shadowed: not counted
  await order('e', 100, 90, { daysAgo: 400 }) // outside the window
  await order('f', 100, 95, { daysAgo: 3 })   // 5 stranded
  const refunded = await order('g', 100, 90)
  await db.salesOrderRefund.create({ data: { orderId: refunded, totalForeign: 1, totalBase: 1, reason: 'x' } as never })

  const capped = await mod.scanShippedOrderAllocatedResidue({ batchSize: 2, listLimit: 2 })
  assert.equal(capped.orders.length, 2, 'the list is capped')
  assert.ok(capped.total >= 3, 'the total counts every order')
  const scan = await mod.scanShippedOrderAllocatedResidue({ batchSize: 2, listLimit: 1000 }) // pages of 2 over 6+ orders
  const mine = scan.orders.filter((o) => o.orderRef.startsWith(RUN))
  assert.deepEqual(mine.map((o) => o.orderRef), [`${RUN}-a`, `${RUN}-b`, `${RUN}-f`], 'exactly a, b and f: not the clean c, shadowed d, 400-day e or refunded g; newest journaled first')
  assert.equal(mine.find((o) => o.orderRef === `${RUN}-a`)?.open, 10)
  assert.ok(scan.excludedRefundedOrReversed >= 1, 'the refunded order is counted as excluded')
  assert.ok(scan.excludedUnproven >= 1, 'the shadowed order is counted as excluded, not as residue')
})
