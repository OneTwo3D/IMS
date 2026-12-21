import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import test from 'node:test'

/**
 * `lib/db` must be importable under a non-ASCII `?schema=` with no probe verdict (the situation of a
 * `next build` worker, which never runs instrumentation.ts); the refusal belongs to first use.
 */
const BUILD = { NEXT_PHASE: 'phase-production-build' }

function run(script: string, env: Record<string, string> = {}) {
  const child = spawnSync(process.execPath, ['--import', 'tsx', '-e', script], {
    cwd: process.cwd(),
    env: { ...process.env, NODE_ENV: 'production', DATABASE_URL: 'postgresql://u:p@127.0.0.1:1/d?schema=T%C3%A9nant', ...env },
    encoding: 'utf8',
    timeout: 60_000,
  })
  return { status: child.status, out: child.stdout.trim(), err: child.stderr }
}

test('importing lib/db with a non-ASCII schema and no verdict does not throw', () => {
  const r = run("await import('./lib/db/index.ts'); console.log('imported')", BUILD)
  assert.equal(r.status, 0, r.err)
  assert.equal(r.out, 'imported')
})

test('first use of db still surfaces the non-ASCII schema refusal', () => {
  const r = run(
    "const m = await import('./lib/db/index.ts'); const db = (m.db ?? m.default.db); try { void db.$connect; console.log('no-throw') } catch (e) { console.log(e.name) }",
    BUILD,
  )
  assert.equal(r.status, 0, r.err)
  assert.equal(r.out, 'DatabaseUrlSchemaConflictError')
})

test('an ASCII URL builds the client lazily and exposes its API', () => {
  const r = run("process.env.DATABASE_URL='postgresql://u:p@127.0.0.1:1/d'; const m = await import('./lib/db/index.ts'); const db = (m.db ?? m.default.db); console.log(typeof db.$transaction, typeof db.user)")
  assert.equal(r.status, 0, r.err)
  assert.match(r.out, /^function object$/)
})

test('at run time (not next build) the refusal is still raised at import, as before', () => {
  const r = run("try { await import('./lib/db/index.ts'); console.log('imported') } catch (e) { console.log(e.name) }")
  assert.equal(r.status, 0, r.err)
  assert.equal(r.out, 'DatabaseUrlSchemaConflictError')
})

test('at run time db IS the client placed on globalThis.prisma, and applicationDbTarget agrees', () => {
  const r = run("globalThis.prisma = { marker: true }; const m = await import('./lib/db/index.ts'); const x = m.db ? m : m.default; console.log(x.db === globalThis.prisma, x.applicationDbTarget() === globalThis.prisma)")
  assert.equal(r.status, 0, r.err)
  assert.equal(r.out, 'true true')
})

test('during next build the proxy forwards to the placed client and applicationDbTarget resolves it', () => {
  const r = run(
    "const marker = { marker: true, delegate: { a: 1 } }; globalThis.prisma = marker; const m = await import('./lib/db/index.ts'); const x = m.db ? m : m.default; x.db.delegate = { b: 2 }; console.log(x.db === marker, x.applicationDbTarget() === marker, marker.delegate.b, x.db.delegate === marker.delegate)",
    BUILD,
  )
  assert.equal(r.status, 0, r.err)
  assert.equal(r.out, 'false true 2 true')
})
