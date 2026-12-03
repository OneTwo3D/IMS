import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import test, { afterEach } from 'node:test'

import { ingestDataset, parseColumnMap } from '../../lib/first-load/ingest.ts'
import { QOBLEX_NATIVE_COLUMN_MAP } from '../../lib/reconciliation-pack/qoblex-native-map.ts'
import { readQoblexExport } from '../../lib/reconciliation-pack/qoblex-source.ts'
import { ASOF, productsCsv, sha256, stockCsv, writeExport } from './qoblex-fixtures.ts'
import { NOW, cleanup } from './helpers.ts'

/**
 * What the Qoblex read changes is REPORTED (ghost rows, rows read as zero, rows skipped), a ghost holding stock makes its part inconclusive, and the
 * first load's SKU renames are a pinned, digest-checked input applied by the first load's own rules. Synthetic data only.
 */

const bases: string[] = []
afterEach(() => cleanup(bases))
const read = (dir: string) => readQoblexExport(dir, ASOF, NOW)

const nativeDir = path.join(process.cwd(), 'tests/first-load/fixtures/qoblex-native')
const nativeLines = readFileSync(path.join(nativeDir, 'stock-on-hand.csv'), 'utf8').split('\r\n')
const LABEL_AND_HEADER = nativeLines.slice(0, 2)
const NATIVE_MAP = QOBLEX_NATIVE_COLUMN_MAP
const NATIVE_LOCATIONS = ['MIL1', 'CAMBRIDGE', 'RESTOCK', 'QUARANTINE-CAMBRIDGE', 'RXT2'].map((code) => ({ code, company: 'ACME', threePl: code === 'RXT2' }))

/** One row of the native stock-on-hand report: 56 cells, the total quantity at 15, the five warehouse quantities at 22, 29, 36, 43 and 50. */
function nativeRow(row: { sku: string; type?: string; state?: string; total: string; cells?: [string, string, string, string, string] }): string {
  const cells = Array.from({ length: 56 }, () => '')
  cells[0] = `Name ${row.sku}`; cells[1] = row.sku; cells[3] = row.state ?? 'Active'; cells[5] = row.type ?? 'simple'; cells[8] = '1.5'; cells[15] = row.total
  ;(row.cells ?? ['0', '0', '0', '0', '0']).forEach((value, index) => { cells[22 + 7 * index] = value })
  return cells.map((cell) => `"${cell}"`).join(',')
}
function nativeExport(rows: string[]): string {
  const csv = [...LABEL_AND_HEADER, ...rows, ''].join('\r\n')
  return writeExport(bases, {
    stock: csv, products: null, locations: NATIVE_LOCATIONS,
    extra: { 'map.json': NATIVE_MAP, 'stock.csv': csv },
    patch: (m) => {
      const columnMap = { file: 'map.json', sha256: sha256(NATIVE_MAP) }
      m.stock = { file: 'stock.csv', sha256: sha256(csv), columnMap }
      m.products = { file: 'stock.csv', sha256: sha256(csv), columnMap }
    },
  })
}
const reason = (part: { ok: boolean; reason?: string }) => (part.ok ? 'ok' : part.reason)

// [mutation: the pack ignores the ingest's notes and rowsSkipped, or does not refuse a ghost that holds stock]
test('a ghost row with a NON-ZERO quantity makes the stock AND the products part inconclusive; a zero ghost is dropped and listed', () => {
  const typed = nativeRow({ sku: 'SYN-A', total: '4', cells: ['4', '0', '0', '0', '0'] })
  const ghostStock = nativeRow({ sku: 'SYN-A', type: 'Unknown', total: '5', cells: ['5', '0', '0', '0', '0'] })
  const r = read(nativeExport([typed, ghostStock]))
  assert.ok(r.ok)
  assert.equal(reason(r.value.stock), 'QOBLEX_GHOST_STOCK')
  assert.equal(reason(r.value.products), 'QOBLEX_GHOST_STOCK')
  assert.deepEqual(r.value.evidence.stock.ghostRows, [{ sku: 'SYN-A', quantity: '5', cells: 'MIL1=5; CAMBRIDGE=0; RESTOCK=0; QUARANTINE-CAMBRIDGE=0; RXT2=0', zero: false }], 'the refused part is still explained')

  const zeroGhost = nativeRow({ sku: 'SYN-A', type: 'Unknown', total: '0', cells: ['0', '0', '0', '0', '0'] })
  const ok = read(nativeExport([typed, zeroGhost]))
  assert.ok(ok.ok)
  assert.equal(reason(ok.value.stock), 'ok', JSON.stringify(ok.value.stock))
  assert.equal(reason(ok.value.products), 'ok')
  assert.deepEqual(ok.value.evidence.stock.ghostRows, [{ sku: 'SYN-A', quantity: '0', cells: 'MIL1=0; CAMBRIDGE=0; RESTOCK=0; QUARANTINE-CAMBRIDGE=0; RXT2=0', zero: true }])
  assert.deepEqual(ok.value.evidence.products.ghostRows, [{ sku: 'SYN-A', quantity: '0', cells: '', zero: true }])
  assert.equal(ok.value.evidence.stock.rowsSkipped['ghost row dropped'], 1)
})

