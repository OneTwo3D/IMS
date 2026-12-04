import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import test, { describe } from 'node:test'

import {
  deferredRevivalReason,
  effectiveTokenFor,
  isLiveUniqueFollowUpType,
  planManualRetry,
  revivesAtMostOnePerScope,
  selectRevivableCandidates,
} from '@/lib/domain/accounting/followup-retry-guard'
import type { LedgerSettlementProbe } from '@/lib/domain/accounting/ledger-settlement-evidence'
import { toDecimal } from '@/lib/domain/math/decimal'
import { settlementRecordFingerprint } from '@/lib/domain/accounting/operator-ledger-check'
import { NO_LIVE_RECEIPTS } from '@/lib/domain/accounting/payment-identity'

/**
 * Most of this file is about the token/ambiguity rules, which are independent of the ledger, so
 * they run against a ledger that has been ASKED and holds nothing. `ledger` is a required argument
 * of the real planner precisely so no caller can reach `allow` by omission; the tests that matter
 * for it pass their own reading explicitly.
 */
const EMPTY_LEDGER: LedgerSettlementProbe = { ok: true, provedComplete: true, records: [] }
const plan = (
  args: Omit<Parameters<typeof planManualRetry>[0], 'ledger' | 'identity'> & { ledger?: LedgerSettlementProbe; identity?: Parameters<typeof planManualRetry>[0]['identity'] },
) => planManualRetry({ ledger: EMPTY_LEDGER, identity: { orderId: 'so-1', liveReceipts: NO_LIVE_RECEIPTS }, ...args })

/**
 * o3d-0m56: the manual retry must refuse what the automatic enqueue refuses.
 *
 * o3d-h2wx routed every automatic follow-up enqueue through a planner that refuses when several
 * FAILED rows for one reference posted under DIFFERENT idempotency tokens — any of them may
 * have committed remotely, so re-posting picks a token the ledger may never have seen. The sync
 * UI's retry flipped a chosen row straight to PENDING and bypassed all of it; "Retry All
 * Failed" dropped the id filter entirely and re-queued every ambiguous scope at once.
 *
 * The refusal has to stay NARROW. Most retries are already safe and must keep working, and the
 * automatic path has already had to be corrected once for refusing on row count alone.
 */

const scopeArgs = { type: 'INVOICE_PAYMENT', reference: 'SalesOrder so-1' }

/**
 * A body complete enough that the connector would actually attempt the remote call — INCLUDING the
 * date, because amount and date together are what identify this attempt's settlement in the ledger.
 * A row that pins neither can never be cleared, which is a refusal, not an allow.
 */
const postable = (accountingInvoiceId: string) =>
  ({ accountingInvoiceId, bankAccountId: 'bank-1', amount: 10, paymentDate: '2026-08-01' })

test('a single failed row retries freely — its token is preserved (o3d-0m56)', () => {
  // The row id and payload survive the retry, so the token is bit-identical to the one the
  // failed attempt used and the remote deduplicates.
  const row = { id: 'log-1', effectiveToken: 'log-1', payload: { accountingInvoiceId: 'inv-9' } }
  assert.deepEqual(plan({ ...scopeArgs, target: row, siblings: [row] }), { action: 'allow' })
})

test('rows SHARING one token retry freely (o3d-0m56)', () => {
  // The ordinary shape: repeated receipts all carry invoice-payment:payment:<id>.
  // Whichever committed, committed under that token. Refusing these is the mistake the
  // automatic path already had to correct.
  const shared = 'invoice-payment:payment:p1'
  const rows = [
    { id: 'log-1', effectiveToken: shared, payload: { accountingInvoiceId: 'inv-9' } },
    { id: 'log-2', effectiveToken: shared, payload: { accountingInvoiceId: 'inv-9' } },
  ]
  assert.deepEqual(plan({ ...scopeArgs, target: rows[0]!, siblings: rows }), { action: 'allow' })
})

test('DISTINCT tokens for the same document refuse while ANY of them is unresolved (o3d-0m56)', () => {
  // Row A may have committed under token A, and retrying B posts under a token the ledger has
  // never seen. What makes it unsafe is not the count of tokens but that the outcome of at least
  // one of them is unknown — so the refusal is pinned against a ledger that CANNOT answer, which
  // is the state a real ambiguous scope is in.
  const rows = [
    { id: 'log-a', effectiveToken: 'log-a', payload: postable('inv-9') },
    { id: 'log-b', effectiveToken: 'log-b', payload: postable('inv-9') },
  ]
  const verdict = plan({
    ...scopeArgs, target: rows[0]!, siblings: rows,
    ledger: { ok: false, reason: 'HTTP 503' },
  })
  assert.equal(verdict.action, 'refuse')
  assert.equal(verdict.action === 'refuse' ? verdict.tokenCount : 0, 2)
  assert.match(verdict.action === 'refuse' ? verdict.reason : '', /could post a second payment/)
  assert.match(verdict.action === 'refuse' ? verdict.reason : '', /SalesOrder so-1/, 'the refusal must name the reference')

  // ...and equally when the ledger CAN answer and holds one of them: that is the attempt that
  // committed, and the other token would put a second payment beside it.
  const held = plan({
    ...scopeArgs, target: rows[0]!, siblings: rows,
    ledger: { ok: true, provedComplete: true, records: [{ amount: toDecimal(10), date: '2026-08-01', id: 'PAY-1' }] },
  })
  assert.equal(held.action, 'refuse')
})

test('DISTINCT tokens are RECOVERABLE when the ledger holds none of them (o3d-0m56)', () => {
  // Codex round 2, medium. Ambiguity is about WHICH attempt committed. If the ledger positively
  // shows that none of them did, there is nothing to be ambiguous about — and refusing anyway
  // made the document permanently un-retryable, because there is no per-row resolution action to
  // escape through. Exactly one row is then revived; selectRevivableCandidates picks which.
  const rows = [
    { id: 'log-a', effectiveToken: 'log-a', payload: postable('inv-9'), status: 'FAILED' },
    { id: 'log-b', effectiveToken: 'log-b', payload: postable('inv-9'), status: 'FAILED' },
  ]
  assert.deepEqual(plan({ ...scopeArgs, target: rows[0]!, siblings: rows }), { action: 'allow' })

  // ...and it is the RIVAL's reading that matters, not only the target's. A ledger holding the
  // OTHER attempt (a different amount, so the target's own reading is clear) must still refuse:
  // that attempt landed, and re-posting under this token would put a second payment beside it.
  const rivalLanded = [
    { id: 'log-a', effectiveToken: 'log-a', payload: { ...postable('inv-9'), amount: 25 }, status: 'FAILED' },
    { id: 'log-b', effectiveToken: 'log-b', payload: postable('inv-9'), status: 'FAILED' },
  ]
  assert.equal(
    plan({
      ...scopeArgs, target: rivalLanded[1]!, siblings: rivalLanded,
      ledger: { ok: true, provedComplete: true, records: [{ amount: toDecimal(25), date: '2026-08-01', id: 'PAY-RIVAL' }] },
    }).action,
    'refuse',
    'the target being absent from the ledger says nothing about its rival',
  )

  // NOT when one of them is SYNCED, and this is the subtle half. A SYNCED row is positive
  // evidence that a payment went out under its token; the ledger not showing it means it was
  // reversed or deleted there, and re-posting the other token would restore money a human took
  // out deliberately.
  const withSettled = [
    { ...rows[0]!, status: 'SYNCED' },
    rows[1]!,
  ]
  assert.equal(plan({ ...scopeArgs, target: rows[1]!, siblings: withSettled }).action, 'refuse')
})

