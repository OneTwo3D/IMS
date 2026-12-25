import assert from 'node:assert/strict'
import test from 'node:test'
import { formatReorderSkipNote, resolveReorderCandidateFx, sanitizeErrorDetail, summariseReorderFxRun } from '@/lib/domain/manufacturing/reorder-mo-fx'
import type { ReorderMoSkip } from '@/lib/domain/manufacturing/reorder-mo-planning'

const prismaText = "\nInvalid `prisma.fxRate.findMany()` invocation:\n\n\nCan't reach database server at `10.0.0.5:5432`\n\nPlease make sure your database server is running at `10.0.0.5:5432`." + ' x'.repeat(200)

test('sanitizeErrorDetail drops the Prisma preamble, collapses whitespace and truncates', () => {
  const out = sanitizeErrorDetail(new Error(prismaText))
  assert.doesNotMatch(out, /invocation/)
  assert.doesNotMatch(out, /\n/)
  assert.ok(out.length <= 160)
  assert.match(out, /^Can't reach database server/)
  assert.equal(sanitizeErrorDetail(new Error('   ')), 'unknown error')
  assert.equal(sanitizeErrorDetail('plain'), 'plain')
})

test('a throwing resolver is a failed outcome with a sanitised detail and the raw error kept aside', async () => {
  const boom = new Error(prismaText)
  const r = await resolveReorderCandidateFx({ productId: 'p1', sku: 'A' }, async () => { throw boom })
  assert.equal(r.kind, 'failed')
  if (r.kind !== 'failed') return
  assert.equal(r.error, boom)
  assert.equal(r.skip.reason, 'fx_lookup_failed')
  assert.doesNotMatch(r.skip.detail ?? '', /invocation/)
})

test('a refusal is unavailable, a success passes the fx through', async () => {
  const refused = await resolveReorderCandidateFx({ productId: 'p1', sku: 'A' }, async () => ({ ok: false as const, error: 'No rate for EUR' }))
  assert.deepEqual(refused, { kind: 'unavailable', skip: { productId: 'p1', sku: 'A', reason: 'fx_rate_unavailable', detail: 'No rate for EUR' } })
  const ok = await resolveReorderCandidateFx({ productId: 'p1', sku: 'A' }, async () => ({ ok: true as const, rate: 1 }))
  assert.equal(ok.kind, 'ok')
})

test('every lookup throwing (stubbed resolver) fails the run with one aggregated ERROR row', async () => {
  const candidates = ['A', 'B', 'C'].map((sku) => ({ productId: `p-${sku}`, sku }))
  const failures: ReorderMoSkip[] = []
  for (const c of candidates) {
    const r = await resolveReorderCandidateFx(c, async () => { throw new Error(prismaText) })
    if (r.kind === 'failed') failures.push(r.skip)
  }
  const summary = summariseReorderFxRun({ moCount: 0, failures })
  assert.match(summary.error ?? '', /^Rate lookup failed \(Can't reach database server/)
  assert.match(summary.error ?? '', /No orders were created/)
  assert.equal(summary.failureLog?.metadata.count, 3)
  assert.deepEqual(summary.failureLog?.metadata.details, [failures[0].detail])
  assert.ok((summary.error ?? '').length < 260)
})

test('a mixed outcome that created nothing (failure plus a missing-rate skip) still fails; one that created something does not', () => {
  const failure: ReorderMoSkip = { productId: 'p1', sku: 'A', reason: 'fx_lookup_failed', detail: 'db down' }
  assert.ok(summariseReorderFxRun({ moCount: 0, failures: [failure] }).error)
  const partial = summariseReorderFxRun({ moCount: 2, failures: [failure] })
  assert.equal(partial.error, null)
  assert.ok(partial.failureLog)
  assert.deepEqual(summariseReorderFxRun({ moCount: 0, failures: [] }), { error: null, failureLog: null })
})

test('the skipped note lists products sharing a reason and detail together', () => {
  const note = formatReorderSkipNote([
    { productId: '1', sku: 'A', reason: 'fx_lookup_failed', detail: 'db down' },
    { productId: '2', sku: 'B', reason: 'fx_lookup_failed', detail: 'db down' },
    { productId: '3', sku: 'C', reason: 'no_active_bom' },
  ])
  assert.equal(note, ' (skipped 3: A, B — fx lookup failed: db down; C — no active bom)')
  assert.equal(formatReorderSkipNote([]), '')
})
