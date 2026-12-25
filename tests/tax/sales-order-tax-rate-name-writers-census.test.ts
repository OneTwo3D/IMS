import assert from 'node:assert/strict'
import { readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import { balancedFrom, blankNonCode, productionSources, ROOT, SHORTHAND, topLevelProperty, walk, WRITE_OPS } from '../accounting/paid-provenance-scan'
import { lockOrderNamedTaxRate, NamedTaxRateGoneError } from '../../lib/tax/writable-tax-rate'

/**
 * EVERY WRITER OF `SalesOrder.taxRateName` LOCKS THE ACTIVE RATE IT NAMES, IN THE TRANSACTION THAT WRITES THE ORDER.
 *
 * Why: sales posting and the refund paths resolve an order's default tax identity by "the ACTIVE rate with the order's tax-rate name". The tax import's opt-in `deactivateAbsent`
 * (lib/tax/purchase-tax-import.ts) locks the rate FOR UPDATE and re-counts the orders naming it; that re-count is only complete if no order can commit naming the rate afterwards. A writer
 * that takes FOR KEY SHARE on the named rate (`lockOrderNamedTaxRate`, lib/tax/writable-tax-rate.ts) before it writes makes the two serialise.
 *
 * This is a census over the writers, not a list of files: it walks every `salesOrder.<write>(...)` in app/, lib/ and scripts/, resolves the `data`, and for each write that sets `taxRateName`
 * requires either the lock in the same transaction callback (before the write, on the same expression the write persists) or an entry in the exemptions below with its reason. Raw SQL writers
 * of the column are found separately. A writer it cannot classify fails the test.
 */

type Site = { file: string; line: number; op: string; receiver: string; data: string | null; name: string | null; locked: boolean; inTx: string | null }

/**
 * A SHARED WRITER THAT RUNS IN ITS CALLER'S TRANSACTION (`export async function <name>InTx(tx: Prisma.TransactionClient, …)`) opens none of its own: its body is the transaction callback. A write
 * counts only INSIDE the balanced braces of that body, so a lock in an earlier function never counts, whatever shape the later declaration takes. Its callers are held to a transaction by the caller census below.
 */
function inTxWriter(code: string, before: number): { name: string; at: number } | null {
  for (const decl of code.matchAll(/^export async function ([\w$]+InTx)\b[^(]*\(\s*tx: Prisma\.TransactionClient\b/gm)) {
    const open = code.indexOf('(', decl.index)
    const body = bodyBrace(code, open + balancedFrom(code, open).length)
    if (body !== -1 && before > body && before < body + balancedFrom(code, body).length) return { name: decl[1]!, at: decl.index }
  }
  return null
}

/** The `{` that opens a function body, from just after its parameter list: the braces of a return type (inside `<…>`, or straight after the `:`) are passed over. */
function bodyBrace(code: string, from: number): number {
  let angle = 0
  let last = ''
  for (let i = from; i < code.length; i++) {
    const ch = code[i]!
    if (ch === '<') angle++
    else if (ch === '>' && code[i - 1] !== '=') angle--
    else if (ch === '{') {
      if (angle === 0 && last !== ':') return i
      i += balancedFrom(code, i).length - 1
    }
    if (!/\s/.test(ch)) last = code[i]!
  }
  return -1
}

/** Where the body of a function ends whose parameter list ends at `from` (just after its `=>`, or after the `)` of a `function`): the braces, or the expression up to what closes it. */
function functionEnd(code: string, from: number): number {
  const start = from + code.slice(from).search(/\S/)
  if (code[start] === '{') return start + balancedFrom(code, start).length
  let depth = 0
  for (let i = start; i < code.length; i++) {
    const ch = code[i]!
    if ('([{'.includes(ch)) depth++
    else if (')]}'.includes(ch)) { if (depth === 0) return i; depth-- }
    else if (depth === 0 && (ch === ',' || ch === ';')) return i
  }
  return code.length
}

/** The stretches of code in which `tx` is a function's own parameter (the transaction callbacks among them). */
function txParameterScopes(code: string): Array<{ at: number; end: number }> {
  const bindings = [
    /(?<![\w$.])tx\s*=>/g,
    /\((?:[^()]*,)?\s*tx\b\s*(?::[^,()]*)?(?:,[^()]*)?\)\s*(?::[^=(){}]*)?=>/g,
    /\bfunction\b[^(]*\((?:[^()]*,)?\s*tx\b[^()]*\)\s*(?::[^=(){}]*)?(?=\{)/g,
  ]
  return bindings.flatMap((binding) => [...code.matchAll(binding)].map((m) => ({ at: m.index, end: functionEnd(code, m.index + m[0].length) })))
}

/**
 * The calls of `name` in one source that are not inside a `$transaction((tx) => …)` callback with `tx` as their first argument, and every other mention of the name that is neither its declaration
 * nor a plain import: an alias or a handed-on value could be called with anything.
 */
export function callsOutsideTransaction(source: string, name: string): { calls: number; outside: number[] } {
  const code = blankNonCode(source)
  const spans = [...code.matchAll(/\$transaction\s*\(\s*(?:async\s*)?\(?\s*tx\b/g)].map((t) => {
    const open = code.indexOf('(', t.index)
    return [open, open + balancedFrom(code, open).length] as const
  })
  const scopes = txParameterScopes(code)
  const imports = [...code.matchAll(/\bimport\s+(?:type\s+)?\{[^}]*\}/g)].map((m) => [m.index, m.index + m[0].length] as const)
  let calls = 0
  const outside: number[] = []
  for (const mention of code.matchAll(new RegExp(`(?<![\\w$])${name}(?![\\w$])`, 'g'))) {
    const at = mention.index
    const rest = code.slice(at + name.length)
    if (/\bfunction\s+$/.test(code.slice(0, at))) continue
    if (imports.some(([from, to]) => at > from && at < to) && !/^\s+as\b/.test(rest)) continue
    const call = /^\s*(?:<[^()]*>)?\s*\(/.exec(rest)
    if (call) {
      calls++
      // The innermost function that names a parameter `tx` around the call must be the transaction callback itself: the first one inside a span.
      const span = spans.filter(([from, to]) => at > from && at < to).pop()
      const own = span && scopes.filter((s) => s.at >= span[0] && s.at < at && at < s.end)
      if (own && own.length === 1 && /^\s*tx\s*,/.test(rest.slice(call[0].length))) continue
    }
    outside.push(source.slice(0, at).split('\n').length)
  }
  return { calls, outside }
}

/** The `taxRateName` write sites of one source (every salesOrder write whose data names the column, plus any whose data cannot be read in a file that mentions the column). */
export function salesOrderNameSites(file: string, source: string): Site[] {
  const code = blankNonCode(source)
  const sites: Site[] = []
  const call = new RegExp(`(\\b[\\w$]+)\\s*\\.\\s*salesOrder\\s*\\.\\s*(${WRITE_OPS.join('|')})\\s*\\(`, 'g')
  let m: RegExpExecArray | null
  while ((m = call.exec(code)) !== null) {
    const open = code.indexOf('(', m.index + m[0].length - 1)
    const args = balancedFrom(code, open)
    const line = source.slice(0, m.index).split('\n').length
    const brace = args.indexOf('{')
    const argObject = brace === -1 ? '' : balancedFrom(args, brace)
    const props = m[2] === 'upsert' ? ['create', 'update'] : ['data']
    for (const prop of props) {
      const raw = topLevelProperty(argObject, prop)
      if (raw === null) continue
      let data: string | null = raw
      if (!raw.startsWith('{')) {
        // `data: built` or the shorthand `{ data }`: resolve the local variable's object literal.
        const varName = raw === SHORTHAND ? prop : raw.match(/^[\w$]+$/)?.[0]
        const init = varName ? code.match(new RegExp(`\\b(?:const|let|var)\\s+${varName}\\b[^=\\n]*=\\s*\\{`)) : null
        data = init ? balancedFrom(code, code.indexOf('{', code.indexOf(init[0]))) : null
      }
      const name = data === null ? null : topLevelProperty(data, 'taxRateName')
      // The lock must sit in the SAME transaction callback, before the write, on the value the write persists.
      const opened = code.lastIndexOf('$transaction(', m.index)
      const writer = inTxWriter(code, m.index)
      const inTx = writer && writer.at > opened ? writer : null
      const txStart = inTx ? inTx.at : opened
      const segment = txStart === -1 ? '' : code.slice(txStart, m.index)
      const lock = segment.match(/lockOrderNamedTaxRate\s*\(\s*(tx)\s*,\s*([^,)]*)/)
      // The call also locks the order's LINE rates in the same statement (lock order: one statement, ascending id).
      const lockArgs = lock === null ? '' : balancedFrom(segment, segment.indexOf('(', lock.index!))
      const written = name === SHORTHAND ? 'taxRateName' : (name ?? '')
      const locked = lock !== null && m[1] === 'tx' && written !== '' && written.includes(lock[2]!.trim()) && /\blineRateIds\s*:[^,}]*taxRateId/.test(lockArgs)
      sites.push({ file, line, op: m[2]!, receiver: m[1]!, data, name, locked, inTx: inTx?.name ?? null })
    }
  }
  return sites
}

const scriptSources = (): Array<[string, string]> => {
  assert.ok(statSync(path.join(ROOT, 'scripts')).isDirectory(), `expected the repository root, got ${ROOT}`)
  return walk(path.join(ROOT, 'scripts')).map((f) => [path.relative(ROOT, f), readFileSync(f, 'utf8')])
}
const allSources = (): Array<[string, string]> => [...productionSources(), ...scriptSources()]

/** The raw-SQL writers of the column (UPDATE / INSERT on sales_orders that mention "taxRateName"): template strings are blanked by the code scanner, so this reads the text. */
export function rawNameWriterFiles(sources: ReadonlyArray<readonly [string, string]>): string[] {
  const out = new Set<string>()
  for (const [file, source] of sources) {
    if (/UPDATE\s+"?sales_orders"?[\s\S]{0,3000}?"taxRateName"\s*=/.test(source) || /INSERT\s+INTO\s+"?sales_orders"?[^;`]*"?taxRateName"?/.test(source)) out.add(file)
  }
  return [...out].sort()
}

/** Writers outside the lock, each with the reason it needs none. A new entry needs a reason a reviewer accepts. */
const EXEMPT_FILES: Readonly<Record<string, string>> = {
  'scripts/commerce-accounting-e2e-fixture.ts': 'e2e fixture: seeds a throwaway database for the commerce-to-accounting scenario, never runs beside an operator-run deactivateAbsent',
  'scripts/xero-daily-batch-refund-fixture.ts': 'e2e fixture: seeds a throwaway database for the daily-batch refund scenario, never runs beside an operator-run deactivateAbsent',
}
const EXEMPT_RAW: Readonly<Record<string, string>> = {
  'lib/tax/document-tax-snapshot-refresh.ts': 'the rate editor\'s own header refresh: it renames the header to the EDITED rate, and its only caller (updateTaxRate) holds that rate\'s row lock (lockTaxRateForEdit) to commit',
}

const EXPECTED_LOCKED = [
  'app/actions/sales.ts',                                // updateSalesOrder (the draft edit)
  'app/actions/sales.ts',                                // cloneSalesOrder
  'lib/connectors/woocommerce/sync/order-import.ts',     // the WooCommerce order import
  'lib/domain/sales/order-creation.ts',                  // createSalesOrderInTx, for createSalesOrder (the form, the CSV import and the API go through it)
]

function censusSites(): Site[] {
  return allSources().flatMap(([file, source]) => salesOrderNameSites(file, source))
}

test('every salesOrder write whose data this scan cannot read is in a file that never mentions taxRateName', () => {
  const unreadable = allSources().flatMap(([file, source]) => (source.includes('taxRateName') ? salesOrderNameSites(file, source).filter((s) => s.data === null) : []))
  assert.deepEqual(unreadable.map((s) => `${s.file}:${s.line}`), [], 'a write whose data cannot be resolved could set taxRateName unlocked: teach the scan the shape')
})

test('the census reaches every writer of SalesOrder.taxRateName and each non-exempt one locks the named rate in its own transaction', () => {
  const writers = censusSites().filter((s) => s.name !== null)
  const outside = writers.filter((s) => !(s.file in EXEMPT_FILES))
  // The writers, listed (the artefact of this census): exactly these, each locked.
  assert.deepEqual(outside.map((s) => s.file).sort(), [...EXPECTED_LOCKED].sort(), `writers found: ${JSON.stringify(writers.map((s) => `${s.file}:${s.line} ${s.receiver}.${s.op}`))}`)
  const unlocked = outside.filter((s) => !s.locked).map((s) => `${s.file}:${s.line} (${s.receiver}.salesOrder.${s.op})`)
  assert.deepEqual(unlocked, [], 'these write SalesOrder.taxRateName without lockOrderNamedTaxRate(tx, <the persisted name>) earlier in the same transaction')
  // The exemptions are real writers (not stale entries), so the table cannot silently outlive its reason.
  for (const file of Object.keys(EXEMPT_FILES)) assert.ok(writers.some((s) => s.file === file), `${file} is exempt but no longer writes taxRateName: remove the entry`)
})

test('every caller of a shared in-transaction writer of the column hands it the transaction of a $transaction callback', () => {
  const names = [...new Set(censusSites().filter((s) => s.name !== null && s.inTx !== null).map((s) => s.inTx!))]
  assert.deepEqual(names, ['createSalesOrderInTx'])
  for (const name of names) {
    let calls = 0
    for (const [file, source] of allSources()) {
      const found = callsOutsideTransaction(source, name)
      calls += found.calls
      assert.deepEqual(found.outside, [], `${file}: ${name} may only be imported plainly and called with the tx of a $transaction callback, or its locks are released before the write`)
    }
    assert.ok(calls > 0, `${name} has no caller: the check above would be vacuous`)
  }
})

test('the raw-SQL writers of the column are exactly the exempt rate-editor refresh, whose only callers (the editor and the operator switch-on) hold the edited rate\'s row lock first', () => {
  const sources = allSources()
  assert.deepEqual(rawNameWriterFiles(sources), Object.keys(EXEMPT_RAW).sort())
  const callers = sources.filter(([file, source]) => file !== 'lib/tax/document-tax-snapshot-refresh.ts' && /refreshMutableDocumentTaxSnapshotsForRate\s*\(/.test(source))
  assert.deepEqual(callers.map(([file]) => file).sort(), ['app/actions/settings.ts', 'lib/tax/set-tax-rate-active.ts'])
  for (const [file, source] of callers) {
    const code = blankNonCode(source)
    const lockAt = code.indexOf('lockTaxRateForEdit(tx')
    const refreshAt = code.indexOf('refreshMutableDocumentTaxSnapshotsForRate(tx')
    assert.ok(lockAt !== -1 && refreshAt !== -1 && lockAt < refreshAt, `${file} locks the edited rate before it refreshes the headers`)
  }
})

test('lockOrderNamedTaxRate locks the line rates and the ACTIVE named rate in ONE statement, in id order, FOR SHARE, and a missing active rate is an error unless allowed', async () => {
  const source = readFileSync(path.join(ROOT, 'lib/tax/writable-tax-rate.ts'), 'utf8')
  const body = source.slice(source.indexOf('export async function lockOrderNamedTaxRate'))
  assert.match(body, /id = ANY\(\$\{ids\}::text\[\]\) OR \(active AND name = ANY\(\$\{names\}::text\[\]\)\) ORDER BY id FOR SHARE/)
  const seen: string[] = []
  const answer = (rows: unknown[]) => ({ $queryRaw: async (query: { sql?: string; values?: unknown[] }) => { seen.push(`${query.sql} <- ${JSON.stringify(query.values)}`); return rows } })
  const rows = [{ id: 'a', name: 'UK VAT', active: true }, { id: 'b', name: 'Line rate', active: true }]
  assert.equal(await lockOrderNamedTaxRate(answer(rows), 'UK VAT', { lineRateIds: ['b', 'b', null] }), 2)
  assert.equal(seen.length, 1)
  assert.match(seen[0]!, /FOR SHARE/)
  assert.match(seen[0]!, /\[\["b"\],\["UK VAT"\]\]/, 'line ids de-duplicated, the name bound')
  // Zero active rows of the name: refused (the deactivation won), unless the caller said the name never matched.
  await assert.rejects(() => lockOrderNamedTaxRate(answer([{ id: 'b', name: 'Line rate', active: true }]), 'UK VAT', { lineRateIds: ['b'] }), NamedTaxRateGoneError)
  await assert.rejects(() => lockOrderNamedTaxRate(answer([]), 'Gone VAT'), NamedTaxRateGoneError)
  await assert.rejects(() => lockOrderNamedTaxRate(answer([{ id: 'a', name: 'UK VAT', active: false }]), 'UK VAT'), NamedTaxRateGoneError, 'an inactive row of the name is not the active rate')
  assert.equal(await lockOrderNamedTaxRate(answer([]), 'Free text', { allowMissing: true }), 0)
  // No name: only the lines are locked and nothing is required.
  assert.equal(await lockOrderNamedTaxRate(answer([{ id: 'b', name: 'x', active: true }]), null, { lineRateIds: ['b'] }), 1)
  for (const empty of [null, undefined, '']) assert.equal(await lockOrderNamedTaxRate(answer(rows), empty), null, 'no name and no lines: nothing to lock')
  assert.equal(await lockOrderNamedTaxRate({}, 'UK VAT'), null, 'a client with no raw access is not locked')
})

// ---------------------------------------------------------------------------
// PROOF THE DETECTOR CAN FAIL
// ---------------------------------------------------------------------------

const wrap = (inner: string): string => `async function f(db, input) {\n  return db.$transaction(async (tx) => {\n${inner}\n  })\n}`
const sitesOf = (src: string): Site[] => salesOrderNameSites('fixture.ts', src).filter((s) => s.name !== null)

test('the detector accepts a locked writer and reports each unlocked shape', () => {
  const good = sitesOf(wrap(`    await lockOrderNamedTaxRate(tx, input.taxRateName, { lineRateIds: lines.map((l) => l.taxRateId) })\n    return tx.salesOrder.create({ data: { orderNumber: 'x', taxRateName: input.taxRateName || null } })`))
  assert.deepEqual(good.map((s) => s.locked), [true])
  const shorthand = sitesOf(wrap(`    await lockOrderNamedTaxRate(tx, taxRateName, { lineRateIds: lines.map((l) => l.taxRateId) })\n    return tx.salesOrder.create({ data: { orderNumber: 'x', taxRateName } })`))
  assert.deepEqual(shorthand.map((s) => s.locked), [true], 'shorthand is a write too')
  const offenders: Array<[string, string]> = [
    ['no lock at all', wrap(`    return tx.salesOrder.create({ data: { orderNumber: 'x', taxRateName: input.taxRateName } })`)],
    ['the lock comes after the write', wrap(`    const o = await tx.salesOrder.create({ data: { orderNumber: 'x', taxRateName: input.taxRateName } })\n    await lockOrderNamedTaxRate(tx, input.taxRateName)\n    return o`)],
    ['the lock leaves the line rates out (a second, later statement would take them)', wrap(`    await lockOrderNamedTaxRate(tx, input.taxRateName)\n    return tx.salesOrder.create({ data: { orderNumber: 'x', taxRateName: input.taxRateName } })`)],
    ['the lock is on another name', wrap(`    await lockOrderNamedTaxRate(tx, other.name)\n    return tx.salesOrder.create({ data: { orderNumber: 'x', taxRateName: input.taxRateName } })`)],
    ['the lock is on the pooled client, not the transaction', wrap(`    await lockOrderNamedTaxRate(db, input.taxRateName)\n    return tx.salesOrder.create({ data: { orderNumber: 'x', taxRateName: input.taxRateName } })`)],
    ['the write is outside a transaction', `async function f(db, input) {\n  await lockOrderNamedTaxRate(db, input.taxRateName)\n  return db.salesOrder.create({ data: { orderNumber: 'x', taxRateName: input.taxRateName } })\n}`],
    ['the lock is in an earlier, other transaction', `async function f(db, input) {\n  await db.$transaction(async (tx) => { await lockOrderNamedTaxRate(tx, input.taxRateName) })\n  return db.$transaction(async (tx) => tx.salesOrder.create({ data: { orderNumber: 'x', taxRateName: input.taxRateName } }))\n}`],
    ['an update that renames the header', wrap(`    return tx.salesOrder.update({ where: { id: 'a' }, data: { taxRateName: input.taxRateName } })`)],
    ['the data built separately', wrap(`    const data = { orderNumber: 'x', taxRateName: input.taxRateName }\n    return tx.salesOrder.create({ data })`)],
  ]
  for (const [label, src] of offenders) {
    const sites = sitesOf(src)
    assert.equal(sites.length, 1, `${label}: one writer found`)
    assert.equal(sites[0]!.locked, false, `${label}: reported as unlocked`)
  }
  // The shared in-transaction writer: its body is the transaction, and only its own lock counts.
  const lockLine = `  await lockOrderNamedTaxRate(tx, write.taxRateName, { lineRateIds: write.lines.map((l) => l.taxRateId) })\n`
  const shared = (name: string, inner: string): string => `export async function ${name}<S extends Prisma.SalesOrderSelect>(\n  tx: Prisma.TransactionClient,\n  write: W,\n) {\n${inner}  return tx.salesOrder.create({ data: { taxRateName: write.taxRateName } })\n}\n`
  assert.deepEqual(sitesOf(shared('makeInTx', lockLine)).map((s) => [s.locked, s.inTx]), [[true, 'makeInTx']])
  assert.deepEqual(sitesOf(shared('makeInTx', '')).map((s) => s.locked), [false], 'an InTx writer with no lock')
  assert.deepEqual(sitesOf(`export async function otherInTx(tx: Prisma.TransactionClient, write: W) {\n${lockLine}}\n${shared('makeInTx', '')}`).map((s) => s.locked), [false], 'the lock of an earlier function')
  assert.deepEqual(sitesOf(shared('make', lockLine)).map((s) => s.locked), [false], 'a function that is not named as an in-transaction writer')
  assert.deepEqual(callsOutsideTransaction(`await db.$transaction((tx) => makeInTx(tx, w), O)\nawait makeInTx(db, w)\nawait makeInTx(tx, w)`, 'makeInTx'), { calls: 3, outside: [2, 3] })
  // The lock and the write count only INSIDE the body of the InTx function: a later declaration the start-of-declaration scan does not know is not part of it.
  const unlockedWrite = `  async run(tx, write) {\n    return tx.salesOrder.create({ data: { taxRateName: write.taxRateName } })\n  }\n`
  for (const [label, after] of [
    ['export default', `export default async function later(tx: Prisma.TransactionClient, write: W) {\n  return tx.salesOrder.create({ data: { taxRateName: write.taxRateName } })\n}\n`],
    ['abstract class', `export abstract class Later {\n${unlockedWrite}}\n`],
  ] as const) {
    assert.deepEqual(sitesOf(`${shared('makeInTx', lockLine)}${after}`).map((s) => [s.locked, s.inTx]), [[true, 'makeInTx'], [false, null]], label)
  }
  // A return type with braces in it does not hide the body.
  const typed = `export async function typedInTx(tx: Prisma.TransactionClient, write: W): Promise<Row<{ select: S }>> {\n${lockLine}  return tx.salesOrder.create({ data: { taxRateName: write.taxRateName } })\n}\n`
  assert.deepEqual(sitesOf(typed).map((s) => [s.locked, s.inTx]), [[true, 'typedInTx']])
  // The caller census: a plain import and a direct call are the only mentions allowed besides the declaration.
  assert.deepEqual(callsOutsideTransaction(`import { other, makeInTx } from './m'\nawait db.$transaction(async (tx) => { await makeInTx(tx, w) })`, 'makeInTx'), { calls: 1, outside: [] })
  assert.deepEqual(callsOutsideTransaction(`export async function makeInTx(tx: T, w: W) {}`, 'makeInTx'), { calls: 0, outside: [] })
  for (const [label, src] of [
    ['an import alias', `import { makeInTx as make } from './m'`],
    ['a local alias', `const make = makeInTx`],
    ['handed on as a value', `await run(makeInTx)`],
  ] as const) {
    assert.deepEqual(callsOutsideTransaction(src, 'makeInTx'), { calls: 0, outside: [1] }, label)
  }
  // A callback inside the span with its own parameter `tx` is not the transaction.
  for (const [label, inner] of [
    ['a braced arrow', `rows.map(async (tx) => { await makeInTx(tx, w) })`],
    ['an expression arrow', `rows.map(tx => makeInTx(tx, w))`],
    ['a second parameter', `rows.map((row, tx) => makeInTx(tx, w))`],
    ['a function expression', `rows.map(async function (tx: T) { await makeInTx(tx, w) })`],
  ] as const) {
    assert.deepEqual(callsOutsideTransaction(`await db.$transaction(async (tx) => {\n  ${inner}\n})`, 'makeInTx'), { calls: 1, outside: [2] }, label)
  }
  assert.deepEqual(callsOutsideTransaction(`await db.$transaction(async (tx) => {\n  rows.map((tx) => tx.id)\n  await makeInTx(tx, w)\n})`, 'makeInTx'), { calls: 1, outside: [] }, 'a shadowing callback that has ended')

  // A write that does not set the column is not a writer.
  assert.deepEqual(sitesOf(wrap(`    return tx.salesOrder.update({ where: { id: 'a' }, data: { status: 'DRAFT' } })`)), [])
  // Raw SQL is found by its own scan.
  assert.deepEqual(rawNameWriterFiles([['a.ts', 'await tx.$executeRaw`UPDATE "sales_orders" AS o SET "taxRateName" = ${n} WHERE id = ${id}`'], ['b.ts', 'await tx.$executeRaw`UPDATE "sales_orders" SET "paidAt" = NULL WHERE id = ${id}`']]), ['a.ts'])
})
