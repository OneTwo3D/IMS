import '../helpers/xero-attested.ts'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test, { mock } from 'node:test'

import { buildParallelDraftPayload, collectOwnDraftAttemptedNumbers, collectOwnDraftDocumentIds } from '@/lib/domain/accounting/parallel-draft-invoice'
import { decideInvoiceNumberPost } from '@/lib/domain/accounting/invoice-number-ownership'
import { PRODUCER_HOLD_ENFORCED_ENV } from '@/lib/security/producer-disposition-constants'
import { OUTBOUND_GRANT_ENV } from '@/lib/security/outbound-write-hold-constants'
import {
  PARALLEL_DRAFT_SWITCH_ENQUEUE_TTL_MS,
  isParallelDraftInvoiceEnabledForEnqueue,
  resetParallelDraftSwitchEnqueueCache,
} from '@/lib/domain/accounting/parallel-draft-invoice-settings'

/**
 * FOLLOW-UPS TO THE PARALLEL-PHASE DRAFT INVOICES (review of the first change, nine LOW findings).
 *
 * Named mutations (each shown red in the PR): a  the unaskable draft refusal says "post it by hand"; b  a recorded attempt alone adopts a DRAFT holder; c  a draft row of the same order
 * is not adopted by its recorded document id; d  the draft evidence is digested from the stamped draft payload; e  a failed evidence write still queues the draft row; f  the coupon
 * backfill counts a pending draft; g  the switch is read from the settings table on every enqueue.
 */

mock.module('@/lib/activity-log', { namedExports: { logActivity: async () => undefined, logActivityPersisted: async () => true } })

const TENANT = '4f7f0c6e-1111-4222-8333-944455556666'
const GRANTED_ENV = { [PRODUCER_HOLD_ENFORCED_ENV]: 'xero', [OUTBOUND_GRANT_ENV.xero]: TENANT }

const lookup = (claims: Array<Record<string, unknown>>) => ({ ok: true as const, claims: claims as never, tenantId: TENANT })
const claim = (over: Record<string, unknown> = {}) => ({ invoiceId: 'doc-1', invoiceNumber: 'IMS-12345', status: 'DRAFT', type: 'ACCREC', reference: 'WC-12345', ...over })
const decide = (over: Record<string, unknown> = {}) =>
  decideInvoiceNumberPost({ invoiceNumber: 'IMS-12345', lookup: lookup([]), orderLabel: 'order 12345', draft: true, ...over } as never)

// ---- 1. draft wording on EVERY refusal -------------------------------------------------------------------------------------------------------------------

const REAL_INVOICE_REMEDIES = [/post it by hand/i, /link the document/i, /link the correct one/i, /void (?:the|all) .*re-?queue/i, /re-queue this order/i]

test('every number-fence refusal reachable for a draft carries draft wording and none of the real-invoice remedies', () => {
  const refusals = [
    decide({ lookup: { ok: false as const, unaskable: true, error: 'the number contains a comma' } }),
    decide({ lookup: { ok: false as const, error: 'HTTP 503' } }),
    decide({ lookup: lookup([claim({ invoiceId: 'a' }), claim({ invoiceId: 'b' })]) }),
    decide({ lookup: lookup([claim({ status: 'VOIDED' })]) }),
    decide({ lookup: lookup([claim({ status: 'AUTHORISED' })]) }),
    decide({ lookup: lookup([claim()]) }),
    decide({ invoiceNumber: '  ' }),
  ]
  const codes = refusals.map((r) => (r.post ? 'POST' : r.code))
  assert.deepEqual(codes, ['NUMBER_NOT_ASKABLE', 'LEDGER_LOOKUP_UNAVAILABLE', 'NUMBER_HELD_BY_MULTIPLE_DOCUMENTS', 'NUMBER_HELD_BY_VOIDED_DOCUMENT', 'NUMBER_HELD_BY_FOREIGN_DOCUMENT', 'NUMBER_HELD_BY_FOREIGN_DOCUMENT', 'NO_INVOICE_NUMBER'])
  for (const refusal of refusals) {
    assert.equal(refusal.post, false)
    if (refusal.post) continue
    assert.match(refusal.reason, /comparison draft/, refusal.code)
    for (const real of REAL_INVOICE_REMEDIES) assert.doesNotMatch(refusal.reason, real, `${refusal.code}: ${refusal.reason}`)
  }
  // the real invoice keeps its own remedy (the unaskable refusal of a NON-draft is unchanged)
  const real = decideInvoiceNumberPost({ invoiceNumber: '12,345', lookup: { ok: false, unaskable: true, error: 'comma' }, orderLabel: 'order 12345' })
  assert.equal(real.post, false)
  if (!real.post) assert.match(real.reason, /post it by hand and link the document/)
})

// ---- 2/3. adoption needs proof of ownership; a second draft row of the order has a working route ------------------------------------------------------

test('a recorded attempt alone is not ownership: a hand-made or other-order DRAFT with the number is refused', () => {
  // the attempt is on the row, the holder is a DRAFT carrying the number, but nothing ties the document to this order
  assert.equal(decide({ lookup: lookup([claim({ reference: undefined })]), attemptedInvoiceNumber: 'IMS-12345', draftOwnership: { ownDocumentIds: [], reference: 'WC-12345' } }).post, false)
  assert.equal(decide({ lookup: lookup([claim({ reference: 'WC-99999' })]), attemptedInvoiceNumber: 'IMS-12345', draftOwnership: { ownDocumentIds: [], reference: 'WC-12345' } }).post, false)
  assert.equal(decide({ lookup: lookup([claim()]), attemptedInvoiceNumber: 'IMS-12345' }).post, false, 'no ownership evidence supplied at all')
  // a reference match without this row\'s own earlier attempt is not enough either
  assert.equal(decide({ lookup: lookup([claim()]), attemptedInvoiceNumber: null, draftOwnership: { ownDocumentIds: [], reference: 'WC-12345' } }).post, false)
})

test('the lost-response case still adopts: this row attempted the number AND the DRAFT carries this order\'s reference', () => {
  const decision = decide({ lookup: lookup([claim()]), attemptedInvoiceNumber: 'IMS-12345', draftOwnership: { ownDocumentIds: [], reference: 'WC-12345' } })
  assert.equal(decision.post, true)
  if (decision.post) assert.deepEqual([decision.basis, decision.claimedInvoiceId], ['own-document', 'doc-1'])
})

