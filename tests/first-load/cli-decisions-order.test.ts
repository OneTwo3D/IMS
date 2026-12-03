/**
 * The decision-path of the first-load CLI beyond the one happy path of cli-decisions.test.ts: the order and stability of the
 * non-decision inputs, the KIT/BOM type column of the SKU-by-name list, several files per decision kind, first-wins for a name
 * listed twice (as the read-time decisions in transform.ts do), the raw product states re-ingested with the decisions, and the
 * report lines of both lists. Each test names the mutation it guards.
 */
import assert from 'node:assert/strict'
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test, { after } from 'node:test'
import { REPORT_JSON_NAME, loadPrepareRun, runCli } from '../../lib/first-load/cli.ts'
import { EXIT_CODES } from '../../lib/first-load/spec.ts'
import { prepare } from '../../lib/first-load/transform.ts'
import { precondition } from './helpers.ts'

const NATIVE = path.join(process.cwd(), 'tests', 'first-load', 'fixtures', 'qoblex-native')
const lines = readFileSync(path.join(NATIVE, 'stock-on-hand.csv'), 'utf8').split('\r\n').filter((l) => l !== '')
const TEMPLATE = lines.find((l) => l.includes('"SYN-1001"'))!
const row = (sku: string, type: string, name: string, state = 'Active') =>
  TEMPLATE.replace('"Synthetic widget A","SYN-1001","","Active","Unknown","simple"', `"${name}","${sku}","","${state}","Unknown","${type}"`)
const MAP = 'maps/qoblex-stock-on-hand.map.json'

const scratch = mkdtempSync(path.join(tmpdir(), 'fl-cli-decisions-order-'))
after(() => rmSync(scratch, { recursive: true, force: true }))
let counter = 0

interface Input { dataset: string; file: string; columnMap?: string; supersedesEarlier?: boolean }
/** A run directory holding the Qoblex maps, the given files and a manifest of the given inputs. */
function setup(files: Record<string, string>, inputs: Input[]): string {
  const dir = path.join(scratch, `run-${++counter}`)
  cpSync(NATIVE, dir, { recursive: true })
  for (const [name, content] of Object.entries(files)) writeFileSync(path.join(dir, name), content)
  writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ formatVersion: 1, baseCurrency: 'GBP', asOf: '2026-10-08', inputs }))
  return dir
}
const stock = (...rows: string[]) => [lines[0], lines[1], ...rows, ''].join('\r\n')
const prod = (file: string, supersedesEarlier = false): Input => ({ dataset: 'products', file, columnMap: MAP, ...(supersedesEarlier ? { supersedesEarlier } : {}) })
const lots = (file: string): Input => ({ dataset: 'stock-lots', file, columnMap: MAP })

async function run(dir: string, extra: string[] = ['--dry-run']) {
  let seen: Parameters<typeof prepare>[0] | undefined
  let stderr = ''
  const code = await runCli(['--manifest', path.join(dir, 'manifest.json'), ...extra], { stdout: () => undefined, stderr: (s) => (stderr += s) }, { prepare: (input) => { seen = input; return prepare(input) } })
  return { code, seen, stderr }
}
/** [outcome, code] of every sku-name-overrides disposition in the report written to out, in report order. */
const overrideDispositions = (out: string): Array<[string, string]> =>
  (JSON.parse(readFileSync(path.join(out, REPORT_JSON_NAME), 'utf8')).dispositions as Array<{ dataset: string; outcome: string; code: string }>)
    .filter((d) => d.dataset === 'sku-name-overrides').map((d) => [d.outcome, d.code])
const typesOf = (seen: Parameters<typeof prepare>[0] | undefined) => Object.fromEntries(seen!.datasets.products!.rows.map((r) => [r.values.sku, r.values.type]))

