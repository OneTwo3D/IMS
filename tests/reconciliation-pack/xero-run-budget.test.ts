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

/** A bucketed stand-in for the count: statements are interpreted against per-hour buckets, and the hour of "now" follows a fake clock. */
function bucketRig(clock: { t: number }, initial: Record<string, number> = {}) {
  const buckets = new Map<string, number>(Object.entries(initial))
  const hour = (): string => `${new Date(Math.floor(clock.t / 3_600_000) * 3_600_000).toISOString().slice(0, 19)}.000000`
  const client: SharedBudgetConnection = {
    async query(sql, values = []) {
      if (/^SELECT COALESCE\(SUM/.test(sql)) return { rows: [{ used: [...buckets.values()].reduce((a, b) => a + b, 0) }] }
      if (/^\s*INSERT INTO "xero_api_call_budget"/.test(sql)) {
        const key = hour()
        buckets.set(key, (buckets.get(key) ?? 0) + Number(values[1]))
        return { rows: [{ bucket_start: key }] }
      }
      if (/^UPDATE "xero_api_call_budget" SET "used" = "used" - /.test(sql)) {
        const key = String(values[1]); const n = Number(values[2])
        if ((buckets.get(key) ?? 0) < n) return { rows: [] }
        buckets.set(key, (buckets.get(key) ?? 0) - n)
        return { rows: [{ ok: 1 }] }
      }
      if (/^UPDATE "xero_api_call_budget" SET "used" = GREATEST/.test(sql)) {
        const key = String(values[1]); buckets.set(key, Math.max(0, (buckets.get(key) ?? 0) - Number(values[2])))
        return { rows: [] }
      }
      return { rows: [] }
    },
  }
  const open = async () => ({ client, close: async () => undefined })
  return { client, open, buckets }
}

test('THE HOUR CHANGES MID-RUN: every request is counted in the hour it was sent in, the unused remainder is released from where it sits, and the total never under-counts', async () => {
  const H = 3_600_000
  const clock = { t: Date.UTC(2026, 11, 13, 10, 50) }
  const r = bucketRig(clock)
  const budget = createXeroRunBudget(10, { limit: 950, now: () => new Date(clock.t), open: r.open })
  assert.equal(await budget.reserve(r.client, TENANT), null)
  const sentPerHour = new Map<string, number>()
  const port = budget.capPort({ async get() { const k = `${new Date(Math.floor(clock.t / H) * H).toISOString().slice(0, 19)}.000000`; sentPerHour.set(k, (sentPerHour.get(k) ?? 0) + 1); return { ok: true, status: 200, body: {} } } })
  for (const [at, n] of [[10 * 60 + 50, 2], [11 * 60 + 5, 3], [13 * 60 + 1, 2]] as const) {
    clock.t = Date.UTC(2026, 11, 13, 0, 0) + at * 60_000
    for (let i = 0; i < n; i += 1) assert.equal((await port.get('Invoices', {})).ok, true)
    // the total never under-counts while the run is in flight: what is counted covers everything sent plus everything still held
    assert.equal([...r.buckets.values()].reduce((a, b) => a + b, 0), 10)
  }
  // sent: 2 at 10:00, 3 at 11:00, 2 at 13:00; the 3 unsent are held in the LAST hour (13:00)
  assert.deepEqual(Object.fromEntries(sentPerHour), { '2026-12-13T10:00:00.000000': 2, '2026-12-13T11:00:00.000000': 3, '2026-12-13T13:00:00.000000': 2 })
  assert.equal(r.buckets.get('2026-12-13T10:00:00.000000'), 2)
  assert.equal(r.buckets.get('2026-12-13T11:00:00.000000'), 3)
  assert.equal(r.buckets.get('2026-12-13T13:00:00.000000'), 5, '2 sent plus the 3 still held')
  await budget.releaseUnused(r.open)
  assert.deepEqual(Object.fromEntries(r.buckets), { '2026-12-13T10:00:00.000000': 2, '2026-12-13T11:00:00.000000': 3, '2026-12-13T13:00:00.000000': 2 }, 'each bucket equals what was sent in that hour; nothing released into the wrong bucket')
})

test('one hour boundary crossed: the remainder moves once; a failed move sends nothing more', async () => {
  const clock = { t: Date.UTC(2026, 11, 13, 10, 59) }
  const r = bucketRig(clock)
  const budget = createXeroRunBudget(4, { now: () => new Date(clock.t), open: r.open })
  await budget.reserve(r.client, TENANT)
  let reached = 0
  const port = budget.capPort({ async get() { reached += 1; return { ok: true, status: 200, body: {} } } })
  await port.get('Organisation', {})
  clock.t = Date.UTC(2026, 11, 13, 11, 0, 1)
  await port.get('Organisation', {}); await port.get('Organisation', {})
  assert.deepEqual(Object.fromEntries(r.buckets), { '2026-12-13T10:00:00.000000': 1, '2026-12-13T11:00:00.000000': 3 })
  // a move that cannot be made refuses the request
  const broken = createXeroRunBudget(4, { now: () => new Date(clock.t), open: async () => { throw new Error('down') } })
  clock.t = Date.UTC(2026, 11, 13, 10, 59)
  const r2 = bucketRig(clock)
  await broken.reserve(r2.client, TENANT)
  let before = 0
  const p2 = broken.capPort({ async get() { before += 1; return { ok: true, status: 200, body: {} } } })
  clock.t = Date.UTC(2026, 11, 13, 12, 0, 1)
  assert.equal((await p2.get('Organisation', {})).ok, false)
  assert.equal(before, 0)
  assert.equal(reached, 3)
})

test('CLOCK SKEW AT THE HOUR EDGE: the hold is moved early, so a request the database already counts in the next hour is never counted in the old one', async () => {
  // The database clock is 5 s ahead of the application clock; the application still reads 10:59:57 when the database reads 11:00:02.
  const db = { t: Date.UTC(2026, 11, 13, 10, 59, 0) }
  const app = { t: db.t }
  const r = bucketRig(db)
  const budget = createXeroRunBudget(4, { now: () => new Date(app.t), open: r.open })
  await budget.reserve(r.client, TENANT)
  const port = budget.capPort({ async get() { return { ok: true, status: 200, body: {} } } })
  await port.get('Organisation', {})
  db.t = Date.UTC(2026, 11, 13, 11, 0, 2)
  app.t = db.t - 5_000
  await port.get('Organisation', {})
  assert.deepEqual(Object.fromEntries(r.buckets), { '2026-12-13T10:00:00.000000': 1, '2026-12-13T11:00:00.000000': 3 }, 'the second request and the remainder sit in the database current hour')
})

test('a give-back that starts while the hold is being moved waits for the move and reports the bucket the hold ended up in', async () => {
  const clock = { t: Date.UTC(2026, 11, 13, 10, 59) }
  const r = bucketRig(clock)
  let openGate: () => void = () => undefined
  const gate = new Promise<void>((resolve) => { openGate = resolve })
  const slowOpen = async () => { await gate; return r.open() }
  const budget = createXeroRunBudget(4, { now: () => new Date(clock.t), open: slowOpen })
  await budget.reserve(r.client, TENANT)
  const port = budget.capPort({ async get() { return { ok: true, status: 200, body: {} } } })
  clock.t = Date.UTC(2026, 11, 13, 11, 0, 1)
  const request = port.get('Organisation', {}) // the move is now waiting on its connection
  const release = budget.releaseUnused(r.open)
  openGate()
  await request
  const report = await release
  assert.equal(report?.bucketStart, '2026-12-13T11:00:00.000000', 'the NEW bucket is named, not the old one')
  assert.equal(report?.count, 3)
  assert.deepEqual(Object.fromEntries(r.buckets), { '2026-12-13T10:00:00.000000': 0, '2026-12-13T11:00:00.000000': 1 })
})
