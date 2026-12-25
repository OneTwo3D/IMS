import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

import type { LedgerSettlementProbe } from '@/lib/domain/accounting/ledger-settlement-evidence'
import { toDecimal } from '@/lib/domain/math/decimal'

/**
 * o3d-0m56 — BEHAVIOURAL coverage of the two manual retry actions.
 *
 * `manual-retry-guard.test.ts` pins the pure planner and then asserts the ACTIONS' wiring by
 * reading their source. Source assertions catch a deleted call; they cannot catch a wiring bug
 * that keeps every string in place — a sibling query that returns the wrong rows, a scope key
 * that groups two references together, an `allowedIds` computed from the wrong set. So this
 * drives both actions end to end against a database double and asserts what actually happens to
 * the rows.
 *
 * It is also the issue's own stated test contract: "two FAILED INVOICE_PAYMENT rows for one
 * order, same accountingInvoiceId; assert the per-row retry action refuses."
 *
 * THE DOUBLE IS STRICT ON PURPOSE. Every filter key the actions use is implemented, and an
 * unrecognised one THROWS rather than being ignored. A double that quietly drops a `where`
 * clause it does not understand returns too many rows and turns a broken guard green — the
 * failure mode this file exists to rule out. The same rule now covers the TRANSACTION and the
 * scope lock: the double records both, so "the reset happened outside the lock" is a visible
 * fact rather than an invisible one.
 */

type Row = {
  id: string
  connector: string
  type: string
  referenceType: string
  referenceId: string
  status: string
  createdAt: Date
  payload: Record<string, unknown> | null
  /**
   * o3d-e2mz: the attempt this row is at. The per-row retry is now fenced on it, so a double that
   * did not carry it could only ever exercise the bulk path — and every per-row assertion below
   * would have been testing a refusal instead of the guard it names.
   */
  attemptRevision: number
}

type Event = { kind: 'lock' | 'findMany' | 'updateMany'; detail: string }

const state = {
  rows: [] as Row[],
  activities: [] as Array<{ action: string; description?: string; metadata?: Record<string, unknown> }>,
  /** Every operation, in order, tagged with the transaction it happened in ('-' = no transaction). */
  events: [] as Array<Event & { tx: string }>,
  /** Probe answers by settlementProbeKey; anything unlisted answers "the ledger is empty". */
  probes: new Map<string, LedgerSettlementProbe>(),
  probeCalls: [] as string[],
  /** Earlier activity entries, as the previously-refused lookup reads them. */
  history: [] as Array<{ metadata: unknown }>,
  /** Operator ledger checks the store double returns, as recorded rows. */
  checks: [] as Array<Record<string, unknown>>,
  /** Runs while a ledger is being read: where a concurrent worker moves rows between the confirmation and the write. */
  duringProbe: null as null | (() => void),
  /** Runs once, after the next findMany has taken its snapshot: a row that moves between a read and the write. */
  afterNextFindMany: null as null | (() => void),
}

const SELECTABLE = new Set(['id', 'type', 'referenceType', 'referenceId', 'payload', 'status', 'connector', 'attemptRevision'])

function matches(row: Row, where: Record<string, unknown>): boolean {
  for (const [key, value] of Object.entries(where)) {
    if (key === 'OR') {
      const arms = value as Array<Record<string, unknown>>
      if (!arms.some((arm) => matches(row, arm))) return false
      continue
    }
    if (key === 'id' && typeof value === 'object' && value !== null && 'in' in value) {
      if (!(value as { in: string[] }).in.includes(row.id)) return false
      continue
    }
    if (!SELECTABLE.has(key)) {
      // Never silently ignored: an unimplemented filter would widen the result set and could
      // make a broken guard look correct.
      throw new Error(`the accountingSyncLog double does not implement the filter "${key}"`)
    }
    // o3d-e2mz: attemptRevision is the one NUMERIC filter, and it is the fence's whole identity —
    // an equality the double must honour exactly, never coerce.
    if (key === 'attemptRevision') {
      if (typeof value !== 'number') throw new Error(`attemptRevision must be compared as a number, got ${JSON.stringify(value)}`)
      if (row.attemptRevision !== value) return false
      continue
    }
    if (typeof value !== 'string') throw new Error(`unsupported filter shape for "${key}": ${JSON.stringify(value)}`)
    if ((row as unknown as Record<string, unknown>)[key] !== value) return false
  }
  return true
}

function syncLogClient(txLabel: string) {
  return {
    findMany: async (
      { where, select, orderBy }: {
        where: Record<string, unknown>
        select: Record<string, boolean>
        orderBy?: Record<string, string>
      },
    ) => {
      if (orderBy && (Object.keys(orderBy).length !== 1 || orderBy.createdAt !== 'asc')) {
        // The canonical-row choice depends on this order, so an order the double cannot honour
        // must fail rather than silently return insertion order.
        throw new Error(`the double only implements orderBy createdAt asc, got ${JSON.stringify(orderBy)}`)
      }
      const hit = state.rows.filter((row) => matches(row, where))
      if (orderBy) hit.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
      state.events.push({ kind: 'findMany', detail: hit.map((row) => row.id).join(','), tx: txLabel })
      const snapshot = hit.map((row) => Object.fromEntries(
        Object.keys(select).map((field) => [field, (row as unknown as Record<string, unknown>)[field]]),
      ))
      const after = state.afterNextFindMany
      state.afterNextFindMany = null
      after?.()
      return snapshot
    },
    updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
      const hit = state.rows.filter((row) => matches(row, where))
      for (const row of hit) {
        if (typeof data.status === 'string') row.status = data.status
        // The BUMP is what stops the previous attempt's holder writing over this decision, so the
        // double applies it: without it a second fenced write with the same expected revision would
        // succeed, and the test would report the fence as working when it is inert.
        if (typeof data.attemptRevision === 'number') row.attemptRevision = data.attemptRevision
      }
      state.events.push({ kind: 'updateMany', detail: hit.map((row) => row.id).join(','), tx: txLabel })
      return { count: hit.length }
    },
    // Two readers: the action's connector pre-check, and applyFencedAttemptDecision's "what moved?"
    // read after a lost CAS.
    findUnique: async ({ where, select }: { where: { id: string }; select?: Record<string, boolean> }) => {
      const hit = state.rows.find((row) => row.id === where.id)
      if (!hit) return null
      const fields = select ? Object.keys(select) : ['id', 'connector', 'status', 'attemptRevision']
      return Object.fromEntries(fields.map((f) => [f, (hit as unknown as Record<string, unknown>)[f]]))
    },
  }
}

