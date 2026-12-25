import test from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'

/**
 * Every bulk `stock_levels ... FOR UPDATE` must lock in ONE explicit order, `ORDER BY "productId", "warehouseId"`: without it Postgres locks in
 * whatever order the plan returns, and two paths over the same rows (allocation, transfer dispatch, stock count) can deadlock. A statement that
 * pins BOTH columns to a single value locks one row and needs no order.
 */
function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === 'generated' || name === 'node_modules') continue
    const full = path.join(dir, name)
    if (statSync(full).isDirectory()) walk(full, out)
    else if (full.endsWith('.ts')) out.push(full)
  }
  return out
}

test('every bulk stock_levels FOR UPDATE carries ORDER BY "productId", "warehouseId"', () => {
  const offenders: string[] = []
  for (const file of [...walk('app'), ...walk('lib')]) {
    const text = readFileSync(file, 'utf8')
    const re = /\bFROM\s+"?stock_levels"?\b([^`]*?)\bFOR UPDATE\b/g
    let match: RegExpExecArray | null
    while ((match = re.exec(text))) {
      const body = match[1]
      const singleRow = /"productId"\s*=\s*\$\{[^}]+\}/.test(body) && /"warehouseId"\s*=\s*\$\{[^}]+\}/.test(body) && !/ANY\(|\bIN\b/.test(body)
      if (singleRow) continue
      if (!/ORDER BY\s+"productId",\s*"warehouseId"/.test(body)) offenders.push(`${file}:${text.slice(0, match.index).split('\n').length}`)
    }
  }
  assert.deepEqual(offenders, [], 'bulk stock_levels FOR UPDATE without ORDER BY "productId", "warehouseId"')
})
