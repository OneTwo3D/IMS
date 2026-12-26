/**
 * A THROWAWAY POSTGRES CLUSTER DOES NOT OUTLIVE THE TEST PROCESS THAT STARTED IT (test hygiene).
 *
 * 2026-11-16: a first-load rehearsal cluster was still running 45 minutes after its run ended. Each case runs a real
 * child under the real temp-dir sentinel and then asks the OS whether the postmaster is still alive and the directory
 * still there:
 *   - a harness that never stops its cluster and exits: the cluster is stopped, the directory removed, the run FAILS;
 *   - a harness killed with SIGTERM mid-run: the cluster is stopped and the directory removed;
 *   - a harness that stops its own cluster: the run passes;
 *   - a harness killed with SIGKILL, which no handler can catch: the watchdog the cluster started stops it and removes its
 *     directory, and meanwhile (runner alive) leaves it alone.
 */
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'

import { pgBinDir, WATCHDOG } from './real-postgres-cluster'

const FIXTURE = 'tests/scripts/fixtures/starts-a-cluster-and-waits.fixture.ts'
const ARGS = ['--import', './tests/temp-dir-sentinel.ts', '--import', 'tsx', FIXTURE]

const alive = (data: string): boolean => existsSync(join(data, 'postmaster.pid'))

test('a cluster the harness never stopped is stopped and removed at exit, and the run fails', () => {
  const run = spawnSync(process.execPath, ARGS, { encoding: 'utf8', env: { ...process.env, CLUSTER_FIXTURE_MODE: 'exit' } })
  const data = /DATA=(.+)/.exec(run.stdout)?.[1]
  assert.ok(data, `fixture did not start a cluster: ${run.stderr}`)
  assert.notEqual(run.status, 0, 'a leaked cluster must fail the run')
  assert.match(run.stderr, /cluster leak/)
  assert.equal(alive(data), false, 'the postmaster must be stopped')
  assert.equal(existsSync(dirname(dirname(data))), false, 'the temp root must be removed')
})

test('a harness killed with SIGTERM leaves no running cluster and no directory', async () => {
  const child = spawn(process.execPath, ARGS, { env: { ...process.env, CLUSTER_FIXTURE_MODE: 'wait' }, stdio: ['ignore', 'pipe', 'pipe'] })
  const data = await new Promise<string>((resolve, reject) => {
    let out = ''
    child.stdout.on('data', (chunk) => {
      out += String(chunk)
      const m = /DATA=(.+)/.exec(out)
      if (m) resolve(m[1]!)
    })
    child.on('exit', () => reject(new Error(`fixture exited early: ${out}`)))
  })
  assert.equal(alive(data), true, 'precondition: the cluster is running')
  const exited = new Promise<void>((resolve) => child.on('exit', () => resolve()))
  child.kill('SIGTERM')
  await exited
  assert.equal(alive(data), false, 'the postmaster must be stopped')
  assert.equal(existsSync(dirname(dirname(data))), false, 'the temp root must be removed')
})

test('a harness that stops its own cluster passes', () => {
  const run = spawnSync(process.execPath, ARGS, { encoding: 'utf8', env: { ...process.env, CLUSTER_FIXTURE_MODE: 'stop' } })
  const data = /DATA=(.+)/.exec(run.stdout)?.[1]
  assert.ok(data, run.stderr)
  assert.equal(alive(data), false)
})

