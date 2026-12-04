import assert from 'node:assert/strict'
import test from 'node:test'
import { lookupAbsenceByXeroInvoiceNumber } from '@/lib/connectors/accounting-absence-lookup'
import { lookupXeroInvoiceNumberClaim } from '@/lib/connectors/xero/invoice-number-claim'
import { lookupXeroInvoicesByReference } from '@/lib/connectors/xero/invoice-reference-claim'
import { describeLedgerStanding } from '@/lib/domain/accounting/ledger-standing-display'
import { ledgerStanding } from '@/lib/domain/accounting/ledger-standing'
import {
  assessVerifyAbsentRow,
  classifyAbsenceAnswer,
  type AbsenceAnswer,
  type VerifyAbsentRowFacts,
} from '@/lib/domain/accounting/verify-absent'
import { verifyAbsentInAccountingSystem, type VerifyAbsentDeps } from '@/lib/domain/accounting/verify-absent-service'

/**
 * Verify absent in the accounting system: the DECISION (each connector answer -> the basis or a named refusal), the connector arm with a mock
 * transport, and the flow's pre-transaction refusals. The compare-and-swap and the delete guard run against a real database in
 * tests/db/verify-absent.test.ts. No network anywhere.
 */

const TENANT = 'tenant-aaaa'
const PROVENANCE = `xero:${TENANT}`

function facts(over: Partial<VerifyAbsentRowFacts> = {}): VerifyAbsentRowFacts {
  return {
    id: 'row-1',
    connector: 'xero',
    type: 'SALES_INVOICE',
    status: 'CANCELLED',
    referenceType: 'SalesOrder',
    referenceId: 'order-1',
    externalTransactionId: null,
    settlementBasis: 'OPERATOR_ASSERTION',
    abandonedBeforeRemoteCall: null,
    attemptRevision: 2,
    payload: { invoiceNumber: 'INV-1001', reference: 'SO-77', _connectionProvenance: PROVENANCE },
    connectionProvenance: PROVENANCE,
    backReferenceEvidenceCompactedAt: null,
    ...over,
  }
}

// ---------------------------------------------------------------------------------------------------------------------------------
// 1. Eligibility: decided on the row alone.
// ---------------------------------------------------------------------------------------------------------------------------------

test('eligible: an operator-asserted NOT_POSTED sales invoice row, and a cancelled row retired with no proof', () => {
  const asserted = assessVerifyAbsentRow(facts())
  assert.equal(asserted.ok, true)
  if (asserted.ok) {
    assert.deepEqual(asserted.query, { documentKind: 'SALES_INVOICE', documentNumber: 'INV-1001', reference: 'SO-77' })
    assert.equal(asserted.expectedProvenance, PROVENANCE)
    assert.equal(asserted.priorStanding, 'ASSERTED_NOT_POSTED')
  }
  const unknown = assessVerifyAbsentRow(facts({ settlementBasis: null }))
  assert.equal(unknown.ok, true)
  if (unknown.ok) assert.equal(unknown.priorStanding, 'UNKNOWN')
})

