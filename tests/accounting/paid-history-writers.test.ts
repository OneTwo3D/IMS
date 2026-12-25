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
 * `salesOrder.<write>` that sets `paidAt` in app/ or lib/, a `recordPaidStateChange(` call must stand close to it (a few lines before, at most 40 lines after the end of the write), in the same file.
 * Proximity is a proxy for "same transaction"; the real-database tests prove the rows commit with the write.
 */

// A create's `data` literal is long; the call follows the statement, so the window after the write is wide and the one before it narrow.
const BEFORE = 12
const AFTER = 40
// A write whose `data` the scanner cannot resolve may be a paidAt writer it cannot see, so it FAILS here unless it is listed with the reason it is not one.
export const UNRESOLVABLE_DATA_ALLOWED: Record<string, string> = {}

export function unrecordedPaidAtWriters(files: Array<[string, string]>): string[] {
  const out: string[] = []
  for (const [file, source] of files) {
    if (file.endsWith('lib/domain/sales/paid-history.ts')) continue
    const all = salesOrderWriteSites(file, source)
    for (const u of all.filter((x) => x.data === null)) {
      if (!UNRESOLVABLE_DATA_ALLOWED[`${file}:${u.line}`]) out.push(`${file}:${u.line} (${u.op}, data not resolvable)`)
    }
    const sites = all.filter((s) => s.writesPaidAt)
    if (sites.length === 0) continue
    const code = blankNonCode(source)
    const callLines: number[] = []
    const re = /(?<![\w$])recordPaidStateChange\s*\(/g
    for (let m = re.exec(code); m; m = re.exec(code)) callLines.push(code.slice(0, m.index).split('\n').length)
    for (const site of sites) {
      if (!callLines.some((l) => l >= site.line - BEFORE && l <= site.endLine + AFTER)) out.push(`${file}:${site.line} (${site.op})`)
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

test('an unresolvable salesOrder data fails the census', () => {
  const src = `async function f(tx) {\n  await tx.salesOrder.update({ where: { id }, data: buildIt(order) })\n}\n`
  assert.equal(unrecordedPaidAtWriters([['fixture.ts', src]]).length, 1)
})

test('no raw SQL writes paid_at / "paidAt" on sales_orders', () => {
  const offenders: string[] = []
  for (const [file, source] of productionSources()) {
    // A raw statement: a tagged $executeRaw / $queryRaw / Prisma.sql / sql`` template or $executeRawUnsafe call that updates or inserts sales_orders.
    const re = /(\$executeRaw(?:Unsafe)?|\$queryRaw(?:Unsafe)?|Prisma\.sql|\bsql)\s*(?:\(|`)/g
    for (let m = re.exec(source); m; m = re.exec(source)) {
      const body = source.slice(m.index, m.index + 1500)
      const stmt = body.slice(0, body.indexOf('`', body.indexOf('`') + 1) + 1 || 1500)
      if (/\b(update|insert\s+into)\b[^;]*"?sales_orders"?/i.test(stmt) && /"?paid_?At"?\s*=/i.test(stmt)) offenders.push(`${file}:${source.slice(0, m.index).split('\n').length}`)
    }
  }
  assert.deepEqual(offenders, [], 'raw SQL writing paidAt would bypass recordPaidStateChange')
})