test('a second draft row of the same order updates the document an earlier or retired draft row recorded, and only a DRAFT', () => {
  // the retired row's document id is in the order's own set; the new row has no attempt of its own
  const second = decide({ lookup: lookup([claim({ reference: undefined })]), attemptedInvoiceNumber: null, draftOwnership: { ownDocumentIds: ['doc-1'], reference: 'WC-12345' } })
  assert.equal(second.post, true)
  // never a document that has moved past DRAFT, whatever recorded it
  for (const status of ['SUBMITTED', 'AUTHORISED', 'PAID']) {
    assert.equal(decide({ lookup: lookup([claim({ status })]), draftOwnership: { ownDocumentIds: ['doc-1'], reference: 'WC-12345' } }).post, false, status)
  }
  // another order's document id does not count
  assert.equal(decide({ lookup: lookup([claim({ invoiceId: 'doc-7' })]), draftOwnership: { ownDocumentIds: ['doc-1'], reference: 'WC-12345' } }).post, false)
  // the order's real-invoice link is never consulted for a draft
  assert.equal(decide({ lookup: lookup([claim()]), ownedInvoiceId: 'doc-1' }).post, false)
})

test('a voided draft document is a refusal that says to cancel the row, never "void and re-queue"', () => {
  const voided = decide({ lookup: lookup([claim({ status: 'VOIDED' })]), draftOwnership: { ownDocumentIds: ['doc-1'] } })
  assert.equal(voided.post, false)
  if (!voided.post) {
    assert.match(voided.reason, /cancel this sync row/)
    assert.match(voided.reason, /Nothing is owed/)
  }
})

test('the ownership set holds ONLY stamped draft rows\' document ids: a real invoice sibling\'s id is never in it', () => {
  const real = realPayload()
  const ids = collectOwnDraftDocumentIds([
    { externalTransactionId: 'draft-doc-1', payload: draftOf(real) },
    { externalTransactionId: 'real-doc', payload: real },
    { externalTransactionId: 'compacted-real-doc', payload: {} },
    { externalTransactionId: null, payload: draftOf(real) },
    { externalTransactionId: '', payload: draftOf(real) },
    { externalTransactionId: 'draft-doc-2', payload: draftOf(real) },
  ])
  assert.deepEqual(ids, ['draft-doc-1', 'draft-doc-2'], 'same order as the rows, drafts only')
  // and fed to the decision, the real invoice\'s document is refused even though it carries the order's reference
  assert.equal(decide({ lookup: lookup([claim({ invoiceId: 'real-doc', reference: undefined })]), draftOwnership: { ownDocumentIds: ids, reference: 'WC-12345' } }).post, false)
})

test('the processor reads the order\'s own draft documents and the order reference, and passes them to the decision (source guard)', () => {
  const src = readFileSync('lib/connectors/xero/sync-processor.ts', 'utf8')
  // ALL of the order's sales-invoice rows are read (not only those with a recorded document id): a cancelled / retired row's attemptedInvoiceNumber is evidence too
  assert.match(src, /type: 'SALES_INVOICE', referenceType, referenceId \},\n\s+select: \{ externalTransactionId: true, attemptedInvoiceNumber: true, payload: true, remoteAttemptedAt: true, status: true, processingStartedAt: true, retryCount: true, abandonedBeforeRemoteCall: true \}/)
  assert.match(src, /draftOwnership = \{\n\s+ownDocumentIds: collectOwnDraftDocumentIds\(siblings\),\n\s+ownAttemptedNumbers: collectOwnDraftAttemptedNumbers\(siblings\)/)
})

test('a stray DRAFT left by a cancelled / retired draft row of the same order (attempt recorded, no document id) is adopted by the order\'s next draft row', () => {
  const next = { lookup: lookup([claim()]), attemptedInvoiceNumber: null, draftOwnership: { ownDocumentIds: [], ownAttemptedNumbers: ['IMS-12345'], reference: 'WC-12345' } }
  const decision = decide(next)
  assert.equal(decision.post, true)
  if (decision.post) assert.deepEqual([decision.basis, decision.claimedInvoiceId], ['own-document', 'doc-1'])
  // never without the order's Reference on the holder
  assert.equal(decide({ ...next, lookup: lookup([claim({ reference: undefined })]) }).post, false)
  assert.equal(decide({ ...next, lookup: lookup([claim({ reference: 'WC-99999' })]) }).post, false)
  // never a document past DRAFT
  for (const status of ['SUBMITTED', 'AUTHORISED', 'PAID']) assert.equal(decide({ ...next, lookup: lookup([claim({ status })]) }).post, false, status)
  // never another number's attempt, nor an empty list
  assert.equal(decide({ ...next, draftOwnership: { ownDocumentIds: [], ownAttemptedNumbers: ['IMS-99999'], reference: 'WC-12345' } }).post, false)
  assert.equal(decide({ ...next, draftOwnership: { ownDocumentIds: [], ownAttemptedNumbers: [], reference: 'WC-12345' } }).post, false)
  // and no order reference at all is no proof
  assert.equal(decide({ ...next, draftOwnership: { ownDocumentIds: [], ownAttemptedNumbers: ['IMS-12345'], reference: null } }).post, false)
})

test('the attempted-number set holds ONLY stamped draft rows\' numbers (a real invoice sibling\'s attempt is never in it)', () => {
  const real = realPayload()
  // SALES_INVOICE rows as production writes them: no remoteAttemptedAt, the number stamp set under the claim before the send
  const numbers = collectOwnDraftAttemptedNumbers([
    { attemptedInvoiceNumber: 'IMS-1', payload: draftOf(real), retryCount: 1 },
    { attemptedInvoiceNumber: ' IMS-1 ', payload: draftOf(real), retryCount: 1 },
    { attemptedInvoiceNumber: 'INV-1', payload: real, retryCount: 1 },
    { attemptedInvoiceNumber: null, payload: draftOf(real), retryCount: 1 },
    { attemptedInvoiceNumber: '  ', payload: draftOf(real), retryCount: 1 },
    { attemptedInvoiceNumber: 'IMS-2', payload: draftOf(real), retryCount: 1 },
  ])
  assert.deepEqual(numbers, ['IMS-1', 'IMS-2'])
})