const REFUSED_ROWS: Array<[string, Partial<VerifyAbsentRowFacts>, string]> = [
  ['a daily batch row', { type: 'DAILY_BATCH_REVENUE_DEFERRAL' }, 'DAILY_BATCH_NOT_LOOKUPABLE'],
  ['an invoice UPDATE row', { type: 'SALES_INVOICE_UPDATE' }, 'NOT_SALES_INVOICE'],
  ['a payment row', { type: 'INVOICE_PAYMENT' }, 'NOT_SALES_INVOICE'],
  ['a FAILED row', { status: 'FAILED', settlementBasis: null }, 'NOT_CANCELLED'],
  ['a PROCESSING row', { status: 'PROCESSING', settlementBasis: null }, 'NOT_CANCELLED'],
  ['a SYNCED row', { status: 'SYNCED', settlementBasis: null }, 'NOT_CANCELLED'],
  ['a row that names a document', { externalTransactionId: 'DOC-1' }, 'NAMES_A_DOCUMENT'],
  ['a row already proven pre-call', { settlementBasis: null, abandonedBeforeRemoteCall: true }, 'ALREADY_PROVEN'],
  ['a row already verified absent', { settlementBasis: 'VERIFIED_ABSENT' }, 'ALREADY_PROVEN'],
  ['a shadow (HELD_SHADOW)', { settlementBasis: 'HELD_SHADOW' }, 'NOT_UNPROVEN'],
  ['an unrecognised basis', { settlementBasis: 'SOMETHING_NEWER' }, 'NOT_UNPROVEN'],
  ['a payload with no invoice number', { payload: { _connectionProvenance: PROVENANCE } }, 'NO_DOCUMENT_NUMBER'],
  ['an emptied (compacted) payload', { payload: {} }, 'NO_DOCUMENT_NUMBER'],
  ['a payload with no order reference', { payload: { invoiceNumber: 'INV-1', _connectionProvenance: PROVENANCE } }, 'NO_DOCUMENT_NUMBER'],
  ['a blank invoice number', { payload: { invoiceNumber: '   ', reference: 'SO-77', _connectionProvenance: PROVENANCE } }, 'NO_DOCUMENT_NUMBER'],
  ['a payload that records no organisation', { payload: { invoiceNumber: 'INV-1', reference: 'SO-77' }, connectionProvenance: null }, 'ORIGIN_UNKNOWN'],
  ['a row raised while disconnected', { payload: { invoiceNumber: 'INV-1', reference: 'SO-77', _connectionProvenance: '!disconnected' }, connectionProvenance: '!disconnected' }, 'ORIGIN_UNKNOWN'],
  ['a row whose payload and column name different organisations', { connectionProvenance: 'xero:other' }, 'ORIGIN_UNKNOWN'],
]
for (const [name, over, code] of REFUSED_ROWS) {
  test(`refused on the row alone: ${name} -> ${code}`, () => {
    const result = assessVerifyAbsentRow(facts(over))
    assert.equal(result.ok, false)
    if (!result.ok) assert.equal(result.code, code)
  })
}

// ---------------------------------------------------------------------------------------------------------------------------------
// 2. Classification: each connector answer -> the basis or a refusal.
// ---------------------------------------------------------------------------------------------------------------------------------

const ctx = { connector: 'xero', expectedProvenance: PROVENANCE, documentNumber: 'INV-1001' }

test('a definitive empty answer from the row\'s own organisation is VERIFIED_ABSENT', () => {
  const verdict = classifyAbsenceAnswer({ kind: 'ABSENT', tenantId: TENANT, connectionGeneration: 'g1' }, ctx)
  assert.deepEqual(verdict, { outcome: 'VERIFIED_ABSENT', tenantId: TENANT, connectionGeneration: 'g1' })
})

test('an UNANSWERED question is never absent (error, timeout, auth, unaskable)', () => {
  for (const answer of [
    { kind: 'UNANSWERED', reason: 'HTTP 500' },
    { kind: 'UNANSWERED', reason: 'the request timed out' },
    { kind: 'UNANSWERED', reason: 'Xero is not connected' },
    { kind: 'UNANSWERED', reason: 'contains a comma', unaskable: true },
  ] as AbsenceAnswer[]) {
    const verdict = classifyAbsenceAnswer(answer, ctx)
    assert.equal(verdict.outcome, 'REFUSED')
    if (verdict.outcome === 'REFUSED') {
      assert.equal(verdict.refusal.code, 'LEDGER_UNANSWERED')
      assert.equal(verdict.ledgerAnswered, false)
    }
  }
})

test('ANY found document is NOT absent, whatever its status; VOIDED and DELETED are named', () => {
  for (const status of ['AUTHORISED', 'PAID', 'DRAFT', 'SUBMITTED', 'VOIDED', 'DELETED', 'voided']) {
    const verdict = classifyAbsenceAnswer({ kind: 'FOUND', tenantId: TENANT, documents: [{ id: 'i-1', number: 'INV-1001', status }] }, ctx)
    assert.equal(verdict.outcome, 'REFUSED', status)
    if (verdict.outcome === 'REFUSED') {
      assert.equal(verdict.refusal.code, 'LEDGER_HOLDS_DOCUMENT')
      assert.equal(verdict.ledgerAnswered, true)
      assert.match(verdict.refusal.error, new RegExp(status))
      if (['voided', 'deleted'].includes(status.toLowerCase())) assert.match(verdict.refusal.error, /VOIDED or DELETED/)
      else assert.doesNotMatch(verdict.refusal.error, /VOIDED or DELETED/)
    }
  }
})

