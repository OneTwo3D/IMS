import assert from 'node:assert/strict'
import test from 'node:test'

import { classifyPreCutoffRow, preCutoffExitNote, type PreCutoffExitItem, type PreCutoffExitRow } from '../lib/domain/accounting/pre-cutoff-row-exit'
import { describeWcCouponPreCutoffRows } from '../lib/connectors/woocommerce/sync/coupon-discount-backfill'
import { PRE_CUTOFF_EXIT_CODES, runPreCutoffExitCli } from '../scripts/retire-pre-cutoff-row'

/**
 * The pre-cut-off row exit: the pure decision, the CLI gates, and the back-fill remedy wording. What the apply does to rows is
 * tests/db/pre-cutoff-row-exit.test.ts.
 *
 * Named mutations (each shown red, restored from a copy):
 *  p  evidence-ignored   a row with a document id / dispatch marker / remote attempt is eligible: the refusal arms go red
 *  q  apply-by-default   a missing --apply applies: the dry-run arm goes red
 */
const FLOOR = new Date('2026-12-01T00:00:00Z')
const NOW = new Date('2026-12-07T12:00:00Z')
const row = (over: Partial<PreCutoffExitRow> = {}): PreCutoffExitRow => ({
  connector: 'xero', type: 'SALES_INVOICE', status: 'PENDING', createdAt: new Date('2026-11-20T00:00:00Z'),
  externalTransactionId: null, createDispatchedAt: null, remoteAttemptedAt: null, settlementBasis: null, attemptRevision: 0, processingStartedAt: null, ...over,
})
const refused = (over: Partial<PreCutoffExitRow>, floor: Date | null = FLOOR) => {
  const verdict = classifyPreCutoffRow(row(over), floor, NOW)
  assert.equal(verdict.eligible, false)
  return verdict.eligible ? '' : verdict.reason
}

test('a never-sent PENDING, FAILED or stale PROCESSING row created before the cut-off is eligible', () => {
  for (const status of ['PENDING', 'FAILED', 'PROCESSING']) {
    assert.equal(classifyPreCutoffRow(row({ status, attemptRevision: status === 'PENDING' ? 0 : 2, processingStartedAt: status === 'PROCESSING' ? new Date('2026-11-25T00:00:00Z') : null }), FLOOR, NOW).eligible, true, status)
  }
  assert.equal(classifyPreCutoffRow(row({ type: 'DAILY_BATCH_REVENUE_DEFERRAL' }), FLOOR, NOW).eligible, true)
})

test('any sign it may have been sent is refused', () => {
  assert.match(refused({ externalTransactionId: 'INV-1' }), /document id/)
  assert.match(refused({ createDispatchedAt: new Date('2026-11-21T00:00:00Z') }), /dispatched/)
  assert.match(refused({ status: 'FAILED', remoteAttemptedAt: new Date('2026-11-21T00:00:00Z') }), /remote attempt/)
})

test('refused: not before the cut-off, no cut-off, terminal status, settled basis, recent claim, other connector, other destination', () => {
  assert.match(refused({ createdAt: new Date('2026-12-02T00:00:00Z') }), /live work/)
  assert.match(refused({ createdAt: FLOOR }), /live work/, 'created AT the cut-off is live')
  assert.match(refused({}, null), /no writer-side cut-off/)
  assert.match(refused({ status: 'SYNCED' }), /already SYNCED/)
  assert.match(refused({ status: 'CANCELLED' }), /already CANCELLED/)
  assert.match(refused({ settlementBasis: 'OPERATOR_ASSERTION' }), /settlement basis/)
  assert.match(refused({ status: 'PROCESSING', processingStartedAt: new Date(NOW.getTime() - 60_000) }), /recently/)
  assert.match(refused({ connector: 'quickbooks' }), /not Xero/)
  assert.match(refused({ type: 'INVOICE_PDF' }), /not judged by the Xero cut-off/)
  assert.match(refused({ type: 'TAX_RATE_SYNC' }), /not judged by the Xero cut-off/)
})

