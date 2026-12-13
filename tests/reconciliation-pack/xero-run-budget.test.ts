import assert from 'node:assert/strict'
import test from 'node:test'

import { reserveSharedXeroCallsOnConnection, releaseSharedXeroCallsOnConnection, type SharedBudgetConnection } from '../../lib/connectors/xero/shared-call-budget.ts'
import { R16_XERO_REQUEST_BUDGET, XERO_REQUEST_BUDGET } from '../../lib/reconciliation-pack/constants.ts'
import { createXeroRunBudget, xeroRunRequestCap } from '../../lib/reconciliation-pack/xero-run-budget.ts'
import type { XeroGetPort } from '../../lib/reconciliation-pack/xero-source.ts'

const TENANT = 'tenant-1'
const BUCKET = '2026-12-13T10:00:00.000000'

/** A stand-in for the one `pg` connection: it keeps the day count, records every statement and its values, and can fail on a statement shape. */
function rig(options: { used?: unknown; failOn?: RegExp } = {}) {
  const statements: Array<{ sql: string; values: unknown[] }> = []
  let used = options.used ?? 0
  const client: SharedBudgetConnection = {
    async query(sql, values = []) {
      statements.push({ sql, values })
      if (options.failOn?.test(sql)) throw new Error('boom')
      if (/^SELECT COALESCE\(SUM/.test(sql)) return { rows: [{ used }] }
      if (/^\s*INSERT INTO "xero_api_call_budget"/.test(sql)) { used = Number(used) + Number(values[1]); return { rows: [{ bucket_start: BUCKET }] } }
      if (/^UPDATE "xero_api_call_budget"/.test(sql)) { used = Math.max(0, Number(used) - Number(values[2])); return { rows: [] } }
      return { rows: [] }
    },
  }
  return { client, statements, used: () => used }
}
const writes = (r: ReturnType<typeof rig>) => r.statements.filter((s) => /INSERT|UPDATE|DELETE/i.test(s.sql))

test('the run reserves the sum of the request budgets of the Xero items it selects', () => {
  assert.equal(xeroRunRequestCap(null), XERO_REQUEST_BUDGET + R16_XERO_REQUEST_BUDGET)
  assert.equal(xeroRunRequestCap(['R12']), XERO_REQUEST_BUDGET)
  assert.equal(xeroRunRequestCap(['R16', 'R1']), R16_XERO_REQUEST_BUDGET)
  assert.equal(xeroRunRequestCap(['R1', 'R9']), 0)
})

test('ENOUGH ROOM: the whole worst case is taken in one transaction, to exactly the limit, writing only the shared count', async () => {
  const r = rig({ used: 760 })
  const result = await reserveSharedXeroCallsOnConnection(r.client, TENANT, 190, { limit: 950 })
  assert.deepEqual(result, { ok: true, used: 950, limit: 950, count: 190, slot: { bucketStart: BUCKET } })
  assert.equal(r.used(), 950)
  assert.equal(r.statements[0]!.sql, 'BEGIN')
  assert.equal(r.statements.at(-1)!.sql, 'COMMIT')
  assert.ok(r.statements.some((s) => /pg_advisory_xact_lock/.test(s.sql)), 'under the same per-organisation lock the services take')
  const w = writes(r)
  assert.equal(w.length, 1)
  assert.match(w[0]!.sql, /INSERT INTO "xero_api_call_budget"/)
  assert.deepEqual(w[0]!.values, [TENANT, 190])
})

test('NOT ENOUGH ROOM: nothing is recorded, the transaction is rolled back, and the refusal names the room left', async () => {
  const r = rig({ used: 761 })
  const result = await reserveSharedXeroCallsOnConnection(r.client, TENANT, 190, { limit: 950 })
  assert.deepEqual(result, { ok: false, reason: 'budget-exhausted', used: 761, limit: 950, remaining: 189 })
  assert.equal(writes(r).length, 0)
  assert.equal(r.statements.at(-1)!.sql, 'ROLLBACK')
  assert.equal(r.used(), 761)
  const budget = createXeroRunBudget(190, { limit: 950 })
  const refusal = await budget.reserve(rig({ used: 761 }).client, TENANT)
  assert.match(refusal ?? '', /reserves its worst case of 190 Xero calls/)
  assert.match(refusal ?? '', /189 of 950 left \(761 used/)
  assert.match(refusal ?? '', /No Xero request was made/)
})

test('an UNREADABLE count (or a failed write) refuses, rolls back and records nothing', async () => {
  for (const failOn of [/^SELECT COALESCE\(SUM/, /^\s*INSERT INTO/, /pg_advisory_xact_lock/, /^COMMIT/]) {
    const r = rig({ failOn })
    const result = await reserveSharedXeroCallsOnConnection(r.client, TENANT, 40, { limit: 950 })
    assert.deepEqual(result, { ok: false, reason: 'budget-unavailable' }, String(failOn))
    assert.ok(r.statements.some((s) => s.sql === 'ROLLBACK'), String(failOn))
  }
  const garbled = rig({ used: 'x' })
  assert.deepEqual(await reserveSharedXeroCallsOnConnection(garbled.client, TENANT, 40, { limit: 950 }), { ok: false, reason: 'budget-unavailable' })
  assert.equal(writes(garbled).length, 0)
  const refusal = await createXeroRunBudget(40).reserve(rig({ failOn: /^SELECT COALESCE\(SUM/ }).client, TENANT)
  assert.match(refusal ?? '', /could not be read or reserved from/)
})

test('RUN-WIDE CAP: the shared port refuses every request past the reserved number, whatever the callers ask for', async () => {
  const budget = createXeroRunBudget(3)
  let reached = 0
  const inner: XeroGetPort = { async get() { reached += 1; return { ok: true, status: 200, body: {} } } }
  const port = budget.capPort(inner)
  const answers = []
  for (let i = 0; i < 6; i += 1) answers.push(await port.get('Invoices', { page: String(i + 1) }))
  assert.equal(reached, 3)
  assert.deepEqual(answers.map((a) => a.ok), [true, true, true, false, false, false])
})

test('the unused part of the reservation is given back, from the bucket it was taken from, and never more than was unused', async () => {
  const budget = createXeroRunBudget(190, { limit: 950 })
  const r = rig({ used: 100 })
  assert.equal(await budget.reserve(r.client, TENANT), null)
  assert.equal(r.used(), 290)
  const port = budget.capPort({ async get() { return { ok: true, status: 200, body: {} } } })
  for (let i = 0; i < 12; i += 1) await port.get('Organisation', {})
  const back = rig({ used: 290 })
  await budget.releaseUnused(async () => ({ client: back.client, close: async () => undefined }))
  const update = writes(back)[0]!
  assert.match(update.sql, /UPDATE "xero_api_call_budget"/)
  assert.deepEqual(update.values, [TENANT, BUCKET, 178])
  assert.equal(back.used(), 112)
  // a second release gives nothing back, and a run that reserved nothing releases nothing
  const again = rig()
  await budget.releaseUnused(async () => ({ client: again.client, close: async () => undefined }))
  assert.equal(again.statements.length, 0)
  await createXeroRunBudget(40).releaseUnused(async () => { throw new Error('must not open') })
  // a release that fails over-counts and does not throw
  await releaseSharedXeroCallsOnConnection(rig({ failOn: /^UPDATE/ }).client, TENANT, { bucketStart: BUCKET }, 5)
})