test('a FOUND answer listing nothing is inconsistent, not an empty ledger', () => {
  const verdict = classifyAbsenceAnswer({ kind: 'FOUND', tenantId: TENANT, documents: [] }, ctx)
  assert.equal(verdict.outcome, 'REFUSED')
  if (verdict.outcome === 'REFUSED') assert.equal(verdict.refusal.code, 'LEDGER_UNANSWERED')
})

test('an empty answer from a DIFFERENT organisation (or one that cannot be identified) proves nothing', () => {
  for (const tenantId of ['tenant-bbbb', '', '   ']) {
    const verdict = classifyAbsenceAnswer({ kind: 'ABSENT', tenantId, connectionGeneration: null }, ctx)
    assert.equal(verdict.outcome, 'REFUSED', JSON.stringify(tenantId))
    if (verdict.outcome === 'REFUSED') assert.equal(verdict.refusal.code, 'WRONG_ORGANISATION')
  }
  // and a found document in the wrong organisation is not reported as a fact about this row either
  const found = classifyAbsenceAnswer({ kind: 'FOUND', tenantId: 'tenant-bbbb', documents: [{ id: 'i', number: 'INV-1001', status: 'AUTHORISED' }] }, ctx)
  assert.equal(found.outcome === 'REFUSED' && found.refusal.code, 'WRONG_ORGANISATION')
})

test('the stamp is read by the ledger-standing module as PROVEN_NOT_POSTED, and is displayed as verified absent', () => {
  const stamped = { status: 'CANCELLED', externalTransactionId: null, abandonedBeforeRemoteCall: null, settlementBasis: 'VERIFIED_ABSENT' }
  assert.equal(ledgerStanding(stamped), 'PROVEN_NOT_POSTED')
  const display = describeLedgerStanding(stamped)
  assert.equal(display.cause, 'VERIFIED_ABSENT')
  assert.equal(display.label, 'verified absent')
  assert.doesNotMatch(display.detail, /never sent/i)
})

// ---------------------------------------------------------------------------------------------------------------------------------
// 3. The connector arm (Xero), mock transport: every shape of response.
// ---------------------------------------------------------------------------------------------------------------------------------

type Reply = { ok: boolean; status: number; data?: unknown; error?: string; tenantId?: string; connectionGeneration?: string | null }
const EMPTY_REF: Reply = { ok: true, status: 200, data: { Invoices: [] }, tenantId: TENANT }
function arm(reply: Reply | (() => never), number = 'INV-1001', refReply: Reply = EMPTY_REF, reference = 'SO-77') {
  const seen: string[] = []
  const get = async (path: string) => {
    seen.push(path)
    // The reference lookup is the one that carries a where clause; the number lookup is the first request.
    if (path.includes('where=')) return refReply
    if (typeof reply === 'function') return reply()
    return reply
  }
  const run = () => lookupAbsenceByXeroInvoiceNumber(
    { documentKind: 'SALES_INVOICE', documentNumber: number, reference },
    { get: get as never },
    lookupXeroInvoiceNumberClaim,
    lookupXeroInvoicesByReference,
  )
  return { seen, run }
}
const inv = (over: Record<string, unknown> = {}) => ({ InvoiceID: 'id-1', InvoiceNumber: 'INV-1001', Type: 'ACCREC', Status: 'AUTHORISED', ...over })

