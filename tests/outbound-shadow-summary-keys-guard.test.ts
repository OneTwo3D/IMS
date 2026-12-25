import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import ts from 'typescript'

import { SHADOW_SUMMARY_KEPT_KEYS } from '@/lib/domain/outbound-shadow/retention'

// Compaction of outbound_shadow_writes keeps ONLY the summary keys in SHADOW_SUMMARY_KEPT_KEYS (the compaction SQL is built from that list). A reader
// that filters on any other summary key would read a compacted row as "not shadowed" (double post, deletable P1-era order). This guard scans every
// reader of the table for summary-key filters and fails on a key outside the list. A summaryEquals value that is not an object literal (a variable, a
// spread, a shorthand, a computed key) cannot be checked, so it fails too; SQL is scanned in every file, with aliases, quotes, casts and the jsonb functions;
// and TypeScript that reads a key of a row's summary (row.summary.reference, row.summary['x'], const { x } = row.summary) is covered where a file reads the table.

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

// A `.summary.key` read in a file that also reads the shadow table, on something that is NOT a shadow row (file:key -> why). Add here only after checking.
const TS_READ_EXEMPT = new Map<string, string>([
  ['lib/connectors/xero/daily-sync.ts:foreign', 'a pass-A2 batch bucket summary, not a shadow row'],
])

const NON_LITERAL = (what: string) => `<non-literal: ${what.replace(/\s+/g, ' ').trim().slice(0, 40)}>`

/** The key a property name spells, or null when it is computed (so not statically known). */
function propertyKey(name: ts.PropertyName): string | null {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name) || ts.isNumericLiteral(name)) return name.text
  return null
}

/** The keys a summaryEquals value can carry, resolved structurally: an object literal (also on either side of ?: / ?? / ||), anything else is not static. */
function equalsKeys(node: ts.Expression, sf: ts.SourceFile): string[] {
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isNonNullExpression(node)) return equalsKeys(node.expression, sf)
  if (ts.isObjectLiteralExpression(node)) {
    return node.properties.flatMap((prop): string[] => {
      if (ts.isPropertyAssignment(prop) || ts.isShorthandPropertyAssignment(prop)) {
        const key = propertyKey(prop.name)
        return [key ?? NON_LITERAL(prop.name.getText(sf))]
      }
      return [NON_LITERAL(prop.getText(sf))] // a spread, a method or an accessor
    })
  }
  if (ts.isConditionalExpression(node)) return [...equalsKeys(node.whenTrue, sf), ...equalsKeys(node.whenFalse, sf)]
  if (ts.isBinaryExpression(node) && [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken].includes(node.operatorToken.kind)) {
    return [...equalsKeys(node.left, sf), ...equalsKeys(node.right, sf)]
  }
  if ((ts.isIdentifier(node) && node.text === 'undefined') || node.kind === ts.SyntaxKind.NullKeyword) return []
  return [NON_LITERAL(node.getText(sf))] // a variable, a call, a member access: the keys cannot be seen here
}