let txCounter = 0

mock.module('@/lib/auth/server', {
  namedExports: {
    requirePermission: async () => ({ id: 'user-1' }),
    requireFreshPermission: async () => ({ id: 'user-1' }),
    requireRole: async () => ({ id: 'user-1' }),
    freshAuthFailureResult: () => null,
  },
})
mock.module('@/lib/domain/accounting/operator-ledger-check-store', {
  namedExports: {
    // Honours the store's own narrowing: the attempts asked for, the receipt, the connector.
    loadOperatorLedgerChecks: async (_client: unknown, scope: { syncLogIds: string[]; paymentId: string | null; connector: string }) =>
      state.checks.filter((c) => scope.syncLogIds.includes(c.syncLogId as string) && c.paymentId === scope.paymentId && c.connector === scope.connector),
  },
})
mock.module('next/cache', { namedExports: { revalidatePath: () => {} } })
mock.module('@/lib/activity-log', {
  namedExports: {
    logActivity: async (entry: { action: string; metadata?: Record<string, unknown> }) => {
      state.activities.push(entry)
      if (entry.action === 'xero_manual_retry_refused' || entry.action === 'xero_manual_retry_probe_rate_limited') state.history.push({ metadata: entry.metadata })
    },
    logActivityPersisted: async () => true,
  },
})
mock.module('@/lib/db', {
  namedExports: {
    db: {
      accountingSyncLog: syncLogClient('-'),
      activityLog: { findMany: async () => state.history },
      $transaction: async (fn: (tx: unknown) => Promise<unknown>) => {
        const label = `tx${++txCounter}`
        return fn({
          accountingSyncLog: syncLogClient(label),
          $executeRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
            state.events.push({ kind: 'lock', detail: `${strings.join('?')} ${JSON.stringify(values)}`, tx: label })
            return 1
          },
        })
      },
    },
  },
})

/**
 * The probe key, restated here because `mock.module` replaces the whole module and this file
 * cannot top-level-await the real one. `settlement-probe.test.ts` pins the real function's
 * behaviour — in particular that two different documents get two different keys, which is what
 * stops one answer being reused for another invoice.
 */
const settlementProbeKey = (target: { type: string; payload: unknown }) => {
  const payload = (target.payload ?? {}) as Record<string, unknown>
  const value = (field: string) => (typeof payload[field] === 'string' ? (payload[field] as string).trim() : '')
  return [target.type, value('accountingInvoiceId'), value('creditNoteId')].join(' ')
}

mock.module('@/lib/connectors/accounting-settlement-probe', {
  namedExports: {
    settlementProbeKey,
    probeLedgerSettlement: async (connector: string, target: { type: string; payload: unknown }) => {
      const key = settlementProbeKey(target)
      state.probeCalls.push(`${connector} ${key}`)
      state.duringProbe?.()
      return state.probes.get(key) ?? { ok: true, provedComplete: true, records: [] }
    },
  },
})

const payload = (accountingInvoiceId: string, extra: Record<string, unknown> = {}) =>
  ({ accountingInvoiceId, bankAccountId: 'bank-1', amount: 10, paymentDate: '2026-08-01', ...extra })

let clock = 0
const row = (r: Omit<Row, 'createdAt' | 'connector' | 'attemptRevision'> & { connector: string; attemptRevision?: number }): Row =>
  // attemptRevision 1 by default: a row that has been claimed once and failed, which is what every
  // FAILED row in these scenarios is. Revision 0 means "no processor ever fenced this row" and is
  // refused per-row by construction (o3d-e2mz) — a state a separate test covers deliberately.
  ({ attemptRevision: 1, ...r, createdAt: new Date(1_700_000_000_000 + (clock += 1000)) })

function seed(connector: string) {
  clock = 0
  state.rows = [
    // AMBIGUOUS: two failed payments for one order against the SAME invoice, neither carrying a
    // token, so each derives its own row id. Either may have committed.
    row({ id: 'a1', connector, type: 'INVOICE_PAYMENT', referenceType: 'SalesOrder', referenceId: 'so-1', status: 'FAILED', payload: payload('inv-1') }),
    row({ id: 'a2', connector, type: 'INVOICE_PAYMENT', referenceType: 'SalesOrder', referenceId: 'so-1', status: 'FAILED', payload: payload('inv-1') }),
    // SAFE: a lone failed payment whose attempt the ledger does not hold.
    row({ id: 'b1', connector, type: 'INVOICE_PAYMENT', referenceType: 'SalesOrder', referenceId: 'so-2', status: 'FAILED', payload: payload('inv-2') }),
    // SAFE: not money-moving. A duplicate PDF is not a financial error — but only ONE may go
    // live at a time, because the partial unique index covers INVOICE_PDF too.
    row({ id: 'c1', connector, type: 'INVOICE_PDF', referenceType: 'SalesOrder', referenceId: 'so-3', status: 'FAILED', payload: payload('inv-3') }),
    row({ id: 'c2', connector, type: 'INVOICE_PDF', referenceType: 'SalesOrder', referenceId: 'so-3', status: 'FAILED', payload: payload('inv-3') }),
    // AMBIGUOUS via a NON-FAILED sibling: the SYNCED row demonstrably reached the ledger under a
    // different token, so re-posting the failed one lands a second payment beside it. A sibling
    // snapshot restricted to FAILED would never see this.
    row({ id: 'd1', connector, type: 'INVOICE_PAYMENT', referenceType: 'SalesOrder', referenceId: 'so-4', status: 'FAILED', payload: payload('inv-4') }),
    row({ id: 'd2', connector, type: 'INVOICE_PAYMENT', referenceType: 'SalesOrder', referenceId: 'so-4', status: 'SYNCED', payload: payload('inv-4') }),
    // Another connector's ambiguous scope — must be invisible to this action entirely.
    row({ id: 'x1', connector: 'other', type: 'INVOICE_PAYMENT', referenceType: 'SalesOrder', referenceId: 'so-9', status: 'FAILED', payload: payload('inv-9') }),
    row({ id: 'x2', connector: 'other', type: 'INVOICE_PAYMENT', referenceType: 'SalesOrder', referenceId: 'so-9', status: 'FAILED', payload: payload('inv-9') }),
  ]
  state.activities = []
  state.events = []
  state.probes = new Map()
  state.probeCalls = []
  state.history = []
  state.afterNextFindMany = null
}