test('Xero arm: {"Invoices":[]} with a tenant is ABSENT, and the request is the exact-number paged GET', async () => {
  const { seen, run } = arm({ ok: true, status: 200, data: { Invoices: [] }, tenantId: TENANT, connectionGeneration: 'g7' })
  assert.deepEqual(await run(), { kind: 'ABSENT', tenantId: TENANT, connectionGeneration: 'g7' })
  assert.equal(seen.length, 2, 'the number lookup, then the reference lookup')
  assert.match(seen[0], /^Invoices\?InvoiceNumbers=INV-1001&Statuses=DRAFT,SUBMITTED,AUTHORISED,PAID,VOIDED,DELETED&page=1&pageSize=\d+$/, 'every status is named, DELETED included, so the answer does not rest on a default filter')
})

test('Xero arm: the reference lookup names ACCREC, the exact reference and all six statuses', async () => {
  const { seen, run } = arm({ ok: true, status: 200, data: { Invoices: [] }, tenantId: TENANT })
  await run()
  assert.equal(decodeURIComponent(seen[1]), 'Invoices?where=Type=="ACCREC"&&Reference=="SO-77"&Statuses=DRAFT,SUBMITTED,AUTHORISED,PAID,VOIDED,DELETED&page=1&pageSize=100')
})

test('Xero arm: an invoice found by REFERENCE under ANOTHER number is FOUND, naming that number (hand post / renumbered)', async () => {
  const answer = await arm({ ok: true, status: 200, data: { Invoices: [] }, tenantId: TENANT }, 'INV-1001',
    { ok: true, status: 200, data: { Invoices: [inv({ InvoiceNumber: 'INV-XERO-0042', Reference: 'SO-77', Status: 'PAID' })] }, tenantId: TENANT }).run()
  assert.equal(answer.kind, 'FOUND')
  if (answer.kind === 'FOUND') assert.deepEqual(answer.documents, [{ id: 'id-1', number: 'INV-XERO-0042', status: 'PAID' }])
})

test('Xero arm: reference lookup empty (with the number lookup empty) is ABSENT; error / no organisation / full page / stray document / other organisation are UNANSWERED', async () => {
  assert.equal((await arm({ ok: true, status: 200, data: { Invoices: [] }, tenantId: TENANT }).run()).kind, 'ABSENT')
  const bad: Array<[string, Reply]> = [
    ['error', { ok: false, status: 500, error: 'boom' }],
    ['no organisation', { ok: true, status: 200, data: { Invoices: [] } }],
    ['no Invoices array', { ok: true, status: 200, data: {}, tenantId: TENANT }],
    ['multi-page', { ok: true, status: 200, data: { Invoices: [], pagination: { pageCount: 3 } }, tenantId: TENANT }],
    ['full page', { ok: true, status: 200, data: { Invoices: Array.from({ length: 100 }, (_, i) => inv({ InvoiceID: `r-${i}`, Reference: 'SO-77' })) }, tenantId: TENANT }],
    ['stray document (filter not honoured)', { ok: true, status: 200, data: { Invoices: [inv({ Reference: 'SO-OTHER' })] }, tenantId: TENANT }],
    ['other organisation', { ok: true, status: 200, data: { Invoices: [] }, tenantId: 'tenant-bbbb' }],
  ]
  for (const [label, ref] of bad) {
    const answer = await arm({ ok: true, status: 200, data: { Invoices: [] }, tenantId: TENANT }, 'INV-1001', ref).run()
    assert.equal(answer.kind, 'UNANSWERED', label)
  }
})

test('Xero arm: a reference that would break the where clause is refused (unaskable) and the clause is never sent', async () => {
  for (const reference of ['SO"1', 'SO\\1', 'SO\n1']) {
    const { seen, run } = arm({ ok: true, status: 200, data: { Invoices: [] }, tenantId: TENANT }, 'INV-1001', EMPTY_REF, reference)
    const answer = await run()
    assert.equal(answer.kind, 'UNANSWERED', reference)
    assert.equal(answer.kind === 'UNANSWERED' && answer.unaskable, true)
    assert.equal(seen.filter((p) => p.includes('where=')).length, 0)
  }
})

test('Xero arm: a held number is FOUND in any status (voided and deleted included)', async () => {
  for (const status of ['AUTHORISED', 'VOIDED', 'DELETED']) {
    const answer = await arm({ ok: true, status: 200, data: { Invoices: [inv({ Status: status })] }, tenantId: TENANT }).run()
    assert.equal(answer.kind, 'FOUND', status)
    if (answer.kind === 'FOUND') assert.deepEqual(answer.documents, [{ id: 'id-1', number: 'INV-1001', status }])
  }
})

