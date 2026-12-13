import '../helpers/xero-attested.ts'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test, { mock } from 'node:test'

import { buildParallelDraftPayload } from '@/lib/domain/accounting/parallel-draft-invoice'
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

test('the processor reads the order\'s own draft documents and the order reference, and passes them to the decision (source guard)', () => {
  const src = readFileSync('lib/connectors/xero/sync-processor.ts', 'utf8')
  assert.match(src, /type: 'SALES_INVOICE', referenceType, referenceId, externalTransactionId: \{ not: null \}/)
  assert.match(src, /draftOwnership = \{\n\s+ownDocumentIds:/)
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
function recordingClient(shadowTable: 'ok' | 'fails' = 'ok') {
  const upserts: Upsert[] = []
  const creates: Array<Record<string, unknown>> = []
  const client = {
    accountingSyncLog: {
      create: async ({ data }: { data: Record<string, unknown> }) => { creates.push(data); return { id: `row-${creates.length}`, ...data } },
      findFirst: async () => null,
      findMany: async () => [],
    },
    accountingPostingRefusal: { findUnique: async () => null },
    salesOrder: { findUnique: async () => null, findFirst: async () => null },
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

test('with the switch OFF a PENDING draft is retired (CANCELLED, job closed, one warning); a real invoice row and a switch-ON run are left alone', async () => {
  const { db } = await import('@/lib/db')
  const sweep = await import('@/lib/connectors/xero/parallel-draft-retirement')
  const real = realPayload()
  const rows = [
    { id: 'draft-fresh', referenceId: 'order-1', payload: draftOf(real), remoteAttemptedAt: null, retryCount: 0 },
    { id: 'draft-tried', referenceId: 'order-2', payload: draftOf(real), remoteAttemptedAt: new Date(), retryCount: 1 },
    { id: 'real-row', referenceId: 'order-3', payload: real, remoteAttemptedAt: null, retryCount: 0 },
  ]
  const updates: Array<{ id: string; data: Record<string, unknown> }> = []
  const jobs: Array<{ where: Record<string, unknown>; data: Record<string, unknown> }> = []
  const target = db as unknown as { accountingSyncLog: Record<string, unknown>; integrationOutbox: Record<string, unknown>; $transaction: unknown }
  const saved = { log: target.accountingSyncLog, outbox: target.integrationOutbox, tx: target.$transaction }
  const tx = {
    accountingSyncLog: { updateMany: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => { updates.push({ id: where.id, data }); return { count: where.id === 'draft-moved' ? 0 : 1 } } },
    integrationOutbox: { updateMany: async (args: { where: Record<string, unknown>; data: Record<string, unknown> }) => { jobs.push(args); return { count: 1 } } },
  }
  target.accountingSyncLog = { findMany: async () => rows }
  target.$transaction = async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx)
  try {
    sweep.resetStrandedDraftSweepThrottle()
    assert.deepEqual(await sweep.retireStrandedParallelDrafts({ switchOn: async () => true }), { skipped: 'switch-on', retired: 0 })
    assert.equal(updates.length, 0, 'switch ON: nothing is touched')
    assert.deepEqual(await sweep.retireStrandedParallelDrafts({ switchOn: async () => { throw new Error('settings unreadable') } }), { skipped: 'switch-on', retired: 0 }, 'an unreadable switch retires nothing')

    const result = await sweep.retireStrandedParallelDrafts({ switchOn: async () => false })
    assert.deepEqual(result, { skipped: 'none', retired: 2 })
    assert.deepEqual(updates.map((u) => u.id), ['draft-fresh', 'draft-tried'], 'the real invoice row is never touched')
    assert.equal(updates[0].data.status, 'CANCELLED')
    assert.equal(updates[0].data.abandonedBeforeRemoteCall, true)
    assert.match(String(updates[0].data.errorMessage), /comparison draft only/)
    assert.equal('abandonedBeforeRemoteCall' in updates[1].data, false, 'an attempted row is not claimed as never sent')
    assert.match(String(updates[1].data.errorMessage), /stray DRAFT/)
    assert.deepEqual(jobs.map((j) => j.data.status), ['SHADOWED', 'SUCCEEDED'])

    // throttled: a second tick inside the window does no work at all
    updates.length = 0
    assert.deepEqual(await sweep.retireStrandedParallelDrafts({ switchOn: async () => false }), { skipped: 'throttled', retired: 0 })
    assert.equal(updates.length, 0)
  } finally {
    target.accountingSyncLog = saved.log
    target.integrationOutbox = saved.outbox
    target.$transaction = saved.tx
    sweep.resetStrandedDraftSweepThrottle()
  }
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