test('a sibling counts when its post may have landed by the evidence a SALES_INVOICE row really has; a row never sent, or retired as never sent, proves nothing', () => {
  const real = realPayload()
  const now = Date.UTC(2026, 11, 14, 12, 0, 0)
  const staleMs = 900_000
  const base = { attemptedInvoiceNumber: 'IMS-12345', payload: draftOf(real), remoteAttemptedAt: null, retryCount: 0, abandonedBeforeRemoteCall: false }
  const count = (row: Record<string, unknown>) => collectOwnDraftAttemptedNumbers([{ ...base, ...row }], { now, staleClaimMs: staleMs })
  assert.deepEqual(count({ status: 'CANCELLED', abandonedBeforeRemoteCall: true }), [], 'retired as never sent')
  assert.deepEqual(count({ status: 'PENDING', attemptedInvoiceNumber: null }), [], 'never reached the stamp')
  assert.deepEqual(count({ status: 'FAILED', retryCount: 1 }), ['IMS-12345'], 'a retry was spent')
  assert.deepEqual(count({ status: 'CANCELLED', retryCount: 2 }), ['IMS-12345'], 'retired as possibly sent')
  assert.deepEqual(count({ status: 'PROCESSING', processingStartedAt: new Date(now - staleMs - 1) }), ['IMS-12345'], 'a stale claim may have posted')
  assert.deepEqual(count({ status: 'CANCELLED', abandonedBeforeRemoteCall: false }), ['IMS-12345'], 'stamped and not retired as never sent')
})

test('END TO END: row A posts and loses the response, the sweep retires A as possibly sent, row B (a fresh draft row) adopts the stray DRAFT; a hand-made draft is still refused', () => {
  const real = realPayload()
  // row A as production leaves it after the sweep: CANCELLED, stamped, retried, no remoteAttemptedAt, not abandonedBeforeRemoteCall
  const rowA = { externalTransactionId: null, attemptedInvoiceNumber: 'IMS-12345', payload: draftOf(real), remoteAttemptedAt: null, status: 'CANCELLED', retryCount: 1, abandonedBeforeRemoteCall: false, processingStartedAt: null }
  const asB = (siblings: Array<Record<string, unknown>>) => decide({
    lookup: lookup([claim()]), attemptedInvoiceNumber: null,
    draftOwnership: { ownDocumentIds: collectOwnDraftDocumentIds(siblings as never), ownAttemptedNumbers: collectOwnDraftAttemptedNumbers(siblings as never), reference: 'WC-12345' },
  })
  const adopted = asB([rowA, { ...rowA, id: 'b', attemptedInvoiceNumber: null, status: 'PROCESSING', retryCount: 0 }])
  assert.equal(adopted.post, true)
  if (adopted.post) assert.equal(adopted.basis, 'own-document')
  // a hand-made DRAFT under the IMS number with the order's Reference, and no IMS attempt behind it: refused
  assert.equal(asB([{ ...rowA, attemptedInvoiceNumber: null, retryCount: 0, status: 'PENDING' }]).post, false, 'a sibling that never reached the send point')
  assert.equal(asB([{ ...rowA, retryCount: 0, abandonedBeforeRemoteCall: true }]).post, false, 'a sibling retired as never sent')
  assert.equal(asB([]).post, false, 'no sibling at all')
})

// ---- 4/5. the draft shadow digest is the switch-OFF digest, and its failure is not silent ----------------------------------------------------------

const realPayload = (): Record<string, unknown> => ({
  invoiceNumber: '12345',
  date: '2026-12-13',
  currency: 'GBP',
  lines: [{ description: 'Widget', quantity: 1, unitAmount: 10, accountCode: '200' }],
  _postingMode: 'submitted',
  _idempotencyKey: 'k-12345',
  _registerPayment: true,
  _paymentMethod: 'stripe',
})
const rowFor = (payload: Record<string, unknown>) => ({ connector: 'xero', type: 'SALES_INVOICE', status: 'PENDING', referenceType: 'SalesOrder', referenceId: 'order-1', payload })
const draftOf = (real: Record<string, unknown>) => ({ ...buildParallelDraftPayload(real, 'IMS-')!, _idempotencyKey: 'k-12345:parallel-draft' })

type Upsert = { values: unknown[] }
function recordingClient(shadowTable: 'ok' | 'fails' = 'ok', erased = false) {
  const upserts: Upsert[] = []
  const creates: Array<Record<string, unknown>> = []
  const client = {
    accountingSyncLog: {
      create: async ({ data }: { data: Record<string, unknown> }) => { creates.push(data); return { id: `row-${creates.length}`, ...data } },
      findFirst: async () => null,
      findMany: async () => [],
    },
    accountingPostingRefusal: { findUnique: async () => null },
    salesOrder: { findUnique: async () => (erased ? { erasedAt: new Date('2026-12-01T00:00:00Z'), customer: null } : null), findFirst: async () => null },
    $queryRaw: async (query: { strings?: readonly string[]; values: unknown[] }) => {
      const text = (query.strings ?? []).join('?')
      if (!text.includes('outbound_shadow_writes')) return []
      if (text.includes('shadow_of_work')) return []
      upserts.push(query)
      if (shadowTable === 'fails') throw new Error('relation "outbound_shadow_writes" does not exist')
      return [{ id: 'shadow-1', inserted: true, occurrences: 1, accounting_sync_log_id: null, sync_row_exists: false }]
    },
    $executeRaw: async () => 1,
    $executeRawUnsafe: async () => 0,
  }
  return { client, upserts, creates }
}

async function withGrant<T>(fn: () => Promise<T>): Promise<T> {
  const saved = Object.fromEntries(Object.keys(GRANTED_ENV).map((key) => [key, process.env[key]]))
  Object.assign(process.env, GRANTED_ENV)
  try { return await fn() } finally {
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value }
  }
}
const primitive = () => import('@/lib/domain/accounting/sync-log-row')

test('the draft\'s durable shadow record has the digest, decision and summary of the switch-OFF shadow of the same work', async () => {
  await withGrant(async () => {
    const { createAccountingSyncLogRow } = await primitive()
    const real = realPayload()
    const off = recordingClient()
    const baseline = await createAccountingSyncLogRow(off.client as never, rowFor(real) as never)
    assert.ok(baseline.shadowed, 'control: switch OFF shadows the real invoice')
    assert.equal(off.upserts.length, 1)

    const on = recordingClient()
    const result = await createAccountingSyncLogRow(on.client as never, rowFor(draftOf(real)) as never, { parallelDraftSwitchOn: true, draftShadowPayload: real })
    assert.ok(result.row, 'the draft row itself is queued')
    assert.equal(on.creates.length, 1)
    assert.equal(on.creates[0].status, 'PENDING')
    assert.equal(on.upserts.length, 1, 'one evidence record beside the draft')
    assert.deepEqual(on.upserts[0].values, off.upserts[0].values, 'same destination, operation, subject, digest, summary, decision as the switch-OFF shadow: counted once, not twice')
  })
})

