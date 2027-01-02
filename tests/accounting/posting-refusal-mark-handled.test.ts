import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

/**
 * o3d-j625 r6/r7 — "MARK AS HANDLED", AND (r7, owner decision 2026-09-19 "Handled + stop retry") IMS NEVER
 * POSTS A POSTING SOMEONE MARKED HANDLED.
 *
 * Driven through the real server action and the real domain function, over table doubles that APPLY the
 * where-clauses they are given (id, still outstanding, a markable kind; the sync rows' status, claim
 * revision and external id), so what is asserted is which rows each write can reach.
 */
type Refusal = {
  id: string; type: string; referenceType: string; referenceId: string; scope: string; kind: string | null
  resolvedAt: Date | null; resolution: string | null; resolvedBy: string | null; resolutionNote: string | null
  suppressedAt: Date | null; firstRefusedAt: Date; refusedCount: number; detail: unknown; reason?: string
  /** o3d-j625 r16: the hand-posting claim's two columns, NULL as the migration leaves every existing row. */
  handPostClaimedAt: Date | null; handPostClaimedBy: string | null
  /** The unmark's trace of the mark it reversed, and the counters it restates. */
  lastMarkedBy?: string | null; lastMarkedAt?: Date | null; lastMarkNote?: string | null; unmarkedAt?: Date | null
  lastRefusedAt?: Date; handPostDeferredCount?: number
  /** The sync row ids the mark saw (written by the mark); absent = a mark that predates the column. */
  markedSyncRowIds?: string[] | null
}
type SyncRow = {
  id: string; connector: string; type: string; referenceType: string; referenceId: string; status: string
  attemptRevision: number; externalTransactionId: string | null; payload: unknown; errorMessage?: string | null
  /** o3d-1e7sl: absent = NULL (the connector's own writeback), as the double's `findMany` fills in. */
  settlementBasis?: string | null; abandonedBeforeRemoteCall?: boolean | null; createdAt?: Date | null
  /** The canonical never-attempted record; `sync()` defaults to a row created in custody that never attempted. */
  remoteAttemptedAt?: Date | null; attemptStampingCustodyAt?: Date | null
}
const refusals: Refusal[] = []
const syncRows: SyncRow[] = []
const permissionsAsked: string[] = []
const activity: Array<{ action: string; metadata?: Record<string, unknown> }> = []
/** Audit rows written through `logActivityInTransaction`, i.e. INSIDE the caller's transaction. */
const txActivity: Array<{ action: string; userId?: string | null; description?: string; metadata?: Record<string, unknown> }> = []
const locks: string[] = []
const mirrorWrites: Array<{ syncLogId?: string; status: string; voidBasis?: string }> = []
let denyFresh = false

/**
 * o3d-j625 r20 (Codex round 19, HIGH) — THE DOUBLE EVALUATES `AND`, `OR`, `gt` AND `contains` TOO.
 *
 * The claims WALK is a keyset predicate (`handPostClaimedAt gt X OR (= X AND id gt Y)`, nested under an
 * `AND` with the active-claim filter) and the LOOKUP is an `OR` of `contains`. A double that ignored any of
 * them would return every row whatever the query asked — which is exactly the rig fault r18 disclosed on the
 * inbox-surface double, where an unevaluated `handPostClaimedBy` made a viewer-scoped query look correct.
 * These clauses are the subject here, so they are executed rather than skipped.
 */
function matches(row: Record<string, unknown>, where: Record<string, unknown>): boolean {
  for (const [key, condition] of Object.entries(where)) {
    if (key === 'AND') {
      const clauses = (Array.isArray(condition) ? condition : [condition]) as Array<Record<string, unknown>>
      if (!clauses.every((clause) => matches(row, clause))) return false
      continue
    }
    if (key === 'OR') {
      const clauses = (Array.isArray(condition) ? condition : [condition]) as Array<Record<string, unknown>>
      if (!clauses.some((clause) => matches(row, clause))) return false
      continue
    }
    const value = row[key]
    if (condition && typeof condition === 'object' && !(condition instanceof Date)) {
      if ('in' in (condition as object) && !(condition as { in: unknown[] }).in.includes(value)) return false
      if ('not' in (condition as object) && value === (condition as { not: unknown }).not) return false
      if ('gt' in (condition as object)) {
        const bound = (condition as { gt: unknown }).gt
        const left = value instanceof Date ? value.getTime() : value
        const right = bound instanceof Date ? bound.getTime() : bound
        if (!(left !== undefined && left !== null && right !== undefined && right !== null && (left as number | string) > (right as number | string))) return false
      }
      if ('contains' in (condition as object)) {
        const needle = String((condition as { contains: unknown }).contains)
        const insensitive = (condition as { mode?: string }).mode === 'insensitive'
        const haystack = String(value ?? '')
        const hit = insensitive
          ? haystack.toLowerCase().includes(needle.toLowerCase())
          : haystack.includes(needle)
        if (!hit) return false
      }
    } else if (condition instanceof Date) {
      // o3d-j625 r20: the keyset's equality leg compares a DATE (`handPostClaimedAt: after.at`). Two Date
      // objects are never `===`, so without this the tie-break leg matched nothing and a page boundary
      // falling inside a group of same-instant claims dropped every one of them.
      if (!(value instanceof Date) || value.getTime() !== condition.getTime()) return false
    } else if (value !== condition) return false
  }
  return true
}

/** `orderBy` as Prisma takes it: one object, or several applied in order. Dates and strings both compare. */
function sortRefusals(rows: Refusal[], orderBy: unknown): Refusal[] {
  const keys = (Array.isArray(orderBy) ? orderBy : orderBy ? [orderBy] : []) as Array<Record<string, 'asc' | 'desc'>>
  return [...rows].sort((a, b) => {
    for (const key of keys) {
      const [field, direction] = Object.entries(key)[0]!
      const left = (a as unknown as Record<string, unknown>)[field]
      const right = (b as unknown as Record<string, unknown>)[field]
      const l = left instanceof Date ? left.getTime() : left
      const r = right instanceof Date ? right.getTime() : right
      if (l === r) continue
      const cmp = (l as number | string) < (r as number | string) ? -1 : 1
      return direction === 'desc' ? -cmp : cmp
    }
    return 0
  })
}

const refusalTable = {
  // o3d-j625 r20: the claims WALK and the LOOKUP read through these two, so the double has to page and
  // count the way the database does — `take` is honoured, or a page boundary is not a page boundary.
  findMany: async ({ where, orderBy, take }: { where: Record<string, unknown>; orderBy?: unknown; take?: number }) => {
    const hits = sortRefusals(refusals.filter((row) => matches(row as unknown as Record<string, unknown>, where)), orderBy)
    return typeof take === 'number' ? hits.slice(0, take) : hits
  },
  count: async ({ where }: { where: Record<string, unknown> }) =>
    refusals.filter((row) => matches(row as unknown as Record<string, unknown>, where)).length,
  /**
   * A COPY, as a real client returns (o3d-j625 r20). The double used to hand back the LIVE object, so a
   * later `updateMany` in the same call mutated the snapshot the caller was still reading — and
   * `releasePostingHandPostClaim`, which reports `heldSince` from the row it loaded, read back the `null`
   * its own write had just set. That is an artefact of the rig, not of the code, and it is fixed here
   * rather than worked around in the assertion.
   */
  findUnique: async ({ where }: { where: { id?: string; type_referenceType_referenceId_scope?: Record<string, unknown> } }) => {
    const hit = where.id !== undefined
      ? refusals.find((row) => row.id === where.id)
      : refusals.find((row) => matches(row as unknown as Record<string, unknown>, where.type_referenceType_referenceId_scope!))
    return hit ? { ...hit } : null
  },
  updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
    const hits = refusals.filter((row) => matches(row as unknown as Record<string, unknown>, where))
    // o3d-j625 r9: Prisma's atomic increment, modelled — the refusal record now writes an EXISTING row
    // through updateMany (so the write itself can carry `suppressedAt: null`), and a double that stored
    // the operator object would make every attempt-count assertion meaningless.
    for (const hit of hits) {
      const row = hit as unknown as Record<string, unknown>
      for (const [field, value] of Object.entries(data)) {
        row[field] = value && typeof value === 'object' && 'increment' in (value as object)
          ? Number(row[field] ?? 0) + Number((value as { increment: number }).increment)
          : value
      }
    }
    return { count: hits.length }
  },
  upsert: async ({ where, create, update }: { where: { type_referenceType_referenceId_scope: Record<string, unknown> }; create: Record<string, unknown>; update: Record<string, unknown> }) => {
    const hit = refusals.find((row) => matches(row as unknown as Record<string, unknown>, where.type_referenceType_referenceId_scope))
    if (hit) {
      for (const [key, value] of Object.entries(update)) {
        (hit as unknown as Record<string, unknown>)[key] = value && typeof value === 'object' && 'increment' in (value as object)
          ? Number((hit as unknown as Record<string, unknown>)[key] ?? 0) + (value as { increment: number }).increment
          : value
      }
      return hit
    }
    refusals.push({ refusedCount: 1, resolvedAt: null, resolution: null, resolvedBy: null, resolutionNote: null, suppressedAt: null, ...create } as unknown as Refusal)
    return create
  },
}
/**
 * o3d-j625 r16: fired when the posting's sync rows are READ, which is AFTER the refusal row has been
 * re-read under the lock and found markable and BEFORE the resolve. That is the only moment at which the
 * resolve's own `kind` predicate is the thing being tested: `loadRefusalUnderItsKey` now re-reads under the
 * lock, so a kind that changes at lock time is caught there instead, and a test that injected at lock time
 * would leave the resolve's restatement unexamined.
 */
let onSyncRead: (() => void) | null = null
const syncTable = {
  findMany: async ({ where }: { where: Record<string, unknown> }) => {
    onSyncRead?.()
    // o3d-1e7sl: the standing columns default to the connector's own writeback (NULL basis, no flag) - what
    // every row in this file has always meant - so a fixture that does not say reads as confirmed/unflagged.
    return syncRows
      .filter((row) => matches(row as unknown as Record<string, unknown>, where))
      .map((row) => ({ settlementBasis: null, abandonedBeforeRemoteCall: null, ...row }))
  },
  updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
    const hits = syncRows.filter((row) => matches(row as unknown as Record<string, unknown>, where))
    for (const hit of hits) Object.assign(hit, data)
    return { count: hits.length }
  },
}
/** o3d-j625 r7: fired when the per-key lock is taken — the moment another transaction's commit becomes visible. */
let onLock: (() => void) | null = null
const tx = {
  user: { findMany: async ({ where }: { where: { id: { in: string[] } } }) => users.filter((u) => where.id.in.includes(u.id)) },
  accountingPostingRefusal: refusalTable,
  accountingSyncLog: syncTable,
  $executeRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
    locks.push(`${strings.join('?')}:${values.join(',')}`)
    onLock?.()
    return 1
  },
}
/** o3d-j625 r20: the claims page resolves holder NAMES; a user id in an instruction is not actionable. */
const users: Array<{ id: string; name: string | null }> = [
  { id: 'user-1', name: 'Viewer One' },
  { id: 'user-2', name: 'Holder Two' },
]
mock.module('@/lib/db', {
  namedExports: {
    db: {
      ...tx,
      user: { findMany: async ({ where }: { where: { id: { in: string[] } } }) => users.filter((u) => where.id.in.includes(u.id)) },
      $transaction: async <T>(fn: (client: unknown) => Promise<T>) => fn(tx),
    },
  },
})
mock.module('@/lib/domain/accounting/accounting-event-mirror', {
  namedExports: {
    updateMirroredAccountingEventStatus: async (_client: unknown, params: { syncLogId?: string; status: string; voidBasis?: string }) => {
      mirrorWrites.push({ syncLogId: params.syncLogId, status: params.status, voidBasis: params.voidBasis })
      return 'not_found'
    },
  },
})
mock.module('@/lib/auth/server', {
  namedExports: {
    requirePermission: async (permission: string) => { permissionsAsked.push(permission); return { user: { id: 'user-1' } } },
    requireFreshPermission: async (permission: string) => {
      permissionsAsked.push(`fresh:${permission}`)
      if (denyFresh) throw Object.assign(new Error('fresh auth required'), { freshAuth: true })
      return { user: { id: 'user-1' } }
    },
    freshAuthFailureResult: (error: unknown) => ((error as { freshAuth?: boolean })?.freshAuth ? { success: false, freshAuthRequired: true } : null),
  },
})
mock.module('@/lib/activity-log', {
  namedExports: {
    logActivity: async (entry: { action: string; metadata?: Record<string, unknown> }) => { activity.push(entry) },
    logActivityInTransaction: async (_client: unknown, entry: { action: string; userId?: string | null; description?: string; metadata?: Record<string, unknown> }) => { txActivity.push(entry) },
    logActivityPersisted: async () => true,
  },
})
mock.module('next/cache', { namedExports: { revalidatePath: () => {} } })

function refusal(id: string, kind: string | null, overrides: Partial<Refusal> = {}): Refusal {
  return {
    id, type: 'STOCK_RECEIPT', referenceType: 'PurchaseOrder', referenceId: `po-${id}`, scope: `k-${id}`, kind,
    resolvedAt: null, resolution: null, resolvedBy: null, resolutionNote: null, suppressedAt: null,
    handPostClaimedAt: null, handPostClaimedBy: null,
    firstRefusedAt: new Date('2026-09-01T00:00:00Z'), refusedCount: 1, detail: null, ...overrides,
  }
}
function sync(id: string, of: Refusal, overrides: Partial<SyncRow> = {}): SyncRow {
  return {
    id, connector: 'xero', type: of.type, referenceType: of.referenceType, referenceId: of.referenceId, status: 'PENDING',
    attemptRevision: 0, externalTransactionId: null, payload: of.scope ? { _idempotencyKey: of.scope } : {},
    remoteAttemptedAt: null, attemptStampingCustodyAt: new Date('2026-01-01T00:00:00Z'), ...overrides,
  }
}

test.beforeEach(() => {
  refusals.length = 0
  syncRows.length = 0
  permissionsAsked.length = 0
  activity.length = 0
  txActivity.length = 0
  locks.length = 0
  mirrorWrites.length = 0
  denyFresh = false
  onLock = null
  onSyncRead = null
})

/**
 * o3d-j625 r16 (Codex round 15, HIGH 1) — SETTLING A POSTING BY HAND IS *TAKE*, THEN CONFIRM, AND THE
 * HELPER DOES BOTH BECAUSE THAT IS WHAT THE INBOX OFFERS.
 *
 * The mark refuses without the claim: the claim is the only thing that establishes IMS was standing back
 * while the operator wrote to the ledger, and until r16 the ordering was an instruction they could read
 * late or not at all. Every refusal these tests assert is now raised by whichever of the two steps reaches
 * it first — and the wording is the same, because both call the same refusal helpers in
 * posting-mark-handled.ts. The FIRST failure is returned, so a test that expected "the mark refused with X"
 * still reads X.
 */
async function mark(id: string, note = '') {
  const { claimAccountingPostingRefusalForHandPostingAction, markAccountingPostingRefusalHandledAction } =
    await import('@/app/actions/sync-exceptions')
  const taken = await claimAccountingPostingRefusalForHandPostingAction(id)
  if (!(taken as { success: boolean }).success) return taken
  return markAccountingPostingRefusalHandledAction(id, note)
}

/** The CONFIRM step alone, for the tests that are about what the mark itself does with a claim held. */
async function markOnly(id: string, note = '') {
  const { markAccountingPostingRefusalHandledAction } = await import('@/app/actions/sync-exceptions')
  return markAccountingPostingRefusalHandledAction(id, note)
}
const ok = (result: unknown) => (result as { success: boolean }).success
const errorOf = (result: unknown) => String((result as { error?: string }).error)

