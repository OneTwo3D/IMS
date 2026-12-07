import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

mock.module('@/lib/db', { namedExports: { db: {} } })

/**
 * The nightly check for a lost allocation: a posted credit invoice with a refund-origin credit and no record of what became of the allocation. Detection only; it reads, and
 * raises one Exceptions row per order.
 */

const plan = (credits: unknown[]) => ({ _storeCreditSettlement: { version: 1, credits }, invoiceNumber: 'INV-1' })
const refund = { code: 'a', gross: '10', origin: 'refund', refundId: 7 }

function fakeClient(rows: Array<{ referenceId: string; payload: unknown; settlementBasis?: string | null; storeCreditAllocationPendingAt?: Date | null }>, recorded: Set<string>, seen: Set<string> = new Set()) {
  const asked: unknown[] = []
  return {
    asked,
    client: {
      accountingSyncLog: { findMany: async (args: unknown) => { asked.push(args); return rows.map((r) => ({ settlementBasis: null, storeCreditAllocationPendingAt: null, ...r })) } },
      refusedAction: { findFirst: async ({ where }: { where: { entityId: string } }) => (seen.has(where.entityId) ? { id: 'r' } : null) },
      activityLog: { findFirst: async ({ where }: { where: { entityId: string } }) => (recorded.has(where.entityId) ? { id: 'x' } : null) },
    } as never,
  }
}

test('a posted credit invoice with a refund credit and no allocation record is found; one with a record, or with no refund credit, is not', async () => {
  const { findLostStoreCreditAllocations } = await import('@/lib/connectors/xero/store-credit-settlement-sweep')
  const { client, asked } = fakeClient([
    { referenceId: 'lost', payload: plan([refund]) },
    { referenceId: 'done', payload: plan([refund]) },
    { referenceId: 'issuedOnly', payload: plan([{ code: 'g', gross: '5', origin: 'issued' }]) },
    { referenceId: 'noPlan', payload: { invoiceNumber: 'INV-9' } },
    { referenceId: 'malformed', payload: { _storeCreditSettlement: { version: 1, credits: [] } } },
  ], new Set(['done']))
  const lost = await findLostStoreCreditAllocations(client)
  assert.deepEqual(lost, [{ orderId: 'lost', invoiceNumber: 'INV-1', refundIds: [7] }])
  const where = (asked[0] as { where: Record<string, unknown> }).where
  assert.deepEqual([where.type, where.status, where.referenceType], ['SALES_INVOICE', 'SYNCED', 'SalesOrder'])
})

test('it raises one HIGH Exceptions row per lost order and writes nothing else', async () => {
  const { raiseLostStoreCreditAllocations } = await import('@/lib/connectors/xero/store-credit-settlement-sweep')
  const raised: unknown[] = []
  const { client } = fakeClient([{ referenceId: 'lost', payload: plan([refund]) }], new Set())
  ;(client as { $queryRaw: unknown }).$queryRaw = async (_strings: unknown, ...values: unknown[]) => { raised.push(values); return [{ id: 'r1', attempts: 1 }] }
  const lost = await raiseLostStoreCreditAllocations(client)
  assert.equal(lost.length, 1)
  assert.equal(raised.length, 1)
  const values = (raised[0] as unknown[]).map(String).join('|')
  assert.match(values, /SALES_ORDER\|lost\|XERO_STORE_CREDIT_SETTLEMENT\|SC_ALLOCATION_UNRECORDED\|PERMANENT\|HIGH/)
  assert.match(values, /SC-7/)
})

