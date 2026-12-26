import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

import { RETURN_CASES_SWITCH, findSwitch } from '../../lib/domain/settings/system-switches.ts'
import { RETURN_CASES_SWITCH_KEY } from '../../lib/domain/returns/switch.ts'

const ROOT = fileURLToPath(new URL('../..', import.meta.url))

function sourceFiles(entry: string): string[] {
  const full = path.join(ROOT, entry)
  if (statSync(full).isFile()) return [entry]
  return readdirSync(full, { withFileTypes: true }).flatMap((child) => {
    const relative = path.posix.join(entry, child.name)
    if (child.isDirectory()) return child.name === 'node_modules' || child.name === 'generated' ? [] : sourceFiles(relative)
    return /\.(ts|tsx|mts|mjs|sql)$/.test(child.name) ? [relative] : []
  })
}

const matching = (dir: string, pattern: RegExp) => readdirSync(path.join(ROOT, dir)).filter((name) => pattern.test(name)).map((name) => `${dir}/${name}`)

/** Stock, cost, allocation and accounting code: "paid for" units say nothing about goods, and none of this may read them. */
function guardedFiles(): string[] {
  return [
    'lib/domain/inventory', 'lib/domain/accounting', 'lib/domain/purchasing', 'lib/domain/manufacturing', 'lib/accounting', 'lib/fulfillment', 'lib/connectors/xero',
    'lib/cost-layers.ts', 'lib/cost-layer-snapshots.ts',
    ...matching('lib', /^accounting.*\.ts$/),
    ...matching('lib/domain/sales', /(allocation|shipment|refund-demand|refund-service|refund-delete|cogs)/),
    ...matching('app/actions', /^(stock|allocation|accounting|xero|allocated|transfers|manufacturing)/),
  ].flatMap(sourceFiles)
}

test('no stock, cost, allocation or accounting code names paidForQty', () => {
  const files = guardedFiles()
  assert.ok(files.length > 150, `PRECONDITION: the folders were found (${files.length} files)`)
  for (const name of ['lib/domain/sales/allocation-service.ts', 'lib/domain/sales/refund-service.ts', 'lib/cost-layers.ts']) assert.ok(files.includes(name), name)
  assert.deepEqual(files.filter((file) => /paidForQty|paid_for_qty/i.test(readFileSync(path.join(ROOT, file), 'utf8'))), [])
})

/** The text of every `returnCase.<write>(...)` call. */
function caseWrites(source: string): string[] {
  const calls: string[] = []
  for (const match of source.matchAll(/\breturnCase\s*\.\s*(create|createMany|update|updateMany|upsert)\s*\(/g)) {
    let depth = 1
    let at = match.index + match[0].length
    for (; at < source.length && depth > 0; at++) depth += source[at] === '(' ? 1 : source[at] === ')' ? -1 : 0
    calls.push(source.slice(match.index, at))
  }
  return calls
}

test('only the stage function writes stage, outcome and closedAt', () => {
  const writers: string[] = []
  let writes = 0
  for (const file of ['app', 'lib', 'scripts'].flatMap(sourceFiles)) {
    const source = readFileSync(path.join(ROOT, file), 'utf8')
    assert.ok(!/UPDATE\s+"?return_cases\b/i.test(source) || file.startsWith('lib/domain/returns/stage'), `raw update of return_cases in ${file}`)
    for (const call of caseWrites(source)) {
      writes += 1
      if (/\b(stage|outcome|closedAt)\b\s*[:,}]/.test(call)) writers.push(file)
    }
  }
  assert.ok(writes >= 4, `PRECONDITION: the writes were found (${writes})`)
  assert.deepEqual(writers, ['lib/domain/returns/stage.ts'])
})

test('the return case switch is an administrator switch, off by default, with the key its reader uses', () => {
  assert.equal(RETURN_CASES_SWITCH, RETURN_CASES_SWITCH_KEY)
  const definition = findSwitch(RETURN_CASES_SWITCH_KEY)!
  assert.equal(definition.defaultValue, 'false')
  assert.equal(definition.adminOnly, true)
})
