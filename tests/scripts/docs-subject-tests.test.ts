/**
 * TESTS WHOSE SUBJECT IS MARKDOWN RUN WHERE A MARKDOWN-ONLY DIFF CANNOT SKIP THEM
 *
 * The Production Readiness classifier skips `validate` (and with it `test:unit`) when every changed path is
 * `*.md`, `docs/*`, `.gitignore` or `CHANGELOG.md`. Tests that read docs/ or help-docs/ and assert on what
 * they say would then never run for the one kind of diff that can break them. scripts/docs-subject-tests.mjs
 * finds them by scan, and the `docs-subject-tests` job in static-guards.yml runs them with no gate. This file
 * pins (1) the detector, (2) the repository census, (3) the shape of the job.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import test from 'node:test'

import { findDocsSubjectTests, isDocsSubjectTest, isExcluded, stripComments } from '../../scripts/docs-subject-tests.mjs'

const REPO = process.cwd()
const require = createRequire(import.meta.url)

test('detector: a test that reads a docs/ or help-docs/ path is a docs-subject test', () => {
  assert.equal(isDocsSubjectTest(`const t = readFileSync(join(ROOT, 'docs/operations.md'), 'utf8')`), true)
  assert.equal(isDocsSubjectTest(`const t = readFileSync(join(ROOT, 'help-docs', 'orders.md'), 'utf8')`), true)
  assert.equal(isDocsSubjectTest(`const t = readdirSync(join(ROOT, 'docs'))`), true)
  assert.equal(isDocsSubjectTest('const t = readFileSync(`${ROOT}/docs/x.md`, "utf8")'), true)
})

test('detector: any Markdown file read counts, including CLAUDE.md and README.md', () => {
  assert.equal(isDocsSubjectTest(`readFileSync('CLAUDE.md', 'utf8')`), true)
  assert.equal(isDocsSubjectTest(`existsSync(join(ROOT, 'README.md'))`), true)
})

test('detector: naming a docs path without reading a file is not a subject', () => {
  assert.equal(isDocsSubjectTest(`const p = 'docs/operations.md'`), false)
  assert.equal(isDocsSubjectTest(`readFileSync('lib/foo.ts', 'utf8')`), false)
  assert.equal(isDocsSubjectTest(`readFileSync('lib/documents/x.ts', 'utf8')`), false)
})

test('detector: a comment that mentions docs/ is not a subject', () => {
  const src = `// see docs/operations.md\n/* docs/x.md */\nreadFileSync('lib/foo.ts', 'utf8')`
  assert.equal(isDocsSubjectTest(src), false)
  assert.equal(stripComments(src).includes('docs/'), false)
})

test('exclusion: concurrency tests (scratch database) never join the no-database job', () => {
  assert.equal(isExcluded('tests/concurrency/x.concurrent.test.ts'), true)
  assert.equal(isExcluded('tests/ops/readiness-gate-docs.test.ts'), false)
})

test('census: the real repository yields known docs-asserting tests and no concurrency test', () => {
  const found: string[] = findDocsSubjectTests(REPO)
  assert.ok(found.length >= 20, `expected the scan to find the docs-asserting tests, found ${found.length}`)
  for (const known of [
    'tests/ops/readiness-gate-docs.test.ts',
    'tests/security/outbound-write-hold-docs.test.ts',
    'tests/cron/doc-cadence-matches-registry.test.ts',
    'tests/scripts/admin-credential-docs.test.ts',
  ]) {
    assert.ok(found.includes(known), `${known} reads Markdown and must be in the set`)
  }
  assert.ok(found.every((f) => !f.startsWith('tests/concurrency/')))
  assert.ok(found.every((f) => f.endsWith('.test.ts')))
})

test('census: every discovered file is one that exists and still matches the detector (no stale path)', () => {
  for (const rel of findDocsSubjectTests(REPO) as string[]) {
    assert.equal(isDocsSubjectTest(readFileSync(join(REPO, rel), 'utf8')), true, rel)
  }
})

type Json = Record<string, unknown>
const yaml = require('js-yaml') as { load: (s: string) => Json }
const workflow = yaml.load(readFileSync(join(REPO, '.github/workflows/static-guards.yml'), 'utf8'))
const job = (workflow.jobs as Record<string, Json>)['docs-subject-tests']

test('workflow: static-guards.yml has a docs-subject-tests job with no gate of any kind', () => {
  assert.ok(job, 'job docs-subject-tests is missing')
  for (const key of ['if', 'needs', 'continue-on-error']) assert.ok(!(key in job), `job must not set ${key}`)
  for (const step of job.steps as Json[]) {
    assert.ok(!('if' in step), 'no step may be conditional')
    assert.ok(!('continue-on-error' in step), 'no step may continue on error')
  }
})

test('workflow: the job installs, generates the Prisma client, then runs the scan with --run', () => {
  const runs = (job.steps as Json[]).map((s) => s.run).filter((r): r is string => typeof r === 'string')
  assert.ok(runs.includes('npm ci'))
  assert.ok(runs.some((r) => /^npx prisma generate\b/.test(r)))
  assert.ok(runs.includes('node scripts/docs-subject-tests.mjs --run'))
})

test('workflow: a Markdown-only diff does not drop the job (no path filter on the workflow)', () => {
  const on = workflow.on as Json
  for (const cfg of Object.values(on)) {
    if (cfg && typeof cfg === 'object') {
      assert.ok(!('paths' in cfg) && !('paths-ignore' in cfg), 'static-guards.yml must have no path filter')
    }
  }
})