// [mutation: the ghost judged zero from the total alone]
test('a ghost whose total is 0 or blank but whose warehouse cells do not cancel to nothing is stock: the stock part is inconclusive and the cells are carried', () => {
  const typed = nativeRow({ sku: 'SYN-A', total: '4', cells: ['4', '0', '0', '0', '0'] })
  for (const [label, total, stockReason] of [['total 0', '0', 'QOBLEX_GHOST_STOCK'], ['blank total', '', 'SOURCE_UNREADABLE']] as const) {
    const ghost = nativeRow({ sku: 'SYN-A', type: 'Unknown', total, cells: ['5', '-5', '0', '0', '0'] })
    const r = read(nativeExport([typed, ghost]))
    assert.ok(r.ok, label)
    // a blank total over non-zero cells is refused even earlier, by the first-load ingest's own rule (WIDE_TOTAL_MISMATCH: the row cannot be reconciled), so the part is unreadable
    // for that reason and not through the ghost rule; a total of 0 over cancelling cells passes the ingest and is the ghost rule's (QOBLEX_GHOST_STOCK). Either way the stock is never read as zero.
    const ingested = ingestDataset('stock-lots', Buffer.from([...LABEL_AND_HEADER, typed, ghost, ''].join('\r\n')), 'stock.csv', parseColumnMap(NATIVE_MAP, 'native').datasets['stock-lots']!)
    assert.deepEqual(ingested.rejected.map((rejection) => rejection.code), total === '' ? ['WIDE_TOTAL_MISMATCH'] : [], `${label}: which rule refused`)
    assert.equal(reason(r.value.stock), stockReason, label)
    // the products part reads no warehouse cells (it lists products, not stock): the stock part is where the cancelling cells are judged
    assert.equal(reason(r.value.products), 'ok', label)
    assert.deepEqual(r.value.evidence.stock.ghostRows, [{ sku: 'SYN-A', quantity: total, cells: 'MIL1=5; CAMBRIDGE=-5; RESTOCK=0; QUARANTINE-CAMBRIDGE=0; RXT2=0', zero: false }], label)
  }
  // an unreadable cell is never zero
  const odd = nativeRow({ sku: 'SYN-A', type: 'Unknown', total: '0', cells: ['abc', '0', '0', '0', '0'] })
  const bad = read(nativeExport([typed, odd]))
  assert.ok(bad.ok)
  assert.notEqual(reason(bad.value.stock), 'ok')
  assert.equal(bad.value.evidence.stock.ghostRows[0]!.zero, false, 'an unreadable cell is never zero')
  // all blank (total and cells) is zero: dropped and listed
  const blank = nativeRow({ sku: 'SYN-A', type: 'Unknown', total: '', cells: ['', '', '', '', ''] })
  const ok = read(nativeExport([typed, blank]))
  assert.ok(ok.ok)
  assert.equal(reason(ok.value.stock), 'ok')
  assert.equal(ok.value.evidence.stock.ghostRows[0]!.zero, true)
})