test('[o3d-j625 r6 H4] a MANUAL row is marked handled — who, when, how, the note, and the suppression', async () => {
  refusals.push(refusal('r1', 'stock_receipt_journal'))
  assert.deepEqual(await mark('r1', '  Xero MJ-0042  '), { success: true })
  assert.ok(refusals[0]!.resolvedAt instanceof Date)
  assert.equal(refusals[0]!.resolution, 'handled_manually')
  assert.equal(refusals[0]!.resolvedBy, 'user-1')
  assert.equal(refusals[0]!.resolutionNote, 'Xero MJ-0042', 'trimmed, stored as text')
  assert.ok(refusals[0]!.suppressedAt instanceof Date, 'r7: the posting key is suppressed from then on')
  assert.ok(permissionsAsked.includes('fresh:sync'), 'behind a FRESH sign-in with the inbox\'s own permission')
  assert.ok(activity.some((entry) => entry.action === 'accounting_posting_refusal_marked_handled'))
  assert.equal(locks.length, 2,
    'under the per-posting-key lock the row-creating primitive takes — TWICE now (o3d-j625 r16): taking the '
    + 'posting for hand posting and confirming it are two transactions, and each has to hold the key, '
    + 'because between them the operator is in the ledger and nothing else may queue this posting')
})

test('[o3d-j625 r7 H-A] a row IMS RETRIES (but can get stuck) is markable, and its unsent queued row is CANCELLED', async () => {
  const row = refusal('r2', 'landed_cost_cogs_journal', { type: 'COGS_JOURNAL' })
  refusals.push(row)
  syncRows.push(sync('s-pending', row), sync('s-other-scope', row, { payload: { _idempotencyKey: 'a-different-adjustment' } }))
  assert.deepEqual(await mark('r2'), { success: true })
  assert.equal(syncRows.find((s) => s.id === 's-pending')!.status, 'CANCELLED', 'IMS\'s own attempt is cancelled')
  assert.equal(syncRows.find((s) => s.id === 's-pending')!.abandonedBeforeRemoteCall, true, 'and the pre-call proof is recorded in the same write')
  assert.equal(syncRows.find((s) => s.id === 's-other-scope')!.status, 'PENDING', 'a DIFFERENT posting on the same PO is untouched')
  assert.deepEqual(mirrorWrites, [{ syncLogId: 's-pending', status: 'VOID', voidBasis: 'source_cancelled' }])
})

test('the mark is REFUSED for a queued revision-0 row with no never-attempted record, and NOTHING is cancelled', async () => {
  const row = refusal('r3b', 'landed_cost_cogs_journal', { type: 'COGS_JOURNAL' })
  refusals.push(row)
  syncRows.push(sync('s-legacy', row, { attemptStampingCustodyAt: null }), sync('s-clean', row))
  const result = await mark('r3b')
  assert.equal(ok(result), false)
  assert.match(errorOf(result), /may already have posted this/)
  assert.match(errorOf(result), /nothing on it records that no attempt was ever made/)
  assert.match(errorOf(result), /if it is there, settle the row with its reference/)
  assert.equal(syncRows.find((r) => r.id === 's-legacy')!.status, 'PENDING')
  assert.equal(syncRows.find((r) => r.id === 's-clean')!.status, 'PENDING', 'a refused mark cancels no sibling either')
  assert.deepEqual(mirrorWrites, [])
})

for (const [label, overrides] of [
  ['PROCESSING (being posted now)', { status: 'PROCESSING', attemptRevision: 3 }],
  ['SYNCED (already posted)', { status: 'SYNCED', externalTransactionId: 'XJ-1', attemptRevision: 1 }],
  ['FAILED (sent or not is unknown)', { status: 'FAILED', attemptRevision: 2 }],
  ['PENDING but claimed before (put back for a retry)', { status: 'PENDING', attemptRevision: 1 }],
] as const) {
  test(`[o3d-j625 r7] the mark is REFUSED when IMS may already have posted it — a sync row ${label}`, async () => {
    const row = refusal('r3', 'landed_cost_cogs_journal', { type: 'COGS_JOURNAL' })
    refusals.push(row)
    syncRows.push(sync('s-1', row, overrides))
    const result = await mark('r3')
    assert.equal(ok(result), false)
    assert.match(errorOf(result), /may already have posted this/)
    assert.equal(refusals[0]!.resolvedAt, null, 'nothing is resolved')
    assert.equal(refusals[0]!.suppressedAt, null, 'nothing is suppressed')
    assert.equal(syncRows[0]!.status, overrides.status, 'and the sync row is untouched')
  })
}

/**
 * o3d-36inm - EACH TERM OF `provablyUnsent` IS LOAD-BEARING, AND A BLOCKED MARK WRITES NOTHING.
 *
 * The fail-closed argument (o3d-j625 r12) rests on one predicate: a row is cancellable only if it is PENDING,
 * never claimed (revision 0), proven never attempted, and its ledger standing is LIVE_WORK (no document id,
 * no operator basis). Every other row is BLOCKING and the action returns `may_be_posted` without writing. The
 * loop above drives rows that happen to fail SEVERAL terms at once (a SYNCED row also has an id and a
 * claimed revision), so dropping any single term of the predicate left every one of them red-free. Each
 * case below satisfies EVERY term but one, so each is the only thing standing between the mark and a
 * cancel-and-suppress over a row that may already have posted. A clean sibling rides along in every case
 * to show that a refused mark cancels nothing it could otherwise have reached.
 */
for (const [label, overrides] of [
  ['PROCESSING at revision 0 with no id (only the STATUS term refuses it)', { status: 'PROCESSING' }],
  ['PENDING and claimed before, otherwise clean (only the REVISION term refuses it)', { attemptRevision: 1 }],
  ['PENDING at revision 0 carrying an external id (only the LEDGER-STANDING term refuses it)', { externalTransactionId: 'XJ-9' }],
  ['PENDING at revision 0 carrying an unrecognised settlement basis (only the LEDGER-STANDING term refuses it)', { settlementBasis: 'something_this_build_never_wrote' }],
  ['PENDING at revision 0 with an attempt record (only the NEVER-ATTEMPTED-PROOF term refuses it)', { remoteAttemptedAt: new Date('2026-09-02T00:00:00Z') }],
] as const) {
  test(`[o3d-36inm] may_be_posted and NO WRITE when exactly one term of provablyUnsent fails: ${label}`, async () => {
    const { accountingSyncRowIsProvablyUnsent } = await import('@/lib/domain/accounting/posting-mark-handled')
    const row = refusal('r36', 'landed_cost_cogs_journal', { type: 'COGS_JOURNAL' })
    refusals.push(row)
    syncRows.push(sync('s-blocking', row, overrides), sync('s-clean', row))
    assert.equal(accountingSyncRowIsProvablyUnsent({ settlementBasis: null, abandonedBeforeRemoteCall: null, remoteAttemptedAt: null, attemptStampingCustodyAt: null, ...syncRows[0]! }), false,
      'the predicate itself refuses this row')
    assert.equal(accountingSyncRowIsProvablyUnsent({ settlementBasis: null, abandonedBeforeRemoteCall: null, remoteAttemptedAt: null, attemptStampingCustodyAt: null, ...syncRows[1]! }), true,
      'and accepts the clean control, so the case above is not refused for an unrelated reason')
    const before = JSON.stringify({ syncRows, refusals })

    const result = await mark('r36')

    assert.equal(ok(result), false)
    assert.match(errorOf(result), /may already have posted this/)
    assert.equal(JSON.stringify({ syncRows, refusals }), before, 'no sync row and no refusal row was written')
    assert.equal(syncRows.find((r) => r.id === 's-clean')!.status, 'PENDING', 'the clean sibling was not cancelled')
    assert.deepEqual(mirrorWrites, [], 'and no accounting-event mirror was voided')
    assert.ok(!activity.some((entry) => entry.action === 'accounting_posting_refusal_marked_handled'), 'and no mark was logged')
  })
}

/**
 * o3d-1e7sl (G5, slice 1c of o3d-f709) - THE MARK-HANDLED GUARD READS THE LEDGER-STANDING MODULE, ONE ROW PER STANDING.
 *
 * "May IMS already have posted this, or be posting it now?" is asked of every sync row under the posting key.
 * A row that can still post (PENDING / PROCESSING / FAILED) or holds the slot (SYNCED) is a CANDIDATE; a
 * RETIRED row (CANCELLED) can never post again, so it does not block - hand-posting and marking the posting
 * handled is the remedy for an asserted-not-posted or unresolved attempt (D1), and refusing it would be a
 * dead end. But a retired row that is not PROVEN unsent is not "nothing": the claim REPORTS it, so the
 * operator is told to look in the ledger first. Each case asserts the row's standing before its decision.
 */
test('[o3d-1e7sl G5] the claim decides per STANDING of the row under the key, and reports an unproven retirement', async () => {
  const { ledgerStanding } = await import('@/lib/domain/accounting/ledger-standing')
  type Case = {
    name: string
    standing: string
    row: Partial<SyncRow>
    claims: boolean
    cancelled?: boolean
    reports?: RegExp
    refuses?: RegExp
  }
  const cases: Case[] = [
    { name: 'LIVE_WORK: PENDING never claimed (provably unsent) is CANCELLED by the claim', standing: 'LIVE_WORK', row: { status: 'PENDING', attemptRevision: 0 }, claims: true, cancelled: true },
    // Revision 0 is not proof: a legacy row (no custody record) or a revived attempted row sits there too. Not cancelled,
    // and the claim REFUSES, so the operator cannot hand-post what a worker may have posted already.
    { name: 'LIVE_WORK: PENDING at revision 0 with NO never-attempted record (legacy) is not provably unsent', standing: 'LIVE_WORK', row: { status: 'PENDING', attemptRevision: 0, attemptStampingCustodyAt: null }, claims: false, refuses: /nothing on it records that no attempt was ever made[\s\S]*check the ledger for this posting/i },
    { name: 'LIVE_WORK: PENDING at revision 0 whose attempt stamp is set (revived) is not provably unsent', standing: 'LIVE_WORK', row: { status: 'PENDING', attemptRevision: 0, remoteAttemptedAt: new Date('2026-02-01T00:00:00Z') }, claims: false, refuses: /is PENDING \(queued or in flight\)/ },
    { name: 'LIVE_WORK: PENDING already claimed once may have been sent', standing: 'LIVE_WORK', row: { status: 'PENDING', attemptRevision: 2 }, claims: false, refuses: /is PENDING \(queued or in flight\)/ },
    // THE ISOLATING ARM for "provably unsent" going through the module: a PENDING, never-claimed row with NO id
    // that carries an operator basis is UNKNOWN (truth-table row 2: no writer produces it). A test that only had
    // a null-basis row could not tell the module's LIVE_WORK from the old `!externalTransactionId`.
    { name: 'UNKNOWN: PENDING never claimed but carrying an operator basis is NOT provably unsent', standing: 'UNKNOWN', row: { status: 'PENDING', attemptRevision: 0, settlementBasis: 'OPERATOR_ASSERTION' }, claims: false, refuses: /nothing on the row says whether it reached the ledger/ },
    { name: 'LIVE_WORK: PROCESSING', standing: 'LIVE_WORK', row: { status: 'PROCESSING', attemptRevision: 1 }, claims: false, refuses: /is PROCESSING \(queued or in flight\)/ },
    { name: 'CONFIRMED_POSTED', standing: 'CONFIRMED_POSTED', row: { status: 'SYNCED', externalTransactionId: 'DOC-C', attemptRevision: 1 }, claims: false, refuses: /is SYNCED with document DOC-C \(confirmed by the connector\)/ },
    { name: 'ASSERTED_POSTED', standing: 'ASSERTED_POSTED', row: { status: 'SYNCED', externalTransactionId: 'DOC-T', settlementBasis: 'OPERATOR_ASSERTION', attemptRevision: 1 }, claims: false, refuses: /TYPED IN BY AN OPERATOR/ },
    { name: 'UNKNOWN: FAILED, nothing else', standing: 'UNKNOWN', row: { status: 'FAILED', attemptRevision: 1 }, claims: false, refuses: /nothing on the row says whether it reached the ledger/ },
    { name: 'ASSERTED_NOT_POSTED: retired, does not block, REPORTED', standing: 'ASSERTED_NOT_POSTED', row: { status: 'CANCELLED', settlementBasis: 'OPERATOR_ASSERTION', attemptRevision: 1 }, claims: true, reports: /settled by an operator as NOT posted \(an assertion, not proof that it did not post\)/ },
    { name: 'UNKNOWN: retired with no proof, does not block, REPORTED', standing: 'UNKNOWN', row: { status: 'CANCELLED', attemptRevision: 1 }, claims: true, reports: /nothing on the row says whether it reached the ledger/ },
    { name: 'PROVEN_NOT_POSTED: retired with its pre-call proof, nothing to report', standing: 'PROVEN_NOT_POSTED', row: { status: 'CANCELLED', abandonedBeforeRemoteCall: true, attemptRevision: 0 }, claims: true },
  ]
  let claimed = 0
  let refused = 0
  let reported = 0
  for (const [i, c] of cases.entries()) {
    refusals.length = 0
    syncRows.length = 0
    activity.length = 0
    refusals.push(refusal(`g5-${i}`, 'stock_receipt_journal'))
    const row = sync(`s-${i}`, refusals[0]!, c.row)
    syncRows.push(row)
    const standing = ledgerStanding({
      status: row.status, externalTransactionId: row.externalTransactionId,
      settlementBasis: row.settlementBasis ?? null, abandonedBeforeRemoteCall: row.abandonedBeforeRemoteCall ?? null,
    })
    console.log(`# G5 precondition: ${c.name}: standing ${standing}`)
    assert.equal(standing, c.standing, `fixture is not the standing it names: ${c.name}`)
    const { claimAccountingPostingRefusalForHandPostingAction } = await import('@/app/actions/sync-exceptions')
    const result = await claimAccountingPostingRefusalForHandPostingAction(`g5-${i}`)
    assert.equal(ok(result), c.claims, c.name)
    const note = activity.find((entry) => entry.action === 'accounting_posting_refusal_claimed_for_hand_posting')
    if (c.claims) {
      claimed += 1
      assert.equal(syncRows[0]!.status === 'CANCELLED', c.cancelled === true || c.row.status === 'CANCELLED', `${c.name}: only a provably unsent row is cancelled by the claim`)
      const retired = (note?.metadata?.retiredUnproven ?? []) as string[]
      if (c.reports) {
        reported += 1
        assert.equal(retired.length, 1, c.name)
        assert.match(retired[0]!, c.reports, c.name)
        assert.match(String((note as unknown as { description?: string }).description), /Earlier attempt\(s\) at this posting were retired without proof[\s\S]*Instruction shown, to follow under the claim just taken: check the ledger for that document first; post it ONLY if it is absent/, c.name)
      } else {
        assert.deepEqual(retired, [], `${c.name}: nothing unproven to report`)
      }
    } else {
      refused += 1
      assert.match(errorOf(result), c.refuses!, c.name)
      assert.equal(syncRows[0]!.status, c.row.status, `${c.name}: a refused claim writes nothing`)
    }
  }
  console.log(`# G5 cases: ${cases.length}; claimed ${claimed}; refused ${refused}; reported-unproven ${reported}`)
  assert.ok(claimed > 0 && refused > 0 && reported === 2)
  assert.equal(cases.length, 12)
})

