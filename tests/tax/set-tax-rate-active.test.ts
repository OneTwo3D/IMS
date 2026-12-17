import assert from 'node:assert/strict'
import test from 'node:test'

import { parseSetActiveArgs, renderSetActiveResult } from '../../lib/tax/set-tax-rate-active-cli.ts'
import { applySetTaxRateActive, previewSetTaxRateActive } from '../../lib/tax/set-tax-rate-active.ts'

/** The operator switch-on of an inactive tax rate: same locks and steps as updateTaxRate's `active` edit, an activity row, no Xero write. Each arm has a `[mutation: ...]` line. */
type Row = { id: string; name: string; active: boolean; rate: string; accountingTaxType: string | null; countryCode: string | null; replacedById: string | null }
const TAXES: Row = { id: 'td', name: 'Taxes & Duties', active: false, rate: '0.0000', accountingTaxType: 'NONE', countryCode: null, replacedById: null }

function fakeDb(rows: Row[] = [TAXES], users = [{ id: 'u1', email: 'ops@example.com', active: true }], components: unknown[] = []) {
  const log: string[] = []
  const activity: Array<Record<string, unknown>> = []
  const state = rows.map((r) => ({ ...r }))
  const tx = {
    $executeRaw: async () => { log.push('tax-code-lock'); return 0 },
    $queryRaw: async (first: TemplateStringsArray | { sql?: string; strings?: string[] }) => {
      const text = Array.isArray(first) ? (first as unknown as string[]).join('?') : String((first as { sql?: string }).sql ?? (first as { strings?: string[] }).strings?.join('?') ?? '')
      if (/FOR NO KEY UPDATE/.test(text)) log.push('row-lock')
      return []
    },
    taxRate: {
      findUnique: async (args: { where: { id: string }; select: Record<string, unknown> }) => {
        const r = state.find((s) => s.id === args.where.id)
        if (!r) return null
        return 'components' in args.select ? { ...r, components } : { ...r }
      },
      update: async ({ where, data }: { where: { id: string }; data: { active: boolean } }) => { log.push('update'); const r = state.find((s) => s.id === where.id)!; r.active = data.active; return { ...r } },
    },
    user: { findUnique: async ({ where }: { where: { email: string } }) => users.find((u) => u.email === where.email) ?? null },
    activityLog: { create: async ({ data }: { data: Record<string, unknown> }) => { log.push(`activity:${String(data.action)}`); activity.push(data); return {} } },
    salesOrderLine: { findMany: async () => [] }, purchaseOrderLine: { findMany: async () => [] },
  }
  const db = { ...tx, $transaction: async <T>(fn: (t: never) => Promise<T>) => fn(tx as never) }
  return { db, log, activity, state }
}

test('the dry run reads only', async () => {
  const f = fakeDb()
  const plan = await previewSetTaxRateActive(f.db as never, 'td', 'ops@example.com')
  assert.equal(plan.refusal, null)
  assert.equal(plan.rate?.name, 'Taxes & Duties')
  assert.deepEqual(f.log, [])
  assert.equal(f.state[0]!.active, false)
})

// [mutation: any refusal arm removed -> that expectation fails]
test('refusals: unknown rate, unknown or inactive operator, a replaced rate, an already active rate', async () => {
  const code = async (rows: Row[], id: string, email: string, users?: Array<{ id: string; email: string; active: boolean }>) => (await previewSetTaxRateActive(fakeDb(rows, users).db as never, id, email)).refusal
  assert.equal(await code([TAXES], 'nope', 'ops@example.com'), 'NO_SUCH_RATE')
  assert.equal(await code([TAXES], 'td', 'who@example.com'), 'NO_SUCH_OPERATOR')
  assert.equal(await code([TAXES], 'td', 'ops@example.com', [{ id: 'u1', email: 'ops@example.com', active: false }]), 'NO_SUCH_OPERATOR')
  assert.equal(await code([{ ...TAXES, replacedById: 'x' }], 'td', 'ops@example.com'), 'REPLACED')
  assert.equal(await code([{ ...TAXES, active: true }], 'td', 'ops@example.com'), 'ALREADY_ACTIVE')
  const f = fakeDb([{ ...TAXES, replacedById: 'x' }])
  const result = await applySetTaxRateActive(f.db as never, 'td', 'ops@example.com')
  assert.deepEqual(result, { outcome: 'REFUSED', code: 'REPLACED' }, 'the shared row lock refuses a replaced rate at the apply')
  assert.equal(f.state[0]!.active, false)
  assert.equal(f.activity.length, 0)
})

// [mutation: the lock removed or reordered -> the order expectation fails; the activity row removed -> the activity expectation fails]
test('apply takes the same locks in the same order, switches the rate on and writes the activity row for the operator', async () => {
  const f = fakeDb()
  const result = await applySetTaxRateActive(f.db as never, 'td', 'Ops@Example.com')
  assert.equal(result.outcome, 'APPLIED')
  assert.equal(f.state[0]!.active, true)
  assert.deepEqual(f.log.slice(0, 3), ['tax-code-lock', 'row-lock', 'update'])
  assert.equal(f.activity.length, 1, 'a rate with no components: no tax_rate_sync_refused_master row, as in the UI')
  const row = f.activity[0]!
  assert.deepEqual([row.userId, row.entityType, row.entityId, row.tag, row.action], ['u1', 'SETTING', 'td', 'settings', 'updated'])
  assert.match(String(row.description), /Taxes & Duties/)
  assert.equal((row.metadata as { active: boolean }).active, true)
  if (result.outcome === 'APPLIED') assert.equal(result.followUp, 'ok')
})

test('a rate with components also logs the retired-sync refusal (nothing is queued), as the UI does', async () => {
  const f = fakeDb([TAXES], undefined, [{ name: 'c', rate: '0.1', compoundOnPrevious: false, accountingTaxType: 'NONE', active: true }])
  await applySetTaxRateActive(f.db as never, 'td', 'ops@example.com')
  assert.deepEqual(f.activity.map((a) => a.action), ['updated', 'tax_rate_sync_refused_master'])
})

test('a failing follow-up step is reported, the switch-on stays committed', async () => {
  const f = fakeDb()
  ;(f.db.activityLog as { create: unknown }).create = async () => { throw new Error('log down') }
  const result = await applySetTaxRateActive(f.db as never, 'td', 'ops@example.com')
  assert.equal(result.outcome, 'APPLIED')
  assert.equal(f.state[0]!.active, true)
  if (result.outcome === 'APPLIED') assert.deepEqual(result.followUp, { failed: 'log down' })
  assert.match(renderSetActiveResult(result), /follow-up step failed: log down/)
})

test('arguments: --id and --operator are required, dry run is the default, unknown or repeated arguments are refused', () => {
  const dry = parseSetActiveArgs(['--id', 'td', '--operator', 'ops@example.com'])
  assert.ok(!('code' in dry) && dry.apply === false && dry.id === 'td')
  const applied = parseSetActiveArgs(['--id', 'td', '--operator', 'ops@example.com', '--apply'])
  assert.ok(!('code' in applied) && applied.apply === true)
  for (const bad of [[], ['--id', 'td'], ['--operator', 'ops@example.com'], ['--id', 'a b', '--operator', 'ops@example.com'], ['--id', 'td', '--operator', 'nope'], ['--id', 'td', '--id', 'x', '--operator', 'ops@example.com'], ['--id', 'td', '--operator', 'ops@example.com', '--sql']]) {
    assert.deepEqual(parseSetActiveArgs(bad), { code: 'BAD_ARGUMENTS' }, JSON.stringify(bad))
  }
})