// [mutation: the resolved inputs are sorted without the stable DECISION_FIRST key (reversed, or non-decision files reordered); decisionsNow is built before the decision files are read]
test('non-decision inputs keep their manifest order whether the decision files come first, between or last: the second products file supersedes the first', async (t) => {
  const first = stock(row('SYN-1001', 'simple', 'Synthetic widget A'), row('', 'simple', 'Synthetic unnamed gadget'))
  // the later file restates SYN-1001 as a KIT (a SIMPLE -> KIT change is the only one a supersede allows); reversed, KIT -> SIMPLE would be a conflict
  const second = stock(row('SYN-1001', 'kit', 'Synthetic widget A'))
  const names = 'name,sku,reason\r\nSynthetic unnamed gadget,SYN-GADGET,synthetic owner decision\r\n'
  const decision: Input = { dataset: 'sku-name-overrides', file: 'names.csv' }
  const orders: Record<string, Input[]> = {
    'decisions first': [decision, prod('a.csv'), prod('b.csv', true)],
    'decisions between': [prod('a.csv'), decision, prod('b.csv', true)],
    'decisions last': [prod('a.csv'), prod('b.csv', true), decision],
  }
  for (const [label, inputs] of Object.entries(orders)) {
    const result = await run(setup({ 'a.csv': first, 'b.csv': second, 'names.csv': names }, inputs))
    const products = result.seen?.datasets.products
    precondition(t, `${label}: products ingested`, products?.rows.length ?? 0)
    assert.deepEqual(products!.rejected, [], `${label}: ${JSON.stringify(products!.rejected)}`)
    assert.equal(typesOf(result.seen)['SYN-1001'], 'KIT', `${label}: the second file superseded the first`)
    assert.equal(typesOf(result.seen)['SYN-GADGET'], 'SIMPLE', `${label}: the decision filled the blank SKU wherever it was listed`)
    assert.equal(products!.superseded.length, 1, `${label}: exactly one earlier row was replaced`)
    assert.match(products!.superseded[0]!.reason, /b\.csv/, label)
  }
})

// [mutation: typeByName is dropped from decisionsNow (cli.ts), or only KIT (not BOM) is kept]
test('the type column of the SKU-by-name list (KIT or BOM) is applied to the product the blank SKU belongs to; a blank type leaves it as the source states it', async (t) => {
  const dir = setup({
    'stock.csv': stock(row('', 'simple', 'Synthetic kit one'), row('', 'simple', 'Synthetic bom one'), row('', 'simple', 'Synthetic plain one')),
    'names.csv': 'name,sku,type,reason\r\nSynthetic kit one,SYN-K1,KIT,synthetic\r\nSynthetic bom one,SYN-B1,BOM,synthetic\r\nSynthetic plain one,SYN-P1,,synthetic\r\n',
  }, [prod('stock.csv'), { dataset: 'sku-name-overrides', file: 'names.csv' }])
  const { seen } = await run(dir)
  precondition(t, 'products ingested', seen?.datasets.products?.rows.length ?? 0)
  assert.deepEqual(seen!.datasets.products!.rejected, [])
  assert.deepEqual(typesOf(seen), { 'SYN-K1': 'KIT', 'SYN-B1': 'BOM', 'SYN-P1': 'SIMPLE' })
})

// [mutation: decisionsNow reads only the first or only the last part of a decision kind; decisionSkuKey / trim dropped from the SKU or name key]
test('several files of one decision kind are all read, and the SKU and the name are matched after normalisation', async (t) => {
  const dir = setup({
    'stock.csv': stock(row('SYN-FEE', 'Unknown', 'Synthetic fee'), row('SYN-FEE2', 'Unknown', 'Synthetic fee two'), row('', 'simple', 'Synthetic gadget one'), row('', 'simple', 'Synthetic gadget two')),
    'ns1.csv': 'sku,reason\r\nSYN-FEE,synthetic intangible\r\n',
    'ns2.csv': 'sku,reason\r\n  syn-fee2 ,synthetic intangible\r\n',
    'n1.csv': 'name,sku,reason\r\nSynthetic gadget one,SYN-G1,synthetic\r\n',
    'n2.csv': 'name,sku,reason\r\n  Synthetic gadget two  ,  SYN-G2 ,synthetic\r\n',
  }, [prod('stock.csv'), lots('stock.csv'),
    { dataset: 'non-stock-skus', file: 'ns1.csv' }, { dataset: 'non-stock-skus', file: 'ns2.csv' },
    { dataset: 'sku-name-overrides', file: 'n1.csv' }, { dataset: 'sku-name-overrides', file: 'n2.csv' }])
  const { seen } = await run(dir)
  precondition(t, 'products ingested', seen?.datasets.products?.rows.length ?? 0)
  assert.deepEqual(seen!.datasets.products!.rejected, [], JSON.stringify(seen!.datasets.products!.rejected))
  assert.deepEqual(typesOf(seen), { 'SYN-FEE': 'NON_INVENTORY', 'SYN-FEE2': 'NON_INVENTORY', 'SYN-G1': 'SIMPLE', 'SYN-G2': 'SIMPLE' })
  assert.deepEqual([...new Set(seen!.datasets['stock-lots']!.rows.map((r) => r.values.sku))].sort(), ['SYN-G1', 'SYN-G2'])
})