test('[o3d-j625 r7] a processor claiming the row between the read and the cancel makes the mark fail, not cancel a row in flight', async () => {
  const row = refusal('r4', 'landed_cost_cogs_journal', { type: 'COGS_JOURNAL' })
  refusals.push(row)
  syncRows.push(sync('s-1', row))
  const original = syncTable.findMany
  syncTable.findMany = async (args) => {
    const found = await original(args)
    const snapshot = found.map((r) => ({ ...r }))
    syncRows[0]!.attemptRevision = 1 // claimed now
    syncRows[0]!.status = 'PROCESSING'
    return snapshot
  }
  try {
    const result = await mark('r4')
    assert.equal(ok(result), false)
    assert.match(errorOf(result), /changed while it was being marked/)
    assert.equal(syncRows[0]!.status, 'PROCESSING', 'the in-flight row was not cancelled')
  } finally {
    syncTable.findMany = original
  }
})

test('a row that loses its never-attempted record between the read and the cancel makes the mark fail, not cancel it', async () => {
  const row = refusal('r4b', 'landed_cost_cogs_journal', { type: 'COGS_JOURNAL' })
  refusals.push(row)
  syncRows.push(sync('s-1', row))
  const original = syncTable.findMany
  syncTable.findMany = async (args) => {
    const found = await original(args)
    const snapshot = found.map((r) => ({ ...r }))
    syncRows[0]!.attemptStampingCustodyAt = null // still PENDING at revision 0, but no longer provable
    return snapshot
  }
  try {
    const result = await mark('r4b')
    assert.equal(ok(result), false)
    assert.match(errorOf(result), /changed while it was being marked/)
    assert.equal(syncRows[0]!.status, 'PENDING', 'the unprovable row was not cancelled')
  } finally {
    syncTable.findMany = original
  }
})

test('[o3d-j625 r6 H4] an AUTO row is REFUSED server-side, whatever the page showed', async () => {
  refusals.push(refusal('r5', 'tax_rate_sync', { type: 'TAX_RATE_SYNC', referenceType: 'TaxRate' }))
  const result = await mark('r5')
  assert.equal(ok(result), false)
  assert.match(errorOf(result), /clears this row itself/)
  assert.equal(refusals[0]!.resolvedAt, null)
})

test('the nightly unwind\'s and an INVOICE-basis trim\'s Allocated reversal rows are REFUSED server-side for Mark-as-handled AND for the hand-post claim', async () => {
  for (const kind of ['allocation_reversal_unwind', 'allocation_reversal_trim']) {
    refusals.length = 0
    refusals.push(refusal(`rev-${kind}`, kind, { type: 'ALLOCATION_REVERSAL', referenceType: 'SalesOrder' }))
    const claim = await claimClaim(`rev-${kind}`)
    assert.equal(ok(claim), false, `${kind}: the claim is refused`)
    assert.match(errorOf(claim), /clears this row itself/)
    if (kind === 'allocation_reversal_trim') assert.match(errorOf(claim), /stands until a reversal queues or the debit is found not open/, 'the trim row says what ends it')
    const marked = await mark(`rev-${kind}`)
    assert.equal(ok(marked), false, `${kind}: the mark is refused`)
    assert.equal(refusals[0]!.resolvedAt, null)
    assert.equal(refusals[0]!.handPostClaimedAt ?? null, null, `${kind}: no claim was recorded`)
  }
})

test('[o3d-j625 r6 H4] a row with NO kind (written before the column) is refused — fail closed', async () => {
  refusals.push(refusal('r6', null))
  assert.equal(ok(await mark('r6')), false)
  assert.equal(refusals[0]!.resolvedAt, null)
})

test('[o3d-j625 r6 H4] an already-resolved row is refused, and a double submit resolves it ONCE', async () => {
  refusals.push(refusal('r7', 'purchase_invoice', { type: 'PURCHASE_INVOICE', referenceType: 'PurchaseInvoice' }))
  const original = refusalTable.findUnique
  let arrived = 0
  let release: () => void = () => {}
  const bothRead = new Promise<void>((resolve) => { release = resolve })
  refusalTable.findUnique = async (args) => {
    const found = await original(args)
    const snapshot = found ? { ...found } : null
    if (args.where.id !== undefined) {
      arrived++
      if (arrived === 2) release()
      await bothRead
    }
    return snapshot
  }
  let results: unknown[]
  try {
    results = await Promise.all([mark('r7', 'first'), mark('r7', 'second')])
  } finally {
    refusalTable.findUnique = original
  }
  const successes = results.filter(ok)
  assert.equal(successes.length, 1, 'one of the two concurrent submits resolves it')
  assert.equal(refusals[0]!.resolutionNote, successes[0] === results[0] ? 'first' : 'second')
  const third = await mark('r7', 'third')
  assert.equal(ok(third), false)
  assert.match(errorOf(third), /already resolved/)
})

test('[o3d-j625 r6 H4] the note is length-limited', async () => {
  const { POSTING_REFUSAL_NOTE_MAX_LENGTH } = await import('@/lib/domain/accounting/posting-refusal-kinds')
  refusals.push(refusal('r8', 'stock_receipt_journal'))
  assert.equal(ok(await mark('r8', 'x'.repeat(POSTING_REFUSAL_NOTE_MAX_LENGTH + 1))), false)
  assert.equal(refusals[0]!.resolvedAt, null)
})

test('[o3d-j625 r6 H4] a missing fresh sign-in returns the fresh-auth answer and writes nothing', async () => {
  refusals.push(refusal('r9', 'stock_receipt_journal'))
  denyFresh = true
  const result = await mark('r9')
  assert.equal((result as { freshAuthRequired?: boolean }).freshAuthRequired, true)
  assert.equal(refusals[0]!.resolvedAt, null)
})

test('[o3d-j625 r7] a posting marked handled STAYS handled: refusing it again records nothing and reopens nothing', async () => {
  refusals.push(refusal('r10', 'stock_receipt_journal', { refusedCount: 3 }))
  await mark('r10', 'posted as MJ-9')
  const handled = { ...refusals[0]! }

  const { recordAccountingPostingRefusal } = await import('@/lib/domain/accounting/posting-refusal-inbox')
  await recordAccountingPostingRefusal(
    { accountingPostingRefusal: refusalTable },
    { type: 'STOCK_RECEIPT', referenceType: 'PurchaseOrder', referenceId: 'po-r10', scope: 'k-r10' },
    { kind: 'stock_receipt_journal', chartConnector: 'xero', activeConnector: 'retired-ledger', reason: 'retired_chart', committed: 'c', remedy: 'r' },
  )
  assert.deepEqual(refusals[0], handled, 'the row is exactly as the mark left it')
  assert.ok(activity.some((entry) => entry.action === 'accounting_posting_refused_after_handled_by_hand'), 'and the refusal is logged')
})

test('[o3d-j625 r6 H4] a row IMS clears by queueing the posting records HOW it was resolved', async () => {
  refusals.push(refusal('r11', 'tax_rate_sync', { type: 'TAX_RATE_SYNC', referenceType: 'TaxRate', scope: '' }))
  const { clearAccountingPostingRefusal } = await import('@/lib/domain/accounting/posting-refusal-inbox')
  await clearAccountingPostingRefusal({ accountingPostingRefusal: refusalTable }, { type: 'TAX_RATE_SYNC', referenceType: 'TaxRate', referenceId: 'po-r11', scope: '' })
  assert.ok(refusals[0]!.resolvedAt)
  assert.equal(refusals[0]!.resolution, 'queued')
  assert.equal(refusals[0]!.resolvedBy, null)
  assert.equal(refusals[0]!.suppressedAt, null, 'an automatic clear suppresses nothing')
})

// o3d-j625 r7 (review H-A): the kinds r6 called AUTO although their retry can stick for ever. Each is now
// closable — and closing it suppresses IMS's own retry of the same posting.
for (const [kind, type, referenceType, why] of [
  ['unrealised_fx_journal', 'UNREALISED_FX_JOURNAL', 'FxRevaluation', 'the daily run only values today, so a refused journal for an earlier date is never raised again'],
  ['sales_invoice_held_release', 'SALES_INVOICE', 'SalesOrder', 'the sweep replays the frozen chart, so after a permanent switch it refuses on every run'],
  ['refund_cogs_reversal', 'COGS_REVERSAL', 'SalesOrderRefund', 'the refund retry replays the staged connector'],
  ['credit_note_allocation', 'PURCHASE_CREDIT_NOTE_ALLOCATION', 'SupplierCreditNote', 'the sweep refuses every run until both documents are the active connector\'s'],
  ['invoice_payment_receipt', 'INVOICE_PAYMENT', 'SalesOrder', 'nothing re-drives a refused receipt on an invoice with no pending follow-up'],
] as const) {
  test(`[o3d-j625 r7 H-A] a stuck ${kind} row can be closed — ${why}`, async () => {
    refusals.push(refusal('stuck', kind, { type, referenceType }))
    assert.deepEqual(await mark('stuck', 'posted by hand'), { success: true })
    assert.equal(refusals[0]!.resolution, 'handled_manually')
    assert.ok(refusals[0]!.suppressedAt, 'and IMS will not post it')
  })
}

/**
 * o3d-j625 r7 (mutation survivors H4-2 and H4-4) — the two conditions that no test reached.
 *
 * The mark reads the row BEFORE it takes the per-key lock, so everything it decided from that read is a
 * live check, not a held one; the resolving write restates BOTH conditions (still outstanding, still a
 * markable kind) so a row that moved under the lock is refused instead of resolved. `resolvedAt` was
 * covered; the kind was not, because against the real map the earlier check already caught it.
 */
test('[o3d-j625 r7] the resolve restates the KIND too: a row that stops being markable under the lock is refused, not resolved', async () => {
  /**
   * o3d-j625 r16: driven through the CONFIRM step alone, with the claim already held. The assertion is about
   * the resolve's own `kind` predicate — that it restates under the lock what the read decided before it —
   * and routing through the claim first would move the kind before the claim's own check and refuse there
   * instead, which is a different (also correct) refusal and would leave this predicate unexamined.
   */
  refusals.push(refusal('r12', 'stock_receipt_journal', {
    handPostClaimedAt: new Date('2026-09-26T09:00:00Z'), handPostClaimedBy: 'user-1',
  }))
  onSyncRead = () => { refusals[0]!.kind = 'tax_rate_sync'; onSyncRead = null }

  const result = await markOnly('r12', 'posted by hand as MJ-12')

  assert.equal(locks.length > 0, true, 'PRECONDITION: the lock was taken, so the row moved at the only moment it could')
  assert.equal(onSyncRead, null, 'PRECONDITION: the injection point was REACHED — the kind really did move')
  assert.equal(refusals[0]!.kind, 'tax_rate_sync', 'PRECONDITION: the row is no longer of a markable kind')
  assert.equal(ok(result), false, `it must not resolve: ${JSON.stringify(result)}`)
  assert.match(errorOf(result), /changed while it was being marked/)
  assert.equal(refusals[0]!.resolvedAt, null, 'nothing was resolved')
  assert.equal(refusals[0]!.suppressedAt, null, 'and nothing was suppressed, so IMS still posts it')
})

test('[o3d-j625 r6 H4/r7] a row IMS cleared by QUEUEING the posting, refused again, reopens with the old resolution wiped', async () => {
  refusals.push(refusal('r13', 'stock_receipt_journal', {
    resolvedAt: new Date('2026-09-10T00:00:00Z'), resolution: 'queued', resolvedBy: 'user-9', resolutionNote: 'the old note',
  }))
  const { recordAccountingPostingRefusal } = await import('@/lib/domain/accounting/posting-refusal-inbox')

  await recordAccountingPostingRefusal(
    { accountingPostingRefusal: refusalTable },
    { type: 'STOCK_RECEIPT', referenceType: 'PurchaseOrder', referenceId: 'po-r13', scope: 'k-r13' },
    { kind: 'stock_receipt_journal', chartConnector: 'xero', activeConnector: 'retired-ledger', reason: 'retired_chart', committed: 'c', remedy: 'r' },
  )

  assert.equal(refusals[0]!.suppressedAt, null, 'PRECONDITION: this row was never marked handled, so it DOES reopen')
  assert.equal(refusals[0]!.resolvedAt, null, 'PRECONDITION: it reopened')
  assert.equal(refusals[0]!.resolution, null, 'and it no longer claims to have been resolved by queueing')
  assert.equal(refusals[0]!.resolvedBy, null)
  assert.equal(refusals[0]!.resolutionNote, null)
  assert.equal(refusals[0]!.refusedCount, 1, 'and the count is this episode\'s')
})

// ═══════════════════════════════════════════════════════════════════════════════════════════════════════
// o3d-j625 r20 (Codex round 19, HIGH) — EVERY ACTIVE CLAIM IS REACHABLE AND RELEASABLE, WHATEVER THE COUNT
// ═══════════════════════════════════════════════════════════════════════════════════════════════════════
//
// r18 gave the claims their own section with a cap of 500 and argued a number far above the refusal list's
// 50 could not hide one. Round 19 reproduced the same defect at 500: with 500 older claims AND enough older
// refusals a newer claim is in NEITHER list, its holder can leave, the claim never expires, and the
// aggregate count gives nobody a way to act on it. A cap of any size is a reachability limit, so the answer
// is not a bigger number — it is that nothing is unreachable.
//
// These tests use a page of 50 (the shipped HAND_POST_CLAIM_PAGE) and put the target BEYOND it, which is
// the boundary round 19 said was untested. Every one of them ends in a RELEASE through the real action, not
// in "the row came back": reachable and releasable is the property, and r18's own disclosure was that its
// HIGH-2 test asserted `refusalId` was present rather than that anything could be done with it.
// ═══════════════════════════════════════════════════════════════════════════════════════════════════════

const CLAIM_PAGE = 50

/** An OUTSTANDING refusal held by `holder` since `at` — one active hand-post claim. */
function claimed(id: string, at: string, holder = 'user-2', overrides: Partial<Refusal> = {}): Refusal {
  return refusal(id, 'stock_receipt_journal', {
    handPostClaimedAt: new Date(at),
    handPostClaimedBy: holder,
    ...overrides,
  })
}

/** Seed `count` active claims, oldest first, plus one TARGET taken last so it sorts to the very end. */
function seedClaimsPast(count: number, target: { id: string; referenceId: string }): void {
  for (let index = 0; index < count; index += 1) {
    const minute = String(index).padStart(3, '0')
    refusals.push(claimed(`older-${minute}`, `2026-09-01T00:00:${'00'}.${minute}Z`))
  }
  refusals.push(claimed(target.id, '2026-09-20T12:00:00.000Z', 'user-2', { referenceId: target.referenceId }))
}

async function listClaims(params?: { cursor?: string | null; search?: string | null }) {
  const { listAccountingHandPostClaimsAction } = await import('@/app/actions/sync-exceptions')
  return listAccountingHandPostClaimsAction(params)
}

/** TAKE a refusal for hand posting, through the real server action. */
async function claimClaim(id: string) {
  const { claimAccountingPostingRefusalForHandPostingAction } = await import('@/app/actions/sync-exceptions')
  return claimAccountingPostingRefusalForHandPostingAction(id)
}

async function releaseClaim(id: string) {
  const { releaseAccountingPostingRefusalHandPostClaimAction } = await import('@/app/actions/sync-exceptions')
  return releaseAccountingPostingRefusalHandPostClaimAction(id)
}