test('attempts against a DIFFERENT document do not trigger a refusal (o3d-0m56)', () => {
  // Refusing on row count alone permanently strands a legitimate payment against a replacement
  // invoice — an attempt on inv-old cannot have committed the payment for inv-new.
  const rows = [
    { id: 'log-new', effectiveToken: 'log-new', payload: postable('inv-new') },
    { id: 'log-old', effectiveToken: 'log-old', payload: postable('inv-old') },
  ]
  assert.deepEqual(plan({ ...scopeArgs, target: rows[0]!, siblings: rows }), { action: 'allow' })

  // ...and specifically when that other attempt is UNRESOLVABLE. Two clear attempts are allowed
  // by the rest of rule 1 whatever the anchor filter does, so a sibling nobody can rule out is
  // what actually distinguishes the filter from its absence: `inv-old` records no date, so its
  // own verdict can never be `clear`, and counting it as a contender would refuse `inv-new` for
  // ever on evidence about a document it has nothing to do with. The ledger reading here is the
  // one taken for inv-new, which is exactly why it says nothing about inv-old.
  const unresolvableRival = [
    rows[0]!,
    // Complete enough to have posted (the connector requires id, bank account and amount) but
    // pinning no date, so `classifyLedgerSettlement` can only ever answer `unknown` about it.
    { id: 'log-old', effectiveToken: 'log-old', payload: { accountingInvoiceId: 'inv-old', bankAccountId: 'bank-1', amount: 10 } },
  ]
  assert.deepEqual(
    plan({ ...scopeArgs, target: unresolvableRival[0]!, siblings: unresolvableRival }),
    { action: 'allow' },
    'an attempt on another document cannot make this one unresolvable',
  )
})

test('an anchorless money row is UNPOSTABLE, so it neither counts nor strands (o3d-0m56)', () => {
  // Two rules meet here and the structural one wins, correctly. "Unknown target" would say
  // count it conservatively — but for a payment the anchor IS a required field, so a row
  // without one was rejected before any HTTP call and provably never posted. Counting it would
  // strand the valid payment for no reason.
  const rows = [
    { id: 'log-a', effectiveToken: 'log-a', payload: postable('inv-9') },
    { id: 'log-b', effectiveToken: 'log-b', payload: { amount: 10 } },
  ]
  assert.deepEqual(plan({ ...scopeArgs, target: rows[0]!, siblings: rows }), { action: 'allow' })

  // The conservative anchor rule still governs rows that ARE postable: a complete sibling whose
  // anchors cannot be read is treated as possibly-this-one. (Reachable for types with no
  // required-field entry, where anchors are the only evidence available.)
  const notes = [
    { id: 'log-a', effectiveToken: 'log-a', payload: { accountingInvoiceId: 'inv-9' } },
    { id: 'log-b', effectiveToken: 'log-b', payload: {} },
  ]
  assert.equal(
    plan({ type: 'INVOICE_PDF', reference: 'SalesOrder so-1', target: notes[0]!, siblings: notes }).action,
    'allow',
    'and a non-money type never refuses regardless',
  )
})

test('non-money-moving types never refuse (o3d-0m56)', () => {
  // A duplicate PDF or email is not a financial error.
  const rows = [
    { id: 'log-a', effectiveToken: 'log-a', payload: postable('inv-9') },
    { id: 'log-b', effectiveToken: 'log-b', payload: postable('inv-9') },
  ]
  for (const type of ['INVOICE_PDF', 'INVOICE_EMAIL', 'WC_INVOICE_NOTE', 'BILL_ATTACHMENT']) {
    assert.deepEqual(
      plan({ type, reference: 'SalesOrder so-1', target: rows[0]!, siblings: rows }),
      { action: 'allow' },
      `${type} must never be refused`,
    )
  }
})

test('the effective token is the stamped follow-up key, else the row id (o3d-0m56)', () => {
  // Xero's payment branches ignore the generic queue's `_idempotencyKey` and derive from the row id.
  const row = { id: 'log-1', payload: { _idempotencyKey: 'invoice-payment:payment:p1' } }
  assert.equal(effectiveTokenFor('xero', row), 'log-1', 'Xero payment branches ignore the generic key')

  // A stamped follow-up key wins.
  const stamped = { id: 'log-2', payload: { _followUpIdempotencyKey: 'stable', _idempotencyKey: 'generic' } }
  assert.equal(effectiveTokenFor('xero', stamped), 'stable')

  // Absent (or a non-string, or a whitespace generic key) falls back to the row id.
  assert.equal(effectiveTokenFor('xero', { id: 'log-3', payload: { _idempotencyKey: '  ' } }), 'log-3')
  assert.equal(effectiveTokenFor('xero', { id: 'log-3b', payload: { _idempotencyKey: 42 } }), 'log-3b')
  assert.equal(effectiveTokenFor('xero', { id: 'log-4', payload: null }), 'log-4')
})

// --- Both actions must actually consult the guard ---

// The loop is the list a connector's retry action joins, and every assertion in it is about a SHAPE
// (plan before reset, reset restricted to the allowed ids, siblings loaded by document) that any
// connector's action has to satisfy.
const ACTIONS = [
  { name: 'xero', file: 'app/actions/xero-sync.ts' },
]

