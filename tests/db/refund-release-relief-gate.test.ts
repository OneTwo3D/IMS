import '../helpers/xero-attested.ts'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { config } from 'dotenv'

/**
 * THE WITHHELD FULL REFUND'S ALLOCATED INVENTORY RELEASE AGAINST A REAL DATABASE (real order lock, real transaction, real reversal enqueue).
 *
 * Arms: (1) a Group B relief journal that is CANCELLED (outside the work slot, never posted) keeps the refund withheld, names that journal, and
 * credits nothing, even though the A2 journal is confirmed and the shipment's recorded relief says GBP 40; (2) a scheduled re-check and a "Retry
 * release" racing on the same order raise exactly ONE ALLOCATION_REVERSAL, for A2 less the confirmed Group B relief; (3) an order whose gate passes
 * but whose reversal is refused writes ONE ERROR record across repeated scheduled ticks (a changed reason logs again; Retry release always logs).
 *
 * Fixtures are committed (two connections are needed for the race), unique per run and removed afterwards. GATED on RUN_DB_RETENTION_TESTS
 * (npm run test:db). No vendor is contacted.
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1: tests/db/refund-release-relief-gate.test.ts would have been skipped.')
}

const ALLOCATED = '1210'
const SETTINGS: Array<[string, string]> = [
  ['plugin_xero_enabled', 'true'],
  ['xero_sync_enabled', 'true'],
  ['xero_inventory_account', '1200'],
  ['xero_allocated_inventory_account', ALLOCATED],
]
const NOTE = 'the Group A2 debit journal was settled as posted by an operator typing in a document id, so it is not proved in the ledger'

async function deps() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
  const [{ db }, { Prisma }, release] = await Promise.all([
    import('../../lib/db/index.ts'),
    import('../../app/generated/prisma/client.ts'),
    import('../../lib/domain/sales/refund-allocation-release.ts'),
  ])
  return { db, Prisma, release }
}
type Deps = Awaited<ReturnType<typeof deps>>

type GroupB = 'none' | 'confirmed' | 'cancelled' | 'unrecorded'

async function seed(d: Deps, groupB: GroupB) {
  const { db, Prisma } = d
  const D = (v: string) => new Prisma.Decimal(v)
  const suffix = randomUUID().replace(/-/g, '').slice(0, 10)
  const warehouse = await db.warehouse.create({ data: { code: `RG${suffix.slice(0, 8)}`, name: `rg ${suffix}` }, select: { id: true } })
  const a2 = await db.accountingSyncLog.create({
    data: {
      connector: 'xero', type: 'DAILY_BATCH_INVENTORY_ALLOC', status: 'SYNCED', referenceType: 'DailyBatch', referenceId: `A2-RG-${suffix}`,
      externalTransactionId: `JNL-A2-${suffix}`, settlementBasis: 'OPERATOR_CONFIRMED', syncedAt: new Date(),
      payload: { lines: [{ accountCode: ALLOCATED, debit: 100 }, { accountCode: '1200', credit: 100 }] },
    },
    select: { id: true },
  })
  const order = await db.salesOrder.create({
    data: {
      orderNumber: `RG-${suffix}`, status: 'COMPLETED', refundStatus: 'FULL', currency: 'GBP', fxRateToBase: D('1'),
      subtotalForeign: D('100'), totalForeign: D('100'), subtotalBase: D('100'), taxBase: D('0'), totalBase: D('100'),
      inventoryAllocatedDate: new Date('2026-01-01T00:00:00.000Z'), inventoryAllocatedBatchRef: `A2-RG-${suffix}`,
      allocationBatchAmount: D('100'), allocationBatchSyncLogId: a2.id, allocationBatchConnector: 'xero', allocationBatchAccountCode: ALLOCATED,
      allocationBatchPasses: [{ amount: '100', syncLogId: a2.id, connector: 'xero', accountCode: ALLOCATED, batchRef: `A2-RG-${suffix}`, at: null }],
    },
    select: { id: true },
  })
  const journalIds = [a2.id]
  let shipmentId: string | null = null
  if (groupB !== 'none') {
    let reliefJournalId: string | null = null
    if (groupB !== 'unrecorded') {
      const journal = await db.accountingSyncLog.create({
        data: {
          connector: 'xero', type: 'DAILY_BATCH_GROUP_B', referenceType: 'DailyBatch', referenceId: `GB-RG-${suffix}`,
          ...(groupB === 'confirmed'
            ? { status: 'SYNCED' as const, externalTransactionId: `JNL-GB-${suffix}`, settlementBasis: 'OPERATOR_CONFIRMED', syncedAt: new Date(), payload: { lines: [{ accountCode: ALLOCATED, credit: 40 }, { accountCode: '5000', debit: 40 }] } }
            : { status: 'CANCELLED' as const, payload: { lines: [{ accountCode: ALLOCATED, credit: 40 }, { accountCode: '5000', debit: 40 }] } }),
        },
        select: { id: true },
      })
      journalIds.push(journal.id)
      reliefJournalId = journal.id
    }
    const shipment = await db.shipment.create({
      data: {
        orderId: order.id, warehouseId: warehouse.id, status: 'SHIPPED', shippedAt: new Date(), shipmentJournalDate: new Date(),
        allocatedReliefAmount: groupB === 'unrecorded' ? null : D('40'),
        allocatedReliefSyncLogId: reliefJournalId, allocatedReliefConnector: reliefJournalId ? 'xero' : null, allocatedReliefAccountCode: reliefJournalId ? ALLOCATED : null,
      },
      select: { id: true },
    })
    shipmentId = shipment.id
  }
  const refund = await db.salesOrderRefund.create({
    data: { orderId: order.id, totalForeign: D('100'), totalBase: D('100'), allocationBasisUnresolved: NOTE, allocatedReliefAmount: D('0'), reversalStagingState: 'STAGED' },
    select: { id: true },
  })
  return { orderId: order.id, refundId: refund.id, warehouseId: warehouse.id, journalIds, shipmentId }
}
type Fixture = Awaited<ReturnType<typeof seed>>

async function cleanup(d: Deps, fx: Fixture) {
  const { db } = d
  await db.activityLog.deleteMany({ where: { entityId: fx.orderId } }).catch(() => {})
  await db.accountingSyncLog.deleteMany({ where: { OR: [{ id: { in: fx.journalIds } }, { referenceType: 'SalesOrder', referenceId: fx.orderId }] } }).catch(() => {})
  await db.salesOrderRefund.deleteMany({ where: { orderId: fx.orderId } }).catch(() => {})
  await db.shipment.deleteMany({ where: { orderId: fx.orderId } }).catch(() => {})
  await db.salesOrder.delete({ where: { id: fx.orderId } }).catch(() => {})
  await db.warehouse.deleteMany({ where: { id: fx.warehouseId } }).catch(() => {})
}

async function withSettings<T>(d: Deps, fn: () => Promise<T>): Promise<T> {
  const before = new Map((await d.db.setting.findMany({ where: { key: { in: SETTINGS.map(([k]) => k) } } })).map((row) => [row.key, row.value]))
  for (const [key, value] of SETTINGS) await d.db.setting.upsert({ where: { key }, create: { key, value }, update: { value } })
  try { return await fn() } finally {
    for (const [key] of SETTINGS) {
      const previous = before.get(key)
      if (previous === undefined) await d.db.setting.deleteMany({ where: { key } })
      else await d.db.setting.update({ where: { key }, data: { value: previous } })
    }
  }
}

const scheduled = (d: Deps, fx: Fixture) => d.release.releaseWithheldFullRefundAllocationReversals(d.db, { orderIds: [fx.orderId], userId: null, userLabel: 'the scheduled re-check', reason: 'scheduled re-check', dedupeRefusals: true })
const retry = (d: Deps, fx: Fixture) => d.release.releaseWithheldFullRefundAllocationReversals(d.db, { orderIds: [fx.orderId], userId: null, userLabel: 'Pat', reason: 'retry release requested' })
const reversals = (d: Deps, fx: Fixture) => d.db.accountingSyncLog.findMany({ where: { type: 'ALLOCATION_REVERSAL', referenceType: 'SalesOrder', referenceId: fx.orderId }, select: { id: true, payload: true } })
const creditOf = (payload: unknown) => ((payload as { lines?: Array<{ accountCode?: string; credit?: number }> })?.lines ?? []).filter((l) => l.accountCode === ALLOCATED).reduce((s, l) => s + (l.credit ?? 0), 0)
const errorRows = (d: Deps, fx: Fixture) => d.db.activityLog.count({ where: { entityId: fx.orderId, level: 'ERROR', action: { in: ['allocation_reversal_unproved', 'allocation_reversal_unqueued'] } } })
const noteOf = async (d: Deps, fx: Fixture) => (await d.db.salesOrderRefund.findUnique({ where: { id: fx.refundId }, select: { allocationBasisUnresolved: true } }))?.allocationBasisUnresolved ?? null

test('[db] a CANCELLED Group B relief journal keeps the refund withheld, names that journal, and credits nothing (the gbp 40 is not netted at face value)', { skip }, async (t) => {
  const d = await deps()
  await withSettings(d, async () => {
    const fx = await seed(d, 'cancelled')
    t.after(() => cleanup(d, fx))
    const result = await scheduled(d, fx)
    assert.equal(result.released.length, 0)
    assert.equal(result.stillWithheld.length, 1)
    assert.match(result.stillWithheld[0].reason, new RegExp(fx.journalIds[1]))
    assert.match(result.stillWithheld[0].reason, /DAILY_BATCH_GROUP_B/)
    assert.equal((await reversals(d, fx)).length, 0, 'nothing is credited')
    assert.equal(await noteOf(d, fx), NOTE, 'the note stays')
    assert.notEqual((await d.db.salesOrder.findUnique({ where: { id: fx.orderId }, select: { allocationBatchSyncLogId: true } }))?.allocationBatchSyncLogId, null, 'the A2 stamp stays')
  })
})

test('[db] a scheduled re-check racing a Retry release raises exactly one reversal, for A2 less the confirmed Group B relief', { skip }, async (t) => {
  const d = await deps()
  await withSettings(d, async () => {
    const fx = await seed(d, 'confirmed')
    t.after(() => cleanup(d, fx))
    const [cron, manual] = await Promise.all([scheduled(d, fx), retry(d, fx)])
    if (process.env.DBG) console.log(JSON.stringify((await d.db.activityLog.findMany({ where: { entityId: fx.orderId }, select: { action: true, description: true } })), null, 1))
    assert.equal(cron.released.length + manual.released.length, 1, `exactly one of the two released (cron ${JSON.stringify(cron)}, retry ${JSON.stringify(manual)})`)
    const rows = await reversals(d, fx)
    assert.equal(rows.length, 1, 'one ALLOCATION_REVERSAL row')
    assert.equal(creditOf(rows[0].payload), 60, 'GBP 100 A2 less GBP 40 Group B relief')
    assert.equal(await noteOf(d, fx), null)
    const again = await scheduled(d, fx)
    assert.equal(again.released.length + again.stillWithheld.length, 0, 'a later tick finds nothing')
    assert.equal((await reversals(d, fx)).length, 1)
  })
})

test('[db] a gate-passing order whose reversal is refused logs one ERROR across scheduled ticks; Retry release logs again', { skip }, async (t) => {
  const d = await deps()
  await withSettings(d, async () => {
    const fx = await seed(d, 'unrecorded') // journaled shipment with no recorded relief: the whole-open-debit reversal refuses, durably
    t.after(() => cleanup(d, fx))
    for (let tick = 0; tick < 3; tick += 1) {
      const result = await scheduled(d, fx)
      assert.equal(result.stillWithheld.length, 1)
      assert.match(result.stillWithheld[0].reason, /still refused/)
    }
    assert.equal(await errorRows(d, fx), 1, 'three ticks, one ERROR row')
    assert.equal((await reversals(d, fx)).length, 0)
    await retry(d, fx)
    assert.equal(await errorRows(d, fx), 2, 'Retry release logs its refusal immediately')
    await scheduled(d, fx)
    assert.equal(await errorRows(d, fx), 2, 'the scheduled tick after it is unchanged and adds none')
    // The reason changes (the shipment's relief becomes readable but the order still cannot reverse): a changed refusal is logged again.
    await d.db.shipment.updateMany({ where: { orderId: fx.orderId }, data: { shipmentJournalDate: null, status: 'SHIPPED' } })
    await scheduled(d, fx)
    assert.equal(await errorRows(d, fx), 3, 'a changed reason logs again')
  })
})