test('a draft whose evidence record cannot be written is NOT queued as a draft: it falls back to the plain shadow path', async () => {
  await withGrant(async () => {
    const { createAccountingSyncLogRow } = await primitive()
    const real = realPayload()
    const failing = recordingClient('fails')
    const result = await createAccountingSyncLogRow(failing.client as never, rowFor(draftOf(real)) as never, { parallelDraftSwitchOn: true, draftShadowPayload: real })
    assert.equal(result.row, null, 'no draft row')
    assert.ok(result.shadowed, 'the HELD_SHADOW row is written instead, so the subject-occupied check still sees the order')
    assert.equal(failing.creates.length, 1)
    assert.equal(failing.creates[0].status, 'CANCELLED')
    assert.equal(failing.creates[0].settlementBasis, 'HELD_SHADOW')
    assert.deepEqual(failing.creates[0].payload, real, 'the REAL payload is shadowed, not the draft')
  })
})

// ---- the erasure gate on the draft's shadow payload ----------------------------------------------------------------------------------------------------

const CONTACT = { contactName: 'Erin Erased', contactEmail: 'erin.erased@example.com' }
const mentionsContact = (value: unknown) => /Erin Erased|erin\.erased@example\.com/.test(JSON.stringify(value))

test('ERASED order: the draft\'s shadow digest equals the switch-OFF digest (both scrubbed), and neither carries the contact', async () => {
  await withGrant(async () => {
    const { createAccountingSyncLogRow } = await primitive()
    const real = { ...realPayload(), ...CONTACT }
    const off = recordingClient('ok', true)
    const baseline = await createAccountingSyncLogRow(off.client as never, rowFor(real) as never)
    assert.ok(baseline.shadowed)
    assert.equal(mentionsContact(off.upserts[0].values), false, 'control: the switch-OFF shadow of an erased order carries no contact')

    const on = recordingClient('ok', true)
    const result = await createAccountingSyncLogRow(on.client as never, rowFor({ ...draftOf(real), ...CONTACT }) as never, { parallelDraftSwitchOn: true, draftShadowPayload: real })
    assert.ok(result.row)
    assert.equal(on.upserts.length, 1)
    assert.equal(mentionsContact(on.upserts[0].values), false, 'the draft\'s evidence record carries no contact either')
    assert.equal(mentionsContact(on.creates[0].payload), false, 'nor does the draft row')
    assert.deepEqual(on.upserts[0].values, off.upserts[0].values, 'erased order: one digest, not two')
  })
})

test('ERASED order, evidence write fails: the fallback HELD_SHADOW row never stores the erased contact\'s name or email', async () => {
  await withGrant(async () => {
    const { createAccountingSyncLogRow } = await primitive()
    const real = { ...realPayload(), ...CONTACT }
    const failing = recordingClient('fails', true)
    const result = await createAccountingSyncLogRow(failing.client as never, rowFor({ ...draftOf(real), ...CONTACT }) as never, { parallelDraftSwitchOn: true, draftShadowPayload: real })
    assert.equal(result.row, null)
    assert.equal(failing.creates.length, 1)
    assert.equal(failing.creates[0].settlementBasis, 'HELD_SHADOW')
    assert.equal(mentionsContact(failing.creates[0]), false, JSON.stringify(failing.creates[0].payload))
    assert.equal((failing.creates[0].payload as Record<string, unknown>).contactEmail, undefined)
  })
})

test('control: a NOT-erased order digests differently from the erased one (the gate is what makes them equal)', async () => {
  await withGrant(async () => {
    const { createAccountingSyncLogRow } = await primitive()
    const real = { ...realPayload(), ...CONTACT }
    const erased = recordingClient('ok', true)
    const open = recordingClient('ok', false)
    await createAccountingSyncLogRow(erased.client as never, rowFor({ ...draftOf(real), ...CONTACT }) as never, { parallelDraftSwitchOn: true, draftShadowPayload: real })
    await createAccountingSyncLogRow(open.client as never, rowFor({ ...draftOf(real), ...CONTACT }) as never, { parallelDraftSwitchOn: true, draftShadowPayload: real })
    assert.notDeepEqual(open.upserts[0].values, erased.upserts[0].values)
  })
})

test('a draft enqueued without the real payload is refused rather than queued without evidence', async () => {
  await withGrant(async () => {
    const { createAccountingSyncLogRow } = await primitive()
    const { client, creates } = recordingClient()
    await assert.rejects(createAccountingSyncLogRow(client as never, rowFor(draftOf(realPayload())) as never, { parallelDraftSwitchOn: true }), /draftShadowPayload/)
    assert.equal(creates.length, 0)
  })
})

test('both enqueue paths hand the real payload to the primitive (source guard)', () => {
  for (const file of ['lib/connectors/xero/queue.ts', 'lib/accounting.ts']) {
    const src = readFileSync(file, 'utf8')
    assert.match(src, /draftShadowPayload/, file)
    assert.match(src, /parallelDraftSwitchOn: true, \.\.\.\(draftShadowPayload \? \{ draftShadowPayload \} : \{\}\)/, file)
  }
})

// ---- 8. switch OFF costs no settings read per enqueue ------------------------------------------------------------------------------------------------

test('the enqueue reads the switch through a short memo: one settings read per window, then a fresh read', async () => {
  resetParallelDraftSwitchEnqueueCache()
  const settings = await import('@/lib/settings-store')
  let reads = 0
  const original = settings.getSettingValue
  void original
  // the memo is driven with an injected clock; the settings read is counted through the db double below
  const { db } = await import('@/lib/db')
  const realFind = db.setting.findUnique
  ;(db.setting as unknown as { findUnique: unknown }).findUnique = async () => { reads += 1; return null }
  try {
    let t = 1_000_000
    for (let i = 0; i < 5; i += 1) assert.equal(await isParallelDraftInvoiceEnabledForEnqueue(() => t), false)
    assert.equal(reads, 1, 'five enqueues, one read')
    t += PARALLEL_DRAFT_SWITCH_ENQUEUE_TTL_MS
    await isParallelDraftInvoiceEnabledForEnqueue(() => t)
    assert.equal(reads, 2, 'a read again once the window is over')
  } finally {
    ;(db.setting as unknown as { findUnique: unknown }).findUnique = realFind
    resetParallelDraftSwitchEnqueueCache()
  }
})