test('[o3d-j625 r20 HIGH] a claim BEYOND the first page is reached by walking the cursor — and released from there', async () => {
  seedClaimsPast(CLAIM_PAGE + 10, { id: 'target', referenceId: 'po-target-walk' })

  const first = await listClaims()
  // PRECONDITIONS — the boundary is really crossed. Printed, so a fixture that stopped exercising it is
  // visible rather than inferred: this is the exact shape round 19 said was never tested.
  console.log(`[r20 walk] page1=${first.claims.length} total=${first.total} cursor=${first.nextCursor} `
    + `targetOnPage1=${first.claims.some((claim) => claim.refusalId === 'target')}`)
  assert.equal(first.claims.length, CLAIM_PAGE, 'PRECONDITION: the first page is full, so the page boundary bites')
  assert.equal(first.total, CLAIM_PAGE + 11, 'PRECONDITION: and there are more active claims than one page')
  assert.equal(first.claims.some((claim) => claim.refusalId === 'target'), false,
    'PRECONDITION (and round 19\'s finding): the target is NOT on the first page')

  // THE WALK. Every page carries the cursor to the next, so the far end is reachable by following them.
  let cursor = first.nextCursor
  let found = null as null | { refusalId: string; by: string | null; byName: string | null }
  let pages = 1
  while (cursor && pages < 20) {
    const page = await listClaims({ cursor })
    pages += 1
    found = page.claims.find((claim) => claim.refusalId === 'target') ?? found
    cursor = page.nextCursor
  }
  console.log(`[r20 walk] pages walked=${pages} found=${JSON.stringify(found)}`)
  assert.ok(found, 'THE FINDING: a claim past the page boundary must be REACHABLE — r18 stopped at the cap '
    + 'and the claim behind it could never be acted on, with no expiry to end it')
  assert.equal(found.by, 'user-2')
  assert.equal(found.byName, 'Holder Two', 'with the holder NAMED — a user id is not something to act on')
  assert.equal(cursor, null, 'and the walk ENDS: the last page says so rather than looping')

  // AND RELEASABLE FROM THERE. This is the whole point of reaching it, and r18 asserted only the field.
  const released = await releaseClaim('target')
  console.log(`[r20 walk] release=${JSON.stringify(released)}`)
  assert.equal(ok(released), true)
  const row = refusals.find((r) => r.id === 'target')!
  assert.equal(row.handPostClaimedAt, null, 'the claim is given back')
  assert.equal(row.handPostClaimedBy, null)
  assert.equal(row.resolvedAt, null, 'and the refusal stays outstanding, as a release always leaves it')
})

test('[o3d-j625 r20 HIGH] a claim beyond the first page is reached by LOOKUP — and released from there', async () => {
  seedClaimsPast(CLAIM_PAGE + 10, { id: 'target', referenceId: 'po-target-lookup' })
  const first = await listClaims()
  assert.equal(first.claims.some((claim) => claim.refusalId === 'target'), false, 'PRECONDITION: off page 1')

  const hit = await listClaims({ search: 'PO-TARGET-LOOKUP' })
  console.log(`[r20 lookup] matched=${hit.matched} total=${hit.total} ids=${JSON.stringify(hit.claims.map((c) => c.refusalId))}`)
  assert.equal(hit.matched, 1, 'the lookup says how many matched, not how many exist')
  assert.equal(hit.total, CLAIM_PAGE + 11, 'and still reports the true total, so a search cannot hide the rest')
  assert.deepEqual(hit.claims.map((claim) => claim.refusalId), ['target'],
    'THE SECOND ROUTE: an operator who knows the DOCUMENT goes straight to it — case-insensitively, because '
    + 'a reference typed in the other case is not a different document')

  assert.equal(ok(await releaseClaim(hit.claims[0]!.refusalId)), true)
  assert.equal(refusals.find((r) => r.id === 'target')!.handPostClaimedAt, null)
})

test('[o3d-j625 r20] the lookup matches exactly what the page says it matches — and nothing else', async () => {
  refusals.push(claimed('by-ref', '2026-09-01T00:00:00Z', 'user-2', { referenceId: 'so-9001' }))
  refusals.push(claimed('by-type', '2026-09-01T00:00:01Z', 'user-2', { type: 'CREDIT_NOTE', referenceId: 'so-9002' }))
  refusals.push(claimed('by-reftype', '2026-09-01T00:00:02Z', 'user-2', { referenceType: 'SupplierCreditNote', referenceId: 'so-9003' }))
  refusals.push(claimed('other', '2026-09-01T00:00:03Z', 'user-2', { referenceId: 'so-9004' }))

  assert.deepEqual((await listClaims({ search: 'so-9001' })).claims.map((c) => c.refusalId), ['by-ref'], 'reference id')
  assert.deepEqual((await listClaims({ search: 'CREDIT_NOTE' })).claims.map((c) => c.refusalId), ['by-type'], 'posting type')
  assert.deepEqual((await listClaims({ search: 'SupplierCreditNote' })).claims.map((c) => c.refusalId), ['by-reftype'], 'reference type')
  assert.deepEqual((await listClaims({ search: 'by-reftype' })).claims.map((c) => c.refusalId), ['by-reftype'], 'the refusal id')
  // THE ABSENCE HALF, which is the one that makes the hint honest: the page says NOT the holder's name, and
  // it means it. Without this the hint could promise less than the code does and nobody would notice.
  assert.deepEqual((await listClaims({ search: 'Holder Two' })).claims.map((c) => c.refusalId), [],
    'the holder NAME is not searched, and the hint on the page says so')
  assert.equal((await listClaims({ search: '   ' })).claims.length, 4, 'a blank search is no search, not "match nothing"')
  assert.equal((await listClaims({ search: '   ' })).matched, null, 'and it is reported as no search at all')
})

test('[o3d-j625 r20] the walk does not skip a claim when one is RELEASED under it — the reason the cursor is a keyset', async () => {
  for (let index = 0; index < CLAIM_PAGE + 3; index += 1) {
    refusals.push(claimed(`c-${String(index).padStart(3, '0')}`, `2026-09-01T00:00:00.${String(index).padStart(3, '0')}Z`))
  }
  const first = await listClaims()
  assert.equal(first.claims.length, CLAIM_PAGE, 'PRECONDITION: a full first page')
  const cursorRow = first.claims[CLAIM_PAGE - 1]!.refusalId

  // The operator does exactly what this section is for: they release a claim they just read. With an OFFSET
  // every later row would move up one and the first row of page 2 would never be returned; with PRISMA's
  // positional `cursor` the row the cursor NAMES has just stopped matching, so page 2 would come back empty
  // and every claim after it would be unreachable. A keyset over (handPostClaimedAt, id) names a POSITION.
  assert.equal(ok(await releaseClaim(cursorRow)), true, 'PRECONDITION: the cursor row itself is released')
  assert.equal(ok(await releaseClaim(first.claims[0]!.refusalId)), true, 'PRECONDITION: and one before it')

  const second = await listClaims({ cursor: first.nextCursor })
  console.log(`[r20 keyset] page2=${JSON.stringify(second.claims.map((c) => c.refusalId))}`)
  assert.deepEqual(second.claims.map((claim) => claim.refusalId), ['c-050', 'c-051', 'c-052'],
    'the three claims after the cursor are all still returned — none skipped by a shifted offset, and the '
    + 'walk not ended by a cursor row that no longer exists')
  assert.equal(second.nextCursor, null)
  assert.equal(ok(await releaseClaim('c-052')), true, 'and the last one is releasable from there')
})

test('[o3d-j625 r20] two claims taken in the SAME millisecond are both reached — the id is in the sort key', async () => {
  // Fill a page with claims that all share one instant, so the page boundary falls INSIDE the tie. Without
  // `id` in the order the tie is broken arbitrarily by the database and one of them can sit on neither page.
  for (let index = 0; index < CLAIM_PAGE + 2; index += 1) {
    refusals.push(claimed(`tie-${String(index).padStart(3, '0')}`, '2026-09-01T00:00:00.000Z'))
  }
  const first = await listClaims()
  const second = await listClaims({ cursor: first.nextCursor })
  const seen = [...first.claims, ...second.claims].map((claim) => claim.refusalId)
  console.log(`[r20 tie] page1=${first.claims.length} page2=${second.claims.length} distinct=${new Set(seen).size}`)
  assert.equal(seen.length, CLAIM_PAGE + 2, 'every claim appears')
  assert.equal(new Set(seen).size, CLAIM_PAGE + 2, 'exactly once — no row on two pages and none on neither')
  assert.equal(ok(await releaseClaim('tie-051')), true, 'and the one past the boundary is releasable')
})

/**
 * o3d-j625 r20 (round 19's open next step) — A NON-HOLDER RELEASES ANOTHER OPERATOR'S CLAIM.
 *
 * r18 STATED that anybody with `sync` may do this and gave the reason (a claim taken by someone who has left
 * would otherwise suppress that posting for ever). Round 19 listed verifying it as unproven, so it was a
 * claim about the code rather than a property of it. Driven end to end here: the viewer is `user-1`, the
 * holder is `user-2`, and what is asserted is the WRITE and the RECORD, not the wording.
 */
test('[o3d-j625 r20] a NON-HOLDER with sync releases another operator\'s claim, and the WARNING names who released whose', async () => {
  refusals.push(claimed('held-by-two', '2026-09-20T08:00:00.000Z', 'user-2'))
  const before = refusals[0]!
  assert.equal(before.handPostClaimedBy, 'user-2', 'PRECONDITION: the holder is NOT the viewer')

  const result = await releaseClaim('held-by-two')
  console.log(`[r20 non-holder] result=${JSON.stringify(result)} permissions=${JSON.stringify(permissionsAsked)}`)

  assert.equal(ok(result), true, 'THE PROPERTY: a non-holder is not refused — otherwise a departed holder\'s '
    + 'claim is a permanent suppression, which is what this whole section exists to end')
  assert.equal(permissionsAsked.includes('fresh:sync'), true,
    'and it is still gated: the release is a WRITE, fresh-authenticated like every other one here')
  assert.equal(before.handPostClaimedAt, null, 'the claim is cleared')
  assert.equal(before.handPostClaimedBy, null)
  assert.equal(before.resolvedAt, null, 'the refusal stays OUTSTANDING — releasing settles nothing')

  const entry = activity.find((item) => item.action === 'accounting_posting_refusal_hand_post_claim_released')
  console.log(`[r20 non-holder] activity=${JSON.stringify(entry)}`)
  assert.ok(entry, 'the release is recorded')
  assert.equal((entry as { level?: string }).level, 'WARNING',
    'at WARNING: taking a posting back from somebody who may have posted it by hand is the one act that can '
    + 'let the ledger get it twice, and it has to be findable afterwards')
  assert.equal(entry.metadata?.heldBy, 'user-2', 'naming WHOSE claim it was')
  assert.equal(entry.metadata?.releasedBy, 'user-1', 'and WHO took it back — two different people, recorded as such')
  assert.equal(typeof entry.metadata?.heldSince, 'string', 'and since when they had held it')
})

test('[o3d-j625 r20 CONTROL] releasing a posting NOBODY holds is still refused', async () => {
  refusals.push(refusal('unheld', 'stock_receipt_journal'))
  const result = await releaseClaim('unheld')
  assert.equal(ok(result), false,
    'CONTROL: the release above succeeded because the claim EXISTED and a non-holder may end it — not '
    + 'because this action succeeds unconditionally')
  assert.match(errorOf(result), /Nobody is settling this posting by hand/)
})

/**
 * o3d-j625 r20 — A CURSOR THAT CANNOT BE READ RESTARTS THE WALK; IT DOES NOT END IT.
 *
 * Found by the mutation harness, not by the tests above: making `decodeHandPostClaimCursor` answer a
 * far-future position instead of `null` left every one of them green, because none ever handed back
 * anything but a cursor the server had just issued. A browser that has been open across a deploy, a copied
 * URL, a truncated string — any of those and the walk would return an empty page for ever, which is this
 * round's finding arriving through its own remedy. So the degrade is asserted rather than assumed.
 */
test('[o3d-j625 r20] an unreadable cursor RESTARTS the walk rather than returning nothing', async () => {
  for (let index = 0; index < 5; index += 1) {
    refusals.push(claimed(`m-${index}`, `2026-09-01T00:00:0${index}.000Z`))
  }
  /**
   * o3d-j625 r22 — RE-STATED FOR AN IDENTITY CURSOR, because the set of unreadable forms shrank with the key.
   *
   * r20's cursor was `<ISO time>|<id>` and could be malformed five ways. A cursor is now the bare row id, so
   * the only forms that carry no position are the empty and blank ones — and those still restart the walk
   * rather than returning nothing. An id that no longer EXISTS is not unreadable and is deliberately not
   * treated as such: the keyset compares values, so a released row's id still names the position it had.
   */
  for (const blank of ['', '   ', '\t']) {
    const page = await listClaims({ cursor: blank })
    console.log(`[r20 bad cursor] ${JSON.stringify(blank)} -> ${page.claims.length} claims`)
    assert.equal(page.claims.length, 5,
      `a cursor carrying no position (${JSON.stringify(blank)}) must return the FIRST page, not an empty one — `
      + 'an empty one makes every claim after it unreachable, which is round 19\'s defect')
  }
  // CONTROL: a cursor that names a position still advances, so "restart" is the degrade and not the behaviour.
  const after = await listClaims({ cursor: 'm-2' })
  assert.deepEqual(after.claims.map((claim) => claim.refusalId), ['m-3', 'm-4'],
    'CONTROL: a cursor naming a position advances past it')
  // AND A POSITION WHOSE ROW IS GONE still advances rather than restarting or ending: that is the whole point
  // of comparing values instead of using Prisma's positional cursor (o3d-j625 r20).
  assert.equal(ok(await releaseClaim('m-2')), true)
  assert.deepEqual((await listClaims({ cursor: 'm-2' })).claims.map((claim) => claim.refusalId), ['m-3', 'm-4'],
    'a cursor whose row has been released still names its position — the walk neither ends nor restarts')
  /**
   * AND A CURSOR NOBODY ISSUED RETURNS AN EMPTY PAGE, which is all it can do: an identity cursor is a bare
   * string, so a mangled one sorts past every row.
   *
   * o3d-j625 r26 — AND THAT IS NO LONGER LOAD-BEARING FOR ANYTHING. r22 said `totalAtEnd` would make the page
   * print "showing 0 of N"; r24 said the revision would. The page now asserts NOTHING about completeness, so
   * what is left to assert here is the honest residual: the page still reports the true total for its heading,
   * so an empty page cannot read as an empty queue.
   */
  const past = await listClaims({ cursor: 'zzzzzzzz' })
  console.log(`[r20 bad cursor] beyond-every-id -> ${past.claims.length} claims, total=${past.total}`)
  assert.equal(past.claims.length, 0, 'it returns nothing, as any position past the end would')
  assert.ok(past.total > 0,
    'but it still reports the true total for the heading, so an empty page cannot read as an empty queue')
  assert.equal(ok(await releaseClaim('m-4')), true, 'and what the walk reaches is releasable')
})

// ═══════════════════════════════════════════════════════════════════════════════════════════════════════
// o3d-j625 r22 (Codex round 21, HIGH) — A RE-TAKEN CLAIM CANNOT BE SKIPPED, OR SEEN TWICE, BY THE WALK
// ═══════════════════════════════════════════════════════════════════════════════════════════════════════
//
// r20's cursor was a keyset over `(handPostClaimedAt, id)` and r20 called the pagination "the completeness
// guarantee" — "no claim is unreachable" was meant to be a property of the ordering. Round 21 found that the
// FIRST component of that key is REWRITTEN on every re-take, from the application process's own clock, and
// this module already knows those clocks disagree: it is exactly why r18 counted deferrals with a causal
// counter instead of comparing `lastRefusedAt` with `handPostClaimedAt`. So:
//
//   · RE-TAKEN ON A SLOWER PROCESS, new stamp BEFORE page one's cursor → no later page returns the claim.
//     The walk ends, the page says it has shown every active claim, and that one is still held. Round 19's
//     defect arriving through the remedy for round 19's defect.
//   · RE-TAKEN with a LATER stamp → the claim is returned again on a later page. Shown twice.
//
// THE FIX IS A KEY THAT CANNOT MOVE: the cursor is the row's `id`, assigned at creation and rewritten by
// nothing in this module. The tests below therefore assert a property of the ORDERING rather than of a
// timing, and they SIMULATE the disagreeing clocks explicitly — the re-take is driven through the real
// `claimPostingForHandPosting` with an injected `now`, which is precisely what a process whose clock is
// behind (or ahead) would write. Nothing here depends on how fast the test runs.
// ═══════════════════════════════════════════════════════════════════════════════════════════════════════

