import assert from 'node:assert/strict'
import test from 'node:test'
import {
  confirmAssertedUnearnedReversal,
  isTransientReleaseError,
  releasedUnearnedReversalKey,
  type ReleaseQueueRequest,
} from '@/lib/domain/sales/refund-unearned-hold'

// Owner decision C: confirming an operator-asserted UNEARNED_REV_REVERSAL releases the unearned revenue reversal a refund PARKED on it.
// A hand-rolled in-memory client that honours the real query shapes (type / connector / reference OR, `in` lists, updateMany guards).

type SyncRow = {
  id: string
  type: string
  connector: string
  status: string
  referenceType: string
  referenceId: string
  externalTransactionId: string | null
  settlementBasis: string | null
  abandonedBeforeRemoteCall: boolean | null
  payload: unknown
  payloadAccountNets: unknown
}
type RefundRow = {
  id: string
  orderId: string
  deletedAt: Date | null
  createdAt: Date
  unearnedReversalParkedAmount: number | null
  unearnedReversedAmount: number | null
  reversalStagingState: string | null
}
type World = {
  syncs: SyncRow[]
  refunds: RefundRow[]
  confirmations: Array<{ syncLogId: string; confirmedAmount: number; confirmedByUserId: string }>
  order: { id: string; orderNumber: string; externalOrderNumber: null; unearnedRevenueAmount: number; revenueDeferralUnwoundAmount: number; shipments: Array<{ revenueRecognizedAmount: number }> }
}

function asserted(id: string, over: Partial<SyncRow> = {}): SyncRow {
  return {
    id, type: 'UNEARNED_REV_REVERSAL', connector: 'xero', status: 'SYNCED', referenceType: 'SalesOrder', referenceId: 'order-1',
    externalTransactionId: 'TYPED-1', settlementBasis: 'OPERATOR_ASSERTION', abandonedBeforeRemoteCall: null,
    payload: { lines: [{ accountCode: '2100', description: 'Unearned revenue reversal: SO-1', debit: 30 }] }, payloadAccountNets: null, ...over,
  }
}
function parkedRefund(id: string, amount: number, over: Partial<RefundRow> = {}): RefundRow {
  return { id, orderId: 'order-1', deletedAt: null, createdAt: new Date('2026-12-01T00:00:00Z'), unearnedReversalParkedAmount: amount, unearnedReversedAmount: 0, reversalStagingState: 'STAGED', ...over }
}
function world(over: Partial<World> = {}): World {
  return {
    syncs: [asserted('rev-prior')],
    refunds: [parkedRefund('refund-1', 70)],
    confirmations: [],
    order: { id: 'order-1', orderNumber: 'SO-1', externalOrderNumber: null, unearnedRevenueAmount: 100, revenueDeferralUnwoundAmount: 0, shipments: [] },
    ...over,
  }
}