test('the senders and the sweep read the switch fresh, never the memo (source guard)', () => {
  assert.match(readFileSync('lib/domain/accounting/parallel-draft-enqueue.ts', 'utf8'), /isParallelDraftInvoiceEnabledForEnqueue\(\)/)
  const proc = readFileSync('lib/connectors/xero/sync-processor.ts', 'utf8')
  assert.match(proc, /async function parallelDraftSwitchNow\(\): Promise<boolean> \{\n\s+try \{ return await isParallelDraftInvoiceEnabled\(\) \}/)
  assert.doesNotMatch(proc, /isParallelDraftInvoiceEnabledForEnqueue/)
  assert.match(readFileSync('lib/connectors/xero/parallel-draft-retirement.ts', 'utf8'), /options\.switchOn \?\? isParallelDraftInvoiceEnabled/)
})

// ---- 7. pending drafts when the switch is turned OFF ---------------------------------------------------------------------------------------------------

type SweepRow = {
  id: string; referenceId: string; payload: Record<string, unknown>; status: string; processingStartedAt: Date | null
  remoteAttemptedAt: Date | null; retryCount: number; attemptRevision: number; externalTransactionId: string | null; abandonedBeforeRemoteCall?: boolean; errorMessage?: string; attemptedInvoiceNumber?: string | null
}
/** A where evaluator for the keys the sweep uses, so a where that is wrong or missing changes what the double returns / updates. */
function matches(row: Record<string, unknown>, where: Record<string, unknown>): boolean {
  return Object.entries(where).every(([key, want]) => {
    if (key === 'OR') return (want as Array<Record<string, unknown>>).some((branch) => matches(row, branch))
    if (key === 'payload') return true // the JSON-path stamp filter is applied in memory by the sweep as well (isParallelDraftSyncRow)
    const have = row[key]
    if (want === null) return have == null
    if (want instanceof Date) return have instanceof Date && have.getTime() === want.getTime()
    if (typeof want === 'object') {
      const w = want as { lt?: Date; in?: unknown[]; equals?: unknown }
      if ('equals' in w) return matches(row, { [key]: w.equals })
      if (w.lt) return have instanceof Date && have.getTime() < w.lt.getTime()
      if (w.in) return w.in.includes(have)
      throw new Error(`unsupported where operator on ${key}`)
    }
    return have === want
  })
}

test('with the switch OFF the sweep retires PENDING drafts and STALE PROCESSING drafts, fences on the attempt state it read, and leaves everything else', async () => {
  const { db } = await import('@/lib/db')
  const sweep = await import('@/lib/connectors/xero/parallel-draft-retirement')
  const real = realPayload()
  const base = { connector: 'xero', type: 'SALES_INVOICE', remoteAttemptedAt: null, retryCount: 0, attemptRevision: 0, externalTransactionId: null, processingStartedAt: null }
  const hoursAgo = (h: number) => new Date(Date.now() - h * 3_600_000)
  const rows: SweepRow[] = [
    { ...base, id: 'draft-fresh', referenceId: 'order-1', payload: draftOf(real), status: 'PENDING' },
    { ...base, id: 'draft-tried', referenceId: 'order-2', payload: draftOf(real), status: 'PENDING', remoteAttemptedAt: new Date(), retryCount: 1 },
    { ...base, id: 'real-row', referenceId: 'order-3', payload: real, status: 'PENDING' },
    { ...base, id: 'draft-claimed', referenceId: 'order-4', payload: draftOf(real), status: 'PROCESSING', processingStartedAt: new Date() },
    { ...base, id: 'draft-stale', referenceId: 'order-5', payload: draftOf(real), status: 'PROCESSING', processingStartedAt: hoursAgo(2) },
    { ...base, id: 'draft-posted', referenceId: 'order-6', payload: draftOf(real), status: 'PENDING', externalTransactionId: 'doc-9' },
    { ...base, id: 'draft-moved', referenceId: 'order-7', payload: draftOf(real), status: 'PENDING' },
    // a stamped claimable row carrying a stale abandonedBeforeRemoteCall flag (never produced today: the flag only sits on CANCELLED rows) is still an attempt: possibly sent, never recorded as unsent
    { ...base, id: 'draft-unsent-stamped', referenceId: 'order-8', payload: draftOf(real), status: 'PENDING', attemptedInvoiceNumber: 'IMS-1', abandonedBeforeRemoteCall: true },
  ]
  const wheres: Array<Record<string, unknown>> = []
  const jobs: Array<{ where: Record<string, unknown>; data: Record<string, unknown> }> = []
  const target = db as unknown as { accountingSyncLog: Record<string, unknown>; integrationOutbox: Record<string, unknown>; $transaction: unknown }
  const saved = { log: target.accountingSyncLog, outbox: target.integrationOutbox, tx: target.$transaction }
  const tx = {
    accountingSyncLog: {
      updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        const hit = rows.filter((row) => matches(row as never, where))
        for (const row of hit) Object.assign(row, data)
        return { count: hit.length }
      },
    },
    integrationOutbox: { updateMany: async (args: { where: Record<string, unknown>; data: Record<string, unknown> }) => { jobs.push(args); return { count: 1 } } },
  }
  target.accountingSyncLog = {
    findMany: async ({ where }: { where: Record<string, unknown> }) => {
      wheres.push(where)
      const snapshot = rows.filter((row) => matches(row as never, where)).map((row) => ({ ...row }))
      // between the snapshot and the compare-and-set a worker attempts the row that was read as never attempted
      Object.assign(rows.find((row) => row.id === 'draft-moved')!, { remoteAttemptedAt: new Date(), retryCount: 1, attemptRevision: 1 })
      return snapshot
    },
  }
  target.$transaction = async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx)
  const rowOf = (id: string) => rows.find((row) => row.id === id)!
  try {
    sweep.resetStrandedDraftSweepThrottle()
    assert.deepEqual(await sweep.retireStrandedParallelDrafts({ switchOn: async () => true }), { skipped: 'switch-on', retired: 0 })
    assert.equal(wheres.length, 0, 'switch ON: nothing is even read')
    assert.deepEqual(await sweep.retireStrandedParallelDrafts({ switchOn: async () => { throw new Error('settings unreadable') } }), { skipped: 'switch-on', retired: 0 }, 'an unreadable switch retires nothing')

    const result = await sweep.retireStrandedParallelDrafts({ switchOn: async () => false, switchOnInTx: async () => false })
    assert.deepEqual(result, { skipped: 'none', retired: 4 }, 'fresh, tried, the STALE processing draft and the stamped one; the moved row is skipped')
    for (const id of ['draft-fresh', 'draft-tried', 'draft-stale']) assert.equal(rowOf(id).status, 'CANCELLED', id)
    assert.equal(rowOf('draft-fresh').abandonedBeforeRemoteCall, true)
    assert.match(String(rowOf('draft-fresh').errorMessage), /comparison draft only/)
    assert.doesNotMatch(String(rowOf('draft-fresh').errorMessage), /stray DRAFT/)
    for (const id of ['draft-tried', 'draft-stale']) {
      assert.notEqual(rowOf(id).abandonedBeforeRemoteCall, true, `${id}: an attempted / claimed row is not stamped as never sent`)
      assert.match(String(rowOf(id).errorMessage), /stray DRAFT/, id)
    }
    // untouched: a real invoice row, a live (fresh) claim, a row that already has a document id
    for (const id of ['real-row', 'draft-claimed', 'draft-posted']) assert.notEqual(rowOf(id).status, 'CANCELLED', id)
    assert.equal(rowOf('draft-claimed').status, 'PROCESSING')
    // the row attempted in between is NOT stamped never-sent and stays queued (its outbox job is not touched)
    assert.equal(rowOf('draft-moved').status, 'PENDING')
    assert.equal(rowOf('draft-moved').abandonedBeforeRemoteCall, undefined)
    assert.equal(rowOf('draft-unsent-stamped').status, 'CANCELLED')
    assert.match(String(rowOf('draft-unsent-stamped').errorMessage), /stray DRAFT/, 'a stamped row with a stale unsent flag is worded as possibly sent')
    assert.equal(rowOf('draft-unsent-stamped').abandonedBeforeRemoteCall, false, 'the stale flag is cleared: the row is not recorded as proven unsent')
    assert.deepEqual(jobs.map((j) => j.data.status), ['SHADOWED', 'SUCCEEDED', 'SUCCEEDED', 'SUCCEEDED'])
    assert.ok((jobs[2].where.status as { in: string[] }).in.includes('PROCESSING'), 'the stale row\'s job may still read PROCESSING')
    assert.ok(!(jobs[0].where.status as { in: string[] }).in.includes('PROCESSING'))

    // throttled: a second tick inside the window does no work at all
    wheres.length = 0
    assert.deepEqual(await sweep.retireStrandedParallelDrafts({ switchOn: async () => false, switchOnInTx: async () => false }), { skipped: 'throttled', retired: 0 })
    assert.equal(wheres.length, 0)
  } finally {
    target.accountingSyncLog = saved.log
    target.integrationOutbox = saved.outbox
    target.$transaction = saved.tx
    sweep.resetStrandedDraftSweepThrottle()
  }
})

