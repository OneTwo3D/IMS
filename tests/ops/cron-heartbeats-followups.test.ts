import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

import { buildOtiCrontabBlock, type CrontabJobDef } from '../../lib/crontab-sync.ts'
import {
  CRONTAB_NOT_WRITTEN_SUFFIX,
  heartbeatsForCrontabWrite,
  parseHeartbeatFlag,
  resolveHeartbeatConfig,
  trimAscii,
} from '../../lib/ops/cron-heartbeats.ts'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const LIB_SH = path.join(REPO, 'deploy/bin/lib.sh')
const JOBS: CrontabJobDef[] = [{ slug: 'alpha', settingKey: 'alpha', label: 'Alpha Job', defaultSchedule: '25 * * * *', defaultEnabled: true }]

// Same table as HB_PROBES in deploy/tests/run.sh (there with the expected verdicts); here every row runs through BOTH parsers.
const PROBES: string[] = [
  '1', 'true', 'TRUE', 'Yes', ' yes ', '\tYes\t', '0', 'false', 'No', '', '   ',
  'y', 'on', 'enabled', 'ture', '2', '1 0', 'off',
  ' 1', '1 ', '﻿1',
]

function shellFlag(raw: string): 'on' | 'off' | 'refuse' {
  const run = spawnSync('bash', ['-c', '. "$1"; heartbeats_flag "$2"', '_', LIB_SH, raw], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'en_US.UTF-8' } })
  assert.equal(run.signal, null)
  if (run.status === 1) return 'refuse'
  assert.equal(run.status, 0, run.stderr)
  const out = run.stdout.trim()
  assert.ok(out === 'on' || out === 'off', out)
  return out
}

test('deploy/bin/lib.sh heartbeats_flag and parseHeartbeatFlag agree on every probe value (behaviour, not text)', () => {
  for (const raw of PROBES) {
    const app = parseHeartbeatFlag(raw)
    const expected = !app.ok ? 'refuse' : app.on ? 'on' : 'off'
    assert.equal(shellFlag(raw), expected, JSON.stringify(raw))
  }
})

test('trimAscii strips ASCII whitespace only: NBSP and BOM are not whitespace to the host scripts either', () => {
  assert.equal(trimAscii(' \t\r\n\f\vabc \n'), 'abc')
  assert.equal(trimAscii(' abc'), ' abc')
  assert.equal(trimAscii('abc﻿'), 'abc﻿')
  assert.equal(parseHeartbeatFlag(' 1').ok, false)
  assert.equal(parseHeartbeatFlag('﻿1').ok, false)
  const padded = resolveHeartbeatConfig({ IMS_CRON_HEARTBEATS: '1', IMS_CRON_HEARTBEATS_PREFIX: ' ims-x-' })
  assert.equal(padded.ok, false)
})

test('a configuration error from the shared parser does not claim a write: only the writers add "the crontab was NOT written"', () => {
  const bad = parseHeartbeatFlag('maybe')
  assert.ok(!bad.ok)
  assert.doesNotMatch(bad.error, /NOT written/)
  const badPrefix = resolveHeartbeatConfig({ IMS_CRON_HEARTBEATS: '1', IMS_CRON_HEARTBEATS_PREFIX: 'Bad Prefix' })
  assert.ok(!badPrefix.ok)
  assert.doesNotMatch(badPrefix.error, /NOT written/)
  // a read-only reader (status / drift) rebuilds the block from the environment and reports the same neutral text
  const saved = { f: process.env.IMS_CRON_HEARTBEATS, p: process.env.IMS_CRON_HEARTBEATS_PREFIX }
  try {
    process.env.IMS_CRON_HEARTBEATS = '1'
    process.env.IMS_CRON_HEARTBEATS_PREFIX = 'NOPE'
    const block = buildOtiCrontabBlock({ jobs: JOBS, settings: new Map(), secretRef: { kind: 'literal', secret: 'abc123' }, baseUrl: 'https://s.example.com', logPath: '/var/log/x.log' })
    assert.ok(!block.ok)
    assert.doesNotMatch(block.error, /NOT written/)
  } finally {
    if (saved.f === undefined) delete process.env.IMS_CRON_HEARTBEATS; else process.env.IMS_CRON_HEARTBEATS = saved.f
    if (saved.p === undefined) delete process.env.IMS_CRON_HEARTBEATS_PREFIX; else process.env.IMS_CRON_HEARTBEATS_PREFIX = saved.p
  }
  // the writer decision adds it, for a bad flag and a bad prefix, and refuses before any crontab access
  for (const env of [{ IMS_CRON_HEARTBEATS: 'maybe' }, { IMS_CRON_HEARTBEATS: '1', IMS_CRON_HEARTBEATS_PREFIX: 'Bad Prefix' }]) {
    const decision = heartbeatsForCrontabWrite(env, () => { throw new Error('no wrapper') })
    assert.ok(!decision.ok)
    assert.ok(decision.error.endsWith(CRONTAB_NOT_WRITTEN_SUFFIX), decision.error)
  }
})

