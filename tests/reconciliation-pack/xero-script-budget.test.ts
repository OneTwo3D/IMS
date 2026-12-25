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
/** Mid-hour of BUCKET, whatever the real time: the hold is never inside the early-move window, so these tests cannot fail in the last minutes of an hour. */
const midHour = () => new Date(Date.parse(`${BUCKET}Z`) + 30 * 60_000)
const quiet = { log: () => undefined, handleInterrupts: false, limit: 950, now: midHour }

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
  await reserveScriptXeroBudget(TENANT, 3, { open: rig().open, log: (l) => lines.push(l), handleInterrupts: false, limit: 700, now: midHour })
  assert.match(lines.join('\n'), /reserving 3 calls .* day budget of 700/)
  await new Promise((r) => setTimeout(r, 20))
  assert.match(lines.join('\n'), /Xero reservation held in bucket \S+: used = /, 'the bucket and its used are logged after reserving')
})

const child = path.resolve('tests/reconciliation-pack/fixtures/xero-script-budget-child.ts')
async function interrupt(mode: 'wait' | 'throw' | 'during', signal: NodeJS.Signals | null) {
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

test('once the give-back has started, beforeRequest throws so nothing more is sent; a failed give-back says so, with the SQL filled in', async () => {
  const r = rig()
  const budget = await reserveScriptXeroBudget(TENANT, 10, { ...quiet, open: r.open })
  await budget.beforeRequest()
  const finishing = budget.finish()
  await assert.rejects(budget.beforeRequest(), /being given back/)
  await finishing
  assert.equal(r.used(), 1, 'nothing was sent after the give-back began; 9 given back')

  const bad = rig({ failOn: /GREATEST/ })
  const b2 = await reserveScriptXeroBudget(TENANT, 10, { ...quiet, open: bad.open })
  const seen: string[] = []
  const orig = console.error
  console.error = (...a: unknown[]) => { seen.push(a.join(' ')) }
  try { await b2.finish() } finally { console.error = orig }
  assert.match(seen.join('\n'), /may NOT have been given back.*do NOT run the UPDATE.*SELECT used FROM xero_api_call_budget.*SET used = GREATEST\(used - 10, 0\) WHERE tenant_id = 'tenant-1' AND bucket_start = '/)
  const ok = rig()
  const b3 = await reserveScriptXeroBudget(TENANT, 10, { ...quiet, open: ok.open })
  const seen3: string[] = []
  console.error = (...a: unknown[]) => { seen3.push(a.join(' ')) }
  try { await b3.finish() } finally { console.error = orig }
  assert.match(seen3.join('\n'), /Gave back 10 unused Xero calls/)
})

test('a signal while the reservation is still being made waits for it and gives it back', async () => {
  const { code, log } = await interrupt('during', 'SIGTERM')
  assert.equal(code, 143)
  assert.match(log, /"values":\["tenant-1","[^"]+",50\]/, 'all 50 given back: none were sent')
})

async function runAsk(opts: { tty: boolean; input?: string | null; send?: string }) {
  const dir = mkdtempSync(path.join(tmpdir(), 'xsb-'))
  const log = path.join(dir, 'statements.log')
  try {
    const env = { ...process.env, BUDGET_LOG: log, CHILD_MODE: 'ask' }
    const cmd = [process.execPath, '--import', 'tsx', child]
    const proc = opts.tty
      ? spawn('script', ['-qec', cmd.map((c) => `'${c}'`).join(' '), '/dev/null'], { env, stdio: ['pipe', 'pipe', 'pipe'] })
      : spawn(cmd[0]!, cmd.slice(1), { env, stdio: [opts.input === null ? 'ignore' : 'pipe', 'pipe', 'pipe'] })
    let out = ''
    proc.stdout!.on('data', (d) => { out += String(d) })
    proc.stderr!.on('data', (d) => { out += String(d) })
    const exited = new Promise<number | null>((resolve) => proc.on('exit', (c) => resolve(c)))
    // armed from the start: a child that never prints READY (tsx fails, BSD script(1), no pty) is killed, not waited for forever
    const timeout = setTimeout(() => proc.kill('SIGKILL'), 20_000)
    try {
      if (opts.tty) {
        const ready = await new Promise<boolean>((resolve) => { const t = setInterval(() => { if (out.includes('READY') && out.includes('Type partial: ')) { clearInterval(t); resolve(true) } }, 20); void exited.then(() => { clearInterval(t); resolve(false) }) })
        assert.ok(ready, `the child exited or was killed before READY: ${out}`)
        proc.stdin!.write(opts.send ?? '\x03')
      }
      const code = await exited
      return { code, out, log: existsSync(log) ? readFileSync(log, 'utf8') : '' }
    } finally { clearTimeout(timeout) }
  } finally { rmSync(dir, { recursive: true, force: true }) }
}

test('the partial prompt: no terminal refuses without prompting; Ctrl-C at the terminal prompt gives the reservation back and exits non-zero', async (t) => {
  const none = await runAsk({ tty: false, input: null })
  assert.equal(none.code, 1)
  assert.match(none.out, /not a terminal/)
  assert.match(none.log, /GREATEST/, 'stdin </dev/null: the reservation was given back')
  const hasScript = spawn('script', ['--version']).on('error', () => undefined)
  const ok = await new Promise<boolean>((resolve) => { hasScript.on('exit', (c) => resolve(c === 0)); hasScript.on('error', () => resolve(false)) })
  if (!ok) { t.diagnostic('script(1) not available; the terminal case was skipped'); return }
  const ctrlC = await runAsk({ tty: true, send: '\x03' })
  assert.notEqual(ctrlC.code, 0, ctrlC.out)
  assert.match(ctrlC.out, /interrupted at the prompt/)
  assert.match(ctrlC.log, /"values":\["tenant-1","[^"]+",47\]/, 'Ctrl-C at the prompt: 47 given back')
  const eof = await runAsk({ tty: true, send: '\x04' })
  assert.notEqual(eof.code, 0, eof.out)
  assert.match(eof.log, /GREATEST/)
})