// ---- the claim boundary, driven (not read as source) -------------------------------------------------------------------------------------------------

const CLAIM_PAST_GATES_SENTINEL = 'the processor got past every claim-boundary gate to its granted-scope read'

async function claimBoundary(opts: { switchValue: 'on' | 'off' | 'unreadable'; remoteAttemptedAt?: Date | null; retryCount?: number; attemptedInvoiceNumber?: string | null; abandonedBeforeRemoteCall?: boolean }) {
  const { db } = await import('@/lib/db')
  const { processClaimedEntry } = await import('@/lib/connectors/xero/sync-processor')
  const target = db as unknown as { setting: Record<string, unknown>; accountingSyncLog: Record<string, unknown>; accountingToken: unknown; $transaction: unknown }
  const saved = { setting: target.setting, log: target.accountingSyncLog, tx: target.$transaction, token: target.accountingToken }
  const claimWheres: Array<Record<string, unknown>> = []
  const claimData: Array<Record<string, unknown>> = []
  target.setting = {
    findUnique: async () => {
      if (opts.switchValue === 'unreadable') throw new Error('settings database unavailable')
      return { value: opts.switchValue === 'on' ? 'true' : 'false' }
    },
  }
  target.accountingSyncLog = { findUnique: async () => ({ remoteAttemptedAt: opts.remoteAttemptedAt ?? null, retryCount: opts.retryCount ?? 0, attemptedInvoiceNumber: opts.attemptedInvoiceNumber ?? null, abandonedBeforeRemoteCall: opts.abandonedBeforeRemoteCall ?? false }) }
  target.$transaction = async (fn: (client: unknown) => Promise<unknown>) => fn({
    accountingSyncLog: { updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => { claimWheres.push(where); claimData.push(data); return { count: 1 } } },
  })
  // the first read after every gate (retirement, producer seam, delivery hold, cut-off): a deterministic sentinel, so the ON control cannot pass on an unrelated database failure
  target.accountingToken = { findUnique: async () => { throw new Error(CLAIM_PAST_GATES_SENTINEL) } }
  const heldLease = { heldFrom: () => new Date('2026-12-13T10:00:00Z'), fenceBeforeRemoteWrite: async () => { throw new Error('the processor reached its pre-write fence') } }
  try {
    const result = await processClaimedEntry('entry-1', 'SALES_INVOICE', 'SalesOrder', 'order-1', draftOf(realPayload()), heldLease as never, { attemptRevision: 1 } as never)
    return { result, claimWheres, claimData }
  } finally {
    target.setting = saved.setting
    target.accountingSyncLog = saved.log
    target.$transaction = saved.tx
    target.accountingToken = saved.token
  }
}

test('CLAIM BOUNDARY, switch OFF, never attempted: the claimed draft is retired under its claim with the "before it was sent" sentence', async () => {
  const { result, claimWheres, claimData } = await claimBoundary({ switchValue: 'off' })
  assert.deepEqual(result, { success: true, skipped: true })
  assert.equal(claimData.length, 1)
  assert.equal(claimWheres[0].status, 'PROCESSING', 'claim-fenced')
  assert.equal(claimWheres[0].externalTransactionId, null)
  assert.equal(claimData[0].status, 'CANCELLED')
  assert.match(String(claimData[0].errorMessage), /comparison draft only/)
  assert.doesNotMatch(String(claimData[0].errorMessage), /stray DRAFT/)
  assert.equal(claimData[0].abandonedBeforeRemoteCall, undefined, 'never attempted: the flag is left unwritten')
})

test('CLAIM BOUNDARY, switch OFF, an earlier attempt (stamp or spent retry): the sentence warns of a stray Xero DRAFT', async () => {
  for (const attempt of [{ remoteAttemptedAt: new Date() }, { retryCount: 2 }, { attemptedInvoiceNumber: 'IMS-12345' }]) {
    const { result, claimData } = await claimBoundary({ switchValue: 'off', ...attempt })
    assert.deepEqual(result, { success: true, skipped: true })
    assert.match(String(claimData[0].errorMessage), /stray DRAFT/, JSON.stringify(attempt))
  }
})

test('CLAIM BOUNDARY, switch OFF, a stamped claimed row is an earlier attempt even with a stale abandonedBeforeRemoteCall flag (the flag only belongs on CANCELLED rows: a possibly-sent draft is never recorded as unsent)', async () => {
  const { claimData } = await claimBoundary({ switchValue: 'off', attemptedInvoiceNumber: 'IMS-12345', abandonedBeforeRemoteCall: true })
  assert.match(String(claimData[0].errorMessage), /stray DRAFT/)
  assert.equal(claimData[0].abandonedBeforeRemoteCall, false, 'the stale flag is cleared at the claim boundary')
})