function fakeClient(w: World) {
  const matches = (row: SyncRow, where: Record<string, unknown>): boolean => {
    if (where.type != null && row.type !== where.type) return false
    if (where.connector != null && row.connector !== where.connector) return false
    // priorAttemptsWhere: the key, or (second arm) a row retention emptied before it kept the key, which this world has none of.
    const byKey = (Array.isArray(where.OR) ? (where.OR[0] as { payload?: unknown }).payload : undefined) ?? where.payload
    const keyPath = (byKey as { equals?: string } | undefined)?.equals
    if (keyPath != null) return row.referenceType === where.referenceType && row.referenceId === where.referenceId && (row.payload as { _idempotencyKey?: string })._idempotencyKey === keyPath
    const or = where.OR as Array<{ referenceType: string; referenceId: string | { in: string[] } }> | undefined
    if (or) {
      return or.some((clause) => clause.referenceType === row.referenceType
        && (typeof clause.referenceId === 'string' ? clause.referenceId === row.referenceId : clause.referenceId.in.includes(row.referenceId)))
    }
    return true
  }
  const client = {
    accountingSyncLog: {
      findUnique: async ({ where }: { where: { id: string } }) => w.syncs.find((row) => row.id === where.id) ?? null,
      findMany: async ({ where }: { where: Record<string, unknown> }) => w.syncs.filter((row) => matches(row, where)),
    },
    accountingJournalConfirmation: {
      findUnique: async ({ where }: { where: { syncLogId: string } }) => w.confirmations.find((c) => c.syncLogId === where.syncLogId) ?? null,
      findMany: async ({ where }: { where: { syncLogId: { in: string[] } } }) => w.confirmations.filter((c) => where.syncLogId.in.includes(c.syncLogId)),
      create: async ({ data }: { data: { syncLogId: string; confirmedAmount: number; confirmedByUserId: string } }) => { w.confirmations.push(data); return data },
    },
    salesOrderRefund: {
      findUnique: async ({ where }: { where: { id: string } }) => w.refunds.find((r) => r.id === where.id) ?? null,
      findMany: async ({ where }: { where: { orderId: string; deletedAt: null; unearnedReversalParkedAmount: { not: null } } }) =>
        w.refunds.filter((r) => r.orderId === where.orderId && r.deletedAt == null && r.unearnedReversalParkedAmount != null),
      updateMany: async ({ where, data }: { where: { id: string; unearnedReversalParkedAmount: { not: null } }; data: Partial<RefundRow> }) => {
        const refund = w.refunds.find((r) => r.id === where.id && r.unearnedReversalParkedAmount != null)
        if (!refund) return { count: 0 }
        Object.assign(refund, data)
        return { count: 1 }
      },
    },
    salesOrder: {
      findUnique: async () => ({ ...w.order, refunds: w.refunds.filter((r) => r.orderId === 'order-1').map((r) => ({ id: r.id, unearnedReversedAmount: r.unearnedReversedAmount, reversalStagingState: r.reversalStagingState })) }),
    },
    $queryRaw: async () => [],
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(client),
  }
  // The order's refunds relation excludes the refund being released (the real query's `id: { not }`).
  const base = client.salesOrder.findUnique
  client.salesOrder.findUnique = (async (args?: { select?: { refunds?: { where?: { id?: { not?: string } } } } }) => {
    const order = await base()
    const exclude = args?.select?.refunds?.where?.id?.not
    return { ...order, refunds: order.refunds.filter((r) => r.id !== exclude) }
  }) as never
  return client as never
}

const settings = { connector: 'xero' as const, unearnedRevenueAccount: '2100', salesAccount: '4000' }

function deps(w: World, queued: ReleaseQueueRequest[], outcome: { queued: boolean; reason?: string } = { queued: true }) {
  return {
    client: fakeClient(w),
    settings,
    queueJournal: async (_tx: unknown, request: ReleaseQueueRequest) => { queued.push(request); return outcome },
    now: () => new Date('2026-12-12T12:00:00Z'),
  }
}

test('confirm releases the parked reversal ONCE: one journal under its own key, parked cleared, durable figure recorded', async () => {
  const w = world()
  const queued: ReleaseQueueRequest[] = []
  const result = await confirmAssertedUnearnedReversal({ syncLogId: 'rev-prior', amount: '30.00', userId: 'u1' }, deps(w, queued))
  assert.ok(result.ok)
  assert.deepEqual(result.released, [{ refundId: 'refund-1', amount: 70 }])
  assert.equal(queued.length, 1)
  assert.equal(queued[0].idempotencyKey, releasedUnearnedReversalKey('refund-1'))
  assert.deepEqual((queued[0].payload.lines as Array<{ debit?: number; credit?: number }>).map((l) => l.debit ?? l.credit), [70, 70])
  assert.equal(w.refunds[0].unearnedReversalParkedAmount, null)
  assert.equal(w.refunds[0].unearnedReversedAmount, 70)
  assert.equal(w.confirmations.length, 1)

  // Idempotent: the same confirmation again changes nothing and queues nothing.
  const again = await confirmAssertedUnearnedReversal({ syncLogId: 'rev-prior', amount: 30, userId: 'u1' }, deps(w, queued))
  assert.ok(again.ok)
  assert.equal(again.alreadyConfirmed, true)
  assert.deepEqual(again.released, [])
  assert.equal(queued.length, 1, 'nothing double-reversed')
  assert.equal(w.confirmations.length, 1)
})

test('the released amount is re-derived against the open balance NOW: capped when another refund took unearned meanwhile', async () => {
  const w = world({ refunds: [parkedRefund('refund-1', 70), { ...parkedRefund('refund-2', 0), unearnedReversalParkedAmount: null, unearnedReversedAmount: 20 }] })
  const queued: ReleaseQueueRequest[] = []
  const result = await confirmAssertedUnearnedReversal({ syncLogId: 'rev-prior', amount: 30, userId: 'u1' }, deps(w, queued))
  assert.ok(result.ok)
  // 100 deferred - (30 asserted order-level + 20 refund-2) = 50 open; parked 70 -> 50.
  assert.deepEqual(result.released, [{ refundId: 'refund-1', amount: 50 }])
})

