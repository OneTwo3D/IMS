#!/usr/bin/env node
// Finds the unit tests whose SUBJECT is Markdown: tests that read a file under docs/ or help-docs/, or a
// *.md file, and assert on its contents. The Production Readiness classifier skips the `validate` job (and
// with it `test:unit`) for a diff that touches only Markdown, so a docs-only change could break one of these
// tests with CI staying green. The `docs-subject-tests` job in .github/workflows/static-guards.yml is
// ungated and runs exactly this set (`node scripts/docs-subject-tests.mjs --run`).
//
// Discovery is by scan, not by a hand-kept list, so a new docs-asserting test is covered the day it lands.
// Over-inclusion only costs seconds; the scan errs that way. Node built-ins only.
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

// Tests that need a scratch database or other live service never belong in a no-install, no-database job.
const EXCLUDED_DIRS = ['tests/concurrency/']

const FS_READ_RE = /\b(?:readFileSync|readFile|readdirSync|readdir|existsSync|statSync)\b/
const DOCS_DIR_LITERAL_RE = /(['"`])(?:[^'"`\n]*\/)?(?:docs|help-docs)(?:\/[^'"`\n]*)?\1/
const MARKDOWN_LITERAL_RE = /(['"`])[^'"`\n]*\.md\1/

export function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .map((line) => (/^\s*\/\//.test(line) ? '' : line))
    .join('\n')
}

// True when the test source reads a Markdown / docs path. Comments are ignored: a comment that mentions
// docs/ is not a subject.
export function isDocsSubjectTest(source) {
  const code = stripComments(source)
  if (!FS_READ_RE.test(code)) return false
  return DOCS_DIR_LITERAL_RE.test(code) || MARKDOWN_LITERAL_RE.test(code)
}

export function isExcluded(relPath) {
  return EXCLUDED_DIRS.some((dir) => relPath.startsWith(dir))
}

function walk(dir, out) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'fixtures') continue
      walk(full, out)
    } else if (entry.name.endsWith('.test.ts')) {
      out.push(full)
    }
  }
}

export function findDocsSubjectTests(root) {
  const files = []
  walk(join(root, 'tests'), files)
  return files
    .map((f) => relative(root, f).split(sep).join('/'))
    .filter((rel) => !isExcluded(rel))
    .filter((rel) => isDocsSubjectTest(readFileSync(join(root, rel), 'utf8')))
    .sort()
}

const invokedDirectly = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]
if (invokedDirectly) {
  const root = process.cwd()
  const tests = findDocsSubjectTests(root)
  if (tests.length === 0) {
    console.error('docs-subject-tests: no docs-asserting tests found; the scan is broken, refusing to pass')
    process.exit(1)
  }
  if (!process.argv.includes('--run')) {
    console.log(tests.join('\n'))
    process.exit(0)
  }
  const result = spawnSync(
    process.execPath,
    [
      join('node_modules', 'tsx', 'dist', 'cli.mjs'),
      '--test',
      '--import', './tests/temp-dir-sentinel.ts',
      '--import', './tests/no-outbound-network.cjs',
      '--experimental-test-module-mocks',
      ...tests,
    ],
    { stdio: 'inherit', cwd: root },
  )
  process.exit(result.status ?? 1)
}