const statusOf = (id: string) => state.rows.find((r) => r.id === id)?.status

/**
 * Make the two-token scope on so-1 genuinely ambiguous: the ledger holds a payment matching what
 * BOTH attempts sent, so one of them committed and nobody can say which. Set explicitly per test
 * rather than in the seed, because an ambiguous scope whose attempts are all provably ABSENT from
 * the ledger is deliberately recoverable now, and conflating the two would hide that.
 */
const ledgerHoldsTheAttemptOn = (invoiceId: string) =>
  state.probes.set(`INVOICE_PAYMENT ${invoiceId} `, {
    ok: true,
    provedComplete: true,
    records: [{ amount: toDecimal(10), date: '2026-08-01', id: 'PAY-A' }],
  })

const ACTIONS = [
  { connector: 'xero', module: '@/app/actions/xero-sync', fn: 'retryFailedXeroSync', refusalAction: 'xero_manual_retry_refused' },
] as const

type RetryFn = (entryId?: string) => Promise<{ success: boolean; reset: number; refused?: number; notAttempted?: number; error?: string }>

/**
 * o3d-e2mz: a per-row retry now carries the attempt the operator was looking at, and Xero refuses one
 * that names none. The wrapper supplies the row's CURRENT revision, which is exactly what the sync log
 * would have shown them — so every scenario below still exercises the o3d-0m56 guard rather than
 * bouncing off the attempt preflight. A connector that stamps no revision ignores the argument.
 *
 * Passing the live value is deliberate: a hard-coded one would go stale the moment a scenario revives a
 * row, and the tests that are ABOUT a stale revision pass their own (see manual-retry-guard.test.ts).
 */
async function load(action: (typeof ACTIONS)[number]): Promise<RetryFn> {
  const mod = await import(action.module) as Record<string, unknown>
  const impl = mod[action.fn] as (entryId?: string, expectedAttemptRevision?: number, bulk?: { confirmed: true; rowIds: string[]; attemptRevisions: Record<string, number> }) => ReturnType<RetryFn>
  // The bulk form now needs the operator's confirmation of the rows reviewed; the wrapper supplies
  // exactly the rows that are FAILED at call time, which is what the confirmation dialog would show.
  return (entryId?: string) => {
    const failed = state.rows.filter((row) => row.status === 'FAILED' && row.connector === action.connector)
    return impl(
      entryId,
      entryId == null ? undefined : state.rows.find((row) => row.id === entryId)?.attemptRevision,
      entryId == null
        ? { confirmed: true, rowIds: failed.map((row) => row.id), attemptRevisions: Object.fromEntries(failed.map((row) => [row.id, row.attemptRevision])) }
        : undefined,
    )
  }
}