test('an amount that differs from the queued figure is refused and nothing is confirmed or released', async () => {
  const w = world()
  const queued: ReleaseQueueRequest[] = []
  const result = await confirmAssertedUnearnedReversal({ syncLogId: 'rev-prior', amount: 25, userId: 'u1' }, deps(w, queued))
  assert.equal(result.ok, false)
  if (!result.ok) { assert.equal(result.code, 'AMOUNT_MISMATCH'); assert.doesNotMatch(result.error, /30|25/, 'the refusal must not reveal IMS\'s figure') }
  assert.equal(w.confirmations.length, 0)
  assert.equal(queued.length, 0)
  assert.equal(w.refunds[0].unearnedReversalParkedAmount, 70, 'still parked')
})

test('only an operator-asserted UNEARNED_REV_REVERSAL can be confirmed', async () => {
  const w = world({ syncs: [asserted('rev-prior', { settlementBasis: null, externalTransactionId: 'JNL-1' }), asserted('other', { type: 'COGS_REVERSAL' })] })
  const queued: ReleaseQueueRequest[] = []
  for (const id of ['rev-prior', 'other', 'missing']) {
    const result = await confirmAssertedUnearnedReversal({ syncLogId: id, amount: 30, userId: 'u1' }, deps(w, queued))
    assert.equal(result.ok, false, id)
  }
  assert.equal(w.confirmations.length, 0)
})

test('a second asserted journal on the order keeps the refund parked until it is confirmed too', async () => {
  const w = world({ syncs: [asserted('rev-prior'), asserted('rev-second', { externalTransactionId: 'TYPED-2' })] })
  const queued: ReleaseQueueRequest[] = []
  const first = await confirmAssertedUnearnedReversal({ syncLogId: 'rev-prior', amount: 30, userId: 'u1' }, deps(w, queued))
  assert.ok(first.ok)
  assert.deepEqual(first.released, [])
  assert.equal(first.stillParked.length, 1)
  assert.match(first.stillParked[0].reason, /rev-second/)
  assert.equal(first.stillParked[0].kind, 'held', 'confirm THAT journal; confirming this one again will not release it')
  assert.equal(queued.length, 0)
  assert.equal(w.refunds[0].unearnedReversalParkedAmount, 70)
  const second = await confirmAssertedUnearnedReversal({ syncLogId: 'rev-second', amount: 30, userId: 'u1' }, deps(w, queued))
  assert.ok(second.ok)
  // 100 - (30 + 30) = 40 open, parked 70 -> 40.
  assert.deepEqual(second.released, [{ refundId: 'refund-1', amount: 40 }])
  assert.equal(queued.length, 1)
})

test('a journal the enqueue refuses leaves the refund parked; confirming again retries and releases it once', async () => {
  const w = world()
  const queued: ReleaseQueueRequest[] = []
  const first = await confirmAssertedUnearnedReversal({ syncLogId: 'rev-prior', amount: 30, userId: 'u1' }, deps(w, queued, { queued: false, reason: 'refused' }))
  assert.ok(first.ok)
  assert.deepEqual(first.released, [])
  assert.equal(w.refunds[0].unearnedReversalParkedAmount, 70, 'still parked: nothing was queued')
  const retry = await confirmAssertedUnearnedReversal({ syncLogId: 'rev-prior', amount: 30, userId: 'u1' }, deps(w, queued))
  assert.ok(retry.ok)
  assert.equal(retry.alreadyConfirmed, true)
  assert.deepEqual(retry.released, [{ refundId: 'refund-1', amount: 70 }])
  assert.equal(w.refunds[0].unearnedReversalParkedAmount, null)
})

