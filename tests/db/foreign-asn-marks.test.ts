import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { config } from 'dotenv'
import { markForeignAsn, readForeignAsnIds, unmarkForeignAsn } from '../../lib/domain/wms/foreign-asn-marks'

/**
 * THE OPERATOR'S "WAREHOUSE-MADE ASN" MARK AGAINST A REAL POSTGRES (migration 20261204100000 and 20261204140000).
 *
 * What runs: the real writer on a real purchase order, with the real `FOR UPDATE` lock, the real unique constraint and the real durable push record.
 *   * no push was ever sent (a lookup refused, nothing pushed)          -> the mark is recorded, audited, and readable per source
 *   * the same ASN marked twice                                         -> refused by the pre-check (and the unique index backs it)
 *   * a push WAS sent and its outcome is unknown (unresolved attempt)   -> refused, and STILL refused with no reservation row anywhere (a
 *     discarded or retired reservation does not erase the push record)
 *   * that attempt resolved                                             -> the mark goes through; undo removes it
 *
 * NOT covered here, and why: the whole creator flow (create -> unreadable-identity refusal -> mark -> create) needs a live warehouse connector
 * double, a warehouse binding, product links and a sent purchase order with lines; the rule half of it is pinned in
 * tests/mintsoft-asn-creation-rule.test.ts and the creator's use of the push record is source-pinned in tests/wms-foreign-asn-marks.test.ts.
 *
 * Every probe runs in a transaction that is rolled back. GATED like the other tests/db files.
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'

if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error(
    'REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1, so every test in '
    + 'tests/db/foreign-asn-marks.test.ts would have been skipped in an environment that promised a migrated database. Fix the invocation (npm run test:db).',
  )
}

class RollbackProbe extends Error {}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Tx = any

async function withRollback(fn: (tx: Tx) => Promise<void>): Promise<void> {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
  const { db } = await import('../../lib/db')
  try {
    await db.$transaction(async (tx: unknown) => {
      await fn(tx as Tx)
      throw new RollbackProbe()
    }, { timeout: 60_000, maxWait: 30_000 })
  } catch (error) {
    if (!(error instanceof RollbackProbe)) throw error
  }
}

async function seedPo(tx: Tx, run: string): Promise<string> {
  const supplier = await tx.supplier.create({ data: { name: `foreign-asn ${run}`, currency: 'GBP' }, select: { id: true } })
  const po = await tx.purchaseOrder.create({
    data: {
      reference: `FA-${run}`, supplierId: supplier.id, status: 'PO_SENT', currency: 'GBP', fxRateToBase: '1',
      subtotalForeign: '10', subtotalBase: '10', totalForeign: '10', totalBase: '10',
    },
    select: { id: true },
  })
  return po.id
}

test('mark: recorded and audited with no push sent; duplicate refused', { skip }, async () => {
  await withRollback(async (tx) => {
    const poId = await seedPo(tx, randomUUID().slice(0, 8))
    const base = { connector: 'mintsoft', sourceType: 'PURCHASE_ORDER' as const, sourceId: poId, externalAsnId: '9001', userId: null }
    const first = await markForeignAsn(tx, { ...base, reason: 'warehouse made this one' })
    assert.equal(first.success, true)
    assert.deepEqual([...await readForeignAsnIds(tx, 'mintsoft', 'PURCHASE_ORDER', poId)], ['9001'])
    assert.equal(await tx.activityLog.count({ where: { entityId: poId, action: 'wms_asn_marked_foreign' } }), 1)
    const again = await markForeignAsn(tx, { ...base, reason: 'warehouse made this one' })
    assert.equal(again.success, false)
  })
})

test('mark: refused while a sent push is unresolved (no reservation row needed), allowed once resolved; undo removes it', { skip }, async () => {
  await withRollback(async (tx) => {
    const poId = await seedPo(tx, randomUUID().slice(0, 8))
    const base = { connector: 'mintsoft', sourceType: 'PURCHASE_ORDER' as const, sourceId: poId, externalAsnId: '9002', userId: null, reason: 'warehouse made this one' }
    const attempt = await tx.wmsAsnPushAttempt.create({ data: { connector: 'mintsoft', sourceType: 'PURCHASE_ORDER', sourceId: poId }, select: { id: true } })
    assert.equal(await tx.wmsAsnMap.count({ where: { sourceId: poId } }), 0, 'precondition: no reservation or map row exists for this order')
    const refused = await markForeignAsn(tx, base)
    assert.equal(refused.success, false)
    assert.match((refused as { error: string }).error, /create for this order and does not know the result/)
    assert.equal(await tx.wmsForeignAsnMark.count({ where: { sourceId: poId } }), 0)

    await tx.wmsAsnPushAttempt.update({ where: { id: attempt.id }, data: { resolvedAt: new Date() } })
    assert.equal((await markForeignAsn(tx, base)).success, true)
    assert.equal((await unmarkForeignAsn(tx, base)).success, true)
    assert.equal(await tx.wmsForeignAsnMark.count({ where: { sourceId: poId } }), 0)
  })
})
