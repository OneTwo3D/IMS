import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

mock.module('@/lib/db', { namedExports: { db: {} } })

/**
 * The nightly check for a lost allocation: a posted credit invoice with a refund-origin credit and no record of what became of the allocation. Detection only; it reads, and
 * raises one Exceptions row per order.
 */

const plan = (credits: unknown[]) => ({ _storeCreditSettlement: { version: 1, credits }, invoiceNumber: 'INV-1' })
const refund = { code: 'a', gross: '10', origin: 'refund', refundId: 7 }

// `recorded` / `seen` hold order ids (any entry on the order, with a description naming INV-1) or `orderId|text` (an entry whose text is exactly that).
function fakeClient(rows: Array<{ referenceId: string; payload: unknown; settlementBasis?: string | null; storeCreditAllocationPendingAt?: Date | null }>, recorded: Set<string>, seen: Set<string> = new Set()) {
  const entriesFor = (set: Set<string>, orderId: string, key: 'description' | 'detail') => [...set].filter((e) => e === orderId || e.startsWith(`${orderId}|`)).map((e) => ({ [key]: e === orderId ? 'Sales invoice INV-1: done' : e.slice(orderId.length + 1) }))
  const asked: unknown[] = []
  const client = {
      accountingSyncLog: { findMany: async (args: unknown) => { asked.push(args); return rows.map((r) => ({ settlementBasis: null, storeCreditAllocationPendingAt: null, ...r })) } },
      refusedAction: { findFirst: async () => null, findMany: async ({ where }: { where: { entityId: string } }) => entriesFor(seen, where.entityId, 'detail') },
      activityLog: { findMany: async ({ where }: { where: { entityId: string } }) => entriesFor(recorded, where.entityId, 'description'), create: async () => ({}) },
      $transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(client),
    } as never
  return { asked, client }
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
  ;(client as { $queryRaw: unknown }).$queryRaw = async (_strings: unknown, ...values: unknown[]) => { if (String(_strings).includes('FOR UPDATE')) return []; raised.push(values); return [{ id: 'r1', attempts: 1 }] }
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

test('each allocation is judged on its own: an earlier allocation settled or flagged on the same order never hides a later lost one; INV-1 is not INV-10', async () => {
  const { findLostStoreCreditAllocations } = await import('@/lib/connectors/xero/store-credit-settlement-sweep')
  const { client } = fakeClient([
    { referenceId: 'mixed', payload: plan([refund]) },
    { referenceId: 'otherInvoiceSeen', payload: plan([refund]) },
    { referenceId: 'prefix', payload: plan([refund]) },
    { referenceId: 'ownEntry', payload: plan([refund]) },
    { referenceId: 'sameInvoiceFlagged', payload: plan([refund]) },
  ], new Set(['mixed|Sales invoice INV-0: SC-1 applied', 'otherInvoiceSeen|Sales invoice INV-0: SC-1 applied', 'prefix|Sales invoice INV-10: SC-1 applied', 'ownEntry|Sales invoice INV-1: other', 'sameInvoiceFlagged|Sales invoice INV-1: flagged']), new Set(['otherInvoiceSeen|Sales invoice INV-0 posted', 'sameInvoiceFlagged|Sales invoice INV-1 is posted, but nothing']))
  assert.deepEqual((await findLostStoreCreditAllocations(client)).map((l) => l.orderId), ['mixed', 'otherInvoiceSeen', 'prefix'])
})

test('the raiser writes a flagged-allocation entry naming the invoice, so a second flag on the same order does not bring the first back', async () => {
  const { raiseLostStoreCreditAllocations } = await import('@/lib/connectors/xero/store-credit-settlement-sweep')
  const { client } = fakeClient([{ referenceId: 'lost', payload: plan([refund]) }], new Set())
  const created: Array<{ data: { action: string; description: string; entityId: string } }> = []
  ;(client as unknown as { activityLog: { create: unknown } }).activityLog.create = async (args: never) => { created.push(args); return {} }
  ;(client as { $queryRaw: unknown }).$queryRaw = async (s: unknown) => (String(s).includes('FOR UPDATE') ? [] : [{ id: 'r1', attempts: 1 }])
  await raiseLostStoreCreditAllocations(client)
  assert.equal(created.length, 1)
  assert.equal(created[0].data.action, 'xero_store_credit_allocation_flagged')
  assert.match(created[0].data.description, /INV-1/)
  assert.equal(created[0].data.entityId, 'lost')
})

test('an invoice number is matched only as "Sales invoice <number>" followed by ":" or a space: a numeric number never matches an amount or an account code', async () => {
  const { findLostStoreCreditAllocations } = await import('@/lib/connectors/xero/store-credit-settlement-sweep')
  const numeric = (n: string) => ({ _storeCreditSettlement: { version: 1, credits: [refund] }, invoiceNumber: n })
  const { client } = fakeClient([
    { referenceId: 'amount', payload: numeric('12') },
    { referenceId: 'account', payload: numeric('813') },
    { referenceId: 'own', payload: numeric('12') },
  ], new Set(['amount|Sales invoice 99: SC-55 12.00 applied to it.', 'own|Sales invoice 12: SC-55 5.00 applied to it.']), new Set(['account|Sales invoice 77: booked on the issued-credit liability (813) instead']))
  assert.deepEqual((await findLostStoreCreditAllocations(client)).map((l) => l.orderId), ['amount', 'account'])
})

test('a later flag on an order with an open row lists every unhandled invoice, and carries a note the open row held; a handled row starts a new episode but keeps naming the invoices it covered', async () => {
  const { raiseLostStoreCreditAllocations } = await import('@/lib/connectors/xero/store-credit-settlement-sweep')
  const mk = (open: { detail: string; firstSeenAt: Date; resolvedAt: Date | null } | null, flagged: string[]) => {
    const { client } = fakeClient([{ referenceId: 'o', payload: { ...plan([refund]), invoiceNumber: 'INV-2' } }], new Set())
    const c = client as unknown as { refusedAction: { findFirst: unknown }; activityLog: { findMany: unknown } }
    c.refusedAction.findFirst = async () => open
    c.activityLog.findMany = async ({ where }: { where: { action?: unknown } }) => (typeof where.action === 'string' ? flagged.map((description) => ({ description })) : [])
    const raised: unknown[][] = []
    ;(client as { $queryRaw: unknown }).$queryRaw = async (_s: unknown, ...v: unknown[]) => { if (String(_s).includes('FOR UPDATE')) return []; raised.push(v); return [{ id: 'r', attempts: 1 }] }
    return { client, raised }
  }
  const text = (raised: unknown[][]) => raised[0].map(String).join('|')
  const a = mk({ detail: 'Sales invoice INV-1: the credit note was applied, but the record of it could not be written.', firstSeenAt: new Date('2026-12-01'), resolvedAt: null }, ['Sales invoice INV-0: no record of applying credit note(s) SC-3 to it; flagged on the Exceptions inbox.'])
  await (await import('@/lib/connectors/xero/store-credit-settlement-sweep')).raiseLostStoreCreditAllocations(a.client)
  assert.match(text(a.raised), /Sales invoice INV-0 is posted[^|]*SC-3/)
  assert.match(text(a.raised), /Sales invoice INV-2 is posted[^|]*SC-7/)
  assert.match(text(a.raised), /Earlier note on this row: Sales invoice INV-1: the credit note was applied/)
  const b = mk(null, [])
  await raiseLostStoreCreditAllocations(b.client)
  assert.doesNotMatch(text(b.raised), /INV-0|Earlier note/)
  assert.match(text(b.raised), /INV-2/)
  const c = mk({ detail: 'Sales invoice INV-1 is posted, but nothing records what became of applying the credit note(s) SC-1 to it (x).', firstSeenAt: new Date('2026-12-01'), resolvedAt: new Date('2026-12-02') }, [])
  await raiseLostStoreCreditAllocations(c.client)
  assert.match(text(c.raised), /Sales invoice INV-2 is posted[^|]*SC-7/)
  assert.match(text(c.raised), /Earlier note on this row: [^|]*Sales invoice INV-1: already handled/)
  assert.doesNotMatch(text(c.raised), /INV-1 is posted/, 'a handled invoice is named as seen, not re-listed as lost')
})

test('the raised row tells the operator the same remedy as the other refusals: do it by hand, then mark the row handled', async () => {
  const { raiseLostStoreCreditAllocations } = await import('@/lib/connectors/xero/store-credit-settlement-sweep')
  const raised: unknown[] = []
  const { client } = fakeClient([{ referenceId: 'lost', payload: plan([refund]), settlementBasis: 'OPERATOR_ASSERTION', storeCreditAllocationPendingAt: new Date() }], new Set())
  ;(client as { $queryRaw: unknown }).$queryRaw = async (_s: unknown, ...values: unknown[]) => { if (String(_s).includes('FOR UPDATE')) return []; raised.push(values); return [{ id: 'r1', attempts: 1 }] }
  await raiseLostStoreCreditAllocations(client)
  const text = (raised[0] as unknown[]).map(String).join('|')
  assert.match(text, /by hand, then press Mark handled on this row/)
})

test('the finding is READ ONLY: it touches nothing but reads, and the report itself never raises rows', async () => {
  const { findLostStoreCreditAllocations } = await import('@/lib/connectors/xero/store-credit-settlement-sweep')
  const reads: string[] = []
  const readOnly = new Proxy({}, { get: (_t, table: string) => new Proxy({}, { get: (_u, method: string) => {
    if (method !== 'findMany' && method !== 'findFirst') throw new Error(`WRITE ATTEMPTED: ${table}.${method}`)
    reads.push(`${table}.${method}`)
    return async () => (table === 'accountingSyncLog' ? [{ referenceId: 'lost', payload: plan([refund]), settlementBasis: null }] : [])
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