test('the note says it is an assertion, who made it and why', () => {
  const note = preCutoffExitNote('Jan', 'incumbent owns November')
  assert.match(note, /Closed by operator Jan/)
  assert.match(note, /assertion/)
  assert.match(note, /incumbent owns November/)
})

const item = (eligible: boolean, id = 'r1'): PreCutoffExitItem => ({
  id, subject: 'SALES_INVOICE SalesOrder o1', status: 'PENDING', createdAt: new Date('2026-11-20T00:00:00Z'),
  verdict: eligible ? { eligible: true, note: 'queued before the cut-off and never claimed' } : { eligible: false, reason: 'a document id is recorded against it' },
})
function harness(items: PreCutoffExitItem[]) {
  const out: string[] = []
  const err: string[] = []
  const calls = { apply: 0, input: null as { by: string; reason: string } | null }
  const run = (argv: string[]) => runPreCutoffExitCli({
    argv,
    stdout: { log: (m: string) => out.push(m) }, stderr: { error: (m: string) => err.push(m) },
    plan: async () => ({ floor: FLOOR, items }),
    apply: async (its, input) => { calls.apply += 1; calls.input = input; return its.map((i) => ({ id: i.id, result: 'closed' as const, detail: 'ok' })) },
    disconnect: async () => undefined,
  })
  return { run, out, err, calls }
}

test('a dry run is the default: it lists CLOSE / REFUSE and applies nothing', async () => {
  const h = harness([item(true), item(false, 'r2')])
  assert.equal(await h.run(['--order', 'o1']), PRE_CUTOFF_EXIT_CODES.incomplete)
  assert.equal(h.calls.apply, 0)
  const text = h.out.join('\n')
  assert.match(text, /^DRY RUN \(nothing is changed\)/)
  assert.match(text, /CLOSE\s+r1/)
  assert.match(text, /REFUSE r2/)
  assert.equal(await harness([item(true)]).run(['--row', 'r1']), PRE_CUTOFF_EXIT_CODES.ok)
})

test('--apply needs --yes, --by and --note; one selector; --yes alone is a usage error; nothing applies on a usage error', async () => {
  for (const argv of [
    ['--order', 'o1', '--apply'], ['--order', 'o1', '--apply', '--yes'], ['--order', 'o1', '--apply', '--yes', '--by', 'Jan'],
    ['--order', 'o1', '--yes'], [], ['--order', 'o1', '--row', 'r1'], ['--order'], ['--order', 'o1', '--bogus'],
  ]) {
    const h = harness([item(true)])
    assert.equal(await h.run(argv), PRE_CUTOFF_EXIT_CODES.usage, argv.join(' '))
    assert.equal(h.calls.apply, 0)
  }
})

test('--apply --yes --by --note applies the eligible rows with who and why', async () => {
  const h = harness([item(true)])
  assert.equal(await h.run(['--order', 'o1', '--apply', '--yes', '--by', 'Jan', '--note', 'incumbent owns it']), PRE_CUTOFF_EXIT_CODES.ok)
  assert.equal(h.calls.apply, 1)
  assert.deepEqual(h.calls.input, { by: 'Jan', reason: 'incumbent owns it' })
})

test('nothing matched exits 4', async () => {
  assert.equal(await harness([]).run(['--order', 'o1']), PRE_CUTOFF_EXIT_CODES.nothing)
})

test('the back-fill remedy names the live exit and the exact order, and does not send a live operator to retire:held-backlog', () => {
  const text = describeWcCouponPreCutoffRows({ invoiceRows: 1, batchRows: 0, batchRef: null, orderId: 'ord-9' })
  assert.match(text, /npm run retire:pre-cutoff-row -- --order ord-9/)
  assert.match(text, /--apply --yes/)
  assert.match(text, /Do not use `retire:held-backlog`/)
  assert.doesNotMatch(text, /once they are retired/)
})