test('a retry after a release already queued under its own key reuses that row and does not re-size', async () => {
  // The release journal (40) was queued earlier but the park was never cleared; meanwhile the open balance moved (a prior asserted row is gone from the sum), so a re-size would give 70.
  const releaseRow = asserted('rel-1', {
    referenceType: 'SalesOrderRefund', referenceId: 'refund-1', settlementBasis: null, externalTransactionId: null, status: 'PENDING',
    payload: { _idempotencyKey: releasedUnearnedReversalKey('refund-1'), lines: [{ accountCode: '2100', description: 'x', debit: 40 }, { accountCode: '4000', description: 'x', credit: 40 }] },
  })
  const w = world({ syncs: [asserted('rev-prior'), releaseRow] })
  const queued: ReleaseQueueRequest[] = []
  const result = await confirmAssertedUnearnedReversal({ syncLogId: 'rev-prior', amount: 30, userId: 'u1' }, deps(w, queued))
  assert.ok(result.ok)
  assert.deepEqual(result.released, [{ refundId: 'refund-1', amount: 40 }])
  assert.equal(queued.length, 0, 'nothing queued again')
  assert.equal(w.refunds[0].unearnedReversalParkedAmount, null)
  assert.equal(w.refunds[0].unearnedReversedAmount, 40, 'the durable figure is the queued row, not a re-derived one')
})

for (const reason of ['not-configured', 'shadowed']) {
  test(`an enqueue answering '${reason}' queues no journal, so the refund stays parked and is not recorded as reversed`, async () => {
    const w = world()
    const queued: ReleaseQueueRequest[] = []
    const res = await confirmAssertedUnearnedReversal({ syncLogId: 'rev-prior', amount: 30, userId: 'u1' }, deps(w, queued, { queued: false, reason }))
    assert.ok(res.ok)
    assert.deepEqual(res.released, [])
    assert.equal(res.stillParked.length, 1)
    assert.equal(w.refunds[0].unearnedReversalParkedAmount, 70, 'still parked: no journal debits unearned revenue')
    const retry = await confirmAssertedUnearnedReversal({ syncLogId: 'rev-prior', amount: 30, userId: 'u1' }, deps(w, queued))
    assert.ok(retry.ok)
    assert.deepEqual(retry.released, [{ refundId: 'refund-1', amount: 70 }])
    assert.equal(w.refunds[0].unearnedReversalParkedAmount, null)
  })
}

test('a release that throws (lock wait timeout) leaves that refund parked, the rest are still tried and the confirmation is reported', async () => {
  const w = world({ refunds: [parkedRefund('refund-1', 40), parkedRefund('refund-2', 30, { createdAt: new Date('2026-12-02T00:00:00Z') })] })
  const queued: ReleaseQueueRequest[] = []
  const d = deps(w, queued)
  const realClient = d.client as unknown as { $transaction: (fn: (tx: unknown) => Promise<unknown>) => Promise<unknown> }
  let calls = 0
  const original = realClient.$transaction
  realClient.$transaction = async (fn) => {
    calls += 1
    if (calls === 1) throw Object.assign(new Error('Transaction API error: Unable to start a transaction in the given time.'), { code: 'P2028' })
    return original(fn)
  }
  const result = await confirmAssertedUnearnedReversal({ syncLogId: 'rev-prior', amount: 30, userId: 'u1' }, d)
  assert.ok(result.ok)
  assert.equal(w.confirmations.length, 1, 'the confirmation committed')
  assert.deepEqual(result.stillParked.map((entry) => entry.refundId), ['refund-1'])
  assert.match(result.stillParked[0].reason, /confirm again/)
  assert.deepEqual(result.failed.map((f) => [f.refundId, f.retryable]), [['refund-1', true]])
  assert.deepEqual(result.released, [{ refundId: 'refund-2', amount: 30 }])
  assert.equal(w.refunds[0].unearnedReversalParkedAmount, 40)
  assert.equal(w.refunds[1].unearnedReversalParkedAmount, null)
})

test('a non-transient error in a release is reported as a non-retryable failure with the raw error, never as a lock timeout; the rest are still tried', async () => {
  const w = world({ refunds: [parkedRefund('refund-1', 40), parkedRefund('refund-2', 30, { createdAt: new Date('2026-12-02T00:00:00Z') })] })
  const d = deps(w, [])
  const realClient = d.client as unknown as { $transaction: (fn: (tx: unknown) => Promise<unknown>) => Promise<unknown> }
  const original = realClient.$transaction
  let calls = 0
  realClient.$transaction = async (fn) => {
    calls += 1
    if (calls === 1) throw new TypeError('x is not a function')
    return original(fn)
  }
  const result = await confirmAssertedUnearnedReversal({ syncLogId: 'rev-prior', amount: 30, userId: 'u1' }, d)
  assert.ok(result.ok)
  assert.deepEqual(result.failed, [{ refundId: 'refund-1', orderId: 'order-1', error: 'x is not a function', retryable: false }])
  assert.doesNotMatch(result.stillParked[0].reason, /lock/)
  assert.deepEqual(result.released, [{ refundId: 'refund-2', amount: 30 }])
})