async function reclaim(id: string, at: string, userId = 'user-3') {
  const { claimPostingForHandPosting } = await import('@/lib/domain/accounting/posting-mark-handled')
  return claimPostingForHandPosting(tx as never, { id, userId, now: new Date(at) })
}

/**
 * Walk from page one to the end, returning every claim id the walk yielded — WITH duplicates, because
 * "returned twice" is one of the two failures and a Set would hide it.
 */
async function walkAllClaimIds(): Promise<string[]> {
  const seen: string[] = []
  let page = await listClaims()
  let guard = 0
  for (;;) {
    seen.push(...page.claims.map((claim) => claim.refusalId))
    if (!page.nextCursor || guard > 20) break
    guard += 1
    page = await listClaims({ cursor: page.nextCursor })
  }
  return seen
}

/** The state round 21 describes: a full first page, and one claim beyond it that nobody has seen yet. */
function seedUnseenTarget(): { firstPageLastAt: Date } {
  for (let index = 0; index < CLAIM_PAGE; index += 1) {
    // Ids ascend with the claim times here, so page one is the same set under either ordering — the
    // reproduction is about the RE-TAKE, not about which rows page one happens to contain.
    refusals.push(claimed(`page1-${String(index).padStart(3, '0')}`, `2026-09-10T00:00:${String(index % 60).padStart(2, '0')}.000Z`))
  }
  // Beyond page one under both orderings: later claim time AND a later id.
  refusals.push(claimed('zz-target', '2026-09-11T00:00:00.000Z', 'user-2', { referenceId: 'po-retake' }))
  return { firstPageLastAt: new Date(`2026-09-10T00:00:${String((CLAIM_PAGE - 1) % 60).padStart(2, '0')}.000Z`) }
}

test('[o3d-j625 r22 HIGH] an UNSEEN claim re-taken with an EARLIER stamp (a slower clock) is still returned, exactly once', async () => {
  const { firstPageLastAt } = seedUnseenTarget()

  const first = await listClaims()
  assert.equal(first.claims.length, CLAIM_PAGE, 'PRECONDITION: page one is full, so there is a boundary')
  assert.equal(first.claims.some((claim) => claim.refusalId === 'zz-target'), false,
    'PRECONDITION: and the target is BEYOND it — unseen, which is round 21\'s case')
  assert.ok(first.nextCursor, 'PRECONDITION: the walk continues')

  // ── THE CONCURRENT ACT, entirely legitimate: somebody gives the claim back and somebody takes it again.
  //    The re-take runs on a process whose clock is BEHIND, so the stamp it writes lands before the one page
  //    one was built from. Simulated by injecting `now`, not by racing the test runner.
  assert.equal(ok(await releaseClaim('zz-target')), true, 'released')
  const skewed = '2026-09-09T00:00:00.000Z'
  const retaken = await reclaim('zz-target', skewed)
  assert.equal(retaken.ok, true, `re-taken (${JSON.stringify(retaken)})`)
  const target = refusals.find((row) => row.id === 'zz-target')!
  console.log(`[r22 earlier] page1 last claim time=${firstPageLastAt.toISOString()} `
    + `re-taken at=${target.handPostClaimedAt?.toISOString()} holder=${target.handPostClaimedBy}`)
  assert.ok(target.handPostClaimedAt && target.handPostClaimedAt < firstPageLastAt,
    'PRECONDITION — AND THE MECHANISM: the re-take wrote a stamp EARLIER than the last row of page one, which '
    + 'is what a keyset over `handPostClaimedAt` puts on the far side of its own cursor. Two application '
    + 'clocks disagreeing is all it takes, and this module already knows they do (o3d-j625 r12, r18).')
  assert.equal(target.handPostClaimedBy, 'user-3', 'and it really is held again, by somebody else')

  // ── THE PROPERTY. Continue the SAME walk from the cursor page one issued.
  const rest: string[] = []
  let cursor: string | null = first.nextCursor
  let guard = 0
  while (cursor && guard < 20) {
    const page = await listClaims({ cursor })
    rest.push(...page.claims.map((claim) => claim.refusalId))
    cursor = page.nextCursor
    guard += 1
  }
  console.log(`[r22 earlier] rest of the walk=${JSON.stringify(rest)}`)
  assert.deepEqual(rest, ['zz-target'],
    'THE FINDING: with a cursor over a REWRITABLE key the re-taken claim falls before the saved position and '
    + 'no later page returns it — the walk ends, the page says it has shown every active claim, and this one '
    + 'is still held by user-3. The cursor is the row IDENTITY now, which a re-take cannot rewrite, so the '
    + 'claim is on exactly one page whatever any clock says.')

  // AND IT IS RELEASABLE FROM THERE, which is the whole point of reaching it.
  assert.equal(ok(await releaseClaim('zz-target')), true)
  assert.equal(refusals.find((row) => row.id === 'zz-target')!.handPostClaimedAt, null)
})

test('[o3d-j625 r22 HIGH] an UNSEEN claim re-taken with a LATER stamp is returned ONCE, not twice', async () => {
  seedUnseenTarget()
  const first = await listClaims()
  assert.equal(first.claims.some((claim) => claim.refusalId === 'zz-target'), false, 'PRECONDITION: unseen')

  assert.equal(ok(await releaseClaim('zz-target')), true)
  // A clock that is AHEAD. Under r20's keyset this is the mirror defect: the row sorts later than before, so
  // it is returned on a later page as well as being counted as a fresh position — shown twice.
  assert.equal((await reclaim('zz-target', '2026-09-30T00:00:00.000Z')).ok, true)

  const everything = await walkAllClaimIds()
  const occurrences = everything.filter((id) => id === 'zz-target').length
  console.log(`[r22 later] walk length=${everything.length} distinct=${new Set(everything).size} target occurrences=${occurrences}`)
  assert.equal(occurrences, 1,
    'THE MIRROR FINDING: a re-take with a LATER stamp moves the row to a position the walk has not passed, so '
    + 'a timestamp keyset hands it to the operator a second time. Identity does not move, so it appears once.')
  assert.equal(everything.length, CLAIM_PAGE + 1, 'and the walk as a whole is exactly the claim set')
  assert.equal(new Set(everything).size, everything.length, 'with no row on two pages')
})

test('[o3d-j625 r22] the walk visits every claim exactly once while claims are re-taken THROUGHOUT it', async () => {
  // Not one boundary but every page: after each page, release and re-take a claim the walk has NOT reached,
  // alternating a clock that is behind and one that is ahead. If the ordering key can move, one of these
  // lands on the wrong side of the cursor.
  for (let index = 0; index < CLAIM_PAGE * 2 + 5; index += 1) {
    refusals.push(claimed(`c-${String(index).padStart(3, '0')}`, `2026-09-15T00:00:${String(index % 60).padStart(2, '0')}.000Z`))
  }
  const active = refusals.length
  const seen: string[] = []
  let page = await listClaims()
  let flip = 0
  let guard = 0
  for (;;) {
    seen.push(...page.claims.map((claim) => claim.refusalId))
    if (!page.nextCursor || guard > 20) break
    // A row the walk has not reached yet: the LAST one by id, which is also the last one it would reach.
    const unseen = `c-${String(active - 1).padStart(3, '0')}`
    if (!seen.includes(unseen)) {
      assert.equal(ok(await releaseClaim(unseen)), true)
      assert.equal((await reclaim(unseen, flip % 2 === 0 ? '2026-09-01T00:00:00.000Z' : '2026-10-01T00:00:00.000Z')).ok, true)
      flip += 1
    }
    guard += 1
    page = await listClaims({ cursor: page.nextCursor })
  }
  console.log(`[r22 throughout] re-takes=${flip} seen=${seen.length} distinct=${new Set(seen).size} of ${active}`)
  assert.ok(flip >= 2, 'PRECONDITION: the re-take really happened between pages, more than once')
  assert.equal(seen.length, active, 'every claim was returned')
  assert.equal(new Set(seen).size, active, 'exactly once each — none skipped and none repeated')
})

test('[o3d-j625 r22] the LONGEST-HELD head is age-ordered, bounded, and only on the first unfiltered page', async () => {
  refusals.push(claimed('young', '2026-09-20T00:00:00.000Z', 'user-2', { referenceId: 'po-young' }))
  refusals.push(claimed('ancient', '2026-01-01T00:00:00.000Z', 'user-2', { referenceId: 'po-ancient' }))
  refusals.push(claimed('middling', '2026-06-01T00:00:00.000Z', 'user-2', { referenceId: 'po-middling' }))

  const first = await listClaims()
  console.log(`[r22 head] walk=${JSON.stringify(first.claims.map((c) => c.refusalId))} `
    + `longestHeld=${JSON.stringify(first.longestHeld.map((c) => c.refusalId))}`)
  // THE PROPERTY THE WALK GAVE UP. Identity ordering puts 'ancient' in the middle of the walk ('ancient' <
  // 'middling' < 'young' is a coincidence of these names, so the walk is asserted only to CONTAIN them);
  // the head is what makes the longest-held one impossible to miss.
  assert.deepEqual(first.longestHeld.map((claim) => claim.refusalId), ['ancient', 'middling', 'young'],
    'HELD LONGEST FIRST — the surfacing oldest-claim-first bought, kept as a display aid now that the walk is '
    + 'ordered by a key a re-take cannot rewrite')
  assert.equal(first.longestHeld[0]!.stale, true, 'and the longest-held one is flagged')
  assert.ok(first.longestHeld.length <= 10, 'bounded: it is a look, not a route — the complete walk is below it')

  // NOT re-stated on a later page or under a lookup: it is about the whole set, and repeating it there would
  // make a filtered view look like it had extra rows.
  for (let index = 0; index < CLAIM_PAGE; index += 1) {
    refusals.push(claimed(`pad-${String(index).padStart(3, '0')}`, `2026-09-21T00:00:${String(index % 60).padStart(2, '0')}.000Z`))
  }
  const paged = await listClaims()
  assert.ok(paged.nextCursor, 'PRECONDITION: there is a second page now')
  assert.deepEqual((await listClaims({ cursor: paged.nextCursor })).longestHeld, [], 'not on a later page')
  assert.deepEqual((await listClaims({ search: 'po-ancient' })).longestHeld, [], 'nor under a lookup')
  // CONTROL: it IS non-empty on the first unfiltered page, so the two assertions above are about the
  // condition and not about a field that is always empty.
  assert.ok(paged.longestHeld.length > 0, 'CONTROL: the first unfiltered page does carry it')
})

// ═══════════════════════════════════════════════════════════════════════════════════════════════════════
// o3d-j625 r24 (Codex round 23, HIGH) — TWO CANCELLING CHANGES MUST NOT LOOK LIKE AN UNCHANGED SET
// ═══════════════════════════════════════════════════════════════════════════════════════════════════════
//
// r22 guarded "that is every active claim" with a COUNT: the total as of the last page against how many rows
// had been shown. Round 23's counter-example, reproduced below exactly as written:
//
//   51 active claims. Page one shows 50. Before page two, one operator TAKES an older, previously unclaimed
//   refusal whose id sorts before the cursor, while another RELEASES a claim page one already showed. Page two
//   returns the one remaining original claim, so 51 rows have been shown and the total is 51 — and the page
//   prints completeness although the newly held posting was never shown. If TWO shown claims are released for
//   one such take, `shown > totalAtEnd`, which fell through to the same sentence.
//
// AND THE TAKE IS NOT AN EDGE CASE. Taking a claim CREATES NO ROW: it stamps `handPostClaimedAt` on a refusal
// that may be months old, so its id is whatever it always was and sorts before the cursor of any walk in
// flight. r22's report called this a rare tail the id's time prefix mostly covered; it is the ordinary case
// whenever somebody takes a claim while a colleague is paging, and these tests use a refusal created BEFORE
// the walk's rows to say so.
//
// The concurrent acts are driven through the real server actions between the real page reads, so the ordering
// is explicit and the test is deterministic — nothing here depends on timing.
// ═══════════════════════════════════════════════════════════════════════════════════════════════════════

/** The state round 23 describes: 51 active claims, and one OLDER unclaimed refusal ready to be taken. */
function seedFiftyOnePlusAnOlderUnclaimed(): { shownOnPageOne: string[]; olderUnclaimedId: string } {
  // Created FIRST, so its id sorts before every claim below — exactly what a months-old refusal looks like.
  refusals.push(refusal('a-older-unclaimed', 'stock_receipt_journal'))
  for (let index = 0; index < 51; index += 1) {
    refusals.push(claimed(`c-${String(index).padStart(3, '0')}`, `2026-09-18T00:00:${String(index % 60).padStart(2, '0')}.000Z`))
  }
  return { shownOnPageOne: [], olderUnclaimedId: 'a-older-unclaimed' }
}

test('[o3d-1e7sl Codex r6] the claim log carries the STANDING of an earlier posting: an operator-typed earlier document is "NOT verified", never an unconditional "replaces"', async () => {
  const cases = [
    { name: 'ASSERTED_POSTED earlier', row: { status: 'SYNCED', externalTransactionId: 'INV-TYPED', settlementBasis: 'OPERATOR_ASSERTION', attemptRevision: 1 }, unverified: true },
    { name: 'CONFIRMED earlier', row: { status: 'SYNCED', externalTransactionId: 'INV-REAL', attemptRevision: 1 }, unverified: false },
  ]
  for (const [i, c] of cases.entries()) {
    refusals.length = 0; syncRows.length = 0; activity.length = 0
    refusals.push(refusal(`r6-${i}`, 'sales_invoice_update', { type: 'SALES_INVOICE_UPDATE', referenceType: 'SalesOrder', referenceId: `so-r6-${i}`, scope: '' }))
    syncRows.push(sync(`s-r6-${i}`, refusals[0]!, c.row as never))
    const { claimAccountingPostingRefusalForHandPostingAction } = await import('@/app/actions/sync-exceptions')
    const result = await claimAccountingPostingRefusalForHandPostingAction(`r6-${i}`)
    assert.equal(ok(result), true, `${c.name}: the claim goes through (an earlier completed posting does not block)`)
    const note = activity.find((entry) => entry.action === 'accounting_posting_refusal_claimed_for_hand_posting') as unknown as { description: string; metadata?: Record<string, unknown> }
    assert.ok(note, c.name)
    if (c.unverified) {
      assert.match(note.description, /INV-TYPED \(an id an operator typed in\) as posted/, c.name)
      assert.match(note.description, /has NOT verified it\./, c.name)
      assert.match(note.description, /Instruction shown, to follow under the claim just taken: check the ledger for the CURRENT version/, c.name)
      assert.doesNotMatch(note.description, /already holds|REPLACES|post it in the ledger now/i, c.name)
    } else {
      assert.match(note.description, /The ledger holds INV-REAL for this obligation \(confirmed by the connector\)/, c.name)
      assert.match(note.description, /Instruction shown, to follow under the claim just taken: check the ledger for the CURRENT version/, c.name)
      assert.doesNotMatch(note.description, /post it in the ledger now/i, `${c.name}: Codex r9 - an earlier document exists, so the plain wording is unreachable`)
    }
    assert.deepEqual(note.metadata?.earlierPostingDetails, [{ ref: c.unverified ? 'INV-TYPED' : 'INV-REAL', standing: c.unverified ? 'ASSERTED_POSTED' : 'CONFIRMED_POSTED' }], `${c.name}: the standing is in the log metadata too`)
  }
})