/** Every `summaryEquals` supplied in the file (property, shorthand or spread-in object) and every read of a key of a row's `summary` in TypeScript. */
function astUses(file: string, text: string, readsShadowRows: boolean): SummaryKeyUse[] {
  const uses: SummaryKeyUse[] = []
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, /\.tsx$/.test(file) ? ts.ScriptKind.TSX : /\.(mjs|js)$/.test(file) ? ts.ScriptKind.JS : ts.ScriptKind.TS)
  const isSummary = (node: ts.Node) => (ts.isPropertyAccessExpression(node) && node.name.text === 'summary') || (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression) && node.argumentExpression.text === 'summary')
  const visit = (node: ts.Node) => {
    if (ts.isPropertyAssignment(node) && propertyKey(node.name) === 'summaryEquals') {
      for (const key of equalsKeys(node.initializer, sf)) uses.push({ file, key, how: 'summaryEquals' })
    } else if (ts.isShorthandPropertyAssignment(node) && node.name.text === 'summaryEquals') {
      uses.push({ file, key: NON_LITERAL('summaryEquals (shorthand)'), how: 'summaryEquals' })
    }
    if (readsShadowRows) {
      // row.summary.reference, row.summary?.reference, row.summary['reference'], row.summary[key]
      if (ts.isPropertyAccessExpression(node) && isSummary(node.expression) && !TS_READ_EXEMPT.has(`${file}:${node.name.text}`)) uses.push({ file, key: node.name.text, how: 'row.summary.key' })
      if (ts.isElementAccessExpression(node) && isSummary(node.expression)) {
        uses.push({ file, key: ts.isStringLiteralLike(node.argumentExpression) ? node.argumentExpression.text : NON_LITERAL(node.argumentExpression.getText(sf)), how: "row.summary['key']" })
      }
      // const { reference } = row.summary
      if (ts.isVariableDeclaration(node) && node.initializer && isSummary(node.initializer) && ts.isObjectBindingPattern(node.name)) {
        for (const element of node.name.elements) {
          const key = element.dotDotDotToken ? null : element.propertyName ? propertyKey(element.propertyName) : ts.isIdentifier(element.name) ? element.name.text : null
          uses.push({ file, key: key ?? NON_LITERAL(element.getText(sf)), how: 'const { key } = row.summary' })
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return uses
}

export type SummaryKeyUse = { file: string; key: string; how: string }

// A reference to the column in SQL text: summary, "summary", w.summary, w."summary", with an optional ::jsonb / ::json cast and parentheses.
const COLUMN = String.raw`\(?\s*(?:[A-Za-z_]\w*\s*\.\s*)?"?summary"?(?:\s*::\s*jsonb?)?\s*\)?`
const QUOTED = String.raw`'([^']+)'`

export function summaryKeyUses(file: string, text: string): SummaryKeyUse[] {
  const readsShadowRows = /outbound_shadow_writes|outboundShadowWrite\b/.test(text)
  const uses = astUses(file, text, readsShadowRows)
  // Raw SQL, in EVERY file (a shared fragment imported from another file reads the table without naming it):
  //   summary ->> 'key' | -> | #>> '{key}' | ? 'key' | ?| / ?& | @> '{...}' | jsonb_extract_path(_text)(summary, 'key') | jsonb_path_*(summary, '$.key')
  for (const m of text.matchAll(new RegExp(String.raw`${COLUMN}\s*(?:->>|->)\s*${QUOTED}`, 'g'))) uses.push({ file, key: m[1]!, how: "summary ->> 'key'" })
  for (const m of text.matchAll(new RegExp(String.raw`${COLUMN}\s*#>>?\s*'\{([^}']+)\}'`, 'g'))) uses.push({ file, key: m[1]!.split(',')[0]!.trim().replace(/^"|"$/g, ''), how: 'summary #>>' })
  for (const m of text.matchAll(new RegExp(String.raw`${COLUMN}\s*\?[|&]?\s*${QUOTED}`, 'g'))) uses.push({ file, key: m[1]!, how: 'summary ?' })
  for (const m of text.matchAll(new RegExp(String.raw`${COLUMN}\s*@>\s*'(\{[^']*\})'`, 'g'))) {
    for (const key of topLevelKeys(m[1]!.slice(1, -1))) uses.push({ file, key: key.replace(/^"|"$/g, ''), how: 'summary @>' })
  }
  for (const m of text.matchAll(new RegExp(String.raw`jsonb?_extract_path(?:_text)?\s*\(\s*(?:[A-Za-z_]\w*\s*\.\s*)?"?summary"?(?:\s*::\s*jsonb?)?\s*,\s*${QUOTED}`, 'g'))) uses.push({ file, key: m[1]!, how: 'jsonb_extract_path(summary, key)' })
  for (const m of text.matchAll(new RegExp(String.raw`jsonb_path_\w+\s*\(\s*(?:[A-Za-z_]\w*\s*\.\s*)?"?summary"?(?:\s*::\s*jsonb?)?\s*,\s*'\$\.?"?(\w+)`, 'g'))) uses.push({ file, key: m[1]!, how: 'jsonb_path_*(summary, $.key)' })
  // Dynamic key in SQL: only the summaryEquals reader may do it (its callers are checked structurally above).
  if (new RegExp(String.raw`${COLUMN}\s*(?:->>?|#>>?)\s*\$\{`).test(text) || new RegExp(String.raw`jsonb?_extract_path(?:_text)?\s*\(\s*(?:[A-Za-z_]\w*\s*\.\s*)?"?summary"?[^,]*,\s*\$\{`).test(text)) uses.push({ file, key: '<dynamic>', how: 'summary ->> ${key}' })
  // Prisma JSON filter: summary: { path: ['key', ...] } (other tables have a summary column too: only files that read this table)
  if (readsShadowRows) for (const m of text.matchAll(/\bsummary\s*:\s*\{\s*path\s*:\s*\[\s*(['"])([^'"]+)\1/g)) uses.push({ file, key: m[2]!, how: 'summary: { path }' })
  return uses
}


const keysOf = (text: string) => summaryKeyUses('x.ts', text).map((use) => use.key).sort()

test('the guard recognises each filter shape (so a quiet regex break cannot make the scan vacuous)', () => {
  const shapes = keysOf([
    "// outbound_shadow_writes",
    "sql`... summary ->> 'alpha' = ${v}`",
    "sql`... summary #>> '{beta,inner}' = ${v}`",
    "sql`... summary ? 'gamma'`",
    "sql`... summary @> '{\"delta\": 1}'`",
    "x({ summary: { path: ['epsilon'], equals: 1 } })",
    "x({ summaryEquals: { zeta: 'a', 'eta': b, theta } })",
  ].join('\n'))
  assert.deepEqual(shapes, ['alpha', 'beta', 'delta', 'epsilon', 'eta', 'gamma', 'theta', 'zeta'])
})

test('SQL shapes that bypassed the first scan: quoted column, alias, cast, jsonb function, and a fragment in a file that never names the table', () => {
  // None of these files mention the table: a shared fragment is imported from elsewhere.
  assert.deepEqual(keysOf(`sql\`AND "summary" ->> 'quoted' = \${v}\``), ['quoted'])
  assert.deepEqual(keysOf(`sql\`AND w."summary"->>'aliasq' = \${v}\``), ['aliasq'])
  assert.deepEqual(keysOf(`sql\`AND w.summary->>'alias' = \${v}\``), ['alias'])
  assert.deepEqual(keysOf(`sql\`AND summary::jsonb ->> 'cast' = \${v}\``), ['cast'])
  assert.deepEqual(keysOf(`sql\`AND (w.summary::jsonb) -> 'paren'\``), ['paren'])
  assert.deepEqual(keysOf(`sql\`AND jsonb_extract_path_text(summary, 'fn') = \${v}\``), ['fn'])
  assert.deepEqual(keysOf(`sql\`AND jsonb_extract_path(w."summary"::jsonb, 'fn2') IS NOT NULL\``), ['fn2'])
  assert.deepEqual(keysOf(`sql\`AND jsonb_path_exists(summary, '$.pathkey')\``), ['pathkey'])
  assert.deepEqual(keysOf(`sql\`AND w.summary ?| 'anyof'\``), ['anyof'])
  assert.deepEqual(keysOf('sql`AND jsonb_extract_path_text(summary, ${key}) = 1`'), ['<dynamic>'])
  assert.deepEqual(keysOf('sql`AND w."summary" ->> ${key} = 1`'), ['<dynamic>'])
})

test('summaryEquals shapes that cannot be checked are reported: a variable, a shorthand, a spread, a computed key, a call', () => {
  const offending = (text: string) => keysOf(text).filter((key) => key.startsWith('<non-literal'))
  assert.equal(offending('x({ summaryEquals: filter })').length, 1, 'a variable')
  assert.equal(offending('const summaryEquals = f(); x({ summaryEquals })').length, 1, 'a shorthand')
  assert.equal(offending('x({ summaryEquals: { type: T, ...extra } })').length, 1, 'a spread inside the literal')
  assert.equal(offending('x({ summaryEquals: { [k]: v } })').length, 1, 'a computed key')
  assert.equal(offending('x({ summaryEquals: build() })').length, 1, 'a call')
  assert.equal(offending('x({ summaryEquals: opts.eq })').length, 1, 'a member access')
  assert.equal(offending('x({ "summaryEquals": filter })').length, 1, 'a quoted property name')
  // Fine: a literal, on either side of a conditional or ??, with or without a cast.
  assert.deepEqual(keysOf('x({ summaryEquals: { type: A, paymentId } })'), ['paymentId', 'type'])
  assert.deepEqual(keysOf('x({ summaryEquals: id ? { type: A } : undefined })'), ['type'])
  assert.deepEqual(keysOf('x({ summaryEquals: ({ type: A } as const) })'), ['type'])
  assert.deepEqual(keysOf('x({ summaryEquals: a ?? { type: A } })'.replace('a ??', 'null ??')), ['type'])
})

test('a TypeScript read of a key of a row summary is reported, in a file that reads the table', () => {
  const head = 'const t = prisma.outboundShadowWrite\n'
  assert.deepEqual(keysOf(`${head}const r = row.summary.reference`), ['reference'])
  assert.deepEqual(keysOf(`${head}const r = row.summary?.amount`), ['amount'])
  assert.deepEqual(keysOf(`${head}const r = row.summary['connector']`), ['connector'])
  assert.deepEqual(keysOf(`${head}const r = row.summary[key]`).filter((key) => key.startsWith('<non-literal')).length, 1)
  assert.deepEqual(keysOf(`${head}const { reference, type: t } = row.summary`), ['reference', 'type'])
  assert.deepEqual(keysOf(`${head}const { ...rest } = row.summary`).filter((key) => key.startsWith('<non-literal')).length, 1)
  // The shadow's own kept keys read the same way and are allowed (the offender filter below), and an unrelated file is not scanned for them.
  assert.deepEqual(keysOf('const r = order.summary.total'), [], 'a file that does not read the table is not scanned for these')
})

test('every summary key a reader of outbound_shadow_writes filters on survives compaction', () => {
  const files = ROOTS.flatMap((root) => walk(root))
  const all = files.flatMap((file) => summaryKeyUses(file, readFileSync(file, 'utf8')))
  // Not vacuous: the known readers' keys are found.
  const found = new Set(all.map((use) => use.key))
  for (const key of SHADOW_SUMMARY_KEPT_KEYS) assert.ok(found.has(key), `scan found a reader of summary key ${key}`)
  const offenders = all.filter((use) => use.key !== '<dynamic>' && !KEPT.has(use.key))
  assert.deepEqual(offenders, [], `a reader filters on a summary key that compaction clears (or one the scan cannot see: a variable, spread or computed key); add the key to SHADOW_SUMMARY_KEPT_KEYS (then it survives compaction), pass a literal object, or stop filtering on it: ${JSON.stringify(offenders)}`)
  // The only dynamic-key reader is the shared one whose callers pass summaryEquals (checked structurally above).
  const dynamic = [...new Set(all.filter((use) => use.key === '<dynamic>').map((use) => use.file))]
  assert.deepEqual(dynamic, ['lib/domain/outbound-shadow/durable-evidence.ts'])
})
