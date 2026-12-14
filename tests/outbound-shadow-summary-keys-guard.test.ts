import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'

import { SHADOW_SUMMARY_KEPT_KEYS } from '@/lib/domain/outbound-shadow/retention'

// Compaction of outbound_shadow_writes keeps ONLY the summary keys in SHADOW_SUMMARY_KEPT_KEYS (the compaction SQL is built from that list). A reader
// that filters on any other summary key would read a compacted row as "not shadowed" (double post, deletable P1-era order). This guard scans every
// reader of the table for summary-key filters and fails on a key outside the list.

const ROOTS = ['app', 'lib', 'scripts']
const SKIP_DIRS = new Set(['node_modules', 'generated'])
const EXTENSIONS = /\.(ts|tsx|mjs|js)$/
const KEPT = new Set<string>(SHADOW_SUMMARY_KEPT_KEYS)

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue
    const path = join(dir, name)
    if (statSync(path).isDirectory()) walk(path, out)
    else if (EXTENSIONS.test(name)) out.push(path)
  }
  return out
}

/** The text between the brace at `open` and its match (exclusive). */
function balanced(text: string, open: number): string {
  let depth = 0
  for (let i = open; i < text.length; i++) {
    if (text[i] === '{') depth++
    else if (text[i] === '}' && --depth === 0) return text.slice(open + 1, i)
  }
  return text.slice(open + 1)
}

/** Top-level keys of an object literal body: `a: x, 'b': y, [c]: z` -> a, b. */
function topLevelKeys(body: string): string[] {
  const keys: string[] = []
  let depth = 0
  let start = 0
  const flush = (end: number) => {
    const m = /^\s*(?:'([^']+)'|"([^"]+)"|([A-Za-z_$][\w$]*))\s*(?::|$)/.exec(body.slice(start, end))
    if (m) keys.push(m[1] ?? m[2] ?? m[3]!)
    else if (/\S/.test(body.slice(start, end)) && !/^\s*\.\.\./.test(body.slice(start, end))) keys.push(`<non-literal: ${body.slice(start, end).trim().slice(0, 40)}>`)
  }
  for (let i = 0; i < body.length; i++) {
    const c = body[i]
    if (c === '{' || c === '[' || c === '(') depth++
    else if (c === '}' || c === ']' || c === ')') depth--
    else if (c === ',' && depth === 0) { flush(i); start = i + 1 }
  }
  flush(body.length)
  return keys
}

export type SummaryKeyUse = { file: string; key: string; how: string }

export function summaryKeyUses(file: string, text: string): SummaryKeyUse[] {
  const uses: SummaryKeyUse[] = []
  const readsShadow = /outbound_shadow_writes|outboundShadowWrite\b/.test(text)
  // summaryEquals (the shared reader's filter) in ANY file: its keys become `summary ->> key` in findDurableShadowRecords.
  for (const m of text.matchAll(/summaryEquals\??\s*:\s*(?:\w+\s*\?\s*)?\{/g)) {
    for (const key of topLevelKeys(balanced(text, m.index! + m[0].lastIndexOf('{')))) uses.push({ file, key, how: 'summaryEquals' })
  }
  if (!readsShadow) return uses
  // Raw SQL: summary ->> 'key', summary -> 'key', summary #>> '{key}', summary ? 'key', summary @> '{...}'
  for (const m of text.matchAll(/\bsummary\s*(?:->>|->)\s*'([^']+)'/g)) uses.push({ file, key: m[1]!, how: "summary ->> 'key'" })
  for (const m of text.matchAll(/\bsummary\s*#>>?\s*'\{([^}']+)\}'/g)) uses.push({ file, key: m[1]!.split(',')[0]!.trim(), how: 'summary #>>' })
  for (const m of text.matchAll(/\bsummary\s*\?\|?&?\s*'([^']+)'/g)) uses.push({ file, key: m[1]!, how: 'summary ?' })
  for (const m of text.matchAll(/\bsummary\s*@>\s*'(\{[^']*\})'/g)) {
    for (const key of topLevelKeys(m[1]!.slice(1, -1))) uses.push({ file, key: key.replace(/^"|"$/g, ''), how: 'summary @>' })
  }
  // Dynamic key in SQL: only the summaryEquals reader may do it (its callers are checked above).
  if (/\bsummary\s*->>?\s*\$\{/.test(text)) uses.push({ file, key: '<dynamic>', how: 'summary ->> ${key}' })
  // Prisma JSON filter: summary: { path: ['key', ...] }
  for (const m of text.matchAll(/\bsummary\s*:\s*\{\s*path\s*:\s*\[\s*(['"])([^'"]+)\1/g)) uses.push({ file, key: m[2]!, how: 'summary: { path }' })
  return uses
}

test('the guard recognises each filter shape (so a quiet regex break cannot make the scan vacuous)', () => {
  const shapes = summaryKeyUses('x.ts', [
    "// outbound_shadow_writes",
    "sql`... summary ->> 'alpha' = ${v}`",
    "sql`... summary #>> '{beta,inner}' = ${v}`",
    "sql`... summary ? 'gamma'`",
    "sql`... summary @> '{\"delta\": 1}'`",
    "{ summary: { path: ['epsilon'], equals: 1 } }",
    "{ summaryEquals: { zeta: 'a', 'eta': b, theta } }",
  ].join('\n')).map((use) => use.key).sort()
  assert.deepEqual(shapes, ['alpha', 'beta', 'delta', 'epsilon', 'eta', 'gamma', 'theta', 'zeta'])
})

test('every summary key a reader of outbound_shadow_writes filters on survives compaction', () => {
  const files = ROOTS.flatMap((root) => walk(root))
  const all = files.flatMap((file) => summaryKeyUses(file, readFileSync(file, 'utf8')))
  // Not vacuous: the known readers' keys are found.
  const found = new Set(all.map((use) => use.key))
  for (const key of SHADOW_SUMMARY_KEPT_KEYS) assert.ok(found.has(key), `scan found a reader of summary key ${key}`)
  const offenders = all.filter((use) => use.key !== '<dynamic>' && !KEPT.has(use.key))
  assert.deepEqual(offenders, [], `a reader filters on a summary key that compaction clears; add it to SHADOW_SUMMARY_KEPT_KEYS (then it survives compaction) or stop filtering on it: ${JSON.stringify(offenders)}`)
  // The only dynamic-key reader is the shared one whose callers pass summaryEquals (checked above).
  const dynamic = [...new Set(all.filter((use) => use.key === '<dynamic>').map((use) => use.file))]
  assert.deepEqual(dynamic, ['lib/domain/outbound-shadow/durable-evidence.ts'])
})