for (const action of ACTIONS) {
  test(`${action.connector}: the per-row retry REFUSES an ambiguous scope and leaves the row FAILED (o3d-0m56)`, async () => {
    seed(action.connector)
    ledgerHoldsTheAttemptOn('inv-1')
    const retry = await load(action)

    const result = await retry('a1')

    assert.equal(result.success, false, 'the operator must be told, not silently given a no-op')
    assert.equal(result.reset, 0)
    assert.match(String(result.error), /could post a second payment/)
    assert.match(String(result.error), /SalesOrder so-1/, 'the refusal must name the reference')
    assert.equal(statusOf('a1'), 'FAILED', 'the row must NOT be re-queued')
    assert.equal(statusOf('a2'), 'FAILED', 'and neither must its sibling')

    const refusal = state.activities.filter((entry) => entry.action === action.refusalAction)
    assert.equal(refusal.length, 1, 'the refusal must be recorded exactly once')
    assert.deepEqual(refusal[0]?.metadata?.syncLogIds, ['a1'], 'only the row the operator clicked')
  })

  test(`${action.connector}: the per-row retry allows a lone failed payment the LEDGER does not hold (o3d-0m56)`, async () => {
    // The narrowness that matters: the id filter hides the siblings, so a guard that judged on
    // row count would refuse every single-row retry there is. It is allowed because the ledger
    // was ASKED and answered — not because one row looks harmless.
    seed(action.connector)
    const retry = await load(action)

    const result = await retry('b1')

    assert.equal(result.success, true)
    assert.equal(result.reset, 1)
    assert.equal(result.refused, undefined)
    assert.equal(statusOf('b1'), 'PENDING')
    assert.deepEqual(state.probeCalls, [`${action.connector} INVOICE_PAYMENT inv-2 `], 'the ledger must be asked exactly once')
  })

  test(`${action.connector}: a lone failed payment the ledger ALREADY holds is refused (o3d-0m56)`, async () => {
    // Codex finding 1, and the whole reason the settlement probe exists. One row, one token,
    // nothing ambiguous — and the attempt committed before its response was lost. Re-posting it
    // is a second payment, and the remote's idempotency window closed minutes after the failure.
    seed(action.connector)
    state.probes.set('INVOICE_PAYMENT inv-2 ', {
      ok: true,
      provedComplete: true,
      records: [{ amount: toDecimal(10), date: '2026-08-01', id: 'PAY-1' }],
    })
    const retry = await load(action)

    const result = await retry('b1')

    assert.equal(result.success, false)
    assert.equal(result.reset, 0)
    assert.equal(result.refused, 1)
    assert.match(String(result.error), /already holds a settlement/)
    assert.match(String(result.error), /PAY-1/, 'the refusal must name the evidence')
    assert.equal(statusOf('b1'), 'FAILED', 'the row must NOT be re-queued')
  })

  test(`${action.connector}: a ledger that cannot be asked refuses the retry (o3d-0m56)`, async () => {
    // Fail closed. An unanswered question about money that may already be posted is not
    // permission to post again.
    seed(action.connector)
    state.probes.set('INVOICE_PAYMENT inv-2 ', { ok: false, reason: 'HTTP 503' })
    const retry = await load(action)

    const result = await retry('b1')

    assert.equal(result.success, false)
    assert.equal(result.reset, 0)
    assert.match(String(result.error), /could not establish/)
    assert.match(String(result.error), /HTTP 503/, 'the operator must be told WHY it could not be established')
    assert.equal(statusOf('b1'), 'FAILED')
  })

  test(`${action.connector}: a settlement for a DIFFERENT amount or date does not refuse (o3d-0m56)`, async () => {
    // The stranding direction has a cost too: an invoice part-paid by something else must not
    // permanently block the payment IMS is retrying. Only a settlement matching THIS attempt does.
    seed(action.connector)
    state.probes.set('INVOICE_PAYMENT inv-2 ', {
      ok: true,
      provedComplete: true,
      records: [
        { amount: toDecimal(10), date: '2026-07-01', id: 'PAY-OLD' },
        { amount: toDecimal(25), date: '2026-08-01', id: 'PAY-OTHER' },
      ],
    })
    const retry = await load(action)

    assert.equal((await retry('b1')).reset, 1)
    assert.equal(statusOf('b1'), 'PENDING')
  })

  test(`${action.connector}: "Retry All" re-queues the safe scopes and refuses only the unsafe ones (o3d-0m56)`, async () => {
    // The worst version of the bug: one click re-queued EVERY ambiguous scope at once, each row
    // under its own distinct token. It must now split the batch rather than passing or failing
    // it whole — AND revive at most one row per document, which is what the production unique
    // index allows (Codex finding 4).
    seed(action.connector)
    ledgerHoldsTheAttemptOn('inv-1')
    const retry = await load(action)

    const result = await retry()

    assert.equal(result.success, true)
    assert.equal(result.reset, 2, 'b1 and ONE of the two PDF rows')
    assert.equal(result.refused, 4, 'a1, a2, d1 — and the second PDF row, deferred')

    assert.equal(statusOf('a1'), 'FAILED')
    assert.equal(statusOf('a2'), 'FAILED')
    assert.equal(statusOf('d1'), 'FAILED', 'a SYNCED sibling under another token is money already posted')
    assert.equal(statusOf('b1'), 'PENDING')
    assert.equal(statusOf('c1'), 'PENDING', 'the oldest PDF row goes live')
    assert.equal(statusOf('c2'), 'FAILED', 'and the second must NOT, or the unique index rejects the write')

    assert.equal(statusOf('d2'), 'SYNCED', 'the reset must never touch a non-FAILED row')
    assert.equal(statusOf('x1'), 'FAILED', 'another connector\'s rows are out of scope entirely')

    const refusals = state.activities.filter((entry) => entry.action === action.refusalAction)
    assert.equal(refusals.length, 3, 'one warning per refused SCOPE, not one per refused row')
    assert.deepEqual(
      refusals.map((entry) => entry.metadata?.syncLogIds).sort(),
      [['a1', 'a2'], ['c2'], ['d1']].sort(),
    )
  })

  test(`${action.connector}: two same-token failed payments revive exactly ONE (o3d-0m56)`, async () => {
    // Codex finding 4, on the money path. A shared token makes the pair unambiguous — correctly
    // — but reviving both is two live rows for one invoice: PostgreSQL rejects the statement,
    // the atomic updateMany rolls back, and NOTHING in the click is reset, safe scopes included.
    seed(action.connector)
    const shared = { _followUpIdempotencyKey: 'followup:invoice-payment:so-1' }
    for (const id of ['a1', 'a2']) {
      const target = state.rows.find((r) => r.id === id)!
      target.payload = payload('inv-1', shared)
    }
    const retry = await load(action)

    const result = await retry()

    assert.equal(statusOf('a1'), 'PENDING', 'the OLDEST postable row is the one revived')
    assert.equal(statusOf('a2'), 'FAILED', 'its twin waits rather than breaking the whole batch')
    assert.equal(statusOf('b1'), 'PENDING', 'and an unrelated scope is reset in the same click')
    assert.ok(result.reset >= 2)

    const deferred = state.activities.filter((entry) => entry.action === action.refusalAction)
      .find((entry) => (entry.metadata?.syncLogIds as string[] | undefined)?.includes('a2'))
    assert.ok(deferred, 'the deferred row must be recorded, not silently skipped')
    assert.match(String(deferred?.description), /one entry for SalesOrder so-1 can be queued at a time/)
  })

  test(`${action.connector}: a LIVE sibling blocks the revival (o3d-0m56)`, async () => {
    // A PENDING sibling owns the scope's single live slot. Reviving beside it is a second live
    // attempt at the same settlement, and for an index-covered type the write is rejected outright.
    //
    // The two SHARE a token deliberately: a different one would refuse on ambiguity and prove
    // nothing about this rule.
    seed(action.connector)
    const shared = { _followUpIdempotencyKey: 'followup:invoice-payment:so-2' }
    state.rows.find((r) => r.id === 'b1')!.payload = payload('inv-2', shared)
    state.rows.push(row({
      id: 'b2', connector: action.connector, type: 'INVOICE_PAYMENT', referenceType: 'SalesOrder',
      referenceId: 'so-2', status: 'PENDING', payload: payload('inv-2', shared),
    }))
    const retry = await load(action)

    const result = await retry('b1')

    assert.equal(result.success, false)
    assert.equal(statusOf('b1'), 'FAILED')
    assert.match(String(result.error), /already queued or has posted/)
    assert.match(String(result.error), /b2 PENDING/, 'the refusal must name what is holding the slot')
  })

  test(`${action.connector}: the reset happens INSIDE the scope lock (o3d-0m56)`, async () => {
    // Codex finding 3. The verdict was computed from one snapshot and applied by a later,
    // unfenced statement; a row queued in between could reach FAILED unseen and both tokens post.
    // Read, plan and reset now share one transaction that holds the scope's advisory lock.
    seed(action.connector)
    const retry = await load(action)

    await retry('b1')

    const tx = state.events.find((e) => e.kind === 'updateMany')?.tx
    assert.ok(tx && tx !== '-', 'the reset must run inside a transaction')
    const inTx = state.events.filter((e) => e.tx === tx).map((e) => e.kind)
    assert.deepEqual(inTx, ['lock', 'findMany', 'updateMany'],
      'the lock must be taken BEFORE the sibling read, and the reset must follow both in the same transaction')
    const lock = state.events.find((e) => e.kind === 'lock')
    assert.match(String(lock?.detail), /pg_advisory_xact_lock/)
  })

  test(`${action.connector}: a non-money retry neither probes the ledger nor takes the lock (o3d-0m56)`, async () => {
    // The refusal has to stay narrow, and so does its cost: a duplicate PDF is not a financial
    // error, and putting an API call and a lock behind every routine retry would be a new problem.
    seed(action.connector)
    const retry = await load(action)

    const result = await retry('c1')

    assert.equal(result.reset, 1)
    assert.equal(statusOf('c1'), 'PENDING')
    assert.deepEqual(state.probeCalls, [], 'no ledger read for a PDF')
    assert.deepEqual(state.events.filter((e) => e.kind === 'lock'), [], 'and no money lock either')
  })
}