// [mutation: blankStockIsZero rows not collected]
test('every SKU read as 0 on hand (blank total over blank-or-zero cells) and every skipped row is in the evidence, per run', () => {
  const r = read(nativeExport([
    nativeRow({ sku: 'SYN-B', total: '', cells: ['', '', '', '', ''] }),
    nativeRow({ sku: 'SYN-C', total: '', cells: ['0', '', '0.000000', '', ''] }),
    nativeRow({ sku: 'SYN-D', total: '3', cells: ['3', '0', '0', '0', '0'] }),
    nativeRow({ sku: 'SYN-E', total: '1', cells: ['1', '0', '0', '0', '0'], state: 'Deleted' }),
    nativeRow({ sku: 'SYN-K', total: '', type: 'kit' }),
  ]))
  assert.ok(r.ok)
  assert.equal(reason(r.value.stock), 'ok', JSON.stringify(r.value.stock))
  assert.deepEqual([...r.value.evidence.stock.blankAsZero].sort(), ['SYN-B', 'SYN-C'])
  assert.equal(r.value.evidence.stock.rowsSkipped.Deleted, 1)
  assert.equal(r.value.evidence.stock.rowsSkipped.kit, 1)
  assert.equal(r.value.evidence.products.rowsSkipped.Deleted, 1)
})

// ---- the first load's SKU renames ---------------------------------------------------------------

const renamesCsv = (rows: Array<[string, string, string]>) => ['fromSku,toSku,reason', ...rows.map(([a, b, c]) => `${a},${b},${c}`), ''].join('\r\n')
function renamedExport(rename: string, over: { stock?: string; products?: string; mutate?: (m: Record<string, unknown>) => void; declared?: string } = {}): string {
  return writeExport(bases, {
    stock: over.stock ?? stockCsv([{ sku: 'OLD-1', location: 'MIL1', qty: '5', unitCost: '2' }, { sku: 'SKU-2', location: 'MIL1', qty: '1', unitCost: '2' }]),
    products: over.products ?? productsCsv([{ sku: 'OLD-1' }, { sku: 'SKU-2' }]),
    extra: { 'renames.csv': rename },
    patch: (m) => { m.skuRenames = { file: 'renames.csv', sha256: over.declared ?? sha256(rename) }; over.mutate?.(m) },
  })
}

// [mutation: the renames not applied / applied to the stock only / not judged by the first load's rules]
test('the first load\'s sku-renames are applied to the stock and products parts, and every rename applied (or unused) is listed', () => {
  const r = read(renamedExport(renamesCsv([['OLD-1', 'NEW-1', 'source spelling differs'], ['GONE-1', 'NEW-2', 'not in this export']])))
  assert.ok(r.ok)
  assert.deepEqual(r.value.stock.ok && r.value.stock.value.map((l) => l.sku), ['NEW-1', 'SKU-2'])
  assert.deepEqual(r.value.products.ok && r.value.products.value.map((p) => p.sku), ['NEW-1', 'SKU-2'])
  assert.deepEqual(r.value.evidence.skuRenames, [{ from: 'OLD-1', to: 'NEW-1', cells: 2 }, { from: 'GONE-1', to: 'NEW-2', cells: 0 }])
  assert.ok(r.value.files.some((f) => f.name === 'renames.csv'), 'the list is a digest-checked file read once')
  // without the list the export reads under the source SKU
  const plain = read(writeExport(bases))
  assert.ok(plain.ok)
  assert.deepEqual(plain.value.evidence.skuRenames, [])
})

// [mutation: the digest of the rename list not checked]
test('a rename list whose bytes do not hash to the declared digest, or are unreadable, leaves every part unreadable', () => {
  const list = renamesCsv([['OLD-1', 'NEW-1', 'x']])
  const r = read(renamedExport(list, { declared: sha256('something else') }))
  assert.ok(r.ok)
  for (const part of [r.value.stock, r.value.products]) assert.equal(reason(part), 'SOURCE_UNREADABLE')
})

// [mutation: a refused rename ignored (the first load's rules not applied)]
test('a rename the first load refuses makes the stock, products and incoming parts unreadable (SKU_RENAMES_REFUSED)', () => {
  for (const [label, rows] of [
    ['target already in the export', [['OLD-1', 'SKU-2', 'x']]],
    ['chain', [['OLD-1', 'MID-1', 'x'], ['MID-1', 'END-1', 'x']]],
    ['listed twice', [['OLD-1', 'A-1', 'x'], ['OLD-1', 'B-1', 'x']]],
    ['to itself', [['OLD-1', 'OLD-1', 'x']]],
    ['no reason', [['OLD-1', 'NEW-1', '']]],
  ] as Array<[string, Array<[string, string, string]>]>) {
    const r = read(renamedExport(renamesCsv(rows)))
    assert.ok(r.ok, label)
    assert.equal(reason(r.value.stock), 'SKU_RENAMES_REFUSED', label)
    assert.equal(reason(r.value.products), 'SKU_RENAMES_REFUSED', label)
  }
})