test('Xero arm: errors, timeouts, auth failures and a throwing transport are UNANSWERED', async () => {
  for (const reply of [
    { ok: false, status: 500, error: 'boom' },
    { ok: false, status: 401, error: 'unauthorised' },
    { ok: false, status: 0, error: 'Xero is not connected' },
    { ok: false, status: 429, error: 'rate limited' },
  ] as Reply[]) {
    assert.equal((await arm(reply).run()).kind, 'UNANSWERED', JSON.stringify(reply))
  }
  const thrown = await arm((() => { throw new Error('socket hang up') }) as () => never).run()
  assert.equal(thrown.kind, 'UNANSWERED')
})

test('Xero arm: a response with no Invoices array, or no organisation, is UNANSWERED - never empty', async () => {
  assert.equal((await arm({ ok: true, status: 200, data: {}, tenantId: TENANT }).run()).kind, 'UNANSWERED')
  assert.equal((await arm({ ok: true, status: 200, data: undefined, tenantId: TENANT }).run()).kind, 'UNANSWERED')
  assert.equal((await arm({ ok: true, status: 200, data: { Invoices: [] } }).run()).kind, 'UNANSWERED')
})

test('Xero arm: a full page, or a multi-page answer, cannot prove it saw everything -> UNANSWERED', async () => {
  const full = Array.from({ length: 100 }, (_, i) => inv({ InvoiceID: `id-${i}` }))
  assert.equal((await arm({ ok: true, status: 200, data: { Invoices: full }, tenantId: TENANT }).run()).kind, 'UNANSWERED')
  assert.equal((await arm({ ok: true, status: 200, data: { Invoices: [], pagination: { pageCount: 2 } }, tenantId: TENANT }).run()).kind, 'UNANSWERED')
})

test('Xero arm: documents under a DIFFERENT number mean the filter was not honoured -> UNANSWERED (not an empty answer)', async () => {
  const answer = await arm({ ok: true, status: 200, data: { Invoices: [inv({ InvoiceNumber: 'INV-9999' })] }, tenantId: TENANT }).run()
  assert.equal(answer.kind, 'UNANSWERED')
})

test('Xero arm: a supplier bill sharing the number is not a claim on the invoice sequence -> ABSENT', async () => {
  const answer = await arm({ ok: true, status: 200, data: { Invoices: [inv({ Type: 'ACCPAY' })] }, tenantId: TENANT }).run()
  assert.equal(answer.kind, 'ABSENT')
})

test('Xero arm: a number containing a comma cannot be asked precisely -> UNANSWERED, unaskable, and nothing is sent', async () => {
  const { seen, run } = arm({ ok: true, status: 200, data: { Invoices: [] }, tenantId: TENANT }, 'A,1')
  const answer = await run()
  assert.equal(answer.kind, 'UNANSWERED')
  assert.equal(answer.kind === 'UNANSWERED' && answer.unaskable, true)
  assert.equal(seen.length, 0)
})

test('Xero arm: a document with no id is UNANSWERED', async () => {
  const answer = await arm({ ok: true, status: 200, data: { Invoices: [inv({ InvoiceID: undefined })] }, tenantId: TENANT }).run()
  assert.equal(answer.kind, 'UNANSWERED')
})

// ---------------------------------------------------------------------------------------------------------------------------------
// 4. The flow's refusals before any transaction: the gate, the lookup, the classification. A $transaction here would be a bug.
// ---------------------------------------------------------------------------------------------------------------------------------