test('CLAIM BOUNDARY, switch UNREADABLE: the draft is handed back (producer-held, nothing retired), never cancelled as "switched off"', async () => {
  const { result, claimData } = await claimBoundary({ switchValue: 'unreadable' })
  assert.equal(result.success, false)
  assert.equal(result.notPosted?.reason, 'producer-held')
  assert.deepEqual(claimData, [], 'no retirement write')
})

test('CLAIM BOUNDARY, switch ON: not retired, the processor goes on to its pre-write fence (control for the OFF arms)', async () => {
  // with the switch ON the processor runs on into its own machinery (here it stops on the unconfigured database); the one thing it must not do is retire the draft
  // it must get past every gate to the first read after them (the granted-scope read, which the double turns into a specific error): any other throw, or a retirement, is a different path
  await assert.rejects(() => claimBoundary({ switchValue: 'on' }), (error: unknown) => error instanceof Error && error.message === CLAIM_PAST_GATES_SENTINEL)
})

test('the cron runs the sweep before the drain, and a stamped draft claimed with the switch OFF is retired rather than shadowed (source guard)', () => {
  const cron = readFileSync('app/api/cron/accounting-sync/route.ts', 'utf8')
  assert.ok(cron.indexOf('retireStrandedParallelDrafts()') > 0 && cron.indexOf('retireStrandedParallelDrafts()') < cron.indexOf('await processPendingXeroSync()'))
  const proc = readFileSync('lib/connectors/xero/sync-processor.ts', 'utf8')
  const claim = proc.slice(proc.indexOf('export async function processClaimedEntry('))
  const retire = claim.indexOf('DRAFT_SWITCH_OFF_REASON')
  const seam = claim.indexOf('const held = xeroProducerSeamVerdict(')
  assert.ok(retire > 0 && retire < seam, 'the retirement comes before the producer decision that would dead-letter the draft')
  assert.match(claim.slice(0, retire), /isParallelDraftSyncRow\(\{ payload \}\) && !parallelDraftSwitchOn/)
})

// ---- sweep: the switch is read per row; each fence key is pinned on its own ---------------------------------------------------------------------------

type SweepFixture = { rows: SweepRow[]; jobs: Array<Record<string, unknown>>; run: (opts: { switchOn: () => Promise<boolean>; switchOnInTx?: () => Promise<boolean>; afterSnapshot?: (rows: SweepRow[]) => void }) => Promise<{ skipped: string; retired: number }> }

async function withSweepDouble<T>(rows: SweepRow[], body: (f: SweepFixture) => Promise<T>): Promise<T> {
  const { db } = await import('@/lib/db')
  const sweep = await import('@/lib/connectors/xero/parallel-draft-retirement')
  const jobs: Array<Record<string, unknown>> = []
  const target = db as unknown as { accountingSyncLog: Record<string, unknown>; integrationOutbox: Record<string, unknown>; $transaction: unknown }
  const saved = { log: target.accountingSyncLog, outbox: target.integrationOutbox, tx: target.$transaction }
  let after: ((r: SweepRow[]) => void) | undefined
  const tx = {
    accountingSyncLog: {
      updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        const hit = rows.filter((row) => matches(row as never, where))
        for (const row of hit) Object.assign(row, data)
        return { count: hit.length }
      },
    },
    integrationOutbox: { updateMany: async (args: Record<string, unknown>) => { jobs.push(args); return { count: 1 } } },
  }
  target.accountingSyncLog = {
    findMany: async ({ where }: { where: Record<string, unknown> }) => {
      const snapshot = rows.filter((row) => matches(row as never, where)).map((row) => ({ ...row }))
      after?.(rows)
      return snapshot
    },
  }
  target.$transaction = async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx)
  try {
    sweep.resetStrandedDraftSweepThrottle()
    return await body({
      rows,
      jobs,
      run: (opts) => { after = opts.afterSnapshot; return sweep.retireStrandedParallelDrafts({ switchOn: opts.switchOn, switchOnInTx: opts.switchOnInTx ?? (async () => false) }) },
    })
  } finally {
    target.accountingSyncLog = saved.log
    target.integrationOutbox = saved.outbox
    target.$transaction = saved.tx
    sweep.resetStrandedDraftSweepThrottle()
  }
}

const sweepBase = { connector: 'xero', type: 'SALES_INVOICE', remoteAttemptedAt: null, retryCount: 0, attemptRevision: 0, externalTransactionId: null, processingStartedAt: null }

test('SWEEP: the switch is re-read per row; an OFF -> ON flip mid-batch cancels nothing that was not yet reached', async () => {
  const real = realPayload()
  const rows: SweepRow[] = ['a', 'b', 'c'].map((id, i) => ({ ...sweepBase, id: `row-${id}`, referenceId: `order-${i}`, payload: draftOf(real), status: 'PENDING' }))
  await withSweepDouble(rows, async (f) => {
    let reads = 0
    // read 1: the batch gate (OFF); read 2: before row a (OFF); read 3: before row b (the operator has turned it ON)
    const result = await f.run({ switchOn: async () => { reads += 1; return reads >= 3 } })
    assert.deepEqual(result, { skipped: 'none', retired: 1 })
    assert.equal(reads, 3, 'the sweep stops at the first ON reading and reads no further')
    assert.deepEqual(rows.map((r) => r.status), ['CANCELLED', 'PENDING', 'PENDING'])
    assert.equal(f.jobs.length, 1, 'only the retired row\'s outbox job was touched')
  })
  // a per-row read that FAILS stops the sweep too (nothing is cancelled on an unreadable switch)
  const more: SweepRow[] = ['a', 'b'].map((id, i) => ({ ...sweepBase, id: `row-${id}`, referenceId: `order-${i}`, payload: draftOf(real), status: 'PENDING' }))
  await withSweepDouble(more, async (f) => {
    let reads = 0
    const result = await f.run({ switchOn: async () => { reads += 1; if (reads >= 2) throw new Error('settings unreadable'); return false } })
    assert.deepEqual(result, { skipped: 'none', retired: 0 })
    assert.deepEqual(more.map((r) => r.status), ['PENDING', 'PENDING'])
  })
})