test('heartbeatsForCrontabWrite: off needs nothing, on needs the wrapper, a good config yields the options', () => {
  const noAccess = () => { throw new Error('missing') }
  assert.deepEqual(heartbeatsForCrontabWrite({}, noAccess), { ok: true, heartbeats: null })
  assert.deepEqual(heartbeatsForCrontabWrite({ IMS_CRON_HEARTBEATS: '0', IMS_CRON_HEARTBEATS_PREFIX: 'Bad Prefix' }, noAccess), { ok: true, heartbeats: null })
  const missing = heartbeatsForCrontabWrite({ IMS_CRON_HEARTBEATS: '1' }, noAccess)
  assert.ok(!missing.ok && /o3d-hc is missing or not executable/.test(missing.error))
  assert.deepEqual(heartbeatsForCrontabWrite({ IMS_CRON_HEARTBEATS: 'yes', IMS_CRON_HEARTBEATS_PREFIX: 'ims-q-' }, () => undefined), { ok: true, heartbeats: { slugPrefix: 'ims-q-' } })
})

test('applyCrontabFromSettings decides on heartbeats BEFORE it reads or writes the crontab', () => {
  const src = readFileSync(path.join(REPO, 'lib/crontab-reconcile.ts'), 'utf8')
  const body = src.slice(src.indexOf('async function applyCrontabFromSettings'))
  const decision = body.indexOf('heartbeatsForCrontabWrite()')
  const read = body.indexOf('readOwnCrontabResult()')
  const write = body.search(/writeOwnCrontab|execFile\(|installCrontab|spawn\(/)
  assert.ok(decision > 0, 'the writer must call heartbeatsForCrontabWrite')
  assert.ok(read > decision, 'the heartbeat refusal must come before the crontab is read')
  if (write >= 0) assert.ok(write > decision, 'the heartbeat refusal must come before any write')
  assert.match(body.slice(decision, read), /if \(!heartbeatDecision\.ok\) return \{ success: false, error: heartbeatDecision\.error \}/)
})

// The renderer CLI, run for real with --defaults-only (no database).
function renderCli(args: string[], env: Record<string, string>) {
  const dir = mkdtempSync(path.join(process.env.TMPDIR ?? tmpdir(), 'hb-render-'))
  try {
    const secret = path.join(dir, 'cron.env')
    writeFileSync(secret, 'CRON_SECRET=x\n')
    const cleanEnv: Record<string, string | undefined> = { ...process.env }
    delete cleanEnv.IMS_CRON_HEARTBEATS
    delete cleanEnv.IMS_CRON_HEARTBEATS_PREFIX
    return spawnSync(process.execPath, ['--import', 'tsx', 'scripts/render-managed-crontab.ts', '--defaults-only', '--format', 'cron.d', '--base-url', 'http://127.0.0.1:3000', '--secret-file', secret, ...args], { cwd: REPO, encoding: 'utf8', env: { ...cleanEnv, ...env } as NodeJS.ProcessEnv })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('render-managed-crontab: IMS_CRON_HEARTBEATS_PREFIX from the environment is the fallback prefix; an invalid one is refused only when heartbeats are used', () => {
  const withEnv = renderCli(['--heartbeats'], { IMS_CRON_HEARTBEATS_PREFIX: 'ims-envp-' })
  assert.equal(withEnv.status, 0, withEnv.stderr)
  assert.match(withEnv.stdout, /\/usr\/local\/bin\/o3d-hc ims-envp-/)
  const flagWins = renderCli(['--heartbeats', '--heartbeat-prefix', 'ims-flag-'], { IMS_CRON_HEARTBEATS_PREFIX: 'ims-envp-' })
  assert.match(flagWins.stdout, /o3d-hc ims-flag-/)
  assert.doesNotMatch(flagWins.stdout, /ims-envp-/)
  const defaulted = renderCli(['--heartbeats'], {})
  assert.match(defaulted.stdout, /o3d-hc ims-/)
  // invalid env prefix with heartbeats on: refused
  const refused = renderCli(['--heartbeats'], { IMS_CRON_HEARTBEATS_PREFIX: 'Bad Prefix' })
  assert.equal(refused.status, 2)
  assert.match(refused.stderr, /heartbeat prefix/)
  // invalid env prefix with heartbeats off: ignored, plain lines, success
  const off = renderCli([], { IMS_CRON_HEARTBEATS_PREFIX: 'Bad Prefix' })
  assert.equal(off.status, 0, off.stderr)
  assert.doesNotMatch(off.stdout, /o3d-hc/)
})