test('the rename list is its own file: naming a part file or a repeated file for it is a manifest that contradicts itself', () => {
  const list = renamesCsv([['OLD-1', 'NEW-1', 'x']])
  const r = read(renamedExport(list, { mutate: (m) => { m.skuRenames = { file: 'stock.csv', sha256: (m.stock as { sha256: string }).sha256 } } }))
  assert.deepEqual(r.ok ? 'ok' : r.reason, 'MANIFEST_INCONSISTENT')
})

// [mutation: a renames file with a bad header reported as unreadable instead of refused, or the list judged against the parts that happened to read]
test('a rename list with a header that is not the canonical one is SKU_RENAMES_REFUSED, and a list is refused when a named part failed to read', () => {
  const badHeader = ['from,to,why', 'OLD-1,NEW-1,x', ''].join('\r\n')
  const r = read(renamedExport(badHeader))
  assert.ok(r.ok)
  assert.equal(reason(r.value.stock), 'SKU_RENAMES_REFUSED')
  assert.equal(reason(r.value.products), 'SKU_RENAMES_REFUSED')
  // the stock part fails to read (a ghost whose cells cancel to a 0 total, which the products part cannot see): the list cannot be judged against it, so the products part that did read is refused too, with the stock part's reason
  const list = renamesCsv([['OLD-1', 'NEW-1', 'x']])
  const csv = [...LABEL_AND_HEADER, nativeRow({ sku: 'OLD-1', total: '4', cells: ['4', '0', '0', '0', '0'] }), nativeRow({ sku: 'OLD-1', type: 'Unknown', total: '0', cells: ['5', '-5', '0', '0', '0'] }), ''].join('\r\n')
  const dir = writeExport(bases, {
    stock: csv, products: null, locations: NATIVE_LOCATIONS,
    extra: { 'map.json': NATIVE_MAP, 'stock.csv': csv, 'renames.csv': list },
    patch: (m) => {
      const columnMap = { file: 'map.json', sha256: sha256(NATIVE_MAP) }
      m.stock = { file: 'stock.csv', sha256: sha256(csv), columnMap }
      m.products = { file: 'stock.csv', sha256: sha256(csv), columnMap }
      m.skuRenames = { file: 'renames.csv', sha256: sha256(list) }
    },
  })
  const failed = read(dir)
  assert.ok(failed.ok)
  assert.equal(reason(failed.value.stock), 'QOBLEX_GHOST_STOCK')
  assert.equal(reason(failed.value.products), 'QOBLEX_GHOST_STOCK', 'the ghost part is not read, so a rename whose SKU sat in it must not read as unused; the part that did read carries the failed part\'s own reason, not a misleading SKU_RENAMES_REFUSED')
  assert.deepEqual(failed.value.evidence.skuRenames, [])
})

// ---- the owner's accepted ghosts ----------------------------------------------------------------

const acceptedCsv = (rows: Array<[string, string, string, string]>) => ['sku,cell,quantity,reason', ...rows.map((row) => row.join(',')), ''].join('\r\n')
const TYPED_A = nativeRow({ sku: 'SYN-A', total: '4', cells: ['4', '0', '0', '0', '0'] })
const ghostA = (total: string, cells: [string, string, string, string, string]) => nativeRow({ sku: 'SYN-A', type: 'Unknown', total, cells })
function acceptedExport(rows: string[], list: string, over: { declared?: string; mutate?: (m: Record<string, unknown>) => void } = {}): string {
  const csv = [...LABEL_AND_HEADER, ...rows, ''].join('\r\n')
  return writeExport(bases, {
    stock: csv, products: null, locations: NATIVE_LOCATIONS,
    extra: { 'map.json': NATIVE_MAP, 'stock.csv': csv, 'accepted.csv': list },
    patch: (m) => {
      const columnMap = { file: 'map.json', sha256: sha256(NATIVE_MAP) }
      m.stock = { file: 'stock.csv', sha256: sha256(csv), columnMap }
      m.products = { file: 'stock.csv', sha256: sha256(csv), columnMap }
      m.acceptedGhosts = { file: 'accepted.csv', sha256: over.declared ?? sha256(list) }
      over.mutate?.(m)
    },
  })
}
const ACCEPT_A5 = acceptedCsv([['SYN-A', 'TOTAL', '5', 'owner ruled 2026-12-03'], ['SYN-A', 'MIL1', '5', 'owner ruled 2026-12-03']])