for (const action of ACTIONS) {
  test(`${action.name}: the retry action consults the guard before resetting (o3d-0m56)`, async () => {
    const source = await readFile(path.join(process.cwd(), action.file), 'utf8')
    const at = source.indexOf('retryFailed')
    const body = source.slice(at, source.indexOf('\n}\n', at))

    assert.match(body, /planManualRetry\(/, 'the action must consult the guard')
    const planAt = body.indexOf('planManualRetry')
    const updateAt = body.indexOf('updateMany')
    assert.ok(planAt !== -1 && updateAt !== -1, 'it must both plan and update')
    assert.ok(planAt < updateAt, 'the guard must run BEFORE the reset, or it guards nothing')

    // The bulk path is the dangerous one — it must refuse per scope and still reset the rest,
    // not refuse everything or reset everything.
    // The UPDATE itself must be restricted — merely mentioning allowedIds elsewhere is not
    // enough, and a mutation that reset every candidate slipped past the looser assertion.
    assert.match(
      body,
      /updateMany\(\{\s*where: \{ id: \{ in: allowedIds \}/,
      'the reset must be restricted to the ALLOWED rows, not every candidate',
    )
    assert.match(body, /refused/, 'the caller must be told how many were refused')
  })

  test(`${action.name}: siblings are loaded for the whole scope, not just the selected row (o3d-0m56)`, async () => {
    // A single-row retry is only ambiguous relative to its SIBLINGS, which the id filter
    // excludes — querying only the selected row would make every retry look unambiguous.
    const source = await readFile(path.join(process.cwd(), action.file), 'utf8')
    const at = source.indexOf('retryFailed')
    const body = source.slice(at, source.indexOf('\n}\n', at))
    assert.match(body, /siblingRows/, 'the scope siblings must be loaded')
    const siblingAt = body.indexOf('siblingRows')
    const planAt = body.indexOf('planManualRetry')
    assert.ok(siblingAt < planAt, 'siblings must be loaded before the guard runs')

    // ...and loaded BY SCOPE. Position alone does not say that: a query keyed on the selected
    // candidates' own ids sits in exactly the same place and answers "no siblings" every time,
    // which is the failure this test is named for. So the query itself is pinned — the document
    // is what it selects on, and the chosen rows are what it must NOT select on.
    const queryAt = body.indexOf('const siblingRows = await tx.accountingSyncLog.findMany({')
    assert.notEqual(queryAt, -1, 'the siblings must come from a query, not from the candidate list')
    const query = body.slice(queryAt, body.indexOf('select:', queryAt))
    assert.match(query, /referenceType: scope\.referenceType,\s*\n\s*referenceId: scope\.referenceId,/,
      'the snapshot must be keyed on the DOCUMENT')
    assert.ok(!/\bid:/.test(query), 'and never narrowed to the rows the operator happened to select')
  })
}

test('the guard\'s derivation matches the processor in source (o3d-0m56)', async () => {
  // Pinned against the real definition, so a change to the processor's precedence breaks here rather
  // than silently desynchronising the guard. Xero's followUpIdempotencySource is
  // `readFollowUpIdempotencyKey(payload) ?? entryId` and never consults the generic key, so a payload
  // carrying an empty generic key still derives the row id.
  assert.equal(effectiveTokenFor('xero', { id: 'log-1', payload: { _idempotencyKey: '' } }), 'log-1')
  const xero = await readFile(path.join(process.cwd(), 'lib/connectors/xero/sync-processor.ts'), 'utf8')
  assert.match(
    xero,
    /function followUpIdempotencySource\([^)]*\)[^{]*\{\s*return readFollowUpIdempotencyKey\(payload\) \?\? entryId/,
    'Xero must still derive follow-up token then row id, and never the generic key',
  )
})

test('BILL_PAYMENT is money-moving too (o3d-0m56)', async () => {
  // isMoneyMovingFollowUp was scoped to the types o3d-h2wx's ENQUEUE helper produces.
  // BILL_PAYMENT is queued elsewhere, but the processor posts a real supplier payment for it,
  // and this guard sees every FAILED row an operator can click. Using the narrower set let two
  // failed bill payments with distinct tokens through, and "Retry All" re-queue both.
  const { isMoneyMovingSyncType } = await import('@/lib/domain/accounting/followup-retry-guard')
  for (const type of ['INVOICE_PAYMENT', 'BILL_PAYMENT', 'PURCHASE_CREDIT_NOTE_ALLOCATION']) {
    assert.equal(isMoneyMovingSyncType(type), true, `${type} moves money`)
  }
  for (const type of ['INVOICE_PDF', 'INVOICE_EMAIL', 'WC_INVOICE_NOTE', 'BILL_ATTACHMENT', 'SALES_INVOICE']) {
    assert.equal(isMoneyMovingSyncType(type), false, `${type} does not`)
  }

  const body = { accountingInvoiceId: 'bill-1', bankAccountId: 'bank-1', amount: 10, paymentDate: '2026-08-01' }
  const rows = [
    { id: 'log-a', effectiveToken: 'log-a', payload: body },
    { id: 'log-b', effectiveToken: 'log-b', payload: body },
  ]
  assert.equal(
    plan({
      type: 'BILL_PAYMENT', reference: 'PurchaseInvoice pi-1', target: rows[0]!, siblings: rows,
      ledger: { ok: false, reason: 'HTTP 503' },
    }).action,
    'refuse',
    'two bill payments under distinct tokens must refuse, exactly as invoice payments do',
  )
})

test('a sibling that provably never posted cannot strand a valid payment (o3d-0m56)', async () => {
  // A row missing a field its connector requires was rejected BEFORE any HTTP call, so it has
  // no token worth defending. Counting it stranded the good payment through the only manual
  // route available. Structure is the sound signal here — o3d-h2wx established that the error
  // MESSAGE is not, since both connectors overwrite it with the remote system's own text.
  const good = postable('inv-9')
  const rows = [
    { id: 'log-good', effectiveToken: 'log-good', payload: good },
    // No bankAccountId: the connector refuses this before building a request.
    { id: 'log-broken', effectiveToken: 'log-broken', payload: { accountingInvoiceId: 'inv-9', amount: 10, paymentDate: '2026-08-01' } },
  ]
  // Pinned against an UNREADABLE ledger, which is the state that would otherwise refuse: the
  // broken sibling is excluded structurally, so there is one token left and nothing to be
  // ambiguous about. (The target's own reading still has to clear it — see below.)
  assert.deepEqual(
    plan({ ...scopeArgs, target: rows[0]!, siblings: rows }),
    { action: 'allow' },
    'a structurally unpostable sibling must not make the valid row un-retryable',
  )

  // An amount of ZERO is a real request, not a missing field — the connectors reject an amount
  // only when null/undefined, so a zero-amount sibling still counts as a rival token.
  const zero = [
    { id: 'log-good', effectiveToken: 'log-good', payload: good },
    { id: 'log-zero', effectiveToken: 'log-zero', payload: { accountingInvoiceId: 'inv-9', bankAccountId: 'bank-1', amount: 0, paymentDate: '2026-08-01' } },
  ]
  assert.equal(
    plan({ ...scopeArgs, target: zero[0]!, siblings: zero, ledger: { ok: false, reason: 'HTTP 503' } }).action,
    'refuse',
  )
})

test('a target that provably never posted is retryable without ledger evidence (o3d-0m56)', () => {
  // Its body is too incomplete for the connector to have built a request, so there is nothing to
  // duplicate and nothing to prove. Refusing it for want of evidence about a call that was never
  // made is a refusal with no hazard behind it; it will simply fail the same way again.
  const broken = {
    id: 'log-broken', effectiveToken: 'log-broken', status: 'FAILED',
    payload: { accountingInvoiceId: 'inv-9', amount: 10 },
  }
  assert.deepEqual(
    plan({ ...scopeArgs, target: broken, siblings: [broken], ledger: { ok: false, reason: 'HTTP 503' } }),
    { action: 'allow' },
  )
})

for (const action of ACTIONS) {
  test(`${action.name}: each candidate is planned against its OWN siblings (o3d-0m56)`, async () => {
    // Planning once per scope from an arbitrary rows[0] and refusing every sibling made the
    // outcome depend on array order: one safe row targeting a replacement invoice plus two
    // ambiguous rows targeting the old one either let the pair through or refused the safe row
    // along with them, depending which came first.
    const source = await readFile(path.join(process.cwd(), action.file), 'utf8')
    const at = source.indexOf('const allowed: typeof scopeCandidates')
    const body = source.slice(at, source.indexOf('const allowedIds', at))

    assert.match(body, /for \(const candidate of scopeCandidates\)/, 'the plan must be per candidate')
    assert.match(body, /refused\.push\(\{ id: candidate\.id/, 'only the judged candidate may be refused')
    assert.ok(
      !/for \(const row of siblings\) refused\.push/.test(body),
      'refusing every sibling makes a safe row un-retryable because of its neighbours',
    )
    assert.match(body, /target: \{\s*id: candidate\.id/, 'the candidate must be the plan target, not an arbitrary sibling')
  })
}

for (const action of ACTIONS) {
  test(`${action.name}: the sibling snapshot reads EVERY status, not just FAILED (o3d-0m56)`, async () => {
    // Restricting it to FAILED made the guard blind in both directions:
    //   - a PENDING/PROCESSING sibling under a different token has not failed YET; it can post
    //     and land in FAILED after the read but before the reset, so the retry proceeds against
    //     a snapshot that never showed it;
    //   - a SYNCED sibling under a different token is the strongest evidence available -- that
    //     token demonstrably reached the ledger.
    const source = await readFile(path.join(process.cwd(), action.file), 'utf8')
    const at = source.indexOf('const siblingRows = await tx.accountingSyncLog.findMany')
    assert.notEqual(at, -1, 'the sibling snapshot must still exist, and must read inside the transaction')
    const query = source.slice(at, source.indexOf('})', source.indexOf('select:', at)))

    assert.ok(
      !/status:\s*'FAILED'/.test(query),
      'the sibling snapshot must NOT filter on status — an in-flight or already-synced sibling counts',
    )
    assert.match(query, /connector: 'xero'/, 'it must still be scoped to the connector')

    // The reset itself must stay narrow: only FAILED rows may be re-queued.
    const update = source.slice(source.indexOf('await tx.accountingSyncLog.updateMany'))
    assert.match(update.slice(0, 400), /status: 'FAILED'/, 'the UPDATE must still only touch FAILED rows')
  })

  test(`${action.name}: the scope is deduplicated and locked before it is read (o3d-0m56)`, async () => {
    // "Retry All" over hundreds of rows in a handful of scopes must plan each SCOPE once, not
    // each candidate — and must hold that scope's lock across the read, the plan and the reset,
    // or an enqueue landing in between is invisible to the verdict it invalidates.
    const source = await readFile(path.join(process.cwd(), action.file), 'utf8')
    assert.match(source, /const scopes = new Map<string, \(typeof candidates\)\[number\]>\(\)/,
      'scopes must be deduplicated')
    const at = source.indexOf('for (const [key, scope] of [...scopes.entries()]')
    assert.notEqual(at, -1, 'the work must be driven per scope')
    const body = source.slice(at, source.indexOf('const siblingRows', at))
    assert.match(body, /db\.\$transaction/, 'each scope is one transaction')
    assert.match(body, /await lockFollowUpScope\(tx, \{ connector: 'xero', \.\.\.scope \}\)/,
      'and the lock is taken first, inside it')
    // The probe is I/O and must NOT be inside that transaction: one unreachable remote would
    // otherwise hold an accounting lock for its whole timeout. Asserted on the LOOP BODY, not on
    // first-occurrence order — a probe added inside the transaction leaves the earlier call in
    // place and would slip past a position check.
    assert.ok(
      source.indexOf('probeLedgerSettlement') < at,
      'the ledger read must happen before any scope transaction is opened',
    )
    const loopBody = source.slice(at, source.indexOf('for (const [, entry] of refusedByScope)', at))
    assert.ok(!/probeLedgerSettlement/.test(loopBody), 'and must not be repeated inside the locked scope')
  })

  test(`${action.name}: refusals are logged once per scope, not once per row (o3d-0m56)`, async () => {
    // One sequential activityLog.create per refused candidate produced N near-duplicate
    // warnings before any allowed row was reset.
    const source = await readFile(path.join(process.cwd(), action.file), 'utf8')
    assert.match(source, /for \(const \[, entry\] of refusedByScope\) \{\n\s*await logActivity\(/,
      'the log must be emitted per scope, from the collected map')
    const planAt = source.indexOf('for (const candidate of scopeCandidates)')
    const scopeLogAt = source.indexOf('for (const [, entry] of refusedByScope)')
    const perCandidateBody = source.slice(planAt, source.indexOf('const { revive, deferred }', planAt))
    assert.ok(!/await logActivity/.test(perCandidateBody), 'no logActivity inside the per-candidate loop')
    assert.ok(scopeLogAt > planAt, 'the warnings are written after the planning, not during it')
  })

  test(`${action.name}: the surfaced reason does not depend on candidate order (o3d-0m56)`, async () => {
    // The DECISION never did, but refusals[0] made the displayed MESSAGE order-dependent when
    // several scopes were all refused.
    const source = await readFile(path.join(process.cwd(), action.file), 'utf8')
    assert.match(source, /\[\.\.\.refusals\]\.sort\(\)\[0\]/, 'the reason must be chosen deterministically')
    assert.ok(!/error: refusals\[0\]/.test(source), 'not the arbitrary first refusal')
  })
}

test('a partial refusal is not reported as plain success (o3d-0m56)', async () => {
  // The guard can allow SOME rows and refuse others in one call. Every wrapper between the
  // action and the UI dropped `refused`, so "Retry All" rendered "Reset N" while the refused
  // rows silently stayed FAILED.
  // The PARAMETER LIST is matched loosely and across newlines on purpose. o3d-e2mz added a second
  // parameter (expectedAttemptRevision) and both signatures wrapped onto several lines; a pattern
  // anchored on the old one-line `(entryId?: string)` would have failed for a formatting change while
  // saying "must carry refused through", which is not what it checks. What it checks — that the
  // RETURN type still carries `refused?: number`, so a partial refusal cannot be reported as plain
  // success — is unchanged and is still the only thing asserted.
  const files = {
    'lib/connectors/accounting-registry.ts': /retryFailedSync\([\s\S]*?\): Promise<\{[^}]*refused\?: number/,
    'app/actions/accounting-sync.ts': /retryFailedAccountingSync\([\s\S]*?\): Promise<\{[^}]*refused\?: number/,
  }
  for (const [file, pattern] of Object.entries(files)) {
    const source = await readFile(path.join(process.cwd(), file), 'utf8')
    assert.match(source, pattern, `${file} must carry refused through`)
  }
  // Both bulk entry points (banner and sync-log button) render the outcome through the one shared
  // confirmation dialog, so that is the file that must carry it.
  for (const file of ['app/(dashboard)/sync/retry-all-failed-dialog.tsx']) {
    const source = await readFile(path.join(process.cwd(), file), 'utf8')
    assert.match(source, /result\.refused|res\.refused/, `${file} must render the refused count`)
    assert.match(source, /could post a /, `${file} must say WHY they were not re-queued`)
    // ...and must not claim that is the ONLY reason: a row can also be left failed because another
    // entry for the same document is already queued, which is not a money warning at all.
    assert.match(source, /already queued/, `${file} must not present a deferral as a money hazard`)
  }
})

test('a SETTLED sibling still counts, because settled does not mean unposted (o3d-0m56)', () => {
  // Two attempts to narrow this were both wrong in the dangerous direction.
  //
  // SYNCED: I argued its outcome is known, and that retrying re-posts under the failed row's
  // OWN token which the remote deduplicates. The second half is FALSE for Xero -- it retains an
  // Idempotency-Key only for a short documented window, and a MANUAL retry is minutes to days
  // later, so essentially never inside it. And the cross-token case (A never landed, its
  // replacement B is SYNCED, retrying A posts a second payment beside B) is unprotected on both
  // connectors regardless.
  //
  // CANCELLED: I argued it proves the row never posted. It does not -- a row whose call
  // COMMITTED but whose response was lost returns to PENDING, and deleting the local receipt
  // then cancels it. That row can represent money already in the ledger.
  for (const status of ['SYNCED', 'CANCELLED', 'PENDING', 'PROCESSING', 'FAILED']) {
    const settled = { id: 'log-a', effectiveToken: 'log-a', payload: postable('inv-9'), status }
    const target = { id: 'log-b', effectiveToken: 'log-b', payload: postable('inv-9'), status: 'FAILED' }
    assert.equal(
      // Against a ledger that cannot answer — the state in which every one of these statuses is a
      // rival attempt of unknown outcome. What must NOT happen is a status being dropped from the
      // token set before the question is even asked.
      plan({ ...scopeArgs, target, siblings: [settled, target], ledger: { ok: false, reason: 'HTTP 503' } }).action,
      'refuse',
      `a ${status} sibling under a different token may be money already posted`,
    )
  }

  // And when the ledger CAN answer and holds nothing, the SYNCED case is the one that still
  // refuses: a row that reached the ledger and is no longer visible there was reversed, not
  // imagined. The rest become recoverable — see the DISTINCT-tokens recovery test.
  for (const status of ['CANCELLED', 'FAILED']) {
    const other = { id: 'log-a', effectiveToken: 'log-a', payload: postable('inv-9'), status }
    const target = { id: 'log-b', effectiveToken: 'log-b', payload: postable('inv-9'), status: 'FAILED' }
    assert.equal(plan({ ...scopeArgs, target, siblings: [other, target] }).action, 'allow', status)
  }
  // PENDING and PROCESSING still refuse, but for the OTHER reason: they hold the scope's single
  // live slot. Pinned by message, because "refused" alone would not show which rule fired and the
  // two are not interchangeable — one is about evidence, the other about ordering.
  for (const status of ['PENDING', 'PROCESSING']) {
    const inFlight = { id: 'log-a', effectiveToken: 'log-a', payload: postable('inv-9'), status }
    const target = { id: 'log-b', effectiveToken: 'log-b', payload: postable('inv-9'), status: 'FAILED' }
    const verdict = plan({ ...scopeArgs, target, siblings: [inFlight, target] })
    assert.equal(verdict.action, 'refuse', status)
    assert.match(verdict.action === 'refuse' ? verdict.reason : '', /already queued or has posted/, status)
  }
  const synced = { id: 'log-a', effectiveToken: 'log-a', payload: postable('inv-9'), status: 'SYNCED' }
  const target = { id: 'log-b', effectiveToken: 'log-b', payload: postable('inv-9'), status: 'FAILED' }
  assert.equal(plan({ ...scopeArgs, target, siblings: [synced, target] }).action, 'refuse',
    'a settled sibling the ledger no longer shows means a REVERSAL, not a free slot')
})

test('the refusal says the remote will NOT save us (o3d-0m56)', () => {
  // The message used to imply the duplicate risk was speculative. It is not: by the time an
  // operator clicks retry, any remote idempotency window has long closed.
  const rows = [
    { id: 'log-a', effectiveToken: 'log-a', payload: postable('inv-9'), status: 'SYNCED' },
    { id: 'log-b', effectiveToken: 'log-b', payload: postable('inv-9'), status: 'FAILED' },
  ]
  const verdict = plan({ ...scopeArgs, target: rows[1]!, siblings: rows })
  assert.ok(verdict.action === 'refuse')
  assert.match(verdict.reason, /too late for the remote to deduplicate/)
  assert.match(verdict.reason, /Check the ledger/)
})

test('a single row in its scope is still allowed (o3d-0m56)', () => {
  // The narrowness that matters most: one row, one token, nothing to be ambiguous with.
  const only = { id: 'log-a', effectiveToken: 'log-a', payload: postable('inv-9'), status: 'FAILED' }
  assert.deepEqual(plan({ ...scopeArgs, target: only, siblings: [only] }), { action: 'allow' })

  // And rows SHARING a token stay allowed however many there are.
  const shared = ['a', 'b', 'c'].map((id) => ({
    id: `log-${id}`, effectiveToken: 'shared-token', payload: postable('inv-9'), status: 'FAILED',
  }))
  assert.deepEqual(plan({ ...scopeArgs, target: shared[0]!, siblings: shared }), { action: 'allow' })
})

for (const action of ACTIONS) {
  test(`${action.name}: sibling status is threaded to the planner (o3d-0m56)`, async () => {
    // It was selected and then discarded, which is how CANCELLED and SYNCED rows came to strand
    // legitimate payments.
    const source = await readFile(path.join(process.cwd(), action.file), 'utf8')
    const at = source.indexOf('const planned: RetryCandidateRow')
    assert.notEqual(at, -1, 'sibling rows must be mapped once into planner rows')
    assert.match(source.slice(at, at + 600), /status: row\.status/, 'status must reach the planner')
    // And no status may be used to DROP a row from the token set.
    // Scoped to the FILTER CHAIN, not the file: the surrounding note explains the discarded
    // rule by name, and a file-wide assertion fails on its own documentation. (Same trap as the
    // <> ANY / <> ALL assertion in the o3d-z82a work.)
    const guard = await readFile(path.join(process.cwd(), 'lib/domain/accounting/followup-retry-guard.ts'), 'utf8')
    const chainAt = guard.indexOf('const contenders = siblings')
    const chain = guard.slice(chainAt, guard.indexOf('const tokens =', chainAt))
    assert.ok(!/\.filter\(\(row\) => outcomeIsUnknown/.test(chain), 'no status-based exclusion may return')
    assert.match(chain, /couldHaveReachedTheLedger\(type, row\.payload\)/, 'structural filtering stays')
    assert.match(source, /payload: true, status: true/, 'and be selected in the first place')
  })
}

// --- Rule 3: positive settlement evidence (Codex finding 1) ---

test('a LONE money row is refused unless the ledger says the attempt is not there (o3d-0m56)', () => {
  // The hole this closes, and the false reasoning that left it open: "a single row is safe
  // because it re-posts under its own token, which the remote deduplicates". Xero remembers an
  // Idempotency-Key for MINUTES; a manual retry is minutes to days later. So an unambiguous row
  // whose call committed before its response was lost was re-posted, and nothing refused it
  // because nothing was ambiguous.
  const only = { id: 'log-a', effectiveToken: 'log-a', payload: postable('inv-9'), status: 'FAILED' }
  const args = { ...scopeArgs, target: only, siblings: [only] }

  assert.deepEqual(plan({ ...args, ledger: { ok: true, provedComplete: true, records: [] } }), { action: 'allow' },
    'a ledger that has been asked and answered "not here" is what makes a retry safe')

  const present = plan({
    ...args,
    ledger: { ok: true, provedComplete: true, records: [{ amount: toDecimal(10), date: '2026-08-01', id: 'PAY-1' }] },
  })
  assert.equal(present.action, 'refuse')
  assert.match(present.action === 'refuse' ? present.reason : '', /already holds a settlement of 10\.00 dated 2026-08-01/)
  assert.match(present.action === 'refuse' ? present.reason : '', /could post a second payment/)

  const unknown = plan({ ...args, ledger: { ok: false, reason: 'HTTP 503' } })
  assert.equal(unknown.action, 'refuse', 'unknown is not clear — fail closed')
  assert.match(unknown.action === 'refuse' ? unknown.reason : '', /could not establish/)
  assert.match(unknown.action === 'refuse' ? unknown.reason : '', /HTTP 503/, 'and say why')
})

test('the settlement verdict does not touch NON-money types (o3d-0m56)', () => {
  // The cost has to stay proportionate: a PDF or an email is not worth an API call, and a
  // connector outage must not stop an operator re-sending one.
  const only = { id: 'log-a', effectiveToken: 'log-a', payload: postable('inv-9'), status: 'FAILED' }
  for (const type of ['INVOICE_PDF', 'INVOICE_EMAIL', 'WC_INVOICE_NOTE', 'BILL_ATTACHMENT']) {
    assert.deepEqual(
      plan({
        type, reference: 'SalesOrder so-1', target: only, siblings: [only],
        ledger: { ok: false, reason: 'never asked' },
      }),
      { action: 'allow' },
      `${type} must not be refused for want of ledger evidence`,
    )
  }
})

// --- Rule 2 and the one-per-scope revival (Codex findings 3 and 4) ---

test('a LIVE sibling blocks the revival, whatever the token says (o3d-0m56)', () => {
  // Two live rows in one scope is two attempts at one settlement — and for the index-covered
  // types PostgreSQL rejects the second outright, which used to abort the whole bulk update.
  const shared = 'invoice-payment:payment:p1'
  const target = { id: 'log-b', effectiveToken: shared, payload: postable('inv-9'), status: 'FAILED' }
  for (const status of ['PENDING', 'PROCESSING', 'SYNCED']) {
    const live = { id: 'log-a', effectiveToken: shared, payload: postable('inv-9'), status }
    const verdict = plan({ ...scopeArgs, target, siblings: [live, target] })
    assert.equal(verdict.action, 'refuse', `a ${status} sibling owns the live slot`)
    assert.match(verdict.action === 'refuse' ? verdict.reason : '', /already queued or has posted/)
    assert.match(verdict.action === 'refuse' ? verdict.reason : '', new RegExp(`log-a ${status}`))
  }
  // A CANCELLED or FAILED sibling under the same token does NOT hold the slot — the index
  // ignores those statuses, and refusing on them would strand every ordinary repeated receipt.
  for (const status of ['FAILED', 'CANCELLED']) {
    const spent = { id: 'log-a', effectiveToken: shared, payload: postable('inv-9'), status }
    assert.deepEqual(plan({ ...scopeArgs, target, siblings: [spent, target] }), { action: 'allow' },
      `a ${status} sibling must not block the retry`)
  }
})

test('BILL_PAYMENT is fenced per BILL: the index keys it on its document anchors, and the money argument decides (o3d-0m56, o3d-0lpnb L7)', () => {
  // accounting_sync_logs_followup_live_unique covers BILL_PAYMENT since 20260819120000, keyed on the
  // payload's accountingInvoiceId as well as the scope, so it stops two live rows for one BILL but
  // not two live rows for two bills of one scope. Two live rows for one bill is two supplier payments.
  assert.equal(isLiveUniqueFollowUpType('BILL_PAYMENT'), true, 'the index covers it (per bill)')
  assert.equal(revivesAtMostOnePerScope('BILL_PAYMENT'), true, 'and the guard covers it')

  const shared = 'bill-payment:1'
  const bill = (accountingInvoiceId: string) =>
    ({ accountingInvoiceId, bankAccountId: 'bank-1', amount: 10, paymentDate: '2026-08-01' })
  const target = { id: 'log-b', effectiveToken: shared, payload: bill('bill-1'), status: 'FAILED' }
  const live = { id: 'log-a', effectiveToken: shared, payload: bill('bill-1'), status: 'PENDING' }
  assert.equal(
    plan({ type: 'BILL_PAYMENT', reference: 'PurchaseInvoice pi-1', target, siblings: [live, target] }).action,
    'refuse',
  )
  // ...but a live row for a DIFFERENT bill is not evidence about this one, and refusing it would
  // strand a legitimate payment. Only the index-covered types refuse on scope alone.
  const other = { id: 'log-c', effectiveToken: shared, payload: bill('bill-2'), status: 'PENDING' }
  assert.deepEqual(
    plan({ type: 'BILL_PAYMENT', reference: 'PurchaseInvoice pi-1', target, siblings: [other, target] }),
    { action: 'allow' },
  )
})

test('at most ONE row per scope is revived, and it is the oldest POSTABLE one (o3d-0m56)', () => {
  // "Retry All" put every allowed id into one updateMany. Two same-token FAILED payments are
  // both allowed — they are not ambiguous — and reviving both violates the live-row index, which
  // rolls back the entire statement and leaves unrelated safe scopes unreset too.
  const rows = [
    // Oldest first, as the action loads them. The first is missing bankAccountId, so its request
    // can only ever fail: pinning the scope behind it would strand the payment.
    { id: 'log-old', payload: { accountingInvoiceId: 'inv-9', amount: 10 } },
    { id: 'log-mid', payload: postable('inv-9') },
    { id: 'log-new', payload: postable('inv-9') },
  ]
  const chosen = selectRevivableCandidates('INVOICE_PAYMENT', rows)
  assert.deepEqual(chosen.revive.map((r) => r.id), ['log-mid'])
  assert.deepEqual(chosen.deferred.map((r) => r.id), ['log-old', 'log-new'])

  // An index-covered NON-money type is bound by the same rule, for the database's reason.
  assert.deepEqual(selectRevivableCandidates('INVOICE_PDF', rows).revive.map((r) => r.id), ['log-old'])

  // A type outside both sets revives every allowed row, exactly as before.
  assert.deepEqual(selectRevivableCandidates('SALES_INVOICE', rows).revive.map((r) => r.id),
    ['log-old', 'log-mid', 'log-new'])
  assert.deepEqual(selectRevivableCandidates('SALES_INVOICE', rows).deferred, [])

  assert.match(deferredRevivalReason('SalesOrder so-1', 'log-mid'), /Only one entry for SalesOrder so-1/)
})

test('the guard\'s live-unique type set matches the LATEST migration that defines the index (o3d-0m56, o3d-0lpnb L7)', async () => {
  // The guard decides what may be revived from a copy of the index's WHERE clause. A migration
  // that adds a type without updating the copy reintroduces the bulk-rollback bug silently. The
  // newest migration that (re)creates the index is the one in force, so that is the one read.
  const { readdir } = await import('node:fs/promises')
  const dir = path.join(process.cwd(), 'prisma/migrations')
  const MARK = 'CREATE UNIQUE INDEX "accounting_sync_logs_followup_live_unique"'
  let latest: string | null = null
  for (const name of (await readdir(dir)).sort()) {
    const sql = await readFile(path.join(dir, name, 'migration.sql'), 'utf8').catch(() => '')
    if (sql.includes(MARK)) latest = sql
  }
  assert.ok(latest, 'a migration defines the index')
  const create = latest!.slice(latest!.lastIndexOf(MARK))
  const where = create.slice(create.indexOf('WHERE'), create.indexOf(';'))
  const types = [...where.matchAll(/'([A-Z_]+)'/g)].map((m) => m[1]!)
    .filter((t) => !['PENDING', 'PROCESSING', 'SYNCED'].includes(t))
  assert.ok(types.includes('CREDIT_NOTE_ALLOCATION') && types.includes('BILL_PAYMENT'), `the latest index lists its types (${types.join(', ')})`)
  for (const type of types) {
    assert.equal(isLiveUniqueFollowUpType(type), true, `${type} is in the index and must be in the guard`)
  }
  for (const type of ['SALES_INVOICE', 'COGS_JOURNAL', 'CREDIT_NOTE']) {
    assert.equal(isLiveUniqueFollowUpType(type), false, `${type} is NOT in the index`)
  }
})

test('a sibling naming the target document in ANOTHER CASE is still a contender (o3d-0m56 r7, HIGH 2)', () => {
  // The planner and the POST fence must not disagree about who the rivals are — they share
  // `couldBeTheSameDocument` for exactly that reason. It compared anchors byte-exactly, so a
  // sibling recording the same Xero GUID in upper case was declared a DIFFERENT document and
  // dropped: the retry was then planned as though nothing else had ever targeted the invoice, and
  // the sibling's committed payment — carrying ITS token's mark, not the target's — was invisible.
  const LOWER = '4d8a1f2e-0000-4c11-9a3b-7e5d2c9b1a44'
  // The target's OWN numbers match nothing in the ledger, so only the rival can produce a refusal
  // — without that the target would match the record itself and the test would pass for a reason
  // that has nothing to do with case.
  const target = {
    id: 'log-new', effectiveToken: 'log-new',
    payload: { accountingInvoiceId: LOWER, bankAccountId: 'bank-1', amount: 25, paymentDate: '2026-09-20' },
  }
  const rival = {
    id: 'log-old', effectiveToken: 'log-old',
    payload: { accountingInvoiceId: LOWER.toUpperCase(), bankAccountId: 'bank-1', amount: 10, paymentDate: '2026-08-01' },
  }
  const plan1 = plan({
    ...scopeArgs,
    target,
    siblings: [target, rival],
    ledger: { ok: true, provedComplete: true, records: [{ amount: toDecimal(10), date: '2026-08-01', id: 'PAY-OLD', reference: null }] },
  })
  assert.notEqual(plan1.action, 'allow', 'one GUID in two cases is one invoice, and it is already paid')

  // The discriminating half: a genuinely different id is still a different document, so folding
  // case has not turned the filter into "everything matches".
  const elsewhere = {
    id: 'log-else', effectiveToken: 'log-else',
    payload: { accountingInvoiceId: '4d8a1f2e-0000-4c11-9a3b-7e5d2c9b1a45', bankAccountId: 'bank-1', amount: 10, paymentDate: '2026-08-01' },
  }
  assert.deepEqual(
    plan({
      ...scopeArgs,
      target,
      siblings: [target, elsewhere],
      ledger: { ok: true, provedComplete: true, records: [{ amount: toDecimal(10), date: '2026-08-01', id: 'PAY-OLD', reference: null }] },
    }),
    { action: 'allow' },
    'a genuinely different id is still a different document — folding case has not made everything match',
  )
})

test('a sibling carrying a creditNoteId a PAYMENT does not have is still a contender (o3d-0m56 r9, HIGH 1)', () => {
  // The same disagreement as the case bug, in a different field. `couldBeTheSameDocument` compared
  // the UNION of every anchor a money payload can hold, so a PAYMENT row that happened to record a
  // `creditNoteId` — a field no payment body sends and no payment probe reads — was declared a
  // DIFFERENT document from a payment row without one. The rival was dropped, the retry was planned
  // as though nothing else had ever targeted the invoice, and the rival's committed payment carries
  // ITS token's mark, not the target's, so nothing else would have caught it either.
  //
  // The target's own numbers match nothing in the ledger, so only the rival can produce a refusal.
  const target = {
    id: 'log-new', effectiveToken: 'log-new',
    payload: { accountingInvoiceId: 'inv-9', bankAccountId: 'bank-1', amount: 25, paymentDate: '2026-09-20' },
  }
  const rival = {
    id: 'log-old', effectiveToken: 'log-old',
    payload: { accountingInvoiceId: 'inv-9', creditNoteId: 'cn-7', bankAccountId: 'bank-1', amount: 10, paymentDate: '2026-08-01' },
  }
  const verdict = plan({
    ...scopeArgs,
    target,
    siblings: [target, rival],
    ledger: { ok: true, provedComplete: true, records: [{ amount: toDecimal(10), date: '2026-08-01', id: 'PAY-OLD', reference: null }] },
  })
  assert.notEqual(verdict.action, 'allow', 'both rows pay inv-9; the ledger already holds the rival\'s payment')

  // The other direction, and the reason the rule is per TYPE rather than "ignore creditNoteId": for
  // an ALLOCATION the credit note IS half the document, so a rival drawn on a different credit note
  // is a different settlement and must not strand this one.
  const allocTarget = {
    id: 'log-1', effectiveToken: 'log-1',
    payload: { accountingInvoiceId: 'bill-1', creditNoteId: 'cn-1', amount: 25, date: '2026-09-20' },
  }
  const allocRival = {
    id: 'log-2', effectiveToken: 'log-2',
    payload: { accountingInvoiceId: 'bill-1', creditNoteId: 'cn-2', amount: 10, date: '2026-08-01' },
  }
  assert.deepEqual(
    plan({
      type: 'PURCHASE_CREDIT_NOTE_ALLOCATION',
      reference: 'SupplierCreditNote scn-1',
      target: allocTarget,
      siblings: [allocTarget, allocRival],
      ledger: { ok: true, provedComplete: true, records: [{ amount: toDecimal(10), date: '2026-08-01', reference: null }] },
    }),
    { action: 'allow' },
    'two credit notes offsetting one bill are two legitimate settlements',
  )
})

/**
 * The operator ledger check at the manual Retry. The operator's Retry of a FAILED attempt reads the checks
 * recorded for THAT attempt and its own receipt, under the same rule as the post fence and the revival
 * gate (judged by `classifyLedgerSettlementWithOperatorChecks`; the caller loads the checks).
 */
describe('operator ledger check at the manual retry', () => {
  const UNREADABLE = { id: 'PAY-H', amount: null, unreadableAmount: '40.005', date: '2026-08-02', reference: null }
  const BOUND = { tenantId: 'tenant-A', connectionGeneration: 'gen-1' }
  const unreadableLedger = (): LedgerSettlementProbe =>
    ({ ok: true, provedComplete: true, records: [UNREADABLE], answeredBy: BOUND }) as unknown as LedgerSettlementProbe
  const failed = {
    id: 'log-f', effectiveToken: 'log-f', status: 'FAILED',
    payload: { ...postable('INV-1'), paymentId: 'pay-f', currency: 'GBP' },
  }
  const checkFor = (over: Record<string, unknown> = {}) => ({
    id: 'chk-1', syncLogId: 'log-f', paymentId: 'pay-f', connector: 'xero', ledgerDocumentId: 'INV-1',
    ledgerRecordIds: ['PAY-H'], ledgerRecordFingerprints: [settlementRecordFingerprint(UNREADABLE)],
    tenantId: 'tenant-A', connectionGeneration: 'gen-1', ...over,
  })
  const run = (checks: ReturnType<typeof checkFor>[] | undefined, target = failed) => plan({
    ...scopeArgs, target, siblings: [target], ledger: unreadableLedger(),
    ...(checks ? { operatorLedgerChecks: { connector: 'xero', checks } } : {}),
  })

  test('no check: an unreadable record still refuses (unchanged)', () => {
    const verdict = run(undefined)
    assert.equal(verdict.action, 'refuse')
    assert.equal(verdict.action === 'refuse' ? verdict.cause : null, 'ledger-unknown')
    assert.equal(run([]).action, 'refuse')
  })

  test('a matching check for this attempt and its receipt lets the retry through', () => {
    assert.deepEqual(run([checkFor()]), { action: 'allow' })
  })

  test('a check for a DIFFERENT attempt, receipt, connector, document or connection does not apply', () => {
    for (const over of [
      { syncLogId: 'log-other' }, { paymentId: 'pay-other' }, { connector: 'other' },
      { ledgerDocumentId: 'INV-2' }, { tenantId: 'tenant-B' }, { connectionGeneration: 'gen-2' },
      { ledgerRecordIds: ['PAY-X'] }, { ledgerRecordFingerprints: ['v1:stale'] },
    ]) {
      const refused = run([checkFor(over)])
      assert.equal(refused.action, 'refuse', JSON.stringify(over))
      assert.equal(refused.action === 'refuse' ? refused.cause : null, 'ledger-unknown', `${JSON.stringify(over)} stays the unreadable-record hold`)
    }
  })

  test('a check never clears a payment IMS can match to the attempt', () => {
    const matched = { id: 'PAY-M', amount: toDecimal(10), date: '2026-08-01', reference: null }
    const ledger = { ok: true, provedComplete: true, records: [UNREADABLE, matched], answeredBy: BOUND } as unknown as LedgerSettlementProbe
    const verdict = plan({
      ...scopeArgs, target: failed, siblings: [failed], ledger,
      operatorLedgerChecks: { connector: 'xero', checks: [checkFor()] },
    })
    assert.equal(verdict.action, 'refuse')
    assert.equal(verdict.action === 'refuse' ? verdict.cause : 'n/a', undefined, 'refused as PRESENT, not as an unreadable ledger')
    assert.match(verdict.action === 'refuse' ? verdict.reason : '', /already holds a settlement/)
  })

  test('the unreadable-record refusal tells the operator what lifts it, and says Retry reads the check', () => {
    const verdict = run([])
    const reason = verdict.action === 'refuse' ? verdict.reason : ''
    assert.match(reason, /WHAT LIFTS THIS HOLD: open payment PAY-H on document INV-1/)
    assert.match(reason, /and so does Retry on the Sync Dashboard/)
  })
})