test('SWEEP: each attempt-state key of the compare-and-set fences on its own (a row moved on ONE key is not retired)', async () => {
  const real = realPayload()
  const staleAt = new Date(Date.now() - 2 * 3_600_000)
  const cases: Array<{ name: string; row: Partial<SweepRow>; move: Partial<SweepRow> }> = [
    { name: 'attemptRevision only', row: { status: 'PENDING' }, move: { attemptRevision: 1 } },
    { name: 'remoteAttemptedAt only', row: { status: 'PENDING' }, move: { remoteAttemptedAt: new Date() } },
    { name: 'retryCount only', row: { status: 'PENDING' }, move: { retryCount: 1 } },
    { name: 'attemptedInvoiceNumber only (the number was stamped after the read)', row: { status: 'PENDING' }, move: { attemptedInvoiceNumber: 'IMS-12345' } },
    { name: 'processingStartedAt only (a stale claim renewed / re-claimed after the read)', row: { status: 'PROCESSING', processingStartedAt: staleAt }, move: { processingStartedAt: new Date(staleAt.getTime() + 1_000) } },
  ]
  for (const c of cases) {
    const rows: SweepRow[] = [{ ...sweepBase, id: 'moved', referenceId: 'order-1', payload: draftOf(real), status: 'PENDING', ...c.row }]
    await withSweepDouble(rows, async (f) => {
      const result = await f.run({ switchOn: async () => false, afterSnapshot: (live) => { Object.assign(live[0], c.move) } })
      assert.deepEqual(result, { skipped: 'none', retired: 0 }, c.name)
      assert.notEqual(rows[0].status, 'CANCELLED', c.name)
      assert.equal(f.jobs.length, 0, `${c.name}: the outbox job is untouched`)
    })
  }
})

test('SWEEP: the switch is read AGAIN inside the cancel transaction; an ON there (or an unreadable switch) cancels no row and stops the sweep', async () => {
  const real = realPayload()
  const mk = () => ['a', 'b'].map((id, i): SweepRow => ({ ...sweepBase, id: `row-${id}`, referenceId: `order-${i}`, payload: draftOf(real), status: 'PENDING' }))
  // the pre-read says OFF for every row; the in-transaction read says ON (the flip landed in the gap)
  const flipped = mk()
  await withSweepDouble(flipped, async (f) => {
    let inTx = 0
    const result = await f.run({ switchOn: async () => false, switchOnInTx: async () => { inTx += 1; return true } })
    assert.deepEqual(result, { skipped: 'none', retired: 0 })
    assert.equal(inTx, 1, 'stops at the first ON')
    assert.deepEqual(flipped.map((r) => r.status), ['PENDING', 'PENDING'])
    assert.equal(f.jobs.length, 0)
  })
  const unreadable = mk()
  await withSweepDouble(unreadable, async (f) => {
    const result = await f.run({ switchOn: async () => false, switchOnInTx: async () => { throw new Error('settings unreadable') } })
    assert.deepEqual(result, { skipped: 'none', retired: 0 })
    assert.deepEqual(unreadable.map((r) => r.status), ['PENDING', 'PENDING'])
  })
})

test('the in-transaction switch read share-locks the setting row BEFORE it reads it, through the transaction client (source guard + double)', async () => {
  const { isParallelDraftInvoiceEnabledLocked } = await import('@/lib/domain/accounting/parallel-draft-invoice-settings')
  const calls: string[] = []
  const tx = {
    $queryRaw: async (strings: TemplateStringsArray) => { calls.push(`raw:${strings.join('?')}`); return [] },
    setting: { findMany: async () => { calls.push('findMany'); return [{ key: 'xero_parallel_draft_sales_invoices_enabled', value: 'true' }] } },
  }
  assert.equal(await isParallelDraftInvoiceEnabledLocked(tx as never), true)
  assert.equal(calls.length, 2)
  assert.match(calls[0], /FOR SHARE/)
  assert.equal(calls[1], 'findMany')
  const src = readFileSync('lib/domain/accounting/parallel-draft-invoice-settings.ts', 'utf8')
  const fn = src.slice(src.indexOf('export async function isParallelDraftInvoiceEnabledLocked'), src.indexOf('export async function readParallelDraftPrefix'))
  assert.ok(fn.indexOf('FOR SHARE') > 0 && fn.indexOf('FOR SHARE') < fn.indexOf('getSettingValues('), 'lock first, then read')
  assert.match(fn, /getSettingValues\(\[PARALLEL_DRAFT_SWITCH_KEY\], tx\)/)
  const retire = readFileSync('lib/connectors/xero/parallel-draft-retirement.ts', 'utf8')
  const txStart = retire.indexOf('db.$transaction(async (tx) => {')
  assert.ok(txStart > 0 && retire.indexOf('isParallelDraftInvoiceEnabledLocked)(tx)') > txStart && retire.indexOf('isParallelDraftInvoiceEnabledLocked)(tx)') < retire.indexOf('tx.accountingSyncLog.updateMany'), 'the locked read precedes the cancel write inside the transaction')
})

test('SWEEP: a stamped draft row whose retryCount was reset to 0 (operator Retry / follow-up revival) is retired as POSSIBLY sent, never marked abandonedBeforeRemoteCall', async () => {
  const real = realPayload()
  // As production leaves it: the row posted IMS-12345, lost the response and failed; Retry / the follow-up revival put it back to PENDING with retryCount 0.
  // The stamp stays; remoteAttemptedAt is never written for a SALES_INVOICE row.
  const rows: SweepRow[] = [
    { ...sweepBase, id: 'revived', referenceId: 'order-1', payload: draftOf(real), status: 'PENDING', attemptedInvoiceNumber: 'IMS-12345', retryCount: 0, attemptRevision: 2 },
    { ...sweepBase, id: 'never-sent', referenceId: 'order-2', payload: draftOf(real), status: 'PENDING', attemptedInvoiceNumber: null },
    { ...sweepBase, id: 'blank-stamp', referenceId: 'order-3', payload: draftOf(real), status: 'PENDING', attemptedInvoiceNumber: '  ' },
  ]
  await withSweepDouble(rows, async (f) => {
    const result = await f.run({ switchOn: async () => false })
    assert.deepEqual(result, { skipped: 'none', retired: 3 })
    assert.equal(rows[0].status, 'CANCELLED')
    assert.notEqual(rows[0].abandonedBeforeRemoteCall, true, 'a stamped row is never marked "proven never posted"')
    assert.match(String(rows[0].errorMessage), /stray DRAFT/)
    for (const r of rows.slice(1)) {
      assert.equal(r.abandonedBeforeRemoteCall, true, `${r.id}: no stamp, nothing was sent`)
      assert.doesNotMatch(String(r.errorMessage), /stray DRAFT/)
    }
  })
  // and the revived row's draft still counts for the order's next draft row (the ownership proof reads the row the way the sweep leaves it)
  const left = collectOwnDraftAttemptedNumbers([{ attemptedInvoiceNumber: 'IMS-12345', payload: draftOf(real), remoteAttemptedAt: null, retryCount: 0, status: 'CANCELLED', abandonedBeforeRemoteCall: undefined }])
  assert.deepEqual(left, ['IMS-12345'])
})