// [mutation: a listed ghost still refuses the part / the accepted ghost is not reported / the list digest is not recorded]
test('a ghost that holds stock and matches an accepted entry (SKU and every quantity) no longer makes the stock or products part unreadable, and is reported as accepted', () => {
  const r = read(acceptedExport([TYPED_A, ghostA('5', ['5', '0', '0', '0', '0'])], ACCEPT_A5))
  assert.ok(r.ok)
  assert.equal(reason(r.value.stock), 'ok', JSON.stringify(r.value.stock))
  assert.equal(reason(r.value.products), 'ok')
  assert.deepEqual(r.value.evidence.stock.ghostRows.map((g) => [g.sku, g.zero, g.accepted]), [['SYN-A', false, [{ cell: 'TOTAL', quantity: '5' }, { cell: 'MIL1', quantity: '5' }]]])
  assert.deepEqual(r.value.evidence.products.ghostRows.map((g) => [g.sku, g.zero, g.accepted]), [['SYN-A', false, [{ cell: 'TOTAL', quantity: '5' }]]], 'the products part reads the total alone')
  assert.equal(r.value.evidence.acceptedGhostsSha256, sha256(ACCEPT_A5))
  assert.deepEqual(r.value.evidence.acceptedGhostsUnused, [])
  assert.ok(r.value.files.some((f) => f.name === 'accepted.csv'), 'a digest-checked file read once')
})

// [mutation: quantities compared as text, or only the SKU compared]
test('a changed quantity re-flags the ghost: another total, a changed or added warehouse cell, a cell gone, and an entry no part matched is reported unused; the same number written another way still matches', () => {
  const cases: Array<[string, string, [string, string, string, string, string], string]> = [
    ['total changed', '6', ['6', '0', '0', '0', '0'], 'QOBLEX_GHOST_STOCK'],
    ['warehouse cell changed', '5', ['4', '1', '0', '0', '0'], 'QOBLEX_GHOST_STOCK'],
    ['a cell added', '5', ['4', '0', '0', '0', '1'], 'QOBLEX_GHOST_STOCK'],
    ['total gone (blank) with the cell still there', '', ['5', '0', '0', '0', '0'], 'SOURCE_UNREADABLE'],
  ]
  for (const [label, total, cells, expected] of cases) {
    const r = read(acceptedExport([TYPED_A, ghostA(total, cells)], ACCEPT_A5))
    assert.ok(r.ok, label)
    assert.equal(reason(r.value.stock), expected, label)
    if (expected === 'QOBLEX_GHOST_STOCK') {
      assert.equal(reason(r.value.products), total === '6' ? 'QOBLEX_GHOST_STOCK' : 'ok', `${label}: the products part judges the total alone`)
      // the entry is unused only when neither part matched it (the products part still matches the unchanged total)
      assert.deepEqual(r.value.evidence.acceptedGhostsUnused, total === '6' ? ['SYN-A'] : [], label)
      assert.equal(r.value.evidence.stock.ghostRows[0]!.accepted, undefined, label)
    }
  }
  const same = read(acceptedExport([TYPED_A, ghostA('5.000000', ['5.000000', '0.000000', '0', '0', '0'])], ACCEPT_A5))
  assert.ok(same.ok)
  assert.equal(reason(same.value.stock), 'ok', 'compared as numbers')
})

