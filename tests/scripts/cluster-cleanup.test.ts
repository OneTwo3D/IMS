/**
 * A THROWAWAY POSTGRES CLUSTER DOES NOT OUTLIVE THE TEST PROCESS THAT STARTED IT (test hygiene).
 *
 * 2026-11-16: a first-load rehearsal cluster was still running 45 minutes after its run ended. Each case runs a real
 * child under the real temp-dir sentinel and then asks the OS whether the postmaster is still alive and the directory
 * still there:
 *   - a harness that never stops its cluster and exits: the cluster is stopped, the directory removed, the run FAILS;
 *   - a harness killed with SIGTERM mid-run: the cluster is stopped and the directory removed;
 *   - a harness that stops its own cluster: the run passes.
 */
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import test from 'node:test'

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
