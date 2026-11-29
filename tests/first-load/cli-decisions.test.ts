/**
 * The first-load CLI is the only production route for the decisions that act while a source file is read (non-stock SKUs,
 * SKU by product name). Every other test calls ingestDataset directly, so these arms run the real CLI with the decision
 * files listed AFTER the stock report and prove they were read first and applied.
 */
import assert from 'node:assert/strict'
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { runCli } from '../../lib/first-load/cli.ts'
import { prepare } from '../../lib/first-load/transform.ts'
import { precondition } from './helpers.ts'

const NATIVE = path.join(process.cwd(), 'tests', 'first-load', 'fixtures', 'qoblex-native')
const lines = readFileSync(path.join(NATIVE, 'stock-on-hand.csv'), 'utf8').split('\r\n').filter((l) => l !== '')
const TEMPLATE = lines.find((l) => l.includes('"SYN-1001"'))!
const TEMPLATE_CELLS = '"Synthetic widget A","SYN-1001","","Active","Unknown","simple"'
assert.ok(TEMPLATE.includes(TEMPLATE_CELLS), 'the fixture row the helper rewrites is still there (else row() would silently return the template)')
const row = (sku: string, type: string, name: string) => {
  const made = TEMPLATE.replace(TEMPLATE_CELLS, `"${name}","${sku}","","Active","Unknown","${type}"`)
  return made
}

// [mutation: cli.ts passes no decisions to ingestDataset, or drops the DECISION_FIRST sort so the decision files are read after the stock report]
test('the CLI reads non-stock-skus and sku-name-overrides listed AFTER the stock report first, and applies them to the products and stock lots', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'fl-cli-decisions-'))
  try {
    cpSync(path.join(NATIVE, 'maps'), path.join(dir, 'maps'), { recursive: true })
    // an Unknown-typed row (refused unless the owner listed the SKU as non-stock) and a blank-SKU row (refused unless the owner named its SKU)
    writeFileSync(path.join(dir, 'stock.csv'), [lines[0], lines[1], row('SYN-FEE', 'Unknown', 'Synthetic fee'), row('', 'simple', 'Synthetic unnamed gadget'), row('SYN-1001', 'simple', 'Synthetic widget A'), ''].join('\r\n'))
    writeFileSync(path.join(dir, 'non-stock.csv'), 'sku,reason\r\nSYN-FEE,synthetic intangible\r\n')
    writeFileSync(path.join(dir, 'names.csv'), 'name,sku,reason\r\nSynthetic unnamed gadget,SYN-GADGET,synthetic owner decision\r\n')
    const map = 'maps/qoblex-stock-on-hand.map.json'
    const manifest = (decisionsLast: boolean) => {
      const stockInputs = [{ dataset: 'products', file: 'stock.csv', columnMap: map }, { dataset: 'stock-lots', file: 'stock.csv', columnMap: map }]
      const decisionInputs = [{ dataset: 'non-stock-skus', file: 'non-stock.csv' }, { dataset: 'sku-name-overrides', file: 'names.csv' }]
      writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ formatVersion: 1, baseCurrency: 'GBP', asOf: '2026-10-08', inputs: decisionsLast ? [...stockInputs, ...decisionInputs] : stockInputs }))
      return path.join(dir, 'manifest.json')
    }
    const go = async (decisionsLast: boolean) => {
      let seen: Parameters<typeof prepare>[0] | undefined
      let stderr = ''
      const code = await runCli(['--manifest', manifest(decisionsLast), '--dry-run'], { stdout: () => undefined, stderr: (s) => (stderr += s) }, { prepare: (input) => { seen = input; return prepare(input) } })
      return { code, seen, stderr }
    }
    const withDecisions = await go(true)
    precondition(t, 'products ingested', withDecisions.seen?.datasets.products?.rows.length ?? 0)
    const products = Object.fromEntries(withDecisions.seen!.datasets.products!.rows.map((r) => [r.values.sku, r.values.type]))
    assert.equal(products['SYN-FEE'], 'NON_INVENTORY', 'the non-stock decision was applied to the products read')
    assert.equal(products['SYN-GADGET'], 'SIMPLE', 'the SKU-by-name decision filled the blank SKU in the products read')
    assert.equal(withDecisions.seen!.datasets.products!.rejected.length, 0, JSON.stringify(withDecisions.seen!.datasets.products!.rejected))
    const lots = withDecisions.seen!.datasets['stock-lots']!
    assert.equal(lots.rejected.length, 0, JSON.stringify(lots.rejected))
    assert.ok(lots.rows.some((r) => r.values.sku === 'SYN-GADGET'), 'the SKU-by-name decision filled the blank SKU in the stock lots read')
    assert.ok(!lots.rows.some((r) => r.values.sku === 'SYN-FEE'), 'a non-stock SKU holds no stock lot')
    assert.equal(lots.rowsSkipped['non-inventory'], 1)
    assert.equal(withDecisions.code, 0, withDecisions.stderr)
    // the control: the same stock report with no decision files is refused row by row (so the arm above is not vacuous)
    const without = await go(false)
    assert.deepEqual(without.seen!.datasets.products!.rejected.map((r) => r.code).sort(), ['BLANK_SKU', 'UNMAPPED_VALUE'])
    assert.notEqual(without.code, 0, 'the control run is refused with a non-zero exit, not just rejected rows')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
