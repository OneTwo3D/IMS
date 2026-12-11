import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { after, mock } from 'node:test'
import { config } from 'dotenv'

/**
 * ACC-M6 AGAINST A REAL POSTGRES: the Allocated Inventory day-movement comparison and the shipped-order residue scan over real rows. A shadowed
 * (CANCELLED, HELD_SHADOW) journal must not count, a journal posted after the balance was read belongs to the next day, a FAILED journal is
 * named, a refund's UNEARNED_REV_REVERSAL credit is part of the movement, and the residue scan pages (batch size 2 over 5 orders) and bounds its list.
 * Gated on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1: tests/db/allocated-inventory-gl-reconciliation.test.ts would have been skipped.')
}

const RUN = randomUUID().slice(0, 8)
const CODE = `ALC${RUN}`
const EXT = `ext-${RUN}`
const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`)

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

test('[db] day movement: shadowed journal withholds, late-posted journal in the next window, failed journal named, refund reversal counted', { skip }, async (t) => {
  const { db, mod } = await load()
  // Dates in 2031 and our own account id keep other tests' rows (made now, dated now) out of every window this reads.
  const createdToken = !(await db.accountingToken.findUnique({ where: { connector: 'xero' } }))
  if (createdToken) await db.accountingToken.create({ data: { connector: 'xero', accessToken: 'x', expiresAt: new Date(Date.now() + 3600_000), tenantId: `t-${RUN}` } })
  const tenantId = (await db.accountingToken.findUniqueOrThrow({ where: { connector: 'xero' } })).tenantId
  await db.accountingAccount.create({ data: { connector: 'xero', externalAccountId: EXT, code: CODE, name: 'Allocated', type: 'CURRENT', active: true } })
  const snap = (date: string, amount: number, fetchedAt: string) => db.accountingAccountBalanceSnapshot.create({
    data: { connector: 'xero', externalAccountId: EXT, accountCode: CODE, accountName: 'Allocated', balanceDate: day(date), currency: 'GBP', amountForeign: amount, amountBase: amount, sourcePayloadRef: `xero:trial-balance:${date}`, tenantId, parserVersion: 2, fetchedAt: new Date(fetchedAt) },
  })
  // Balance dates 2031-05-08 (0), 05-09 (100), 05-10 (160), each READ at 01:00 UTC on the next morning.
  await snap('2031-05-08', 0, '2031-05-09T01:00:00Z'); await snap('2031-05-09', 100, '2031-05-10T01:00:00Z'); await snap('2031-05-10', 160, '2031-05-11T01:00:00Z')
  const NOW = day('2031-05-11')
  const ids: string[] = []
  const log = async (type: string, date: string, debit: number, syncedAt: string | null, extra: Record<string, unknown> = {}) => {
    const lines = debit >= 0 ? [{ accountCode: CODE, debit }, { accountCode: 'x', credit: debit }] : [{ accountCode: CODE, credit: -debit }, { accountCode: 'x', debit: -debit }]
    const row = await db.accountingSyncLog.create({ data: { connector: 'xero', type: type as never, status: 'SYNCED', referenceType: 'DailyBatch', referenceId: `${RUN}-${randomUUID()}`, payload: { date, lines }, createdAt: new Date(`${date}T20:00:00Z`), syncedAt: syncedAt ? new Date(syncedAt) : null, remoteAttemptedAt: syncedAt ? new Date(syncedAt) : null, ...extra } as never, select: { id: true } })
    ids.push(row.id)
    return row.id
  }
  t.after(async () => {
    await db.accountingSyncLog.deleteMany({ where: { id: { in: ids } } })
    await db.accountingAccountBalanceSnapshot.deleteMany({ where: { externalAccountId: EXT } })
    await db.accountingAccount.deleteMany({ where: { externalAccountId: EXT } })
    if (createdToken) await db.accountingToken.deleteMany({ where: { connector: 'xero', tenantId } })
  })
  // 05-09: A2 100 posted that night. 05-10: A2 100 + refund reversal -40 posted before the 05-10 balance was read. A journal dated 05-10 that posted AFTER the 05-10 balance was
  // read (it belongs to 05-11), and a shadowed A2 of 999 dated 05-04 (outside the window).
  await log('DAILY_BATCH_INVENTORY_ALLOC', '2031-05-09', 100, '2031-05-09T23:00:00Z')
  await log('DAILY_BATCH_INVENTORY_ALLOC', '2031-05-10', 100, '2031-05-10T23:00:00Z')
  await log('UNEARNED_REV_REVERSAL', '2031-05-10', -40, '2031-05-10T23:10:00Z')
  await log('DAILY_BATCH_INVENTORY_ALLOC', '2031-05-10', 77, '2031-05-11T02:00:00Z')
  await log('DAILY_BATCH_INVENTORY_ALLOC', '2031-05-04', 999, null, { status: 'CANCELLED', settlementBasis: 'HELD_SHADOW' })

  const r = await mod.loadAllocatedInventoryGlReconciliation({ now: NOW })
  assert.ok(r.available)
  assert.equal(r.comparison?.action, 'balanced', JSON.stringify(r.comparison ?? r.withheld))
  assert.equal(r.comparison?.journalCount, 2)

  // A shadow dated INSIDE the window, beside the confirmed twin that balances it: withheld by name, so the assertion above is not vacuous.
  const shadowId = await log('DAILY_BATCH_INVENTORY_ALLOC', '2031-05-10', 60, null, { status: 'CANCELLED', settlementBasis: 'HELD_SHADOW' })
  const held = await mod.loadAllocatedInventoryGlReconciliation({ now: NOW })
  assert.ok(held.available)
  assert.equal(held.comparison, undefined)
  assert.equal(held.withheld?.reason, 'producer_shadow')
  await db.accountingSyncLog.deleteMany({ where: { id: shadowId } })

  // A FAILED journal dated in the window, with the ledger short of what IMS meant to post: named, with its amount.
  await log('DAILY_BATCH_GROUP_B', '2031-05-10', -25, null, { status: 'FAILED' })
  await db.accountingAccountBalanceSnapshot.updateMany({ where: { externalAccountId: EXT, balanceDate: day('2031-05-10') }, data: { amountBase: 130, amountForeign: 130 } })
  const bad = await mod.loadAllocatedInventoryGlReconciliation({ now: NOW })
  assert.ok(bad.available)
  assert.equal(bad.comparison?.action, 'flag')
  assert.deepEqual(bad.comparison?.failedJournals.map((f) => f.amount), [-25])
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