// [mutation: the cancelling cells of a zero-total ghost are not part of the match]
test('a zero-total ghost over cancelling cells is accepted by its cells and re-flagged when one cell moves', () => {
  const list = acceptedCsv([['SYN-A', 'MIL1', '5', 'owner ruled'], ['SYN-A', 'CAMBRIDGE', '-5', 'owner ruled']])
  const ok = read(acceptedExport([TYPED_A, ghostA('0', ['5', '-5', '0', '0', '0'])], list))
  assert.ok(ok.ok)
  assert.equal(reason(ok.value.stock), 'ok', JSON.stringify(ok.value.stock))
  assert.equal(reason(ok.value.products), 'ok')
  assert.deepEqual(ok.value.evidence.stock.ghostRows[0]!.accepted, [{ cell: 'MIL1', quantity: '5' }, { cell: 'CAMBRIDGE', quantity: '-5' }])
  const moved = read(acceptedExport([TYPED_A, ghostA('0', ['6', '-6', '0', '0', '0'])], list))
  assert.ok(moved.ok)
  assert.equal(reason(moved.value.stock), 'QOBLEX_GHOST_STOCK')
})

// [mutation: one accepted ghost accepts every ghost of the file (L8)]
test('one file with several ghosts: only the listed SKU is accepted, the other still refuses the part', () => {
  const typedB = nativeRow({ sku: 'SYN-B', total: '2', cells: ['2', '0', '0', '0', '0'] })
  const ghostB = nativeRow({ sku: 'SYN-B', type: 'Unknown', total: '3', cells: ['3', '0', '0', '0', '0'] })
  const r = read(acceptedExport([TYPED_A, ghostA('5', ['5', '0', '0', '0', '0']), typedB, ghostB], ACCEPT_A5))
  assert.ok(r.ok)
  assert.equal(reason(r.value.stock), 'QOBLEX_GHOST_STOCK')
  assert.equal(reason(r.value.products), 'QOBLEX_GHOST_STOCK')
  assert.deepEqual(r.value.evidence.stock.ghostRows.map((g) => [g.sku, g.accepted !== undefined]).sort(), [['SYN-A', true], ['SYN-B', false]])
  const both = read(acceptedExport([TYPED_A, ghostA('5', ['5', '0', '0', '0', '0']), typedB, ghostB], acceptedCsv([['SYN-A', 'TOTAL', '5', 'r'], ['SYN-A', 'MIL1', '5', 'r'], ['SYN-B', 'TOTAL', '3', 'r'], ['SYN-B', 'MIL1', '3', 'r']])))
  assert.ok(both.ok)
  assert.equal(reason(both.value.stock), 'ok')
  assert.equal(reason(both.value.products), 'ok')
})

// [mutation: a list that is not the layout is read anyway]
test('an accepted-ghost list that is not exactly the layout makes the stock and products parts unreadable (ACCEPTED_GHOSTS_REFUSED), and the incoming part is untouched', () => {
  const header = 'sku,cell,quantity,reason'
  for (const [label, text] of [
    ['another header', ['sku,warehouse,quantity,reason', 'SYN-A,TOTAL,5,r', ''].join('\r\n')],
    ['a zero quantity', [header, 'SYN-A,TOTAL,0,r', ''].join('\r\n')],
    ['a quantity that is not a decimal', [header, 'SYN-A,TOTAL,five,r', ''].join('\r\n')],
    ['no reason', [header, 'SYN-A,TOTAL,5,', ''].join('\r\n')],
    ['a repeated (SKU, cell)', [header, 'SYN-A,TOTAL,5,r', 'SYN-A,TOTAL,5,r', ''].join('\r\n')],
    ['a lower-case cell', [header, 'SYN-A,mil1,5,r', ''].join('\r\n')],
    ['a SKU that is not the export\'s own text', [header, ' SYN-A,TOTAL,5,r', ''].join('\r\n')],
    ['a short row', [header, 'SYN-A,TOTAL,5', ''].join('\r\n')],
  ] as Array<[string, string]>) {
    const r = read(acceptedExport([TYPED_A, ghostA('5', ['5', '0', '0', '0', '0'])], text))
    assert.ok(r.ok, label)
    assert.equal(reason(r.value.stock), 'ACCEPTED_GHOSTS_REFUSED', label)
    assert.equal(reason(r.value.products), 'ACCEPTED_GHOSTS_REFUSED', label)
  }
})