test('a harness killed with SIGKILL leaves no running cluster, and a live runner keeps its cluster', async () => {
  // A SIGKILLed child cannot remove its own private TMPDIR or the scratch root it made, so give it a directory this test removes.
  const mine = mkdtempSync(join(tmpdir(), 'sigkill-child-'))
  let child: ReturnType<typeof spawn> | undefined
  let data: string | undefined
  try {
    const started = spawn(process.execPath, ARGS, { env: { ...process.env, TMPDIR: mine, CLUSTER_FIXTURE_MODE: 'wait' }, stdio: ['ignore', 'pipe', 'pipe'] })
    child = started
    const dataDir = await new Promise<string>((resolve, reject) => {
      let out = ''
      started.stdout!.on('data', (chunk) => {
        out += String(chunk)
        const m = /DATA=(.+)/.exec(out)
        if (m) resolve(m[1]!)
      })
      started.on('exit', () => reject(new Error(`fixture exited early: ${out}`)))
    })
    data = dataDir
    assert.equal(alive(data), true, 'precondition: the cluster is running')
    // The watchdog polls every second: three seconds with the runner alive must not disturb a live cluster.
    await new Promise((resolve) => setTimeout(resolve, 3000))
    assert.equal(alive(data), true, 'a cluster whose runner is alive must not be stopped by the watchdog')
    const exited = new Promise<void>((resolve) => started.on('exit', () => resolve()))
    started.kill('SIGKILL')
    await exited
    const deadline = Date.now() + 30_000
    while (alive(data) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 250))
    assert.equal(alive(data), false, 'the postmaster must be stopped after its runner was SIGKILLed')
    while (existsSync(dirname(data)) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 250))
    assert.equal(existsSync(dirname(data)), false, 'the cluster directory (data, socket, log) must be removed')
  } finally {
    child?.kill('SIGKILL')
    // Never leave one behind if an assertion above failed: stop exactly the cluster this test started.
    if (data !== undefined) {
      if (alive(data)) spawnSync(join(pgBinDir(), 'pg_ctl'), ['-D', data, '-m', 'fast', '-w', 'stop'], { stdio: 'ignore' })
      rmSync(dirname(dirname(data)), { recursive: true, force: true })
    }
    rmSync(mine, { recursive: true, force: true })
  }
})

/** A process that ends by itself, but only once the shell that started it has become a `sleep`. */
const EXITS_SOON = 'sleep 0.5'

/**
 * The watchdog's removal rule, driven on the shipped script with a stand-in `pg_ctl` (it only removes the pid file, as a
 * successful stop does) and a runner that does not exist. The "postmaster" is a real process in the state under test.
 */
async function runWatchdogOver(script: string): Promise<{ state: string; removed: boolean }> {
  const root = mkdtempSync(join(tmpdir(), 'watchdog-rule-'))
  // The shell prints its child's pid and then becomes a `sleep`, which never reaps: a child that has exited stays a zombie.
  // The child must outlive the shell: one that exits before the `exec` can still be reaped by the shell, and is then gone.
  const parent = spawn('/bin/sh', ['-c', `${script} & echo $!; exec sleep 60`], { stdio: ['ignore', 'pipe', 'ignore'] })
  let pid = 0
  try {
    pid = await new Promise<number>((resolve) => parent.stdout!.once('data', (chunk) => resolve(Number(String(chunk).trim()))))
    const stateOf = () => readFileSync(`/proc/${pid}/stat`, 'utf8').replace(/^[\s\S]*\) /, '')[0]!
    const wanted = script === EXITS_SOON ? 'Z' : 'S'
    const deadline = Date.now() + 10_000
    while (stateOf() !== wanted && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20))
    const data = join(root, 'pg', 'data')
    mkdirSync(data, { recursive: true })
    writeFileSync(join(data, 'postmaster.pid'), `${pid}\n`)
    const pgctl = join(root, 'pg_ctl')
    writeFileSync(pgctl, '#!/bin/sh\nrm "$2/postmaster.pid"\n', { mode: 0o755 })
    const state = stateOf()
    const run = spawnSync('/bin/sh', ['-c', WATCHDOG, 'watchdog', '999999999', '1', data, pgctl], { timeout: 20_000 })
    assert.equal(run.status, 0)
    assert.equal(existsSync(join(data, 'postmaster.pid')), false, 'precondition: the stand-in stop ran')
    return { state, removed: !existsSync(join(root, 'pg')) }
  } finally {
    if (pid > 0 && script !== EXITS_SOON) process.kill(pid, 'SIGKILL')
    parent.kill('SIGKILL')
    rmSync(root, { recursive: true, force: true })
  }
}

test('the watchdog removes the directory of a stopped postmaster that is left as a zombie', async () => {
  assert.deepEqual(await runWatchdogOver(EXITS_SOON), { state: 'Z', removed: true })
})

test('the watchdog waits for a postmaster that ends shortly after its pid file is gone', async () => {
  assert.deepEqual(await runWatchdogOver('sleep 3'), { state: 'S', removed: true })
})

test('the watchdog keeps the directory while the process named by the pid file is still running', async () => {
  assert.deepEqual(await runWatchdogOver('sleep 60'), { state: 'S', removed: false })
})