for (const action of ACTIONS) {
  test(`${action.connector}: two tokens the ledger holds NEITHER of are recoverable (o3d-0m56)`, async () => {
    // Codex round 2, medium. Before this, two failed attempts under different tokens made the
    // document permanently un-retryable even when the ledger positively showed that neither had
    // landed — and there is no per-row resolution action to escape through. Exactly one row is
    // revived; the other is deferred, not lost.
    seed(action.connector)
    const retry = await load(action)

    const result = await retry('a1')

    assert.equal(result.success, true)
    assert.equal(result.reset, 1)
    assert.equal(statusOf('a1'), 'PENDING')
    assert.equal(statusOf('a2'), 'FAILED', 'its rival waits rather than going live beside it')
    assert.deepEqual(state.probeCalls, [`${action.connector} INVOICE_PAYMENT inv-1 `],
      'one reading of the document answers for every attempt against it')
  })
}

// ─────────────── WP2 S6: the writer-side cut-off at the re-queue ───────────────
//
// A FAILED row queued before the destination's live-from instant is never made claimable again by the manual retry, per row or in bulk. The
// row types here are IMS-owned in the live phase (STOCK_RECEIPT is an inventory journal), so the producer DECISION says LIVE and only the
// cut-off can refuse: that is what isolates this arm from the shadow refusal beside it.
//
// Named mutation (shown red in the PR, restored from a copy, md5-verified):
//  b  retry-ignores-the-cutoff   the per-candidate cut-off check is removed from retryFailedXeroSync: both arms below go red

const CUTOFF_ENV_KEYS = ['PRODUCER_HOLD_ENFORCED_DESTINATIONS', 'XERO_WRITE_ALLOWED_TENANT', 'XERO_WRITES_LIVE_FROM'] as const
async function withLiveXero<T>(liveFrom: string | null, fn: () => Promise<T>): Promise<T> {
  const saved = CUTOFF_ENV_KEYS.map((key) => [key, process.env[key]] as const)
  for (const key of CUTOFF_ENV_KEYS) delete process.env[key]
  if (liveFrom !== null) {
    process.env.PRODUCER_HOLD_ENFORCED_DESTINATIONS = 'xero'
    process.env.XERO_WRITE_ALLOWED_TENANT = '4f7f0c6e-1111-4222-8333-944455556666'
    process.env.XERO_WRITES_LIVE_FROM = liveFrom
  }
  try { return await fn() } finally {
    for (const key of CUTOFF_ENV_KEYS) delete process.env[key]
    for (const [key, value] of saved) if (value !== undefined) process.env[key] = value
  }
}

function seedCutoffRows(): void {
  seed('xero')
  // Two FAILED journals for different documents. s-old was created in Nov 2023; s-new is given a creation time after the instant used below.
  state.rows.push(
    row({ id: 's-old', connector: 'xero', type: 'STOCK_RECEIPT', referenceType: 'CogsEntry', referenceId: 'ce-old', status: 'FAILED', payload: { date: '2026-08-01' } }),
    row({ id: 's-new', connector: 'xero', type: 'STOCK_RECEIPT', referenceType: 'CogsEntry', referenceId: 'ce-new', status: 'FAILED', payload: { date: '2026-08-01' } }),
  )
  state.rows.find((r) => r.id === 's-new')!.createdAt = new Date('2024-06-01T00:00:00Z')
}