// [mutation: the list digest not checked / the list allowed to be a part file]
test('the accepted-ghost list is a digest-checked file of its own: a wrong digest leaves the parts unreadable, a part file or the renames list named for it is MANIFEST_INCONSISTENT', () => {
  const wrong = read(acceptedExport([TYPED_A, ghostA('5', ['5', '0', '0', '0', '0'])], ACCEPT_A5, { declared: sha256('other') }))
  assert.ok(wrong.ok)
  assert.equal(reason(wrong.value.stock), 'SOURCE_UNREADABLE')
  assert.equal(reason(wrong.value.products), 'SOURCE_UNREADABLE')
  const asPart = read(acceptedExport([TYPED_A], ACCEPT_A5, { mutate: (m) => { m.acceptedGhosts = { file: 'stock.csv', sha256: (m.stock as { sha256: string }).sha256 } } }))
  assert.equal(asPart.ok ? 'ok' : asPart.reason, 'MANIFEST_INCONSISTENT')
  const asRenames = read(acceptedExport([TYPED_A], ACCEPT_A5, { mutate: (m) => { m.skuRenames = { file: 'accepted.csv', sha256: sha256(ACCEPT_A5) } } }))
  assert.equal(asRenames.ok ? 'ok' : asRenames.reason, 'MANIFEST_INCONSISTENT')
})

// [mutation: an unlisted ghost is accepted because a list exists]
test('with a list present, a ghost whose SKU is not listed is still refused, and a listed SKU with no ghost is reported unused', () => {
  const r = read(acceptedExport([TYPED_A, ghostA('5', ['5', '0', '0', '0', '0'])], acceptedCsv([['SYN-Z', 'TOTAL', '5', 'r']])))
  assert.ok(r.ok)
  assert.equal(reason(r.value.stock), 'QOBLEX_GHOST_STOCK')
  assert.deepEqual(r.value.evidence.acceptedGhostsUnused, ['SYN-Z'])
  const noList = read(nativeExport([TYPED_A, ghostA('5', ['5', '0', '0', '0', '0'])]))
  assert.ok(noList.ok)
  assert.equal(noList.value.evidence.acceptedGhostsSha256, undefined)
  assert.equal(reason(noList.value.stock), 'QOBLEX_GHOST_STOCK')
})

// [mutation: an entry accepts every identical ghost row of the SKU (not consumed once)]
test('one list entry accepts at most one ghost row: a second identical ghost of the SKU stays QOBLEX_GHOST_STOCK', () => {
  const g = ghostA('5', ['5', '0', '0', '0', '0'])
  const one = read(acceptedExport([TYPED_A, g], ACCEPT_A5))
  assert.ok(one.ok)
  assert.equal(reason(one.value.stock), 'ok')
  const two = read(acceptedExport([TYPED_A, g, g], ACCEPT_A5))
  assert.ok(two.ok)
  assert.equal(reason(two.value.stock), 'QOBLEX_GHOST_STOCK')
  assert.equal(reason(two.value.products), 'QOBLEX_GHOST_STOCK')
  assert.deepEqual(two.value.evidence.stock.ghostRows.map((x) => x.accepted !== undefined).sort(), [false, true])
})

// [mutation: the SKU matched case-insensitively]
test('a list SKU that differs from the ghost row\'s SKU only in case does not accept it (fails closed)', () => {
  const lower = acceptedCsv([['syn-a', 'TOTAL', '5', 'r'], ['syn-a', 'MIL1', '5', 'r']])
  const r = read(acceptedExport([TYPED_A, ghostA('5', ['5', '0', '0', '0', '0'])], lower))
  assert.ok(r.ok)
  assert.equal(reason(r.value.stock), 'QOBLEX_GHOST_STOCK')
  assert.deepEqual(r.value.evidence.acceptedGhostsUnused, ['syn-a'])
})

// [mutation: a location named TOTAL is allowed next to an accepted-ghost list]
test('a location code TOTAL is refused when an accepted-ghost list is named (it cannot be told from the total cell)', () => {
  const locations = [...NATIVE_LOCATIONS.slice(0, 4), { code: 'TOTAL', company: 'ACME', threePl: true }]
  const dir = acceptedExport([TYPED_A], ACCEPT_A5)
  const m = JSON.parse(readFileSync(path.join(dir, 'manifest.json'), 'utf8'))
  m.locations = locations
  writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(m))
  const r = read(dir)
  assert.equal(r.ok ? 'ok' : r.reason, 'MANIFEST_INCONSISTENT')
})