test('[o3d-1e7sl Codex r7] the claim log for a COMBINED state (a retired unproven attempt AND a confirmed earlier invoice): the earlier invoice does not satisfy the retired attempt\'s check', async () => {
  refusals.length = 0; syncRows.length = 0; activity.length = 0
  refusals.push(refusal('r7-1', 'sales_invoice_update', { type: 'SALES_INVOICE_UPDATE', referenceType: 'SalesOrder', referenceId: 'so-r7', scope: '' }))
  syncRows.push(sync('s-r7-earlier', refusals[0]!, { status: 'SYNCED', externalTransactionId: 'INV-REAL', attemptRevision: 1 } as never))
  syncRows.push(sync('s-r7-retired', refusals[0]!, { status: 'CANCELLED', attemptRevision: 1 } as never))
  const { claimAccountingPostingRefusalForHandPostingAction } = await import('@/app/actions/sync-exceptions')
  const result = await claimAccountingPostingRefusalForHandPostingAction('r7-1')
  assert.equal(ok(result), true)
  const note = activity.find((entry) => entry.action === 'accounting_posting_refusal_claimed_for_hand_posting') as unknown as { description: string }
  assert.match(note.description, /The ledger holds INV-REAL for this obligation \(confirmed by the connector\)/, 'the earlier document keeps its confirmed standing')
  assert.match(note.description, /Instruction shown, to follow under the claim just taken: check the ledger for the CURRENT version \(the one this refused posting would have made, not an earlier version\): if the current version is there, do not post again; if only an earlier version is there, apply the update to it/, 'the log carries the SAME instruction the row and the dialogs show')
  assert.match(note.description, /IMS has no proof that the CURRENT version is not already in the ledger \(an earlier version being there does not show it\)/, 'the retired attempt is described against the CURRENT version, not the earlier one (facts only)')
})

test('[o3d-1e7sl Codex r9] a REPEATED Take by the claim holder reloads the standing: the second log entry carries it for every earlier standing x retired', async () => {
  const earlierRows = [
    ['no earlier', null],
    ['confirmed earlier', { status: 'SYNCED', externalTransactionId: 'INV-REAL', attemptRevision: 1 }],
    ['asserted earlier', { status: 'SYNCED', externalTransactionId: 'INV-TYPED', settlementBasis: 'OPERATOR_ASSERTION', attemptRevision: 1 }],
  ] as const
  let n = 0
  for (const [earlierName, earlierRow] of earlierRows) {
    for (const retired of [false, true]) {
      n += 1
      refusals.length = 0; syncRows.length = 0; activity.length = 0
      refusals.push(refusal(`r9-${n}`, 'sales_invoice_update', { type: 'SALES_INVOICE_UPDATE', referenceType: 'SalesOrder', referenceId: `so-r9-${n}`, scope: '' }))
      if (earlierRow) syncRows.push(sync(`s-r9-e-${n}`, refusals[0]!, earlierRow as never))
      if (retired) syncRows.push(sync(`s-r9-r-${n}`, refusals[0]!, { status: 'CANCELLED', attemptRevision: 1 } as never))
      const { claimAccountingPostingRefusalForHandPostingAction } = await import('@/app/actions/sync-exceptions')
      const where = `${earlierName} / retired=${retired}`
      assert.equal(ok(await claimAccountingPostingRefusalForHandPostingAction(`r9-${n}`)), true, `${where}: first take`)
      activity.length = 0
      assert.equal(ok(await claimAccountingPostingRefusalForHandPostingAction(`r9-${n}`)), true, `${where}: the repeated take is idempotent`)
      const note = activity.find((entry) => entry.action === 'accounting_posting_refusal_claimed_for_hand_posting') as unknown as { description: string } | undefined
      assert.ok(note, `${where}: the repeated take writes a fresh operator-facing log entry (so the entry must carry the standing)`)
      if (earlierRow) {
        assert.doesNotMatch(note!.description, /post it in the ledger now/i, `${where}: the re-claim log never says the plain wording over an earlier document`)
        assert.match(note.description, /Instruction shown, to follow under the claim just taken: check the ledger for the CURRENT version/, `${where}: carries the current-version instruction`)
        assert.match(note.description, (earlierRow as { settlementBasis?: string }).settlementBasis ? /INV-TYPED \(an id an operator typed in\) as posted/ : /The ledger holds INV-REAL/, `${where}: carries the earlier row's standing`)
      } else if (retired) {
        assert.doesNotMatch(note.description, /post it in the ledger now/i, `${where}: the re-claim log never says the plain wording over a retired attempt`)
        assert.match(note.description, /IMS has no proof that the CURRENT version is not already in the ledger/, `${where}: carries the retired-attempt fact`)
      } else {
        assert.match(note.description, /Instruction shown, to follow under the claim just taken: check the ledger for the CURRENT version \(the one this refused posting would have made, not an earlier version\)/, `${where}: an UPDATE posting always gets the CURRENT-version instruction, whatever was loaded`)
      }
    }
  }
})

test('[o3d-1e7sl Codex r10] the claim log for a BILL_PAYMENT is the PAYMENT instruction in every state: register THIS payment as NEW, never alter the earlier one', async () => {
  for (const [name, rows] of [
    ['nothing loaded', []],
    ['confirmed earlier payment', [{ status: 'SYNCED', externalTransactionId: 'PAY-REAL', attemptRevision: 1 }]],
    ['retired only', [{ status: 'CANCELLED', attemptRevision: 1 }]],
  ] as const) {
    refusals.length = 0; syncRows.length = 0; activity.length = 0
    refusals.push(refusal('r10-bp', 'realised_fx_bill_payment', { type: 'BILL_PAYMENT', referenceType: 'PurchaseInvoice', referenceId: 'bill-r10', scope: '' }))
    rows.forEach((r, i) => syncRows.push(sync(`s-r10-${i}`, refusals[0]!, r as never)))
    const { claimAccountingPostingRefusalForHandPostingAction } = await import('@/app/actions/sync-exceptions')
    assert.equal(ok(await claimAccountingPostingRefusalForHandPostingAction('r10-bp')), true, name)
    const note = activity.find((entry) => entry.action === 'accounting_posting_refusal_claimed_for_hand_posting') as unknown as { description: string }
    assert.match(note.description, /Instruction shown, to follow under the claim just taken: check the ledger for the CURRENT payment \(the one this refused posting would have registered, not an earlier payment; an earlier payment does NOT discharge this one\): if the current payment is there, do not post again; if only an earlier payment is there, register THIS payment as a NEW payment and do NOT alter the earlier payment; if nothing is there, post it as a new payment/, `${name}: the payment step`)
    assert.doesNotMatch(note.description, /apply the update|update it/i, `${name}: never the update wording on a payment`)
  }
})

test('[o3d-1e7sl Codex r11/r14] the server suppresses only on a one-posting key, and NO dialog predicts it: the dialog states what marking does now and sends the operator to the list', async () => {
  const { CHECK_AFTERWARDS, MARK_ACTION_NOW, markHandledWarningFor } = await import('@/lib/domain/accounting/hand-post-instruction')
  const cases: Array<[string, string, boolean]> = [
    ['SALES_INVOICE_UPDATE', 'sales_invoice_update', false],
    ['PURCHASE_INVOICE_UPDATE', 'purchase_invoice_update', false],
    ['BILL_PAYMENT', 'realised_fx_bill_payment', false],
    ['STOCK_RECEIPT', 'stock_receipt_journal', true],
  ]
  for (const [type, kind, suppresses] of cases) {
    refusals.length = 0; syncRows.length = 0; activity.length = 0
    refusals.push(refusal(`r11-${type}`, kind, { type, referenceType: 'Doc', referenceId: `d-${type}`, scope: '' }))
    assert.equal(ok(await mark(`r11-${type}`)), true, `${type}: the mark goes through`)
    assert.equal(refusals[0]!.suppressedAt instanceof Date, suppresses, `${type}: the server ${suppresses ? 'writes' : 'does NOT write'} the durable suppression`)
    const dialog = markHandledWarningFor({ type, state: 'not-loaded' })
    assert.ok(dialog.includes(MARK_ACTION_NOW) && dialog.includes(CHECK_AFTERWARDS), `${type}: the dialog states the action now and sends the operator to the list`)
    assert.doesNotMatch(dialog, /\b(will|closes|stays?|suppress\w*|from then on|for ever|forever|cannot|until|queues|becomes|comes back|requeues?)\b/i, `${type}: the dialog predicts nothing, in either direction`)
  }
})


test('[o3d-1e7sl Codex r12/r14] the deferred-edit (keepOutstanding) branch leaves the refusal OPEN and the real action says so at that moment; the dialog predicts nothing about it', async () => {
  const { CHECK_AFTERWARDS, markHandledWarningFor } = await import('@/lib/domain/accounting/hand-post-instruction')
  const { claimAccountingPostingRefusalForHandPostingAction, markAccountingPostingRefusalHandledAction } = await import('@/app/actions/sync-exceptions')
  for (const [type, kind] of [['SALES_INVOICE_UPDATE', 'sales_invoice_update'], ['PURCHASE_INVOICE_UPDATE', 'purchase_invoice_update'], ['BILL_PAYMENT', 'realised_fx_bill_payment']] as const) {
    refusals.length = 0; syncRows.length = 0; activity.length = 0
    refusals.push(refusal(`r12-${type}`, kind, { type, referenceType: 'Doc', referenceId: `d-${type}`, scope: '' }))
    assert.equal(ok(await claimAccountingPostingRefusalForHandPostingAction(`r12-${type}`)), true, `${type}: claim`)
    ;(refusals[0] as unknown as Record<string, unknown>).handPostDeferredCount = 2
    const result = await markAccountingPostingRefusalHandledAction(`r12-${type}`, 'posted by hand')
    assert.equal(refusals[0]!.resolvedAt, null, `${type}: the refusal is OPEN when a later posting was declined during the claim`)
    assert.equal(refusals[0]!.handPostClaimedAt, null, `${type}: and the claim is released`)
    assert.equal(refusals[0]!.suppressedAt, null, `${type}: and nothing is suppressed`)
    const note = activity.find((entry) => entry.action === 'accounting_posting_refusal_marked_handled') as unknown as { description: string } | undefined
    assert.match(String(note?.description), /This row is STILL OUTSTANDING\. While the claim was held IMS declined 2 posting\(s\) for this document\./, `${type}: the log states the state at that moment`)
    assert.match(String((result as { notice?: string }).notice), /STILL OUTSTANDING/, `${type}: and so does the notice the operator is shown`)
    assert.ok(String((result as { notice?: string }).notice).includes(CHECK_AFTERWARDS), `${type}: with the pointer to the list`)
    const dialog = markHandledWarningFor({ type, state: 'not-loaded' })
    assert.doesNotMatch(dialog, /\b(will|closes|stays?|suppress\w*|from then on|for ever|forever|cannot|until|queues|becomes|comes back|requeues?)\b/i, `${type}: the dialog predicts nothing`)
  }
})

test('[o3d-1e7sl Codex r12/r14] after a real mark, a refused-again posting is listed again on a reused key and not on a one-posting key (server behaviour); no text predicts either', async () => {
  const { markHandledWarningFor } = await import('@/lib/domain/accounting/hand-post-instruction')
  const { recordAccountingPostingRefusal } = await import('@/lib/domain/accounting/posting-refusal-inbox')
  const record = { chartConnector: 'xero', activeConnector: 'retired-ledger', reason: 'retired_chart', committed: 'c', remedy: 'r' } as const
  for (const [type, kind, reused] of [['SALES_INVOICE_UPDATE', 'sales_invoice_update', true], ['STOCK_RECEIPT', 'stock_receipt_journal', false]] as const) {
    refusals.length = 0; syncRows.length = 0; activity.length = 0
    refusals.push(refusal(`r12b-${type}`, kind, { type, referenceType: 'Doc', referenceId: `d-${type}`, scope: '' }))
    assert.equal(ok(await mark(`r12b-${type}`)), true, `${type}: marked handled`)
    assert.ok(refusals[0]!.resolvedAt instanceof Date, `${type}: PRECONDITION: the refusal closed`)
    await recordAccountingPostingRefusal({ accountingPostingRefusal: refusalTable }, { type, referenceType: 'Doc', referenceId: `d-${type}`, scope: '' }, { kind, ...record })
    assert.equal(refusals[0]!.resolvedAt === null, reused, `${type}: a refused-again posting ${reused ? 'IS listed again (nothing was suppressed)' : 'is NOT listed again (the key is suppressed)'}`)
    assert.doesNotMatch(markHandledWarningFor({ type, state: 'not-loaded' }), /\b(will|closes|stays?|suppress\w*|from then on|for ever|forever|cannot|until|queues|becomes|comes back|requeues?)\b/i, `${type}: the dialog predicts neither`)
  }
})

test('[o3d-1e7sl Codex r13/r14] ANOTHER operator holding the claim: the refusal and the inbox row carry the shared present-tense sentence and no closure promise', async () => {
  const { OTHER_OPERATOR_CLAIM_OUTCOME, handPostOrderFor } = await import('@/lib/domain/accounting/hand-post-instruction')
  refusals.length = 0; syncRows.length = 0; activity.length = 0
  refusals.push(refusal('r13-other', 'sales_invoice_update', { type: 'SALES_INVOICE_UPDATE', referenceType: 'SalesOrder', referenceId: 'so-r13', scope: '', handPostClaimedAt: new Date('2026-10-01T10:00:00Z'), handPostClaimedBy: 'user-9' }))
  const { claimAccountingPostingRefusalForHandPostingAction, markAccountingPostingRefusalHandledAction } = await import('@/app/actions/sync-exceptions')
  for (const result of [await claimAccountingPostingRefusalForHandPostingAction('r13-other'), await markAccountingPostingRefusalHandledAction('r13-other', 'x')]) {
    assert.equal(ok(result), false, 'the other operator\'s claim refuses both')
    assert.ok(errorOf(result).includes(OTHER_OPERATOR_CLAIM_OUTCOME), 'the refusal carries the shared outcome sentence')
  }
  const row = handPostOrderFor({ type: 'SALES_INVOICE_UPDATE', state: 'not-loaded', queuedRow: null, claim: { at: 'now', byName: 'Sam', mine: false } })
  assert.ok(row.includes(OTHER_OPERATOR_CLAIM_OUTCOME), 'and so does the inbox row')
})

test('[o3d-1e7sl Codex r13/r14] the mark activity log states the action at that moment and sends the operator to the list; it matches what the server wrote', async () => {
  const { CHECK_AFTERWARDS, MARK_ACTION_NOW } = await import('@/lib/domain/accounting/hand-post-instruction')
  for (const [type, kind, reused] of [['SALES_INVOICE_UPDATE', 'sales_invoice_update', true], ['PURCHASE_INVOICE_UPDATE', 'purchase_invoice_update', true], ['STOCK_RECEIPT', 'stock_receipt_journal', false]] as const) {
    refusals.length = 0; syncRows.length = 0; activity.length = 0
    refusals.push(refusal(`r13-log-${type}`, kind, { type, referenceType: 'Doc', referenceId: `d-${type}`, scope: '' }))
    assert.equal(ok(await mark(`r13-log-${type}`)), true, type)
    const note = activity.find((entry) => entry.action === 'accounting_posting_refusal_marked_handled') as unknown as { description: string }
    assert.ok(note.description.includes(MARK_ACTION_NOW) && note.description.includes(CHECK_AFTERWARDS), `${type}: the log carries the shared action sentence and the pointer`)
    assert.doesNotMatch(note.description, /\b(will|closes|stays?|suppress\w*|from then on|for ever|forever|cannot|until|queues|becomes|comes back|requeues?)\b/i, `${type}: and predicts nothing`)
    assert.equal(refusals[0]!.suppressedAt instanceof Date, !reused, `${type}: server behaviour is unchanged`)
  }
})