function flowDeps(over: Partial<VerifyAbsentDeps> & { row?: Partial<VerifyAbsentRowFacts> | null; answer?: AbsenceAnswer | (() => never) }) {
  const calls = { lookup: 0, gate: 0, audit: 0, auditRefused: 0, transaction: 0 }
  const row = over.row === null ? null : { ...facts(over.row ?? {}), errorMessage: 'settled' }
  const deps: VerifyAbsentDeps = {
    client: {
      accountingSyncLog: { findUnique: (async () => row) as never, findMany: (async () => []) as never },
      accountingPostingRefusal: { findFirst: (async () => (over as { handPosted?: boolean }).handPosted ? { id: 'r' } : null) as never },
      $transaction: (async () => { calls.transaction += 1; throw new Error('no transaction expected') }) as never,
    },
    lookup: over.lookup ?? (async () => {
      calls.lookup += 1
      if (typeof over.answer === 'function') return over.answer()
      return over.answer ?? { kind: 'ABSENT', tenantId: TENANT, connectionGeneration: null }
    }),
    readGate: over.readGate ?? (async () => { calls.gate += 1; return null }),
    audit: over.audit ?? (async () => { calls.audit += 1 }),
    auditRefused: over.auditRefused ?? (async () => { calls.auditRefused += 1 }),
  }
  return { deps, calls }
}
const input = { syncLogId: 'row-1', userId: 'u-1', actorLabel: 'Alice' }

test('flow: a row that is gone refuses ROW_MISSING', async () => {
  const { deps, calls } = flowDeps({ row: null })
  const result = await verifyAbsentInAccountingSystem(input, deps)
  assert.equal(result.ok === false && result.code, 'ROW_MISSING')
  assert.equal(calls.lookup, 0)
})

test('flow: an ineligible row never reaches the gate or the ledger', async () => {
  const { deps, calls } = flowDeps({ row: { type: 'DAILY_BATCH_GROUP_B' } })
  const result = await verifyAbsentInAccountingSystem(input, deps)
  assert.equal(result.ok === false && result.code, 'DAILY_BATCH_NOT_LOOKUPABLE')
  assert.deepEqual([calls.gate, calls.lookup], [0, 0])
})

test('flow: the read gate refuses BEFORE any vendor call (switchover-time feature)', async () => {
  const { deps, calls } = flowDeps({ readGate: async () => 'Reading from the accounting system is not permitted yet' })
  const result = await verifyAbsentInAccountingSystem(input, deps)
  assert.equal(result.ok === false && result.code, 'READS_NOT_PERMITTED')
  assert.equal(calls.lookup, 0, 'no lookup was made')
  assert.equal(calls.transaction, 0)
})

test('flow: a throwing lookup is an unanswered question, and nothing is recorded', async () => {
  const { deps, calls } = flowDeps({ answer: (() => { throw new Error('ECONNRESET') }) as () => never })
  const result = await verifyAbsentInAccountingSystem(input, deps)
  assert.equal(result.ok === false && result.code, 'LEDGER_UNANSWERED')
  assert.equal(calls.transaction, 0)
  assert.equal(calls.auditRefused, 0, 'a lookup that did not answer is not a ledger answer worth a log entry')
})

test('flow: a FOUND document refuses, is logged as the ledger\'s answer, and records nothing', async () => {
  const { deps, calls } = flowDeps({ answer: { kind: 'FOUND', tenantId: TENANT, documents: [{ id: 'i', number: 'INV-1001', status: 'VOIDED' }] } })
  const result = await verifyAbsentInAccountingSystem(input, deps)
  assert.equal(result.ok === false && result.code, 'LEDGER_HOLDS_DOCUMENT')
  assert.equal(calls.auditRefused, 1)
  assert.equal(calls.transaction, 0)
})

test('flow: the wrong organisation refuses before anything is recorded', async () => {
  const { deps, calls } = flowDeps({ answer: { kind: 'ABSENT', tenantId: 'tenant-bbbb', connectionGeneration: null } })
  const result = await verifyAbsentInAccountingSystem(input, deps)
  assert.equal(result.ok === false && result.code, 'WRONG_ORGANISATION')
  assert.equal(calls.transaction, 0)
})

// ---------------------------------------------------------------------------------------------------------------------------------
// 5. Review r1: a hand-posted invoice, and a request that may still be landing.
// ---------------------------------------------------------------------------------------------------------------------------------