// [mutation: skuByName.set / typeByName.set run on every row (last wins) instead of the first; the type is taken from a later row; the report codes change]
test('a name listed twice: the first row wins in the CLI as in the read-time decisions (SKU and type), in one file and across two, and the report refuses the conflicting rows', async (t) => {
  const dir = setup({
    'stock.csv': stock(row('', 'simple', 'Synthetic gadget one'), row('', 'simple', 'Synthetic gadget two')),
    // same name, same SKU, same (blank) type: an exact duplicate that is excluded
    'n1.csv': 'name,sku,type,reason\r\nSynthetic gadget one,SYN-G1,,synthetic\r\nSynthetic gadget one,SYN-G1,,synthetic\r\nSynthetic gadget two,SYN-G2,,synthetic\r\n',
    // a second file gives the name another SKU: refused as a conflict there, so the first file's SKU stays
    'n2.csv': 'name,sku,reason\r\nSynthetic gadget two,SYN-OTHER,synthetic\r\n',
  }, [prod('stock.csv'), { dataset: 'sku-name-overrides', file: 'n1.csv' }, { dataset: 'sku-name-overrides', file: 'n2.csv' }])
  const out = path.join(scratch, `out-${++counter}`)
  const { seen, code, stderr } = await run(dir, ['--out', out, '--run-id', 'first-wins'])
  precondition(t, 'products ingested', seen?.datasets.products?.rows.length ?? 0)
  assert.deepEqual(typesOf(seen), { 'SYN-G1': 'SIMPLE', 'SYN-G2': 'SIMPLE' })
  assert.deepEqual(overrideDispositions(out), [['EXCLUDED', 'DUPLICATE_ROW'], ['REJECTED', 'CONFLICTING_SKU_OVERRIDE']])
  assert.equal(code, EXIT_CODES.BLOCKING_FINDINGS, stderr)
})

// [mutation: the transform compares only the SKU of a repeated name, so X,A then X,A,KIT is a harmless DUPLICATE_ROW and the KIT declaration is dropped]
test('a name listed twice with the same SKU but a different type (blank / KIT / BOM) refuses the run as CONFLICTING_TYPE_OVERRIDE; the first row still wins in the CLI', async (t) => {
  for (const [first, second] of [['', 'KIT'], ['KIT', 'BOM'], ['BOM', '']] as const) {
    const label = `${first || 'blank'} then ${second || 'blank'}`
    const dir = setup({
      'stock.csv': stock(row('', 'simple', 'Synthetic gadget one')),
      'n.csv': `name,sku,type,reason\r\nSynthetic gadget one,SYN-G1,${first},synthetic\r\nSynthetic gadget one,SYN-G1,${second},synthetic\r\n`,
    }, [prod('stock.csv'), { dataset: 'sku-name-overrides', file: 'n.csv' }])
    const out = path.join(scratch, `out-${++counter}`)
    const result = await run(dir, ['--out', out, '--run-id', 'conflict-type'])
    precondition(t, `${label}: products ingested`, result.seen?.datasets.products?.rows.length ?? 0)
    assert.deepEqual(overrideDispositions(out), [['REJECTED', 'CONFLICTING_TYPE_OVERRIDE']], label)
    assert.equal(result.code, EXIT_CODES.BLOCKING_FINDINGS, `${label}: ${result.stderr}`)
    assert.equal(typesOf(result.seen)['SYN-G1'], first === '' ? 'SIMPLE' : first, `${label}: the CLI applies the first row`)
  }
})