test('xero: the per-row retry of a FAILED row queued before the live-from instant is REFUSED with the single-sourced sentence and the row stays FAILED; a later row is re-queued (control)', async () => {
  seedCutoffRows()
  const retry = await load(ACTIONS[0])
  await withLiveXero('2024-01-01T00:00:00Z', async () => {
    const refused = await retry('s-old')
    console.log(`# retry pre-cutoff: ${JSON.stringify({ success: refused.success, reset: refused.reset, error: refused.error?.slice(0, 90) })}`)
    assert.equal(refused.success, false)
    assert.equal(refused.reset, 0)
    assert.match(String(refused.error), /^Not sent by IMS: this was queued before writes to Xero went live on this installation \(2024-01-01T00:00:00\.000Z\)/)
    assert.match(String(refused.error), /check Xero before acting/)
    assert.equal(statusOf('s-old'), 'FAILED', 'the row was NOT made claimable again')
    const allowed = await retry('s-new')
    assert.equal(allowed.success, true, 'CONTROL: the identical action re-queues a row created after the instant')
    assert.equal(allowed.reset, 1)
    assert.equal(statusOf('s-new'), 'PENDING')
  })
})

test('xero: "Retry All" re-queues only the rows created after the live-from instant; with the switch OFF it re-queues the old one too (the legacy behaviour, byte for byte)', async () => {
  seedCutoffRows()
  const retry = await load(ACTIONS[0])
  await withLiveXero('2024-01-01T00:00:00Z', async () => {
    const bulk = await retry()
    console.log(`# bulk: reset=${bulk.reset} refused=${bulk.refused}; old=${statusOf('s-old')} new=${statusOf('s-new')}`)
    assert.equal(statusOf('s-old'), 'FAILED', 'the pre-cut-off row stays FAILED')
    assert.equal(statusOf('s-new'), 'PENDING')
  })
  seedCutoffRows()
  await withLiveXero(null, async () => {
    await retry()
    assert.equal(statusOf('s-old'), 'PENDING', 'CONTROL: switch off, nothing is refused on account of its age')
    assert.equal(statusOf('s-new'), 'PENDING')
  })
})

// A bulk retry makes at most MAX_LEDGER_FETCHES_PER_RETRY ledger reads (Xero allows 60 a minute per tenant).
function seedBacklog(count: number) {
  clock = 0
  state.rows = Array.from({ length: count }, (_, i) =>
    row({ id: `p${i}`, connector: 'xero', type: 'INVOICE_PAYMENT', referenceType: 'SalesOrder', referenceId: `so-p${i}`, status: 'FAILED', payload: payload(`inv-p${i}`) }))
  state.activities = []
  state.events = []
  state.probes = new Map()
  state.probeCalls = []
  state.history = []
}

test('xero: a bulk retry over more failed payments than the probe bound reads only the bound and reports the rest as not attempted, with no warnings for them', async () => {
  const { MAX_LEDGER_FETCHES_PER_RETRY } = await import('@/lib/domain/accounting/retry-not-attempted')
  const total = MAX_LEDGER_FETCHES_PER_RETRY + 7
  seedBacklog(total)
  const retry = await load(ACTIONS[0])
  const result = await retry()
  assert.equal(state.probeCalls.length, MAX_LEDGER_FETCHES_PER_RETRY)
  assert.equal(result.success, true)
  assert.equal(result.reset, MAX_LEDGER_FETCHES_PER_RETRY)
  assert.equal(result.notAttempted, 7)
  assert.equal(result.refused, undefined, 'not attempted is not a refusal')
  assert.equal(state.rows.filter((r) => r.status === 'FAILED').length, 7, 'the rest stay FAILED')
  assert.equal(state.activities.filter((a) => a.action === 'xero_manual_retry_refused').length, 0, 'no per-scope warning')
  // Running it again picks the remainder up.
  state.probeCalls = []
  const again = await retry()
  assert.equal(again.reset, 7)
  assert.equal(again.notAttempted, undefined)
})

test('xero: a 429 mid-batch stays UNKNOWN and refuses its row, stops further reads, and is summarised in ONE activity entry', async () => {
  seedBacklog(6)
  state.probes.set('INVOICE_PAYMENT inv-p2 ', { ok: false, reason: 'Xero GET failed: HTTP 429 rate limit exceeded' })
  const retry = await load(ACTIONS[0])
  const result = await retry()
  assert.equal(state.probeCalls.length, 3, 'no read after the 429')
  assert.equal(result.reset, 2)
  assert.equal(result.refused, 1)
  assert.equal(result.notAttempted, 3)
  assert.equal(statusOf('p2'), 'FAILED', 'fail closed: the 429 row is refused')
  assert.equal(state.activities.filter((a) => a.action === 'xero_manual_retry_refused').length, 0)
  const summary = state.activities.filter((a) => a.action === 'xero_manual_retry_probe_rate_limited')
  assert.equal(summary.length, 1)
  assert.deepEqual(summary[0]?.metadata?.syncLogIds, ['p2'])
  assert.equal(summary[0]?.metadata?.notAttempted, 3)
})

test('xero: a 429 on the first read refuses that row and reports the rest not attempted, resetting none', async () => {
  seedBacklog(3)
  state.probes.set('INVOICE_PAYMENT inv-p0 ', { ok: false, reason: 'HTTP 429' })
  const retry = await load(ACTIONS[0])
  const result = await retry()
  assert.equal(result.reset, 0)
  assert.equal(result.refused, 1)
  assert.equal(result.notAttempted, 2)
})

