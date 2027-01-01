import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { ALLOWED_SKIPS, evaluateCensus, shardFiles, SLOW_FILE_SECONDS, tierFiles } from '../../scripts/db-tier-census.mjs'

/**
 * o3d-dzsd / o3d-7zes - the tests/db RUNTIME SKIP CENSUS, driven the way it runs: a real node:test run over
 * fixture files, judged by scripts/db-tier-census.mjs as a reporter.
 *
 * The census asks one question after the tier ran - did every file on disk execute at least one test and
 * skip none? - so the fixtures below are the edit shapes that used to hide a gate and that no source reading
 * could enumerate: a gate on a variable nobody sets (the pair renamed), a gate read through a helper, an
 * `env` alias, a file that registers no tests, a file that fails to load. Not one of them is recognised by
 * its text; each is caught because its tests did not execute.
 */
// js-yaml ships no types here; so it is loaded untyped, as tests/scripts/ci-guard-coverage.test.ts does.
const yaml = createRequire(path.join(process.cwd(), 'package.json'))('js-yaml') as { load: (source: string) => unknown }
const repoRoot = process.cwd()
const reporter = path.join(repoRoot, 'scripts', 'db-tier-census.mjs')

type Fixture = Record<string, string>

function runCensus(fixture: Fixture, options: { run?: string[]; shard?: string } = {}): { ok: boolean; problems: string[]; executed: number; stdout: string; status: number | null } {
  const root = mkdtempSync(path.join(os.tmpdir(), 'db-tier-census-'))
  try {
    for (const [name, body] of Object.entries(fixture)) {
      mkdirSync(path.dirname(path.join(root, 'tier', name)), { recursive: true })
      writeFileSync(path.join(root, 'tier', name), body)
    }
    const verdictFile = path.join(root, 'verdict.json')
    const env: NodeJS.ProcessEnv = { ...process.env, DB_TIER_ROOT: root, DB_TIER_DIR: 'tier', DB_TIER_CENSUS_OUT: verdictFile, NODE_OPTIONS: '' }
    delete env.NODE_TEST_CONTEXT
    delete env.DB_TIER_SHARD
    if (options.shard !== undefined) env.DB_TIER_SHARD = options.shard
    const files = (options.run ?? Object.keys(fixture).filter((name) => name.endsWith('.test.ts'))).map((name) => path.join(root, 'tier', name))
    const run = spawnSync(
      process.execPath,
      ['--experimental-strip-types', '--no-warnings', '--test', '--test-reporter', reporter, '--test-reporter-destination', 'stdout', ...files],
      {
        cwd: root,
        encoding: 'utf8',
        // NODE_TEST_CONTEXT (deleted above) is what makes a child `node --test` believe it is a SUBTEST of this run and stay silent.
        env,
      },
    )
    let verdict: { ok: boolean; problems: string[]; executed: number }
    try {
      verdict = JSON.parse(readFileSync(verdictFile, 'utf8'))
    } catch {
      assert.fail(`the reporter wrote no verdict.\nstdout: ${run.stdout}\nstderr: ${run.stderr}`)
    }
    return { ...verdict, stdout: run.stdout, status: run.status }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

const EXECUTES = `import test from 'node:test'\ntest('runs', () => {})\n`

test('a tier whose every file executes its tests is clean', () => {
  const result = runCensus({ 'a.test.ts': EXECUTES, 'nested/b.test.ts': EXECUTES })
  assert.deepEqual(result.problems, [])
  assert.equal(result.ok, true)
  assert.equal(result.executed, 2)
})

test('a file gated on a variable NOBODY SETS reports its tests skipped - the renamed pair, and the dropped pair', () => {
  const result = runCensus({
    'ok.test.ts': EXECUTES,
    'gated.test.ts': `import test from 'node:test'\nconst RUN = process.env.RUN_DB_SUITE_TESTS === '1'\ntest('needs db', { skip: !RUN && 'set RUN_DB_SUITE_TESTS=1' }, () => {})\ntest('needs db too', { skip: !RUN }, () => {})\n`,
  })
  assert.equal(result.ok, false)
  assert.match(result.problems.join('\n'), /gated\.test\.ts: 2 skipped/)
  assert.match(result.problems.join('\n'), /gated\.test\.ts: executed ZERO tests/)
  assert.ok(!result.problems.some((problem) => problem.includes('ok.test.ts')), 'and the clean file is not blamed')
})

test('the gate is invisible to the census, so every way of reading it is caught the same', () => {
  const shapes: Record<string, string> = {
    'aliased-env.test.ts': `import test from 'node:test'\nconst { env } = process\ntest('t', { skip: env.UNSET_GATE !== '1' }, () => {})\n`,
    'copied-env.test.ts': `import test from 'node:test'\nconst e = { ...process.env }\ntest('t', { skip: e.UNSET_GATE !== '1' }, () => {})\n`,
    'assembled-name.test.ts': `import test from 'node:test'\nconst name = 'UNSET_' + 'GATE'\ntest('t', { skip: process.env[name] !== '1' }, () => {})\n`,
    'via-helper.test.ts': `import test from 'node:test'\nimport { skipUnlessGated } from './gate-helper.ts'\ntest('t', { skip: skipUnlessGated() }, () => {})\n`,
    'gate-helper.ts': `export const skipUnlessGated = () => process.env.UNSET_GATE !== '1'\n`,
  }
  const result = runCensus(shapes)
  assert.equal(result.ok, false)
  for (const file of ['aliased-env', 'copied-env', 'assembled-name', 'via-helper']) {
    assert.match(result.problems.join('\n'), new RegExp(`${file}\\.test\\.ts: 1 skipped`), file)
  }
})

test('a file that registers no tests is a violation and not an absence', () => {
  const result = runCensus({ 'ok.test.ts': EXECUTES, 'empty.test.ts': `export {}\n` })
  assert.equal(result.ok, false)
  assert.match(result.problems.join('\n'), /empty\.test\.ts: reported NO tests/)
})

test('a file that fails to load fails the run itself (the runner reports it as a failed test, which counts as executed)', () => {
  const result = runCensus({ 'ok.test.ts': EXECUTES, 'broken.test.ts': `import './does-not-exist.ts'\n` })
  assert.notEqual(result.status, 0, 'the runner exits non-zero for it; the wrapper propagates that status')
})

test('one skip among executed tests still fails: the tier is expected to run in full', () => {
  const result = runCensus({
    'mixed.test.ts': `import test from 'node:test'\ntest('a', () => {})\ntest('b', { skip: 'because' }, () => {})\n`,
  })
  assert.equal(result.ok, false)
  assert.match(result.problems.join('\n'), /mixed\.test\.ts: 1 skipped and not allowed by name \(b \(because\)\)/)
})

test('a failing test counts as executed - the runner fails the run for it, the census does not double-report', () => {
  const result = runCensus({ 'red.test.ts': `import test from 'node:test'\ntest('red', () => { throw new Error('x') })\n` })
  assert.equal(result.ok, true)
  assert.equal(result.executed, 1)
})

test('an empty tier is blind, not clean', () => {
  const result = runCensus({ 'README.md': 'nothing here\n' })
  assert.equal(result.ok, false)
  assert.match(result.problems.join('\n'), /NO test files/)
})

test('package.json test:db runs the census wrapper and nothing else', () => {
  // Equality over ONE fixed string, not a reading of an open space: a spelling the wrapper does not own
  // (`tsx --test tests/db/**`, with or without the gate pair) is exactly the edit that would bypass the census.
  const pkg = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8')) as { scripts: Record<string, string> }
  assert.equal(pkg.scripts['test:db'], 'node scripts/run-db-tier.mjs')
})

test('package.json test:concurrency runs the SAME census wrapper, on its own tier directory', () => {
  // The concurrency tier used to be a bare `tsx --test` with RUN_DB_CONCURRENCY_TESTS=1 and no tripwire: drop the
  // variable and every test skipped inside a green job. It now answers to the census like tests/db does.
  const pkg = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8')) as { scripts: Record<string, string> }
  assert.equal(pkg.scripts['test:concurrency'], 'node scripts/run-db-tier.mjs concurrency')
  const wrapper = readFileSync(path.join(repoRoot, 'scripts', 'run-db-tier.mjs'), 'utf8')
  assert.match(wrapper, /concurrency: \{\s*dir: 'tests\/concurrency'/)
  assert.match(wrapper, /DB_TIER_DIR: tier\.dir/, 'the reporter must be told which directory it is judging')
})

test('the wrapper refuses an unknown tier', () => {
  const run = spawnSync(process.execPath, [path.join(repoRoot, 'scripts', 'run-db-tier.mjs'), 'nonsense'], { encoding: 'utf8' })
  assert.equal(run.status, 1)
  assert.match(run.stderr, /unknown tier/)
})

test('the allowlist is by EXACT NAME with a per-file ceiling: it excuses no other skip and no file that executes nothing', () => {
  const file = '/r/tests/db/connection-schema-pinning.test.ts'
  const allowed = 'o3d-2k5r r24 (live): a Unix socket carries the pin, reports NO PEER, and is refused for it'
  const skip = (name: string) => ({ name, reason: 'r' })
  const verdict = (entry: { executed: number; skipped: Array<{ name: string; reason: string }>; todo: number }) =>
    evaluateCensus({ expected: [file], tally: new Map([[file, entry]]), allowedSkips: ALLOWED_SKIPS, root: '/r' })
  assert.deepEqual(ALLOWED_SKIPS['tests/db/connection-schema-pinning.test.ts'], { ceiling: 1, names: [allowed] })
  assert.equal(verdict({ executed: 3, skipped: [skip(allowed)], todo: 0 }).ok, true, 'the documented skip passes')
  assert.equal(verdict({ executed: 3, skipped: [skip(allowed), skip(allowed)], todo: 0 }).ok, false, 'over the ceiling fails')
  assert.equal(verdict({ executed: 3, skipped: [skip('some other test')], todo: 0 }).ok, false, 'a different skipped test in the same file fails')
  assert.equal(verdict({ executed: 0, skipped: [skip(allowed)], todo: 0 }).ok, false, 'a file that ran nothing is never excused')
  const other = '/r/tests/db/other.test.ts'
  assert.equal(
    evaluateCensus({ expected: [other], tally: new Map([[other, { executed: 1, skipped: [skip(allowed)], todo: 0 }]]), allowedSkips: ALLOWED_SKIPS, root: '/r' }).ok,
    false,
    'the allowance names one file; the same test name skipping anywhere else fails',
  )
})

/** THE PARTS. `DB_TIER_SHARD=k/n` splits a tier so CI can run it as parallel jobs; no file may fall between them. */
const partsOf = (files: string[], n: number) => Array.from({ length: n }, (_, index) => shardFiles(files, index + 1, n))
const partOf = (files: string[], n: number) => new Map(partsOf(files, n).flatMap((part, index) => part.map((file) => [file, index + 1] as const)))

test('for n = 1..5 the parts of the real tests/db list are disjoint and together are the whole list', () => {
  const all = tierFiles(repoRoot)
  for (let n = 1; n <= 5; n++) {
    const parts = partsOf(all, n)
    assert.deepEqual(parts.flat().sort(), [...all].sort(), `n=${n}: every file exactly once`)
    for (const part of parts) {
      assert.ok(part.length > 0, `n=${n}: no part is empty`)
      assert.deepEqual(part, all.filter((file) => part.includes(file)), 'a part keeps the order of the list')
    }
    assert.deepEqual(partsOf([...all].reverse(), n).map((part) => part.sort()), parts.map((part) => [...part].sort()), 'the split does not depend on the order given')
  }
})

test('an unlisted file goes to the part its name hashes to: sha1 of the repository-relative path, modulo n', () => {
  for (const file of tierFiles(repoRoot).filter((name) => !(name in SLOW_FILE_SECONDS))) {
    for (let n = 2; n <= 5; n++) {
      const expected = Number(BigInt(`0x${createHash('sha1').update(file).digest('hex')}`) % BigInt(n)) + 1
      assert.equal(partOf([file], n).get(file), expected, `${file} of ${n}`)
    }
  }
})

test('adding or removing an unlisted file moves no other file', () => {
  const all = tierFiles(repoRoot)
  const removed = all.find((file) => !(file in SLOW_FILE_SECONDS))
  assert.ok(removed)
  const added = 'tests/db/brand-new-file.test.ts'
  const changed = [...all.filter((file) => file !== removed), added].sort()
  for (let n = 2; n <= 5; n++) {
    const before = partOf(all, n)
    const after = partOf(changed, n)
    assert.equal(partsOf(changed, n).filter((part) => part.includes(added)).length, 1, 'the new file lands in exactly one part')
    for (const file of all) if (file !== removed) assert.equal(after.get(file), before.get(file), `${file} of ${n} did not move`)
  }
})

test('the listed files are spread by their seconds, and a listed file the tier does not have is not invented', () => {
  const listed = Object.keys(SLOW_FILE_SECONDS)
  const load = partsOf(listed, 3).map((part) => part.reduce((sum, file) => sum + (SLOW_FILE_SECONDS as Record<string, number>)[file], 0))
  assert.ok(Math.max(...load) - Math.min(...load) <= Math.max(...Object.values(SLOW_FILE_SECONDS)), `${load}`)
  const one = ['tests/db/unlisted.test.ts', listed[1]]
  assert.deepEqual(partsOf(one, 3).flat().sort(), [...one].sort())
})

const weights = SLOW_FILE_SECONDS as Record<string, number>
const listedUnder = (prefix: string) => Object.keys(weights).filter((file) => file.startsWith(prefix))

test('for n = 1..5 the parts of the real tests/concurrency list are disjoint and together are the whole list', () => {
  const all = tierFiles(repoRoot, 'tests/concurrency')
  for (let n = 1; n <= 5; n++) {
    const parts = partsOf(all, n)
    assert.deepEqual(parts.flat().sort(), [...all].sort(), `n=${n}: every file exactly once`)
    for (const part of parts) {
      assert.ok(part.length > 0, `n=${n}: no part is empty`)
      assert.deepEqual(part, all.filter((file) => part.includes(file)), 'a part keeps the order of the list')
    }
  }
})

test('the slow files of tests/concurrency are spread over its five parts by their seconds', () => {
  const listed = listedUnder('tests/concurrency/')
  assert.ok(listed.length > 0, 'the concurrency tier has weights')
  const load = partsOf(tierFiles(repoRoot, 'tests/concurrency'), 5).map((part) => part.reduce((sum, file) => sum + (weights[file] ?? 0), 0))
  assert.ok(Math.max(...load) - Math.min(...load) <= Math.max(...listed.map((file) => weights[file])), `${load}`)
})

test('the weights of tests/concurrency move no tests/db file', () => {
  const all = tierFiles(repoRoot)
  const listed = listedUnder('tests/concurrency/')
  assert.ok(listed.length > 0, 'PRECONDITION: there are concurrency weights to take away')
  const withThem = [1, 2, 3, 4, 5].map((n) => partsOf(all, n))
  const saved = listed.map((file) => [file, weights[file]] as const)
  try {
    for (const file of listed) delete weights[file]
    assert.deepEqual([1, 2, 3, 4, 5].map((n) => partsOf(all, n)), withThem)
  } finally {
    for (const [file, seconds] of saved) weights[file] = seconds
  }
})

test('every weight entry names an existing file', () => {
  const entries = Object.entries(SLOW_FILE_SECONDS)
  assert.ok(entries.length > 0)
  for (const [file, seconds] of entries) {
    assert.ok(existsSync(path.join(repoRoot, file)), `${file} is listed with a weight and does not exist`)
    assert.ok(Number.isFinite(seconds) && (seconds as number) > 0, file)
  }
})

/** The real wrapper and reporter, copied into a throwaway repo root: nothing of this repo's tiers can run from there. */
function runWrapper(fixture: Fixture, shard: string) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'db-tier-wrapper-'))
  try {
    for (const script of ['run-db-tier.mjs', 'db-tier-census.mjs']) {
      mkdirSync(path.join(root, 'scripts'), { recursive: true })
      copyFileSync(path.join(repoRoot, 'scripts', script), path.join(root, 'scripts', script))
    }
    symlinkSync(path.join(repoRoot, 'node_modules'), path.join(root, 'node_modules'))
    mkdirSync(path.join(root, 'tests', 'db'), { recursive: true })
    writeFileSync(path.join(root, 'tests', 'no-outbound-network.cjs'), '')
    for (const [name, body] of Object.entries(fixture)) writeFileSync(path.join(root, 'tests', 'db', name), body)
    const env: NodeJS.ProcessEnv = { ...process.env, DB_TIER_SHARD: shard, NODE_OPTIONS: '' }
    delete env.NODE_TEST_CONTEXT
    return spawnSync(process.execPath, [path.join(root, 'scripts', 'run-db-tier.mjs')], { cwd: root, encoding: 'utf8', env, timeout: 120_000 })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

test('the wrapper runs only the files of its part, and the census it ends with agrees', () => {
  // By name hash, tests/db/a.test.ts is part 1 of 2 and tests/db/c.test.ts is part 2; the latter fails if it runs.
  const fixture = { 'a.test.ts': EXECUTES, 'c.test.ts': `import test from 'node:test'\ntest('runs', () => { throw new Error('c') })\n` }
  assert.deepEqual(shardFiles(['tests/db/a.test.ts', 'tests/db/c.test.ts'], 1, 2), ['tests/db/a.test.ts'])
  const first = runWrapper(fixture, '1/2')
  assert.equal(first.status, 0, `${first.stdout}\n${first.stderr}`)
  assert.match(first.stdout, /db-tier census: OK - 1 files, 1 tests executed/)
  assert.notEqual(runWrapper(fixture, '2/2').status, 0, 'the other part runs the failing file')
})

test('a malformed part, or one with no files, exits 1 with a message before anything runs', () => {
  for (const shard of ['', 'x', '1', '1/', '/3', '0/3', '4/3', '1/0', '0/0', '-1/3', '1.5/3', '1/3/3', ' 1/3', '1/3 ']) {
    const run = runWrapper({ 'a.test.ts': EXECUTES }, shard)
    assert.equal(run.status, 1, JSON.stringify(shard))
    assert.match(run.stderr, /DB_TIER_SHARD/, JSON.stringify(shard))
    assert.equal(run.stdout, '', `${JSON.stringify(shard)}: nothing ran`)
  }
  const empty = runWrapper({ 'a.test.ts': EXECUTES }, '2/2')
  assert.equal(empty.status, 1)
  assert.match(empty.stderr, /DB_TIER_SHARD.*no files|no files.*DB_TIER_SHARD/)
  assert.equal(empty.stdout, '')
})

test('the census of a part flags a missing file of that part and a file of another part', () => {
  const fixture = { 'a.test.ts': EXECUTES, 'b.test.ts': EXECUTES, 'c.test.ts': EXECUTES, 'd.test.ts': EXECUTES }
  const names = Object.keys(fixture).map((name) => `tier/${name}`)
  const [mine, theirs] = [1, 2].map((k) => shardFiles(names, k, 2).map((name) => name.slice('tier/'.length)))
  assert.ok(mine.length >= 2 && theirs.length >= 1, `PRECONDITION: ${mine} / ${theirs}`)
  const clean = runCensus(fixture, { shard: '1/2', run: mine })
  assert.deepEqual(clean.problems, [])
  const missing = runCensus(fixture, { shard: '1/2', run: mine.slice(1) })
  assert.equal(missing.ok, false)
  assert.equal(missing.problems.length, 1)
  assert.ok(missing.problems[0].includes(`${mine[0]}: reported NO tests`), missing.problems[0])
  const foreign = runCensus(fixture, { shard: '1/2', run: [...mine, theirs[0]] })
  assert.equal(foreign.ok, false)
  assert.equal(foreign.problems.length, 1)
  assert.ok(foreign.problems[0].includes(`${theirs[0]}: ran but is not`), foreign.problems[0])
})

type Step = { id?: string; name?: string; run?: string; env?: Record<string, string>; if?: string; 'continue-on-error'?: unknown }
type Job = {
  name?: string
  needs?: string | string[]
  if?: string
  env?: Record<string, string>
  services?: Record<string, unknown>
  strategy?: { 'fail-fast'?: boolean; matrix?: Record<string, unknown> }
  'timeout-minutes'?: number
  'continue-on-error'?: unknown
  steps: Step[]
}

test('the workflow runs every part of 3, and db-backed-regressions passes only when all of them did', () => {
  // THE GUARD AGAINST A DROPPED PART: a matrix that lists fewer than k/3 for every k leaves files that run nowhere.
  const workflow = yaml.load(readFileSync(path.join(repoRoot, '.github', 'workflows', 'schema-guardrails.yml'), 'utf8')) as { jobs: Record<string, Job> }
  const part = workflow.jobs['db-backed-regressions-part']
  assert.ok(part, 'the matrix job exists')
  assert.deepEqual(part.strategy, { 'fail-fast': false, matrix: { shard: ['1/3', '2/3', '3/3'] } })
  assert.equal(part['timeout-minutes'], 45)
  assert.ok(part.services?.postgres, 'each part has its own database')
  assert.equal(part.if, undefined)
  assert.equal(part['continue-on-error'], undefined)
  const testSteps = part.steps.filter((step) => step.run?.trim() === 'npm run test:db')
  assert.equal(testSteps.length, 1)
  assert.equal(testSteps[0].env?.DB_TIER_SHARD, '${{ matrix.shard }}')
  assert.equal(testSteps[0].if, undefined)
  assert.equal(testSteps[0]['continue-on-error'], undefined)
  assert.equal(part.env?.DB_TIER_SHARD, undefined, 'the part is set on the test step only')
  assert.equal(part.steps.filter((step) => step.env?.DB_TIER_SHARD !== undefined).length, 1)
  // Anywhere else (workflow env, another job's env, a run line) it would cut that tier to a part of its files and stay green.
  // The other place is the concurrency tier's test step, pinned below.
  assert.equal(JSON.stringify(workflow).match(/DB_TIER_SHARD/g)?.length, 2, 'the variable appears on the two test steps and nowhere else')

  assertGate(workflow.jobs, 'db-backed-regressions')
})

/** The one result over a matrix of parts: it runs whatever happened to them and passes on `success` alone. */
function assertGate(jobs: Record<string, Job>, key: string) {
  const gate = jobs[key]
  assert.ok(gate, 'the job a branch rule can require exists under its key')
  assert.equal(gate.name, undefined, 'and has no other name')
  assert.deepEqual([gate.needs].flat(), [`${key}-part`])
  assert.equal(gate.if, 'always()')
  assert.equal(gate['continue-on-error'], undefined)
  assert.equal(gate.steps.length, 1)
  const [step] = gate.steps
  assert.equal(step.if, undefined)
  assert.equal(step['continue-on-error'], undefined)
  assert.deepEqual(step.env, { PARTS_RESULT: `\${{ needs.${key}-part.result }}` })
  for (const [result, passes] of [['success', true], ['failure', false], ['cancelled', false], ['skipped', false], ['', false]] as const) {
    const run = spawnSync('bash', ['-eo', 'pipefail', '-c', step.run ?? 'exit 99'], { encoding: 'utf8', env: { ...process.env, PARTS_RESULT: result } })
    assert.equal(run.status === 0, passes, `result ${JSON.stringify(result)}`)
  }
}

test('the workflow runs every part of 5 of the concurrency tier, and concurrency-regressions passes only when all of them did', () => {
  const workflow = yaml.load(readFileSync(path.join(repoRoot, '.github', 'workflows', 'schema-guardrails.yml'), 'utf8')) as { jobs: Record<string, Job> }
  const part = workflow.jobs['concurrency-regressions-part']
  assert.ok(part, 'the matrix job exists')
  assert.deepEqual(part.strategy, { 'fail-fast': false, matrix: { shard: ['1/5', '2/5', '3/5', '4/5', '5/5'] } })
  assert.equal(part['timeout-minutes'], 45)
  assert.ok(part.services?.postgres, 'each part has its own database')
  assert.equal(part.if, undefined)
  assert.equal(part['continue-on-error'], undefined)
  assert.deepEqual(part.env, { DATABASE_URL: 'postgresql://postgres:postgres@127.0.0.1:5432/ims_ci?schema=public' }, 'ordinary queries use the published port')

  const index = part.steps.findIndex((step) => step.run?.trim() === 'npm run test:concurrency')
  assert.ok(index >= 0, 'the part runs the tier')
  const testStep = part.steps[index]
  assert.equal(testStep.if, undefined)
  assert.equal(testStep['continue-on-error'], undefined)
  assert.deepEqual(testStep.env, {
    DATABASE_SESSION_LOCK_URL: '${{ steps.direct-db.outputs.url }}',
    IMS_CONCURRENCY_SCRATCH_DB: 'ims_ci',
    DB_TIER_SHARD: '${{ matrix.shard }}',
  })
  assert.equal(part.steps.filter((step) => step.env?.DB_TIER_SHARD !== undefined).length, 1)
  const before = part.steps.slice(0, index)
  assert.ok(before.some((step) => step.id === 'direct-db'), 'the direct address is resolved first')
  const migrated = before.findIndex((step) => step.run?.startsWith('npx prisma migrate deploy'))
  const stamped = before.findIndex((step) => step.run === 'npm run db:stamp-scratch -- ims_ci')
  assert.ok(migrated >= 0 && stamped > migrated, 'the database is migrated and then stamped')

  assertGate(workflow.jobs, 'concurrency-regressions')
})

test('no other job of any workflow runs the concurrency tier', () => {
  const dir = path.join(repoRoot, '.github', 'workflows')
  const runners: string[] = []
  for (const name of readdirSync(dir).filter((file) => /\.ya?ml$/.test(file))) {
    const workflow = yaml.load(readFileSync(path.join(dir, name), 'utf8')) as { jobs: Record<string, { steps?: Step[] }> }
    for (const [key, job] of Object.entries(workflow.jobs)) {
      for (const step of job.steps ?? []) {
        if (/test:concurrency|run-db-tier\.mjs\s+concurrency|tests\/concurrency\/|validate:db/.test(step.run ?? '')) runners.push(`${name}:${key}`)
      }
    }
  }
  assert.deepEqual(runners, ['schema-guardrails.yml:concurrency-regressions-part'])
})