// [mutation: decisionsNow applies a row the report rejects (blank reason, invalid type) or skips the NFC normalisation of the SKU]
test('the CLI applies only rows the report accepts: a blank reason or an invalid type is not applied, and an NFD SKU is normalised like parseSku', async (t) => {
  const nfd = 'SYN-CAFE\u0301' // NFD "e" + combining acute
  const dir = setup({
    'stock.csv': stock(row('', 'simple', 'Synthetic gadget one'), row('', 'simple', 'Synthetic gadget two'), row('', 'simple', 'Synthetic gadget three')),
    'n.csv': `name,sku,type,reason\r\nSynthetic gadget one,SYN-G1,,\r\nSynthetic gadget two,SYN-G2,kit,synthetic\r\nSynthetic gadget three,${nfd},KIT,synthetic\r\n`,
  }, [prod('stock.csv'), { dataset: 'sku-name-overrides', file: 'n.csv' }])
  const out = path.join(scratch, `out-${++counter}`)
  const result = await run(dir, ['--out', out, '--run-id', 'cli-agrees'])
  precondition(t, 'run produced a report', overrideDispositions(out).length)
  assert.deepEqual(overrideDispositions(out), [['REJECTED', 'MISSING_REASON'], ['REJECTED', 'BAD_TYPE'], ['EMITTED', 'SKU_OVERRIDE_REGISTERED']])
  assert.equal(result.code, EXIT_CODES.BLOCKING_FINDINGS)
  const types = typesOf(result.seen)
  assert.equal(types['SYN-G1'], undefined, 'the blank-reason row is not applied')
  assert.equal(types['SYN-G2'], undefined, 'the invalid-type row is not applied')
  assert.equal(types['SYN-CAF\u00c9'], 'KIT', 'the SKU is NFC-normalised')
})

// [mutation: the re-ingest of the products file for rawProductStates is given no decisions]
test('rawProductStates re-ingests with the decisions: a product whose SKU a decision filled keeps its source state', (t) => {
  const dir = setup({
    'stock.csv': stock(row('', 'simple', 'Synthetic gadget one', 'Inactive'), row('SYN-FEE', 'Unknown', 'Synthetic fee', 'Archived'), row('SYN-1001', 'simple', 'Synthetic widget A')),
    'ns.csv': 'sku,reason\r\nSYN-FEE,synthetic intangible\r\n',
    'n.csv': 'name,sku,reason\r\nSynthetic gadget one,SYN-G1,synthetic\r\n',
  }, [prod('stock.csv'), { dataset: 'non-stock-skus', file: 'ns.csv' }, { dataset: 'sku-name-overrides', file: 'n.csv' }])
  let stderr = ''
  const loaded = loadPrepareRun(path.join(dir, 'manifest.json'), { stdout: () => undefined, stderr: (s) => (stderr += s) }, { runId: null, rawProductStates: true })
  assert.equal(loaded.ok, true, stderr)
  if (!loaded.ok) return
  precondition(t, 'raw states read', loaded.run.rawProductStates.size)
  assert.equal(loaded.run.rawProductStates.get('SYN-G1'), 'Inactive', 'the name-filled SKU has its raw state (not the mapped EOL)')
  assert.equal(loaded.run.rawProductStates.get('SYN-FEE'), 'Archived')
  assert.equal(loaded.run.rawProductStates.get('SYN-1001'), 'Active')
  assert.equal(loaded.run.rawProductStates.has(''), false)
})

// [mutation: either decision list is not passed to / not registered by the transform: the report lacks its rows; the control run (no decision files) exits 0]
test('the report carries NON_STOCK_REGISTERED and SKU_OVERRIDE_REGISTERED, and the control run without the decision files is refused with a non-zero exit', async (t) => {
  const files = {
    'stock.csv': stock(row('SYN-FEE', 'Unknown', 'Synthetic fee'), row('', 'simple', 'Synthetic unnamed gadget'), row('SYN-1001', 'simple', 'Synthetic widget A')),
    'ns.csv': 'sku,reason\r\nSYN-FEE,synthetic intangible\r\n',
    'n.csv': 'name,sku,reason\r\nSynthetic unnamed gadget,SYN-GADGET,synthetic\r\n',
  }
  const withDir = setup(files, [prod('stock.csv'), lots('stock.csv'), { dataset: 'non-stock-skus', file: 'ns.csv' }, { dataset: 'sku-name-overrides', file: 'n.csv' }])
  const out = path.join(scratch, `out-${++counter}`)
  const ok = await run(withDir, ['--out', out, '--run-id', 'decisions'])
  assert.equal(ok.code, EXIT_CODES.OK, ok.stderr)
  const report = readFileSync(path.join(out, REPORT_JSON_NAME), 'utf8')
  precondition(t, 'files written', readdirSync(out).length)
  assert.match(report, /NON_STOCK_REGISTERED/)
  assert.match(report, /SKU_OVERRIDE_REGISTERED/)
  const withoutDir = setup(files, [prod('stock.csv'), lots('stock.csv')])
  const control = await run(withoutDir)
  assert.notEqual(control.code, EXIT_CODES.OK, 'the same stock report without the decision files must not pass')
  assert.equal(control.code, EXIT_CODES.BLOCKING_FINDINGS, control.stderr)
})