test('xero: starvation: 45 permanently refused old documents do not keep newer ones from being reached across clicks', async () => {
  seedBacklog(45 + 10)
  // The oldest 45 are held by the ledger for good.
  for (let i = 0; i < 45; i++) {
    state.probes.set(`INVOICE_PAYMENT inv-p${i} `, { ok: true, provedComplete: true, records: [{ amount: toDecimal(10), date: '2026-08-01', id: `PAY-${i}` }] })
  }
  const retry = await load(ACTIONS[0])
  const first = await retry()
  assert.equal(first.reset, 0)
  const afterFirst = state.rows.filter((r) => r.status === 'PENDING').length
  assert.equal(afterFirst, 0, 'the first click spent its 40 reads on the oldest, all refused')
  const second = await retry()
  assert.ok(second.reset >= 10, `the second click reaches the newer documents first (reset ${second.reset})`)
  for (let i = 45; i < 55; i++) assert.equal(statusOf(`p${i}`), 'PENDING', `p${i} reached`)
})

test('xero: a row whose probe got a 429 but is refused for ANOTHER reason keeps its own refusal warning', async () => {
  seedBacklog(1)
  state.rows.push(row({ id: 'q1', connector: 'xero', type: 'INVOICE_PAYMENT', referenceType: 'SalesOrder', referenceId: 'so-p0', status: 'FAILED', payload: payload('inv-p0', { paymentId: 'other' }) }))
  state.probes.set('INVOICE_PAYMENT inv-p0 ', { ok: false, reason: 'HTTP 429' })
  // two failed rows, two tokens, one document: refused as ambiguous (multi-token), not as ledger-unknown
  const retry = await load(ACTIONS[0])
  const result = await retry()
  assert.equal(result.reset, 0)
  assert.ok(state.activities.some((a) => a.action === 'xero_manual_retry_refused'), 'the multi-token refusal is warned on its own')
  assert.equal(state.activities.filter((a) => a.action === 'xero_manual_retry_probe_rate_limited').length, 0)
})

test('xero: the per-row retry keeps its own refusal action on a 429 and never mentions Retry All', async () => {
  seedBacklog(1)
  state.probes.set('INVOICE_PAYMENT inv-p0 ', { ok: false, reason: 'HTTP 429' })
  const retry = await load(ACTIONS[0])
  const result = await retry('p0')
  assert.equal(result.success, false)
  assert.doesNotMatch(String(result.error), /Retry All/)
  assert.equal(state.activities.filter((a) => a.action === 'xero_manual_retry_refused').length, 1)
  assert.equal(state.activities.filter((a) => a.action === 'xero_manual_retry_probe_rate_limited').length, 0)
})

test('xero: the summary names a daily limit differently and never prints "0 further"', async () => {
  seedBacklog(2)
  state.probes.set('INVOICE_PAYMENT inv-p0 ', { ok: false, reason: 'Xero HTTP 429 retry after 3600000ms' })
  const retry = await load(ACTIONS[0])
  await retry()
  const summary = state.activities.find((a) => a.action === 'xero_manual_retry_probe_rate_limited')
  assert.ok(summary)
  assert.doesNotMatch(String(summary.description), /Wait a minute/)
  const quiet = (seedBacklog(1), state.probes.set('INVOICE_PAYMENT inv-p0 ', { ok: false, reason: 'HTTP 429' }), await retry())
  assert.equal(quiet.notAttempted, undefined)
  const last = state.activities.filter((a) => a.action === 'xero_manual_retry_probe_rate_limited').at(-1)
  assert.doesNotMatch(String(last?.description), /0 further/)
})

test('xero: the per-row retry honours an operator ledger check for THIS attempt and its own receipt, and only that', async () => {
  const { settlementRecordFingerprint } = await import('@/lib/domain/accounting/operator-ledger-check')
  const unreadable = { id: 'PAY-H', amount: null, unreadableAmount: '40.005', date: '2026-08-02', reference: null }
  const checkFor = (over: Record<string, unknown> = {}) => ({
    id: 'chk-1', syncLogId: 'f1', paymentId: 'pay-f', connector: 'xero', ledgerDocumentId: 'inv-f', ledgerRecordIds: ['PAY-H'],
    ledgerRecordFingerprints: [settlementRecordFingerprint(unreadable)], tenantId: 't', connectionGeneration: 'g', ...over,
  })
  const attempt = async (checks: Array<Record<string, unknown>>) => {
    clock = 0
    state.rows = [row({ id: 'f1', connector: 'xero', type: 'INVOICE_PAYMENT', referenceType: 'SalesOrder', referenceId: 'so-f', status: 'FAILED', payload: payload('inv-f', { paymentId: 'pay-f', currency: 'GBP' }) })]
    state.activities = []; state.events = []; state.probeCalls = []; state.history = []
    state.probes = new Map([['INVOICE_PAYMENT inv-f ', { ok: true, provedComplete: true, records: [unreadable], answeredBy: { tenantId: 't', connectionGeneration: 'g' } } as unknown as LedgerSettlementProbe]])
    state.checks = checks
    return (await load(ACTIONS[0]))('f1')
  }
  const withCheck = await attempt([checkFor()])
  assert.equal(withCheck.success, true)
  assert.equal(withCheck.reset, 1)
  assert.equal(statusOf('f1'), 'PENDING')
  for (const other of [[], [checkFor({ syncLogId: 'other-attempt' })], [checkFor({ paymentId: 'pay-other' })]]) {
    const refused = await attempt(other)
    assert.equal(refused.reset, 0)
    assert.equal(statusOf('f1'), 'FAILED', 'no check for this attempt and receipt: unchanged, refused')
  }
  state.checks = []
})