test('[o3d-1e7sl Codex r13] the kinds help text says "Mark as handled also stops IMS ever posting it" only for kinds whose key names ONE posting for ever', async () => {
  const { POSTING_REFUSAL_KINDS } = await import('@/lib/domain/accounting/posting-refusal-kinds')
  const { postingKeyIsReusedAcrossPostings } = await import('@/lib/accounting/posting-key')
  for (const [kind, def] of Object.entries(POSTING_REFUSAL_KINDS) as Array<[string, { type: string; clearing: string }]>) {
    if (def.clearing === 'manual') assert.equal(postingKeyIsReusedAcrossPostings(def.type), false, `${kind}: a manual kind promised "stops IMS ever posting it" must not be a reused-key type`)
  }
})

test('[o3d-1e7sl Codex r15] a deferred edit the operator ALREADY posted by hand before the Mark: the notice, the log and the release notice carry the ledger check, never an unconditional re-save or post', async () => {
  const { AFTER_DECLINE_STEP, CHECK_AFTERWARDS } = await import('@/lib/domain/accounting/hand-post-instruction')
  const { claimAccountingPostingRefusalForHandPostingAction, markAccountingPostingRefusalHandledAction, releaseAccountingPostingRefusalHandPostClaimAction } = await import('@/app/actions/sync-exceptions')
  for (const [mode, deferred, unaccounted] of [['counted', 2, false], ['unaccounted', 0, true]] as const) {
    for (const [type, kind] of [['SALES_INVOICE_UPDATE', 'sales_invoice_update'], ['BILL_PAYMENT', 'realised_fx_bill_payment']] as const) {
      refusals.length = 0; syncRows.length = 0; activity.length = 0
      refusals.push(refusal(`r15-${mode}-${type}`, kind, { type, referenceType: 'Doc', referenceId: `d-${mode}-${type}`, scope: '' }))
      assert.equal(ok(await claimAccountingPostingRefusalForHandPostingAction(`r15-${mode}-${type}`)), true, 'claim')
      // the operator posts the CURRENT version by hand while holding the claim; IMS meanwhile declines a later enqueue
      ;(refusals[0] as unknown as Record<string, unknown>).handPostDeferredCount = deferred
      ;(refusals[0] as unknown as Record<string, unknown>).handPostDeclineUncountedAt = unaccounted ? new Date() : null
      const result = await markAccountingPostingRefusalHandledAction(`r15-${mode}-${type}`, 'posted the current version by hand')
      const notice = String((result as { notice?: string }).notice)
      const log = String((activity.find((entry) => entry.action === 'accounting_posting_refusal_marked_handled') as unknown as { description: string })?.description)
      for (const [name, text] of [['notice', notice], ['activity log', log]] as const) {
        assert.ok(text.includes(AFTER_DECLINE_STEP), `${mode}/${type}: the ${name} carries the conditional ledger check`)
        assert.ok(text.includes(CHECK_AFTERWARDS), `${mode}/${type}: and the pointer to the list`)
        // the ledger check PRECEDES any re-save / post-by-hand instruction in the same text
        assert.ok(text.indexOf('Check whether the current version is already in the accounting system') < text.search(/post the current version by hand/), `${mode}/${type}: ${name}: the check comes first`)
        assert.match(text, /If it is absent, EITHER take a fresh claim first[^.]*check the ledger again under that claim, and only then post the current version by hand, OR - holding NO claim[^.]*re-save the document\./, `${mode}/${type}: ${name}: the post needs a FRESH CLAIM and a re-check, and the re-save is its own branch with no claim held`)
        assert.doesNotMatch(text, /(^|\. )Re-save it|Compare the document with the ledger; re-save/i, `${mode}/${type}: ${name}: no unconditional re-save`)
      }
    }
  }
})