test('flow: an order with a hand-posted / suppressed / claimed SALES_INVOICE posting refusal is refused BEFORE the gate or the ledger', async () => {
  const { deps, calls } = flowDeps({ handPosted: true } as never)
  const result = await verifyAbsentInAccountingSystem(input, deps)
  assert.equal(result.ok === false && result.code, 'HAND_POST_RECORDED')
  assert.deepEqual([calls.gate, calls.lookup, calls.transaction], [0, 0, 0])
})

test('the hand-post predicate, evaluated against refusal rows: blocks handled / suppressed / claimed / OUTSTANDING on this order only; a queued-resolved or other-order row does not', async () => {
  const { handPostedSalesInvoiceRefusalWhere } = await import('@/lib/domain/accounting/verify-absent')
  const { matchesWhere } = await import('@/tests/helpers/shopping-sync-log-fake')
  const where = handPostedSalesInvoiceRefusalWhere('order-1') as unknown as Record<string, unknown>
  const base = { type: 'SALES_INVOICE', referenceType: 'SalesOrder', referenceId: 'order-1', resolution: null, resolvedAt: null, suppressedAt: null, handPostClaimedAt: null }
  const at = new Date()
  const blocks: Array<[string, Record<string, unknown>]> = [
    ['outstanding', {}],
    ['handled manually', { resolution: 'handled_manually', resolvedAt: at }],
    ['suppressed', { resolvedAt: at, suppressedAt: at }],
    ['claimed', { resolvedAt: at, handPostClaimedAt: at }],
    ['an update row, outstanding', { type: 'SALES_INVOICE_UPDATE' }],
  ]
  for (const [label, over] of blocks) assert.equal(matchesWhere({ ...base, ...over }, where), true, label)
  const passes: Array<[string, Record<string, unknown>]> = [
    ['resolved queued', { resolution: 'queued', resolvedAt: at }],
    ['another order', { referenceId: 'order-2', resolution: 'handled_manually', resolvedAt: at }],
    ['another type', { type: 'INVOICE_PAYMENT' }],
    ['another reference type', { referenceType: 'PurchaseOrder' }],
  ]
  for (const [label, over] of passes) assert.equal(matchesWhere({ ...base, ...over }, where), false, label)
})

test('flow: with NO refusal on the order, verify proceeds past the hand-post check (to the gate and the ledger)', async () => {
  const { deps, calls } = flowDeps({ readGate: async () => 'stop here' })
  const result = await verifyAbsentInAccountingSystem(input, deps)
  assert.equal(result.ok === false && result.code, 'READS_NOT_PERMITTED')
  assert.equal(calls.transaction, 0)
})

test('in flight: a request attempted within one claim lease plus the margin refuses with a retry time; past it, it passes', () => {
  const now = new Date('2026-12-04T12:00:00Z')
  const ago = (ms: number) => new Date(now.getTime() - ms)
  for (const field of ['remoteAttemptedAt', 'attemptedInvoiceNumberAt'] as const) {
    const recent = assessVerifyAbsentRow(facts({ [field]: ago(60_000) }), now)
    assert.equal(recent.ok === false && recent.code, 'POSSIBLY_IN_FLIGHT', field)
    if (!recent.ok) assert.match(recent.error, /Try again after 2026-12-04T12:19:00\.000Z/)
    const edge = assessVerifyAbsentRow(facts({ [field]: ago(1_199_000) }), now)
    assert.equal(edge.ok === false && edge.code, 'POSSIBLY_IN_FLIGHT', `${field} just inside the window`)
    const old = assessVerifyAbsentRow(facts({ [field]: ago(1_200_001) }), now)
    assert.equal(old.ok, true, `${field} past the window`)
  }
  assert.equal(assessVerifyAbsentRow(facts({ remoteAttemptedAt: null, attemptedInvoiceNumberAt: null }), now).ok, true)
})

test('the mark-handled wording for a verified-absent row does not say never sent', async () => {
  const { describeSyncRowStanding } = await import('@/lib/domain/accounting/posting-mark-handled')
  const text = describeSyncRowStanding({ status: 'CANCELLED', externalTransactionId: null, abandonedBeforeRemoteCall: null, settlementBasis: 'VERIFIED_ABSENT' })
  assert.match(text, /verified absent/)
  assert.doesNotMatch(text, /never sent/)
})
