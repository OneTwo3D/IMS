import '../helpers/xero-attested.ts'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { config } from 'dotenv'

/**
 * VERIFY ABSENT IN THE ACCOUNTING SYSTEM AGAINST A REAL DATABASE: THE COMPARE-AND-SWAP, THE AUDIT, AND THE DELETE GUARD.
 *
 * Drives the REAL flow (verifyAbsentInAccountingSystem) over a real accounting_sync_logs row with a MOCK lookup (no network), then asks the REAL order
 * delete guard (findSalesOrderDeleteBlocker) whether the order may be deleted. The cases:
 *   - a definitive "absent" answer stamps VERIFIED_ABSENT in one compare-and-swap with its audit row, and the delete guard then lets the order go;
 *   - "found" (incl. voided/deleted), an unanswered lookup, a wrong organisation and a refused gate record nothing, and the guard keeps refusing;
 *   - a row that MOVES while the ledger is being asked (attempt bumped, status changed, id written) is refused and left as it moved;
 *   - a failing audit write rolls the stamp back (the proof never exists unaudited);
 *   - the real read gate refuses while the connector's sync toggle is off.
 * GATED on RUN_DB_RETENTION_TESTS (npm run test:db).
 *
 * Named mutations (shown red in the PR): a  the compare-and-swap drops `attemptRevision`: the "attempt moved" arm goes red;
 * b  the stamp is written outside the audit transaction: the "audit failure rolls back" arm goes red;
 * c  ledger-standing stops reading VERIFIED_ABSENT as proven: the "delete allowed afterwards" arm goes red.
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1: tests/db/verify-absent.test.ts would have been skipped.')
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Tx = any
const TENANT = '4f7f0c6e-aaaa-4222-8333-944455556666'
const PROVENANCE = `xero:${TENANT}`
const STAMPS: Parameters<typeof import('../../lib/domain/sales/order-delete-guard.ts').findSalesOrderDeleteBlocker>[2] = {
  revenueDeferredDate: null, inventoryAllocatedDate: null, revenueDeferredBatchRef: null, inventoryAllocatedBatchRef: null,
  allocationBatchSyncLogId: null, allocationBatchPasses: null,
}

async function deps() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
  const [{ db }, service, guard, { logActivityInTransaction }, gate] = await Promise.all([
    import('../../lib/db/index.ts'),
    import('../../lib/domain/accounting/verify-absent-service.ts'),
    import('../../lib/domain/sales/order-delete-guard.ts'),
    import('../../lib/activity-log.ts'),
    import('../../lib/domain/accounting/accounting-read-gate.ts'),
  ])
  return { db, service, guard, logActivityInTransaction, gate }
}
type D = Awaited<ReturnType<typeof deps>>

async function seedRow(d: D, orderId: string, over: Record<string, unknown> = {}) {
  return d.db.accountingSyncLog.create({
    data: {
      connector: 'xero', type: 'SALES_INVOICE', status: 'CANCELLED', referenceType: 'SalesOrder', referenceId: orderId,
      settlementBasis: 'OPERATOR_ASSERTION', attemptRevision: 3, errorMessage: 'Operator settled: not posted',
      payload: { invoiceNumber: `INV-${randomUUID().slice(0, 8)}`, reference: 'SO-DB', _connectionProvenance: PROVENANCE },
      connectionProvenance: PROVENANCE,
      ...over,
    },
  })
}

const blockerFor = (d: D, orderId: string) => d.db.$transaction(async (tx: Tx) => d.guard.findSalesOrderDeleteBlocker(tx, orderId, STAMPS))
const reload = (d: D, id: string) => d.db.accountingSyncLog.findUniqueOrThrow({ where: { id } })
const auditRows = (d: D, orderId: string, action: string) => d.db.activityLog.findMany({ where: { entityId: orderId, action } })

function flowDeps(d: D, answer: unknown, extra: Record<string, unknown> = {}) {
  const calls = { lookup: 0, gate: 0 }
  return {
    calls,
    deps: {
      client: d.db,
      lookup: async () => { calls.lookup += 1; return typeof answer === 'function' ? await (answer as () => Promise<unknown>)() : answer },
      readGate: async () => { calls.gate += 1; return null },
      audit: (tx: Tx, rec: { orderId: string; syncLogId: string; query: { documentNumber: string } }, note: string) => d.logActivityInTransaction(tx, {
        userId: null, entityType: 'SALES_ORDER', entityId: rec.orderId, action: 'accounting_sync_verified_absent', tag: 'accounting', level: 'WARNING',
        description: `verified ${rec.syncLogId} absent: ${rec.query.documentNumber}. ${note}`, metadata: { syncLogId: rec.syncLogId },
      }),
      ...extra,
    } as never,
  }
}
const input = { syncLogId: '', userId: null, actorLabel: 'Alice' }
const ABSENT = { kind: 'ABSENT', tenantId: TENANT, connectionGeneration: 'g1' }

test('VERIFIED ABSENT: stamps the basis with its audit row, and the delete guard then allows the order (control: it refused before)', { skip }, async (t) => {
  const d = await deps()
  for (const [name, over] of [['an operator-asserted NOT_POSTED row', {}], ['a cancelled row retired with no proof', { settlementBasis: null }]] as const) {
    const orderId = `VA-order-${randomUUID()}`
    t.after(async () => {
      await d.db.activityLog.deleteMany({ where: { entityId: orderId } })
      await d.db.accountingSyncLog.deleteMany({ where: { referenceId: orderId } })
    })
    const row = await seedRow(d, orderId, over)
    const before = await blockerFor(d, orderId)
    console.log(`# ${name}: guard before = ${before?.code}`)
    assert.equal(before?.code, 'accounting_sync_live', 'PRECONDITION: the unproven row blocks the delete')

    const { deps: flow, calls } = flowDeps(d, ABSENT)
    const result = await d.service.verifyAbsentInAccountingSystem({ ...input, syncLogId: row.id }, flow)
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(calls.lookup, 1)

    const after = await reload(d, row.id)
    assert.equal(after.settlementBasis, 'VERIFIED_ABSENT')
    assert.equal(after.status, 'CANCELLED')
    assert.equal(after.externalTransactionId, null)
    assert.equal(after.attemptRevision, row.attemptRevision + 1)
    assert.match(after.errorMessage ?? '', /Verified absent/)
    assert.equal((await auditRows(d, orderId, 'accounting_sync_verified_absent')).length, 1, 'the audit row committed with the stamp')
    assert.equal(await blockerFor(d, orderId), null, 'the order is now deletable by the real guard')

    // and it cannot be done twice
    const again = await d.service.verifyAbsentInAccountingSystem({ ...input, syncLogId: row.id }, flow)
    assert.equal(again.ok === false && again.code, 'ALREADY_PROVEN')
  }
})

test('NOT ABSENT: found (any status), unanswered, wrong organisation and a refused gate record nothing and the delete stays refused', { skip }, async (t) => {
  const d = await deps()
  const orderId = `VA-order-${randomUUID()}`
  t.after(async () => {
    await d.db.activityLog.deleteMany({ where: { entityId: orderId } })
    await d.db.accountingSyncLog.deleteMany({ where: { referenceId: orderId } })
  })
  const row = await seedRow(d, orderId)
  const untouched = async (label: string) => {
    const after = await reload(d, row.id)
    assert.equal(after.settlementBasis, 'OPERATOR_ASSERTION', `${label}: basis unchanged`)
    assert.equal(after.attemptRevision, row.attemptRevision, `${label}: attempt unchanged`)
    assert.equal(after.errorMessage, row.errorMessage, `${label}: note unchanged`)
    assert.equal((await auditRows(d, orderId, 'accounting_sync_verified_absent')).length, 0, `${label}: no stamp audit row`)
    assert.equal((await blockerFor(d, orderId))?.code, 'accounting_sync_live', `${label}: the delete is still refused`)
  }
  const cases: Array<[string, unknown, string, Record<string, unknown>?]> = [
    ['found AUTHORISED', { kind: 'FOUND', tenantId: TENANT, documents: [{ id: 'i', number: 'INV', status: 'AUTHORISED' }] }, 'LEDGER_HOLDS_DOCUMENT'],
    ['found VOIDED', { kind: 'FOUND', tenantId: TENANT, documents: [{ id: 'i', number: 'INV', status: 'VOIDED' }] }, 'LEDGER_HOLDS_DOCUMENT'],
    ['found DELETED', { kind: 'FOUND', tenantId: TENANT, documents: [{ id: 'i', number: 'INV', status: 'DELETED' }] }, 'LEDGER_HOLDS_DOCUMENT'],
    ['unanswered (error)', { kind: 'UNANSWERED', reason: 'HTTP 503' }, 'LEDGER_UNANSWERED'],
    ['lookup throws', async () => { throw new Error('ETIMEDOUT') }, 'LEDGER_UNANSWERED'],
    ['wrong organisation', { kind: 'ABSENT', tenantId: 'someone-else', connectionGeneration: null }, 'WRONG_ORGANISATION'],
    ['gate refuses', ABSENT, 'READS_NOT_PERMITTED', { readGate: async () => 'not permitted' }],
  ]
  for (const [label, answer, code, extra] of cases) {
    const { deps: flow, calls } = flowDeps(d, answer, extra ?? {})
    const result = await d.service.verifyAbsentInAccountingSystem({ ...input, syncLogId: row.id }, flow)
    console.log(`# ${label}: ${result.ok ? 'OK' : result.code}`)
    assert.equal(result.ok === false && result.code, code, label)
    if (code === 'READS_NOT_PERMITTED') assert.equal(calls.lookup, 0, 'the gate refused before any lookup')
    await untouched(label)
  }
})

test('COMPARE-AND-SWAP: a row that moved while the ledger was being asked is refused and left as it moved', { skip }, async (t) => {
  const d = await deps()
  const moves: Array<[string, Record<string, unknown>]> = [
    ['attempt bumped (retried)', { attemptRevision: { increment: 1 } }],
    ['status changed (released to FAILED)', { status: 'FAILED' }],
    ['a document id written (late success)', { externalTransactionId: 'INV-LATE-1' }],
    ['basis changed (released)', { settlementBasis: 'OPERATOR_RELEASE' }],
  ]
  for (const [label, move] of moves) {
    const orderId = `VA-order-${randomUUID()}`
    t.after(async () => {
      await d.db.activityLog.deleteMany({ where: { entityId: orderId } })
      await d.db.accountingSyncLog.deleteMany({ where: { referenceId: orderId } })
    })
    const row = await seedRow(d, orderId)
    const { deps: flow } = flowDeps(d, async () => {
      // The ledger answer arrives AFTER something else moved the row.
      await d.db.accountingSyncLog.update({ where: { id: row.id }, data: move as never })
      return ABSENT
    })
    const result = await d.service.verifyAbsentInAccountingSystem({ ...input, syncLogId: row.id }, flow)
    console.log(`# ${label}: ${result.ok ? 'OK' : result.code}`)
    assert.equal(result.ok === false && result.code, 'ROW_MOVED', label)
    const after = await reload(d, row.id)
    assert.notEqual(after.settlementBasis, 'VERIFIED_ABSENT', `${label}: not stamped`)
    assert.equal((await auditRows(d, orderId, 'accounting_sync_verified_absent')).length, 0, `${label}: no stamp audit`)
    assert.ok(await blockerFor(d, orderId), `${label}: the order is still not deletable`)
  }
})

test('A FAILING AUDIT WRITE rolls the stamp back: the proof never exists unaudited', { skip }, async (t) => {
  const d = await deps()
  const orderId = `VA-order-${randomUUID()}`
  t.after(async () => { await d.db.accountingSyncLog.deleteMany({ where: { referenceId: orderId } }) })
  const row = await seedRow(d, orderId)
  const { deps: flow } = flowDeps(d, ABSENT, { audit: async () => { throw new Error('audit store down') } })
  await assert.rejects(() => d.service.verifyAbsentInAccountingSystem({ ...input, syncLogId: row.id }, flow), /audit store down/)
  const after = await reload(d, row.id)
  assert.equal(after.settlementBasis, 'OPERATOR_ASSERTION', 'the stamp rolled back with the failed audit')
  assert.equal(after.attemptRevision, row.attemptRevision)
  assert.equal((await blockerFor(d, orderId))?.code, 'accounting_sync_live')
})

test('NOT OFFERED / NOT VERIFIABLE rows in the database: candidates list only the liftable invoice rows; batch, update and failed rows are refused by name', { skip }, async (t) => {
  const d = await deps()
  const orderId = `VA-order-${randomUUID()}`
  t.after(async () => { await d.db.accountingSyncLog.deleteMany({ where: { referenceId: orderId } }) })
  const liftable = await seedRow(d, orderId)
  const update = await seedRow(d, orderId, { type: 'SALES_INVOICE_UPDATE' })
  const failed = await seedRow(d, orderId, { status: 'FAILED', settlementBasis: null })
  const batch = await seedRow(d, orderId, { type: 'DAILY_BATCH_REVENUE_DEFERRAL', referenceType: 'DailyBatch', referenceId: orderId })
  const names = await d.service.listVerifyAbsentCandidates(d.db, orderId)
  assert.deepEqual(names.map((c) => c.syncLogId), [liftable.id])
  const { deps: flow, calls } = flowDeps(d, ABSENT)
  for (const [row, code] of [[update, 'NOT_SALES_INVOICE'], [failed, 'NOT_CANCELLED'], [batch, 'DAILY_BATCH_NOT_LOOKUPABLE']] as const) {
    const result = await d.service.verifyAbsentInAccountingSystem({ ...input, syncLogId: row.id }, flow)
    assert.equal(result.ok === false && result.code, code)
  }
  assert.equal(calls.lookup, 0, 'none of them reached the ledger')
})

test('THE REAL READ GATE refuses (naming why) while the connector sync toggle is off, and permits when the connector is active with sync on', { skip }, async () => {
  const d = await deps()
  const keys = ['plugin_xero_enabled', 'xero_sync_enabled']
  const before = await d.db.setting.findMany({ where: { key: { in: keys } } })
  const set = (key: string, value: string) => d.db.setting.upsert({ where: { key }, create: { key, value }, update: { value } })
  try {
    await set('plugin_xero_enabled', 'true')
    await set('xero_sync_enabled', 'false')
    const off = await d.gate.accountingReadRefusal('xero')
    assert.match(off ?? '', /sync is switched off/)
    await set('xero_sync_enabled', 'true')
    assert.equal(await d.gate.accountingReadRefusal('xero'), null)
    await set('plugin_xero_enabled', 'false')
    assert.match((await d.gate.accountingReadRefusal('xero')) ?? '', /not the active accounting connector/)
  } finally {
    for (const key of keys) {
      const prior = before.find((row: { key: string }) => row.key === key)
      if (prior) await d.db.setting.update({ where: { key }, data: { value: prior.value } })
      else await d.db.setting.deleteMany({ where: { key } })
    }
  }
})

test('HAND-POSTED: verify refuses while a handled_manually / suppressed / claimed refusal exists, and the guard keeps blocking even with a VERIFIED_ABSENT stamp', { skip }, async (t) => {
  const d = await deps()
  for (const [label, data] of [
    ['handled_manually', { resolution: 'handled_manually', resolvedAt: new Date() }],
    ['suppressed', { suppressedAt: new Date() }],
    ['claimed', { handPostClaimedAt: new Date(), handPostClaimedBy: 'u-1' }],
    ['outstanding (nothing resolved yet)', {}],
  ] as const) {
    const orderId = `VA-order-${randomUUID()}`
    t.after(async () => {
      await d.db.accountingPostingRefusal.deleteMany({ where: { referenceId: orderId } })
      await d.db.activityLog.deleteMany({ where: { entityId: orderId } })
      await d.db.accountingSyncLog.deleteMany({ where: { referenceId: orderId } })
    })
    const row = await seedRow(d, orderId)
    await d.db.accountingPostingRefusal.create({ data: { type: 'SALES_INVOICE', referenceType: 'SalesOrder', referenceId: orderId, reason: 'x', committed: 'x', remedy: 'x', ...data } })
    const { deps: flow, calls } = flowDeps(d, ABSENT)
    const result = await d.service.verifyAbsentInAccountingSystem({ ...input, syncLogId: row.id }, flow)
    assert.equal(result.ok === false && result.code, 'HAND_POST_RECORDED', label)
    assert.equal(calls.lookup, 0)
    // even a stamp that exists (written by an earlier build or by hand) cannot unlock the delete
    await d.db.accountingSyncLog.update({ where: { id: row.id }, data: { settlementBasis: 'VERIFIED_ABSENT' } })
    const blocked = await blockerFor(d, orderId)
    assert.ok(blocked, `${label}: the delete guard still blocks`)
    assert.match(blocked.message, /marked handled after hand posting/)
  }
})

test('NOT HAND-POSTED (negative cases): a queued-resolved refusal, a refusal on ANOTHER order and a refusal of another type do not block verify or the guard', { skip }, async (t) => {
  const d = await deps()
  const orderId = `VA-order-${randomUUID()}`
  const otherOrder = `VA-other-${randomUUID()}`
  t.after(async () => {
    await d.db.accountingPostingRefusal.deleteMany({ where: { referenceId: { in: [orderId, otherOrder] } } })
    await d.db.activityLog.deleteMany({ where: { entityId: orderId } })
    await d.db.accountingSyncLog.deleteMany({ where: { referenceId: orderId } })
  })
  const mk = (data: Record<string, unknown>) => d.db.accountingPostingRefusal.create({ data: { type: 'SALES_INVOICE', referenceType: 'SalesOrder', referenceId: orderId, reason: 'x', committed: 'x', remedy: 'x', ...data } as never })
  await mk({ resolution: 'queued', resolvedAt: new Date() })
  await mk({ referenceId: otherOrder, resolution: 'handled_manually', resolvedAt: new Date(), suppressedAt: new Date() })
  await mk({ type: 'INVOICE_PAYMENT', scope: 'p1' })
  const row = await seedRow(d, orderId)
  const { deps: flow, calls } = flowDeps(d, ABSENT)
  const result = await d.service.verifyAbsentInAccountingSystem({ ...input, syncLogId: row.id }, flow)
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(calls.lookup, 1)
  assert.equal(await blockerFor(d, orderId), null, 'the guard does not block on non-matching refusals')
})

test('HAND-POSTED: an outstanding SALES_INVOICE_UPDATE refusal also blocks verify', { skip }, async (t) => {
  const d = await deps()
  const orderId = `VA-order-${randomUUID()}`
  t.after(async () => {
    await d.db.accountingPostingRefusal.deleteMany({ where: { referenceId: orderId } })
    await d.db.accountingSyncLog.deleteMany({ where: { referenceId: orderId } })
  })
  const row = await seedRow(d, orderId)
  await d.db.accountingPostingRefusal.create({ data: { type: 'SALES_INVOICE_UPDATE', referenceType: 'SalesOrder', referenceId: orderId, reason: 'x', committed: 'x', remedy: 'x' } })
  const { deps: flow } = flowDeps(d, ABSENT)
  const result = await d.service.verifyAbsentInAccountingSystem({ ...input, syncLogId: row.id }, flow)
  assert.equal(result.ok === false && result.code, 'HAND_POST_RECORDED')
})