test('[o3d-1e7sl Codex r16] THE SINK GUARD ACTS: every refusing site\'s RAW remedy, fed through the real recordAccountingPostingRefusal, is stored with the claim-and-ledger-check preamble in front of any post / re-save / by-hand instruction', async () => {
  const { remedyCorpus, unsafeInstructionSentences } = await import('../helpers/hand-post-census')
  const { HAND_POST_SAFETY, HAND_POST_INSTRUCTION_PATTERN } = await import('@/lib/domain/accounting/hand-post-instruction')
  const { recordAccountingPostingRefusal } = await import('@/lib/domain/accounting/posting-refusal-inbox')
  const raw = remedyCorpus({ sink: false })
  assert.ok(raw.length >= 25, `PRECONDITION: the raw remedies of the refusing sites are extracted (${raw.length})`)
  let stored = 0
  let guarded = 0
  for (const [i, r] of raw.entries()) {
    refusals.length = 0
    await recordAccountingPostingRefusal({ accountingPostingRefusal: refusalTable }, { type: 'SALES_INVOICE_UPDATE', referenceType: 'Doc', referenceId: `d-${i}`, scope: '' },
      { kind: 'sales_invoice_update', chartConnector: 'xero', activeConnector: 'retired-ledger', reason: 'retired_chart', committed: 'c', remedy: r.text })
    const row = refusals[0] as unknown as { remedy?: string } | undefined
    if (!row) continue
    stored += 1
    assert.deepEqual(unsafeInstructionSentences(String(row.remedy)), [], `${r.source}: the STORED remedy is safe: ${r.text.slice(0, 80)}`)
    if (HAND_POST_INSTRUCTION_PATTERN.test(r.text) && !/\b(do not|don't|never)\b/i.test(r.text)) { guarded += 1; assert.ok(String(row.remedy).startsWith(HAND_POST_SAFETY) || String(row.remedy).includes(HAND_POST_SAFETY), `${r.source}: the preamble is in the stored remedy`) }
  }
  console.log(`# r16 sink: ${raw.length} raw remedies, ${stored} stored, ${guarded} carried an instruction and got the preamble`)
  assert.ok(stored >= 25 && guarded >= 5, 'the sink really stored and guarded them')
  // and the named unsafe strings the reviews found
  for (const unsafe of ['Post it yourself in the ledger that holds that document, then mark this row handled.', 'Post the reversal by hand.', 'post the reclass by hand and mark this row handled']) {
    refusals.length = 0
    await recordAccountingPostingRefusal({ accountingPostingRefusal: refusalTable }, { type: 'STOCK_RECEIPT', referenceType: 'Doc', referenceId: 'd-unsafe', scope: '' },
      { kind: 'stock_receipt_journal', chartConnector: 'xero', activeConnector: 'retired-ledger', reason: 'retired_chart', committed: 'c', remedy: unsafe })
    assert.ok(String((refusals[0] as unknown as { remedy: string }).remedy).startsWith(HAND_POST_SAFETY), `stored with the preamble first: ${unsafe}`)
  }
})

/** Owner ruling Q5 (2026-10-01): UNMARK a posting marked handled by mistake. */
async function unmark(id: string) {
  const { unmarkAccountingPostingRefusalHandledAction } = await import('@/app/actions/sync-exceptions')
  return unmarkAccountingPostingRefusalHandledAction(id)
}

test('[unmark] reverses a mark: suppression cleared, row reopened, cancelled rows stay cancelled, the reversal is logged and names who', async () => {
  const r = refusal('u1', 'stock_receipt_journal')
  refusals.push(r)
  syncRows.push(sync('u1-s', r))
  assert.equal(ok(await mark('u1', 'MJ-1')), true)
  assert.equal(syncRows[0]!.status, 'CANCELLED')
  assert.ok(refusals[0]!.suppressedAt)
  activity.length = 0
  permissionsAsked.length = 0

  assert.deepEqual(await unmark('u1'), { success: true })
  assert.equal(refusals[0]!.suppressedAt, null)
  assert.equal(refusals[0]!.resolvedAt, null)
  assert.equal(refusals[0]!.resolution, null)
  assert.equal(refusals[0]!.resolvedBy, null)
  assert.equal(refusals[0]!.resolutionNote, null)
  assert.equal(refusals[0]!.handPostClaimedBy, 'user-1', 'H1: the reopened row is claimed by the unmarking user')
  assert.ok(refusals[0]!.handPostClaimedAt, 'H1: with a claim stamp')
  assert.equal(syncRows[0]!.status, 'CANCELLED', 'owner ruling: the cancelled row is NOT revived')
  assert.ok(permissionsAsked.includes('fresh:sync'), 'same fresh permission as the mark')
  assert.equal(locks.length >= 3, true, 'taken under the per-posting-key lock')
  const entry = txActivity.find((e) => e.action === 'accounting_posting_refusal_unmarked_handled') as unknown as { description: string; userId: string; metadata: Record<string, unknown> }
  assert.ok(entry, 'an ActivityLog entry is written, inside the transaction')
  assert.equal(entry.userId, 'user-1', 'and it carries the user id')
  assert.equal(entry.metadata.unmarkedBy, 'user-1')
  assert.equal(entry.metadata.markedBy, 'user-1')
  assert.match(entry.description, /Viewer One reversed/)
  assert.equal(syncRows.length, 1, 'and nothing was queued')
})

test('[unmark] after an unmark the same refusal is recorded again (re-raised) instead of being swallowed as handled', async () => {
  refusals.push(refusal('u2', 'stock_receipt_journal'))
  await mark('u2')
  const { recordAccountingPostingRefusal } = await import('@/lib/domain/accounting/posting-refusal-inbox')
  const key = { type: 'STOCK_RECEIPT', referenceType: 'PurchaseOrder', referenceId: 'po-u2', scope: 'k-u2' }
  const record = { kind: 'stock_receipt_journal' as never, chartConnector: 'xero', activeConnector: 'retired-ledger', reason: 'retired_chart', committed: 'c', remedy: 'r' }
  await recordAccountingPostingRefusal({ accountingPostingRefusal: refusalTable }, key, record)
  assert.ok(refusals[0]!.resolvedAt, 'PRECONDITION: while marked, a refusal records nothing')
  assert.equal(ok(await unmark('u2')), true)
  await recordAccountingPostingRefusal({ accountingPostingRefusal: refusalTable }, key, record)
  assert.equal(refusals[0]!.resolvedAt, null)
  assert.ok(refusals[0]!.refusedCount >= 2)
})

test('[unmark] a not-marked row is a clear error and nothing is written or logged', async () => {
  refusals.push(refusal('u3', 'stock_receipt_journal'), refusal('u3q', 'stock_receipt_journal', { resolvedAt: new Date(), resolution: 'queued' }))
  for (const id of ['u3', 'u3q']) {
    const result = await unmark(id)
    assert.equal(ok(result), false)
    assert.match(errorOf(result), /not marked as handled/)
  }
  assert.equal(refusals[1]!.resolution, 'queued')
  assert.equal(txActivity.some((e) => e.action === 'accounting_posting_refusal_unmarked_handled'), false)
  const gone = await unmark('nope')
  assert.equal(ok(gone), false)
  assert.match(errorOf(gone), /no longer exists, so there is nothing to unmark/, 'L1: an unmark-specific message')
  refusals.push(refusal('u3m', 'stock_receipt_journal'))
  await mark('u3m')
  assert.equal(ok(await unmark('u3m')), true)
  assert.equal(ok(await unmark('u3m')), false, 'a second unmark is refused')
})

test('[unmark] a user without the permission (fresh sign-in denied) is refused and nothing is written', async () => {
  refusals.push(refusal('u4', 'stock_receipt_journal'))
  await mark('u4')
  const before = { ...refusals[0]! }
  denyFresh = true
  const result = await unmark('u4')
  assert.equal((result as { freshAuthRequired?: boolean }).freshAuthRequired, true)
  assert.deepEqual(refusals[0], before)
})

test('[unmark] H1: unmark -> claimed by the unmarker -> enqueue refused -> Release -> enqueue allowed; and unmark -> re-mark by the same user needs no separate claim', async () => {
  const { readPostingSuppression } = await import('@/lib/domain/accounting/posting-suppression')
  const r = refusal('u5', 'stock_receipt_journal')
  refusals.push(r)
  const key = { type: r.type, referenceType: r.referenceType, referenceId: r.referenceId, scope: r.scope }
  const client = { accountingPostingRefusal: refusalTable } as never
  assert.equal(ok(await mark('u5', 'x')), true)
  assert.equal((await readPostingSuppression(client, key)).suppressed, true, 'PRECONDITION: handled_by_hand')

  assert.equal(ok(await unmark('u5')), true)
  assert.equal(refusals[0]!.resolvedAt, null)
  const held = await readPostingSuppression(client, key)
  assert.deepEqual({ suppressed: held.suppressed, basis: (held as { basis?: string }).basis, by: (held as { by?: string | null }).by },
    { suppressed: true, basis: 'hand_post_claim', by: 'user-1' }, 'the enqueue guard refuses it exactly as for a normal claim')

  assert.equal(ok(await releaseClaim('u5')), true)
  assert.equal(refusals[0]!.handPostClaimedAt, null)
  assert.equal((await readPostingSuppression(client, key)).suppressed, false, 'after Release IMS may queue it again')

  // The other branch: unmark, then re-mark by the same user with NO separate claim step.
  refusals.push(refusal('u6', 'stock_receipt_journal'))
  assert.equal(ok(await mark('u6', 'y')), true)
  assert.equal(ok(await unmark('u6')), true)
  assert.equal(refusals[1]!.handPostClaimedBy, 'user-1')
  assert.equal(ok(await markOnly('u6', 'y again')), true, 're-mark succeeds on the claim the unmark left')
  assert.ok(refusals[1]!.resolvedAt && refusals[1]!.suppressedAt, 'handled and suppressed again')
  assert.equal(refusals[1]!.handPostClaimedAt, null, 'and the mark gave the claim back, as always')
})


// ── Follow-ups to the unmark (review of the unmark change) ─────────────────────────────────────────────────────────────

const BILL_PAYMENT = { type: 'BILL_PAYMENT', referenceType: 'PurchaseInvoice', kind: 'bill_payment_ledger_settled' }
function reusedKeyRefusal(id: string): Refusal {
  return refusal(id, BILL_PAYMENT.kind, { type: BILL_PAYMENT.type, referenceType: BILL_PAYMENT.referenceType, scope: '' })
}
const markedAtOf = (id: string) => refusals.find((r) => r.id === id)!.resolvedAt!

test('[unmark] the audit row is written INSIDE the transaction with the user id and the posting key + markedAt; the row keeps a trace of the mark', async () => {
  const r = refusal('t1', 'stock_receipt_journal')
  refusals.push(r)
  assert.equal(ok(await mark('t1', 'JNL-77')), true)
  const markedAt = markedAtOf('t1')
  activity.length = 0
  assert.equal(ok(await unmark('t1')), true)
  assert.equal(activity.some((e) => e.action === 'accounting_posting_refusal_unmarked_handled'), false, 'not the best-effort logger that runs after commit')
  const entry = txActivity.find((e) => e.action === 'accounting_posting_refusal_unmarked_handled')!
  assert.equal(entry.userId, 'user-1')
  assert.deepEqual(entry.metadata!.postingKey, { type: r.type, referenceType: r.referenceType, referenceId: r.referenceId, scope: r.scope })
  assert.equal(entry.metadata!.markedAt, markedAt.toISOString())
  assert.equal(entry.metadata!.markNote, 'JNL-77')
  // The trace: who marked it, when, the reference they typed, when it was reversed. The live columns are cleared.
  assert.equal(refusals[0]!.lastMarkedBy, 'user-1')
  assert.equal(refusals[0]!.lastMarkNote, 'JNL-77')
  assert.equal(refusals[0]!.lastMarkedAt?.getTime(), markedAt.getTime())
  assert.ok(refusals[0]!.unmarkedAt)
  assert.equal(refusals[0]!.resolutionNote, null)
  assert.ok(refusals[0]!.lastRefusedAt && refusals[0]!.lastRefusedAt.getTime() >= markedAt.getTime(), 'the reopened row reads as current debt (its last-refused stamp moves to the unmark)')
})

test('[unmark] the audit write is not the best-effort logger (source pin)', async () => {
  const { readFileSync } = await import('node:fs')
  const src = readFileSync('app/actions/sync-exceptions.ts', 'utf8')
  const body = src.slice(src.indexOf('export async function unmarkAccountingPostingRefusalHandledAction'))
  const fn = body.slice(0, body.indexOf('\n}\n'))
  assert.match(fn, /logActivityInTransaction\(tx,/)
  assert.doesNotMatch(fn, /await logActivity\(/)
})

test('[unmark] a reused key (bill payment) with nothing since the mark: unmarked, no suppression to clear, the claim is taken', async () => {
  refusals.push(reusedKeyRefusal('r0'))
  assert.equal(ok(await mark('r0', 'PAY-1')), true)
  assert.equal(refusals[0]!.suppressedAt, null, 'PRECONDITION: a reused key writes no suppression')
  assert.equal(ok(await unmark('r0')), true)
  assert.equal(refusals[0]!.resolvedAt, null)
  assert.equal(refusals[0]!.handPostClaimedBy, 'user-1')
})

test('[unmark] a reused key that IMS has posted or queued SINCE the mark cannot be unmarked: no second hand posting is invited, nothing is written', async () => {
  for (const status of ['SYNCED', 'PENDING', 'PROCESSING']) {
    refusals.length = 0
    syncRows.length = 0
    txActivity.length = 0
    const r = reusedKeyRefusal(`v-${status}`)
    refusals.push(r)
    assert.equal(ok(await mark(r.id, 'PAY-2')), true)
    syncRows.push(sync(`later-${status}`, r, {
      status, createdAt: new Date(markedAtOf(r.id).getTime() + 60_000),
      externalTransactionId: status === 'SYNCED' ? 'XERO-PAY-9' : null, attemptRevision: status === 'SYNCED' ? 1 : 0,
    }))
    const before = { ...refusals[0]! }
    const result = await unmark(r.id)
    assert.equal(ok(result), false, status)
    assert.match(errorOf(result), /after it was marked handled, IMS queued, posted or attempted this posting again/)
    assert.match(errorOf(result), new RegExp(`later-${status}`))
    assert.match(errorOf(result), /duplicate payment/)
    assert.deepEqual(refusals[0], before, 'the row is untouched')
    assert.equal(txActivity.length, 0)
    assert.equal(syncRows[0]!.status, status, 'and the later row is not cancelled')
  }
})

test('[unmark] a reused key: a posting from BEFORE the mark is history, not a reason to refuse', async () => {
  const r = reusedKeyRefusal('v-old')
  refusals.push(r)
  syncRows.push(sync('earlier', r, { status: 'SYNCED', externalTransactionId: 'XERO-PAY-1', attemptRevision: 1, createdAt: new Date('2026-01-01T00:00:00Z') }))
  assert.equal(ok(await mark('v-old', 'PAY-3')), true)
  assert.equal(ok(await unmark('v-old')), true)
})

test('[unmark] a live row of ANY age refuses the unmark and is never cancelled: a may-be-sent row, a provably unsent row since the mark, and one the mark claims to have seen', async () => {
  const a = reusedKeyRefusal('c-block')
  refusals.push(a)
  assert.equal(ok(await mark('c-block', 'PAY-4')), true)
  // PROCESSING since the mark.
  syncRows.push(sync('inflight', a, { status: 'PROCESSING', attemptRevision: 1, createdAt: new Date('2026-01-01T00:00:00Z') }))
  const refused = await unmark('c-block')
  assert.equal(ok(refused), false)
  assert.match(errorOf(refused), /inflight/)
  assert.equal(refusals[0]!.resolvedAt !== null, true, 'still marked')
  assert.equal(syncRows[0]!.status, 'PROCESSING')

  // PENDING, never claimed, provably unsent, queued after the mark: REFUSED, not cancelled (a legitimate later payment must not be lost).
  syncRows.length = 0
  syncRows.push(sync('unsent', a, { status: 'PENDING', createdAt: new Date('2026-01-01T00:00:00Z') }))
  const unsent = await unmark('c-block')
  assert.equal(ok(unsent), false)
  assert.match(errorOf(unsent), /accounting sync row unsent/)
  assert.equal(syncRows[0]!.status, 'PENDING', 'the later payment is left queued')
  assert.equal(mirrorWrites.length, 0)
  assert.equal(refusals[0]!.resolvedAt !== null, true)
  assert.equal(txActivity.length, 0)

  // A live row the mark is recorded as having seen cannot exist; if it does the unmark still refuses and still cancels nothing.
  refusals[0]!.markedSyncRowIds = ['unsent']
  const seen = await unmark('c-block')
  assert.equal(ok(seen), false)
  assert.match(errorOf(seen), /IMS may already have posted this/)
  assert.equal(syncRows[0]!.status, 'PENDING')
})

test('[unmark] the interleaving the clocks got wrong: a row inserted AFTER the mark with a createdAt BEFORE it (a transaction that started earlier) still refuses', async () => {
  for (const status of ['SYNCED', 'PENDING']) {
    refusals.length = 0
    syncRows.length = 0
    const r = reusedKeyRefusal(`skew-${status}`)
    refusals.push(r)
    assert.equal(ok(await mark(r.id, 'PAY-6')), true)
    syncRows.push(sync(`late-${status}`, r, {
      status, createdAt: new Date(markedAtOf(r.id).getTime() - 3_600_000), // earlier than the mark by an hour
      externalTransactionId: status === 'SYNCED' ? 'XERO-PAY-77' : null, attemptRevision: status === 'SYNCED' ? 1 : 0,
    }))
    const result = await unmark(r.id)
    assert.equal(ok(result), false, status)
    assert.match(errorOf(result), new RegExp(`late-${status}`))
    assert.equal(syncRows[0]!.status, status, 'nothing cancelled')
    assert.equal(refusals[0]!.resolvedAt !== null, true)
  }
})

test('[unmark] rows created after the mark that may have reached the ledger are named in the refusal, as the mark and the claim name them', async () => {
  const cases: Array<[string, Partial<SyncRow>, RegExp]> = [
    ['cancelled without proof', { status: 'CANCELLED', attemptRevision: 1 }, /nothing on the row says whether it reached the ledger/],
    ['settled not posted by an operator', { status: 'CANCELLED', settlementBasis: 'OPERATOR_ASSERTION', attemptRevision: 1 }, /settled by an operator as NOT posted/],
  ]
  for (const [name, overrides, words] of cases) {
    refusals.length = 0
    syncRows.length = 0
    const r = reusedKeyRefusal(`unproven-${name.length}`)
    refusals.push(r)
    assert.equal(ok(await mark(r.id, 'PAY-7')), true, name)
    syncRows.push(sync('later-unproven', r, overrides))
    const result = await unmark(r.id)
    assert.equal(ok(result), false, name)
    assert.match(errorOf(result), /later-unproven/, name)
    assert.match(errorOf(result), words, name)
    assert.equal(refusals[0]!.resolvedAt !== null, true, name)
  }
  // A cancelled row that PROVES it was never sent is no reason to refuse.
  refusals.length = 0
  syncRows.length = 0
  const r = reusedKeyRefusal('proven-clean')
  refusals.push(r)
  assert.equal(ok(await mark(r.id, 'PAY-8')), true)
  syncRows.push(sync('later-clean', r, { status: 'CANCELLED', abandonedBeforeRemoteCall: true, attemptRevision: 0 }))
  assert.equal(ok(await unmark(r.id)), true)
})

test('[unmark] a mark that predates the recorded set fails closed on any row that could have reached the ledger, and still unmarks a clean key', async () => {
  const r = reusedKeyRefusal('legacy')
  refusals.push(r)
  assert.equal(ok(await mark(r.id, 'PAY-9')), true)
  refusals[0]!.markedSyncRowIds = null
  syncRows.push(sync('old-synced', r, { status: 'SYNCED', externalTransactionId: 'XERO-PAY-1', attemptRevision: 1, createdAt: new Date('2026-01-01T00:00:00Z') }))
  const refused = await unmark(r.id)
  assert.equal(ok(refused), false)
  assert.match(errorOf(refused), /before IMS recorded which accounting sync rows existed/)
  assert.match(errorOf(refused), /old-synced/)
  syncRows.length = 0
  assert.equal(ok(await unmark(r.id)), true, 'nothing on the key: nothing to be wrong about')
  assert.equal(refusals[0]!.markedSyncRowIds, null, 'the set is cleared with the reopen')
})

test('[unmark] the mark records the ids of the sync rows it saw, including the ones it cancelled', async () => {
  const r = reusedKeyRefusal('recorded')
  refusals.push(r)
  syncRows.push(sync('hist', r, { status: 'SYNCED', externalTransactionId: 'XERO-PAY-1', attemptRevision: 1 }))
  syncRows.push(sync('queued', r, { status: 'PENDING' }))
  assert.equal(ok(await mark(r.id, 'PAY-10')), true)
  assert.deepEqual([...(refusals[0]!.markedSyncRowIds ?? [])].sort(), ['hist', 'queued'])
})

test('[unmark] the button follows the server: kinds that can never be unmarked are not offered', async () => {
  const { unmarkAllowedForKind } = await import('@/lib/domain/accounting/posting-mark-handled')
  const at = new Date()
  assert.equal(unmarkAllowedForKind({ kind: 'stock_receipt_journal', suppressedAt: at }), true)
  assert.equal(unmarkAllowedForKind({ kind: 'purchase_invoice', suppressedAt: at }), false)
  assert.equal(unmarkAllowedForKind({ kind: null, suppressedAt: at }), false)
  assert.equal(unmarkAllowedForKind({ kind: 'bill_payment_ledger_settled', suppressedAt: null }), true, 'a mark that wrote no suppression is judged by the rows')
  const { readFileSync } = await import('node:fs')
  const client = readFileSync('app/(dashboard)/sync/exceptions/exceptions-client.tsx', 'utf8')
  assert.match(client, /disabled=\{rowPending\(row\.id\) \|\| !row\.unmarkable\}/)
})

test('[unmark] stale deferral counters from before the mark do not start the reopened episode in debt', async () => {
  const r = refusal('c-count', 'stock_receipt_journal', { handPostDeferredCount: 3 })
  refusals.push(r)
  assert.equal(ok(await mark('c-count', 'x')), true)
  refusals[0]!.handPostDeferredCount = 2 // a leftover
  assert.equal(ok(await unmark('c-count')), true)
  assert.equal(refusals[0]!.handPostDeferredCount, 0)
})

test('[unmark] a SUPPRESSED mark of a kind that other parts of IMS act on is REFUSED in plain words and nothing is written', async () => {
  const { POSTING_REFUSAL_KINDS, postingRefusalMarkable } = await import('@/lib/domain/accounting/posting-refusal-kinds')
  const { UNMARK_SAFE_AFTER_SUPPRESSION_KINDS, UNMARK_NOT_SAFE_MESSAGE } = await import('@/lib/domain/accounting/posting-mark-handled')
  const refusedKinds = (Object.keys(POSTING_REFUSAL_KINDS) as Array<keyof typeof POSTING_REFUSAL_KINDS>)
    .filter((kind) => postingRefusalMarkable(kind) && !(UNMARK_SAFE_AFTER_SUPPRESSION_KINDS as readonly string[]).includes(kind))
  assert.ok(refusedKinds.includes('daily_batch_grir_reclass_incumbent_era'), 'the GR/IR reclass (movements consumed) is refused')
  assert.ok(refusedKinds.includes('refund_credit_note'), 'a retried kind (its retry state is closed) is refused')
  assert.ok(refusedKinds.includes('purchase_invoice'), 'a kind the non-IMS bill proposals read is refused')
  assert.ok(refusedKinds.includes('sales_invoice_order'), 'a kind the FX revaluation and delete guard read is refused')
  for (const kind of refusedKinds) {
    refusals.length = 0
    txActivity.length = 0
    const spec = POSTING_REFUSAL_KINDS[kind]
    refusals.push(refusal(`s-${kind}`, kind, {
      type: spec.type, referenceType: spec.referenceType,
      resolvedAt: new Date('2026-10-02T00:00:00Z'), resolution: 'handled_manually', resolvedBy: 'user-2', suppressedAt: new Date('2026-10-02T00:00:00Z'),
    }))
    const before = { ...refusals[0]! }
    const result = await unmark(`s-${kind}`)
    assert.equal(ok(result), false, kind)
    assert.equal(errorOf(result), UNMARK_NOT_SAFE_MESSAGE, kind)
    assert.deepEqual(refusals[0], before, `${kind}: nothing written`)
    assert.equal(txActivity.length, 0)
  }
  assert.doesNotMatch(UNMARK_NOT_SAFE_MESSAGE, /[a-z]+_[a-z_]+|o3d-|\bGR\/IR\b/, 'plain operator words, no codes')
})

test('[unmark] the kinds that MAY be unmarked after a suppression are exactly the one-shot manual kinds nothing reads', async () => {
  const { POSTING_REFUSAL_KINDS } = await import('@/lib/domain/accounting/posting-refusal-kinds')
  const { UNMARK_SAFE_AFTER_SUPPRESSION_KINDS } = await import('@/lib/domain/accounting/posting-mark-handled')
  for (const kind of UNMARK_SAFE_AFTER_SUPPRESSION_KINDS) assert.equal(POSTING_REFUSAL_KINDS[kind].clearing, 'manual', kind)
  // No posting type the FX revaluation, the non-IMS bill proposals or the order delete guard read, and none IMS retries.
  const types = new Set<string>(UNMARK_SAFE_AFTER_SUPPRESSION_KINDS.map((kind) => POSTING_REFUSAL_KINDS[kind].type))
  for (const read of ['SALES_INVOICE', 'SALES_INVOICE_UPDATE', 'CREDIT_NOTE', 'PURCHASE_INVOICE', 'ALLOCATION_REVERSAL', 'PURCHASE_FX_VARIANCE', 'HELD_SHADOW']) assert.equal(types.has(read), false, read)
  assert.equal(UNMARK_SAFE_AFTER_SUPPRESSION_KINDS.length, 11)
  // A row with no kind at all fails closed too.
  refusals.push(refusal('nokind', null, { resolvedAt: new Date(), resolution: 'handled_manually', suppressedAt: new Date() }))
  assert.equal(ok(await unmark('nokind')), false)
})

test('[unmark] the dialog and toast promise no automatic re-queue after Release, and say to post by hand', async () => {
  const { UNMARK_HANDLED_WARNING, UNMARKED_TOAST } = await import('@/lib/domain/accounting/posting-refusal-copy')
  for (const text of [UNMARK_HANDLED_WARNING, UNMARKED_TOAST]) {
    assert.doesNotMatch(text, /queued again only after you Release/i)
    assert.match(text, /post it by hand and mark it handled again/)
    assert.match(text, /if it is missing from the ledger/)
  }
  assert.match(UNMARK_HANDLED_WARNING, /does NOT make IMS post it by itself/)
  assert.match(UNMARK_HANDLED_WARNING, /Check the ledger first/)
})

test('[unmark] the outstanding inbox row of an unmarked posting says who had marked it, with the reference, and when it was reversed', async () => {
  const { readFileSync } = await import('node:fs')
  const client = readFileSync('app/(dashboard)/sync/exceptions/exceptions-client.tsx', 'utf8')
  assert.match(client, /Previously marked handled/)
  const actions = readFileSync('app/actions/sync-exceptions.ts', 'utf8')
  assert.match(actions, /previouslyMarked/)
  assert.match(actions, /lastMarkNote: true/)
})
