import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'

import type { SharedBudgetConnection } from '../../lib/connectors/xero/shared-call-budget.ts'
import { describeDatabaseTarget, reserveScriptXeroBudget } from '../../scripts/lib/xero-script-budget.ts'

const TENANT = 'tenant-1'
/** The database's current hour, as the move statements report it (the real clock: the budget code reads the real one). */
const BUCKET = `${new Date(Math.floor(Date.now() / 3_600_000) * 3_600_000).toISOString().slice(0, 19)}.000000`

function rig(options: { used?: number; failOn?: RegExp; openFails?: boolean } = {}) {
  const statements: string[] = []
  let used = options.used ?? 0
  const client: SharedBudgetConnection = {
    async query(sql, values = []) {
      statements.push(sql)
      if (options.failOn?.test(sql)) throw new Error('boom')
      if (/^SELECT COALESCE\(SUM/.test(sql)) return { rows: [{ used }] }
      if (/^\s*INSERT INTO "xero_api_call_budget"/.test(sql)) { used += Number(values[1]); return { rows: [{ bucket_start: BUCKET }] } }
      if (/^UPDATE "xero_api_call_budget" SET "used" = "used" - /.test(sql)) return { rows: [{ ok: 1 }] }
      if (/^UPDATE "xero_api_call_budget" SET "used" = GREATEST/.test(sql)) { used = Math.max(0, used - Number(values[2])); return { rows: [] } }
      return { rows: [] }
    },
  }
  const open = async () => { if (options.openFails) throw new Error('down'); return { client, close: async () => undefined } }
  return { open, statements, used: () => used }
}
const quiet = { log: () => undefined, handleInterrupts: false, limit: 950 }

test('refusals send nothing and reserve nothing: bad ceiling, missing DATABASE_URL, unreachable database, unreadable count, short room', async () => {
  await assert.rejects(reserveScriptXeroBudget(TENANT, 0, quiet), /--max-calls must be a whole number/)
  await assert.rejects(reserveScriptXeroBudget(TENANT, 1.5, quiet), /--max-calls must be a whole number/)
  const saved = process.env.DATABASE_URL
  delete process.env.DATABASE_URL
  try { await assert.rejects(reserveScriptXeroBudget(TENANT, 10, { log: () => undefined, handleInterrupts: false }), /DATABASE_URL is not set/) } finally { if (saved !== undefined) process.env.DATABASE_URL = saved }
  await assert.rejects(reserveScriptXeroBudget(TENANT, 10, { ...quiet, open: rig({ openFails: true }).open }), /could not be reached/)
  const unreadable = rig({ failOn: /^SELECT COALESCE\(SUM/ })
  await assert.rejects(reserveScriptXeroBudget(TENANT, 10, { ...quiet, open: unreadable.open }), /could not be read or reserved from/)
  const short = rig({ used: 900 })
  await assert.rejects(reserveScriptXeroBudget(TENANT, 80, { ...quiet, open: short.open }), /50 of 950 left/)
  assert.equal(short.used(), 900, 'a refused reservation records nothing')
})

test('the reservation is spent after --max-calls requests: the next beforeRequest throws, and finish gives back exactly what was not sent', async () => {
  const r = rig()
  const budget = await reserveScriptXeroBudget(TENANT, 5, { ...quiet, open: r.open })
  assert.equal(r.used(), 5)
  for (let i = 0; i < 5; i += 1) await budget.beforeRequest()
  assert.equal(budget.remaining(), 0)
  await assert.rejects(budget.beforeRequest(), /reservation is spent/)
  await budget.finish()
  assert.equal(r.used(), 5, 'all five were sent, nothing to give back')

  const r2 = rig()
  const b2 = await reserveScriptXeroBudget(TENANT, 50, { ...quiet, open: r2.open })
  await b2.beforeRequest(); await b2.beforeRequest()
  assert.equal(b2.remaining(), 48)
  await b2.finish(); await b2.finish()
  assert.equal(r2.used(), 2, 'the 48 unsent are given back, once')
  assert.equal(r2.statements.filter((s) => /GREATEST/.test(s)).length, 1)
})

test('the start-up line names the database host and name and the day budget, never credentials', async () => {
  assert.equal(describeDatabaseTarget('postgresql://user:secret@db.example:5433/ims_prod?sslmode=require'), 'db.example:5433/ims_prod')
  assert.ok(!describeDatabaseTarget('postgresql://user:secret@db.example/ims').includes('secret'))
  const lines: string[] = []
  await reserveScriptXeroBudget(TENANT, 3, { open: rig().open, log: (l) => lines.push(l), handleInterrupts: false, limit: 700 })
  assert.match(lines.join('\n'), /reserving 3 calls .* day budget of 700/)
})

const child = path.resolve('tests/reconciliation-pack/fixtures/xero-script-budget-child.ts')
async function interrupt(mode: 'wait' | 'throw', signal: NodeJS.Signals | null) {
  const dir = mkdtempSync(path.join(tmpdir(), 'xsb-'))
  const log = path.join(dir, 'statements.log')
  const proc = spawn(process.execPath, ['--import', 'tsx', child], { env: { ...process.env, BUDGET_LOG: log, CHILD_MODE: mode }, stdio: ['ignore', 'pipe', 'pipe'] })
  let out = ''
  proc.stderr.on('data', (d) => { out += String(d) })
  const ready = new Promise<void>((resolve, reject) => {
    proc.stdout.on('data', (d) => { out += String(d); if (out.includes('READY')) resolve() })
    proc.on('exit', () => reject(new Error(`child exited before READY: ${out}`)))
  })
  await ready
  const exited = new Promise<number | null>((resolve) => proc.on('exit', (code) => resolve(code)))
  if (signal) proc.kill(signal)
  const code = await exited
  try { return { code, log: existsSync(log) ? readFileSync(log, 'utf8') : '' } } finally { rmSync(dir, { recursive: true, force: true }) }
}

test('an interrupted script gives its unused reservation back and exits non-zero (SIGTERM, SIGINT, SIGHUP, uncaught exception)', async () => {
  for (const [signal, expected] of [['SIGTERM', 143], ['SIGINT', 130], ['SIGHUP', 129]] as const) {
    const { code, log } = await interrupt('wait', signal)
    assert.equal(code, expected, signal)
    assert.match(log, /GREATEST/, `${signal}: the release ran`)
    assert.match(log, /"values":\["tenant-1","[^"]+",47\]/, `${signal}: 50 reserved, 3 sent, 47 given back`)
  }
  const thrown = await interrupt('throw', null)
  assert.equal(thrown.code, 1)
  assert.match(thrown.log, /GREATEST/)
})
