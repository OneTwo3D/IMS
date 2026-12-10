import assert from 'node:assert/strict'
import test from 'node:test'

import { blankNonCode, productionSources } from './paid-provenance-scan'
import { salesOrderWriteSites } from './paid-provenance-writers.test'

/**
 * EVERY WRITER OF `SalesOrder.paidAt` RECORDS THE CHANGE IN THE PAID-STATE HISTORY, IN THE SAME TRANSACTION.
 *
 * `paidAt` is the current state only; a receivables report dated before a clear reads the history (`SalesOrderPaidEvent`) to know the order
 * was paid then. A writer that moves `paidAt` without `recordPaidStateChange` leaves a hole in that history: an order with a later clear and
 * no matching event reads wrong as of the dates in between.
 *
 * Rides on the writer census of the provenance rule (same scanner, same fail-closed treatment of a `data` it cannot read): for every
 * `salesOrder.<write>` that sets `paidAt` in app/ or lib/, a `recordPaidStateChange(` call must stand close to it (a few lines before, up to a statement's length after), in the same file.
 * Proximity is a proxy for "same transaction"; the real-database tests prove the rows commit with the write.
 */

// A create's `data` literal is long; the call follows the statement, so the window after the write is wide and the one before it narrow.
const BEFORE = 12
const AFTER = 150

export function unrecordedPaidAtWriters(files: Array<[string, string]>): string[] {
  const out: string[] = []
  for (const [file, source] of files) {
    if (file.endsWith('lib/domain/sales/paid-history.ts')) continue
    const sites = salesOrderWriteSites(file, source).filter((s) => s.writesPaidAt)
    if (sites.length === 0) continue
    const code = blankNonCode(source)
    const callLines: number[] = []
    const re = /(?<![\w$])recordPaidStateChange\s*\(/g
    for (let m = re.exec(code); m; m = re.exec(code)) callLines.push(code.slice(0, m.index).split('\n').length)
    for (const site of sites) {
      if (!callLines.some((l) => l >= site.line - BEFORE && l <= site.line + AFTER)) out.push(`${file}:${site.line} (${site.op})`)
    }
  }
  return out
}

test('every writer of SalesOrder.paidAt records the paid-state history beside the write', () => {
  const sources = productionSources()
  const writers = sources.flatMap(([f, s]) => salesOrderWriteSites(f, s)).filter((w) => w.writesPaidAt)
  assert.ok(writers.length >= 8, `the scan must reach the known writers, saw ${writers.length}`)
  assert.deepEqual(unrecordedPaidAtWriters(sources), [],
    'these writers set SalesOrder.paidAt without recordPaidStateChange(tx, ...) in the same transaction; a receivables report dated before a later clear would read the order as unpaid')
})

test('the detector fails on a writer with no history call, and passes one that has it', () => {
  const bad = `async function f(tx) {\n  await tx.salesOrder.update({ where: { id }, data: { paidAt: null, unregisteredPaidAt: null } })\n}\n`
  assert.equal(unrecordedPaidAtWriters([['fixture.ts', bad]]).length, 1)
  const good = bad.replace('}\n', "  await recordPaidStateChange(tx, { orderId: id, previousPaidAt: p, paidAt: null, source: 'x' })\n}\n")
  assert.deepEqual(unrecordedPaidAtWriters([['fixture.ts', good]]), [])
  const far = bad + '\n'.repeat(400) + "await recordPaidStateChange(tx, {})\n"
  assert.equal(unrecordedPaidAtWriters([['fixture.ts', far]]).length, 1)
})