for (const code of ['P2028', 'P2034', 'P1001', 'P1017', '40001', '40P01']) {
  test(`error code ${code} is classified as transient`, async () => {
    const w = world()
    const d = deps(w, [])
    ;(d.client as unknown as { $transaction: unknown }).$transaction = async () => { throw Object.assign(new Error('e'), { code }) }
    const result = await confirmAssertedUnearnedReversal({ syncLogId: 'rev-prior', amount: 30, userId: 'u1' }, d)
    assert.ok(result.ok)
    assert.equal(result.failed[0].retryable, true)
  })
}

// The error shapes Prisma 7.10 + @prisma/adapter-pg really throw (read from adapter-pg's convertDriverError and the client runtime), not synthetic top-level codes.
const adapterShaped = (prismaCode: string, cause: Record<string, unknown>) => Object.assign(new Error(`Invalid prisma invocation: ${prismaCode}`), { name: 'PrismaClientKnownRequestError', code: prismaCode, meta: { driverAdapterError: { name: 'DriverAdapterError', cause } } })

for (const [label, error] of [
  ['lock_not_available arriving as P2010 with the SQLSTATE only in meta.driverAdapterError.cause.originalCode', adapterShaped('P2010', { originalCode: '55P03', originalMessage: 'could not obtain lock on row in relation "sales_orders"', kind: 'postgres', code: '55P03', severity: 'ERROR' })],
  ['the same arriving as P2039', adapterShaped('P2039', { originalCode: '55P03', kind: 'postgres' })],
  ['a statement timeout (57014) as P2010', adapterShaped('P2010', { originalCode: '57014', kind: 'postgres' })],
  ['a deadlock mapped to TransactionWriteConflict', adapterShaped('P2034', { originalCode: '40P01', kind: 'TransactionWriteConflict' })],
  ['P1008 socket timeout', Object.assign(new Error('Operations timed out'), { code: 'P1008' })],
  ['P2037 too many connections', adapterShaped('P2037', { originalCode: '53300', kind: 'TooManyConnections', cause: 'sorry, too many clients already' })],
  ['an adapter kind alone (SocketTimeout)', adapterShaped('P1008', { kind: 'SocketTimeout' })],
  ['the pg-pool acquisition timeout, a plain Error with no code', new Error('timeout exceeded when trying to connect')],
  ['a transient error wrapped as the cause of another', new Error('release failed', { cause: adapterShaped('P2010', { originalCode: '55P03' }) })],
] as const) {
  test(`transient classifier: ${label}`, () => {
    assert.equal(isTransientReleaseError(error), true)
  })
}

for (const [label, error] of [
  ['a unique violation as P2002', adapterShaped('P2002', { originalCode: '23505', kind: 'UniqueConstraintViolation' })],
  ['a raw query failure with a syntax error', adapterShaped('P2010', { originalCode: '42601', kind: 'postgres' })],
  ['a TypeError', new TypeError('x is not a function')],
  ['a non-error value', 'boom'],
] as const) {
  test(`transient classifier: ${label} is NOT transient`, () => {
    assert.equal(isTransientReleaseError(error), false)
  })
}

test('an adapter-shaped lock timeout in a release is retryable end to end and says to confirm again; a non-transient one says to ask support', async () => {
  for (const [error, retryable, kind] of [[adapterShaped('P2010', { originalCode: '55P03' }), true, 'retry'], [adapterShaped('P2002', { originalCode: '23505' }), false, 'support']] as const) {
    const w = world()
    const d = deps(w, [])
    ;(d.client as unknown as { $transaction: unknown }).$transaction = async () => { throw error }
    const result = await confirmAssertedUnearnedReversal({ syncLogId: 'rev-prior', amount: 30, userId: 'u1' }, d)
    assert.ok(result.ok)
    assert.equal(result.failed[0].retryable, retryable)
    assert.equal(result.stillParked[0].kind, kind)
    assert.equal(/confirm again/.test(result.stillParked[0].reason) && !/will not fix/.test(result.stillParked[0].reason), retryable)
  }
})