// The ledger reads take time. What the operator confirmed is compared again in the write itself.
test('xero: "Retry All" leaves a row that failed again, and one that newly failed, during the ledger reads FAILED and says so', async () => {
  seed('xero')
  const retry = await load(ACTIONS[0])
  state.duringProbe = () => {
    state.duringProbe = null
    // b1 was claimed, tried and failed again: same id, same status, a later attempt.
    state.rows.find((r) => r.id === 'b1')!.attemptRevision += 1
    state.rows.push(row({ id: 'late', connector: 'xero', type: 'INVOICE_PDF', referenceType: 'SalesOrder', referenceId: 'so-late', status: 'FAILED', payload: payload('inv-late') }))
  }

  const result = await retry() as { success: boolean; reset: number; changed?: number }

  assert.equal(statusOf('b1'), 'FAILED', 'a later attempt than the one confirmed is not re-queued')
  assert.equal(statusOf('late'), 'FAILED')
  assert.equal(statusOf('c1'), 'PENDING', 'control: an unchanged confirmed row is still re-queued')
  assert.equal(result.success, true)
  assert.equal(result.changed, 2)
})

// null is how a client can send "no row": it is the same bulk request as leaving the id out.
for (const noRow of [undefined, null]) test(`xero: "Retry All" (row id ${noRow}) whose only rows changed during the ledger reads reports failure, not success`, async () => {
  seedBacklog(1)
  const retry = await load(ACTIONS[0])
  state.duringProbe = () => { state.rows[0]!.attemptRevision += 1 }

  const result = await retry(noRow as undefined) as { success: boolean; reset: number; changed?: number; error?: string }
  state.duringProbe = null

  assert.equal(result.success, false)
  assert.equal(result.reset, 0)
  assert.equal(result.changed, 1)
  assert.match(String(result.error), /failed after you confirmed/)
  assert.equal(statusOf('p0'), 'FAILED')
})

/**
 * THE RETRY OF A FOLLOW-UP UNDER THE PRODUCER-SIDE HOLD. A bill attachment and an invoice note carry no date of their own: their
 * business-event time is the dated row they were raised from, found through `sourceEntryId`. Both places the retry asks the hold
 * (the selected candidates, and the row that turned FAILED after the candidate read) must hand that resolved date to the decision.
 * Without it every follow-up reads as undated and is refused for good.
 */
const HOLD_ENV = {
  PRODUCER_HOLD_ENFORCED_DESTINATIONS: 'xero,woocommerce',
  XERO_WRITE_ALLOWED_TENANT: '4f7f0c6e-1111-4222-8333-944455556666',
  XERO_WRITES_LIVE_FROM: '2026-01-01T00:00:00Z',
  WC_WRITEBACK_ALLOWED_ORIGIN: 'https://shop.example.test',
  WC_WRITES_LIVE_FROM: '2026-01-01T00:00:00Z',
}

async function underHold<T>(fn: () => Promise<T>): Promise<T> {
  const saved = Object.keys(HOLD_ENV).map((key) => [key, process.env[key]] as const)
  Object.assign(process.env, HOLD_ENV)
  try { return await fn() } finally {
    for (const [key, value] of saved) { if (value === undefined) delete process.env[key]; else process.env[key] = value }
  }
}

type ChainLink = { id: string; type: string; status: string; payload: Record<string, unknown> }

const FOLLOW_UP_CHAINS: Array<{ type: string; referenceType: string; chain: (date: string) => ChainLink[] }> = [
  {
    type: 'BILL_ATTACHMENT',
    referenceType: 'PurchaseInvoice',
    chain: (date) => [
      { id: 'bill', type: 'PURCHASE_INVOICE', status: 'SYNCED', payload: { date } },
      { id: 'follow-up', type: 'BILL_ATTACHMENT', status: 'FAILED', payload: { accountingInvoiceId: 'xero-bill', sourceEntryId: 'bill' } },
    ],
  },
  {
    type: 'WC_INVOICE_NOTE',
    referenceType: 'SalesOrder',
    chain: (date) => [
      { id: 'invoice', type: 'SALES_INVOICE', status: 'SYNCED', payload: { date } },
      { id: 'pdf', type: 'INVOICE_PDF', status: 'SYNCED', payload: { sourceEntryId: 'invoice' } },
      { id: 'follow-up', type: 'WC_INVOICE_NOTE', status: 'FAILED', payload: { sourceEntryId: 'pdf' } },
    ],
  },
]

function seedChain(followUp: (typeof FOLLOW_UP_CHAINS)[number], date: string) {
  seed('xero')
  state.rows = followUp.chain(date).map((link) => ({
    ...link, connector: 'xero', referenceType: followUp.referenceType, referenceId: 'doc-1',
    // Created after the live-from instant, so the writer-side cut-off does not decide any case here.
    createdAt: new Date('2026-03-01T00:00:00Z'), attemptRevision: 1,
  }))
}

const RETRY_PATHS: Array<{ path: string; run: (retry: RetryFn) => ReturnType<RetryFn> }> = [
  { path: 'the per-row retry', run: (retry) => retry('follow-up') },
  { path: 'Retry All', run: (retry) => retry() },
  {
    path: 'the per-row retry of a row that failed after the candidate read',
    run: (retry) => {
      const target = state.rows.find((r) => r.id === 'follow-up')!
      target.status = 'PROCESSING'
      state.afterNextFindMany = () => { target.status = 'FAILED' }
      return retry('follow-up')
    },
  },
]

for (const followUp of FOLLOW_UP_CHAINS) {
  for (const { path, run } of RETRY_PATHS) {
    test(`xero: under the producer hold, ${path} of a ${followUp.type} is judged by its dated parent`, async () => {
      const retry = await load(ACTIONS[0])
      await underHold(async () => {
        seedChain(followUp, '2026-05-30')
        const live = await run(retry)
        assert.equal(live.error, undefined)
        assert.equal(live.reset, 1, 'the parent is after the live-from instant, so the follow-up is re-queued')
        assert.equal(statusOf('follow-up'), 'PENDING')

        // CONTROL: the hold really is in force on this path. A parent before the live-from instant holds the follow-up.
        seedChain(followUp, '2025-12-31')
        const held = await run(retry)
        assert.equal(held.reset, 0)
        assert.equal(held.success, false)
        assert.equal(statusOf('follow-up'), 'FAILED')
      })
    })
  }
}