test('an invoice posted or settled BY HAND (marked handled), and an order whose Exceptions row was already seen (resolved or not), are never raised again', async () => {
  const { findLostStoreCreditAllocations } = await import('@/lib/connectors/xero/store-credit-settlement-sweep')
  const { client, asked } = fakeClient([
    { referenceId: 'byHand', payload: plan([refund]), settlementBasis: 'OPERATOR_ASSERTED' },
    { referenceId: 'seen', payload: plan([refund]) },
    { referenceId: 'lost', payload: plan([refund]) },
  ], new Set(), new Set(['seen']))
  assert.deepEqual((await findLostStoreCreditAllocations(client)).map((l) => l.orderId), ['lost'])
  assert.deepEqual((asked[0] as { where: { OR: unknown } }).where.OR, [{ storeCreditAllocationPendingAt: { not: null } }, { settlementBasis: null }], 'connector-confirmed rows, and any row still carrying the pending marker, are asked for')
})

test('a hand-settled row that still carries the allocation-pending marker IS flagged (the worker died between the post and the allocation); once the marker is cleared it is not', async () => {
  const { findLostStoreCreditAllocations } = await import('@/lib/connectors/xero/store-credit-settlement-sweep')
  const pending = new Date('2026-12-01T00:00:00Z')
  const { client } = fakeClient([
    { referenceId: 'byHandPending', payload: plan([refund]), settlementBasis: 'OPERATOR_ASSERTION', storeCreditAllocationPendingAt: pending },
    { referenceId: 'byHandCleared', payload: plan([refund]), settlementBasis: 'OPERATOR_ASSERTION', storeCreditAllocationPendingAt: null },
    { referenceId: 'byHandPendingSeen', payload: plan([refund]), settlementBasis: 'OPERATOR_ASSERTION', storeCreditAllocationPendingAt: pending },
  ], new Set(), new Set(['byHandPendingSeen']))
  assert.deepEqual((await findLostStoreCreditAllocations(client)).map((l) => l.orderId), ['byHandPending'])
})

test('the raised row tells the operator the same remedy as the other refusals: do it by hand, then mark the row handled', async () => {
  const { raiseLostStoreCreditAllocations } = await import('@/lib/connectors/xero/store-credit-settlement-sweep')
  const raised: unknown[] = []
  const { client } = fakeClient([{ referenceId: 'lost', payload: plan([refund]), settlementBasis: 'OPERATOR_ASSERTION', storeCreditAllocationPendingAt: new Date() }], new Set())
  ;(client as { $queryRaw: unknown }).$queryRaw = async (_s: unknown, ...values: unknown[]) => { raised.push(values); return [{ id: 'r1', attempts: 1 }] }
  await raiseLostStoreCreditAllocations(client)
  const text = (raised[0] as unknown[]).map(String).join('|')
  assert.match(text, /by hand, then mark this row handled/)
})

test('the finding is READ ONLY: it touches nothing but the two reads, and the report itself never raises rows', async () => {
  const { findLostStoreCreditAllocations } = await import('@/lib/connectors/xero/store-credit-settlement-sweep')
  const reads: string[] = []
  const readOnly = new Proxy({}, { get: (_t, table: string) => new Proxy({}, { get: (_u, method: string) => {
    if (method !== 'findMany' && method !== 'findFirst') throw new Error(`WRITE ATTEMPTED: ${table}.${method}`)
    reads.push(`${table}.${method}`)
    return async () => (table === 'accountingSyncLog' ? [{ referenceId: 'lost', payload: plan([refund]), settlementBasis: null }] : null)
  } }) }) as never
  assert.equal((await findLostStoreCreditAllocations(readOnly)).length, 1)
  assert.ok(reads.length >= 3)
  const { readFileSync } = await import('node:fs')
  const report = readFileSync('lib/domain/accounting/invariants.ts', 'utf8')
  assert.ok(!report.includes('raiseLostStoreCreditAllocations'), 'the read-only report (run inside the reconciliation pack snapshot) must not write')
  assert.ok(report.includes('findLostStoreCreditAllocations'))
  const cron = readFileSync('lib/cron/invariant-check.ts', 'utf8')
  assert.ok(cron.includes('raiseLostStoreCreditAllocations'), 'the scheduled cron is the writer')
})
