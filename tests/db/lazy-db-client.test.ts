import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import test from 'node:test'

/**
 * `lib/db` must be importable under a non-ASCII `?schema=` with no probe verdict (the situation of a
 * `next build` worker, which never runs instrumentation.ts); the refusal belongs to first use.
 */
function run(script: string) {
  const child = spawnSync(process.execPath, ['--import', 'tsx', '-e', script], {
    cwd: process.cwd(),
    env: { ...process.env, NODE_ENV: 'production', DATABASE_URL: 'postgresql://u:p@127.0.0.1:1/d?schema=T%C3%A9nant' },
    encoding: 'utf8',
    timeout: 60_000,
  })
  return { status: child.status, out: child.stdout.trim(), err: child.stderr }
}

test('importing lib/db with a non-ASCII schema and no verdict does not throw', () => {
  const r = run("await import('./lib/db/index.ts'); console.log('imported')")
  assert.equal(r.status, 0, r.err)
  assert.equal(r.out, 'imported')
})

test('first use of db still surfaces the non-ASCII schema refusal', () => {
  const r = run(
    "const m = await import('./lib/db/index.ts'); const db = (m.db ?? m.default.db); try { void db.$connect; console.log('no-throw') } catch (e) { console.log(e.name) }",
  )
  assert.equal(r.status, 0, r.err)
  assert.equal(r.out, 'DatabaseUrlSchemaConflictError')
})

test('an ASCII URL builds the client lazily and exposes its API', () => {
  const r = run("process.env.DATABASE_URL='postgresql://u:p@127.0.0.1:1/d'; const m = await import('./lib/db/index.ts'); const db = (m.db ?? m.default.db); console.log(typeof db.$transaction, typeof db.user)")
  assert.equal(r.status, 0, r.err)
  assert.match(r.out, /^function object$/)
})
