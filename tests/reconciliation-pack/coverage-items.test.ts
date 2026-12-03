import assert from 'node:assert/strict'
import test from 'node:test'

import { getPackItem } from '../../lib/reconciliation-pack/constants.ts'
import { runCoverageItem, type CoverageContext, type SkuListPort } from '../../lib/reconciliation-pack/coverage-items.ts'
import type { ImsRead, ImsReadOptions, ProductRow } from '../../lib/reconciliation-pack/ims-readers.ts'
import { parseSkuExclusionFile, type SkuExclusionFile } from '../../lib/reconciliation-pack/sku-exclusions.ts'
import { NOW } from './helpers.ts'
import { lot, sourceOf } from './qoblex-fixtures.ts'
import { fakeStore, noSleep } from './woo-fixtures.ts'

/**
 * R14 over doubles of the four systems. Mutations are listed in the PR.
 */

const imsProduct = (sku: string, type = 'SIMPLE'): ProductRow => ({ id: `p-${sku}`, sku, type, active: true, lifecycleStatus: 'ACTIVE', parentId: null })
const wooProduct = (id: number, sku: string) => ({ id, sku, status: 'publish', type: 'simple' })
const qobProduct = (sku: string, type = 'SIMPLE') => ({ sku, type })

type Rig = { stock?: ReturnType<typeof lot>[] | 'fail'; ims?: string[] | ProductRow[]; woo?: Array<[number, string]>; qoblex?: Array<{ sku: string; type: string }> | 'fail'; mintsoft?: SkuListPort | string[] | 'absent'; exclusions?: SkuExclusionFile; imsFail?: boolean; renamesFact?: string | null | 'section-missing' | 'section-failed' }
function ctx(rig: Rig, over: Partial<CoverageContext> = {}): CoverageContext & { imsCalls: ImsReadOptions[]; fake: ReturnType<typeof fakeStore> } {
  const imsCalls: ImsReadOptions[] = []
  const imsRows = (rig.ims ?? ['A', 'B']).map((p) => (typeof p === 'string' ? imsProduct(p) : p))
  const woo = fakeStore({ products: (rig.woo ?? [[1, 'A'], [2, 'B']]).map(([id, sku]) => wooProduct(id, sku)) })
  const mintsoft: SkuListPort | undefined = rig.mintsoft === 'absent' ? undefined : typeof rig.mintsoft === 'function' ? rig.mintsoft : (() => { const list = rig.mintsoft ?? ['A', 'B']; return async () => ({ ok: true as const, skus: list }) })()
  return {
    asOf: '2026-10-19', now: () => NOW, vendorReads: true, woo, fake: woo, wooOptions: { sleep: noSleep }, imsCalls,
    ims: async (options): Promise<ImsRead> => {
      imsCalls.push(options)
      if (rig.imsFail) return { ok: false, reason: 'READ_INCOMPLETE' }
      const fact = rig.renamesFact === undefined ? null : rig.renamesFact
      const factSection = fact === 'section-missing' ? {} : { skuRenamesFact: fact === 'section-failed' ? { ok: false, reason: 'DUPLICATE_KEY' } : { ok: true, value: fact } }
      return { ok: true, snapshotId: '1:2:', sections: { products: { ok: true, value: imsRows }, ...factSection } } as ImsRead
    },
    qoblex: sourceOf(rig.qoblex === 'fail' ? { products: 'fail' } : { products: rig.qoblex ?? [qobProduct('A'), qobProduct('B')], stock: rig.stock }),
    wms: mintsoft, exclusions: rig.exclusions,
    ...over,
  }
}
const keys = (item: { entries?: Partial<Record<string, readonly { key: string }[]>> }, bucket: string) => (item.entries?.[bucket] ?? []).map((e) => e.key).sort()
const exclusionFile = (rows: Array<Record<string, unknown>>) => parseSkuExclusionFile(JSON.stringify({ schemaVersion: 1, exclusions: rows }))
const excl = (sku: string, system: string, over: Record<string, unknown> = {}) => ({ sku, system, acceptedBy: 'owner', acceptedAt: '2026-10-01T00:00:00Z', reason: 'not stocked on purpose', expiresAt: '2026-12-01T00:00:00Z', ...over })

test('R14 passes when every SKU is in all four systems, naming all four sources, comparing (SKU, system) pairs', async () => {
  const c = ctx({})
  const item = await runCoverageItem(c)
  assert.equal(item.outcome, 'pass', JSON.stringify(item.reasons))
  assert.deepEqual(item.proof, { kind: 'compared' })
  assert.deepEqual([...(item.sources ?? [])].sort(), [...getPackItem('R14').sources].sort())
  assert.deepEqual(keys(item, 'bothEqual'), ['A|ims', 'A|mintsoft', 'A|qoblex', 'A|woocommerce', 'B|ims', 'B|mintsoft', 'B|qoblex', 'B|woocommerce'])
  assert.equal(c.imsCalls.length, 1)
})

// [mutation: the system dropped from the key / only the union checked / a total compared]
test('R14 lists the SKU per MISSING system; IDENTITY SWAP (equal counts, one SKU different) is two findings', async () => {
  const item = await runCoverageItem(ctx({ woo: [[1, 'A']], mintsoft: ['A', 'B'], ims: ['A', 'B', 'C'], qoblex: [qobProduct('A'), qobProduct('B'), qobProduct('C')] }))
  assert.equal(item.outcome, 'fail')
  assert.deepEqual(item.reasons, ['DIFFERENCES'])
  assert.deepEqual(keys(item, 'onlyIms'), ['B|woocommerce', 'C|mintsoft', 'C|woocommerce'])
  assert.deepEqual(keys(item, 'onlyVendor'), [])
  const swapped = await runCoverageItem(ctx({ woo: [[1, 'A'], [2, 'X']] }))
  assert.equal(swapped.outcome, 'fail')
  assert.ok(keys(swapped, 'onlyIms').includes('B|woocommerce') && keys(swapped, 'onlyIms').includes('X|ims'), JSON.stringify(keys(swapped, 'onlyIms')))
  const caseOnly = await runCoverageItem(ctx({ woo: [[1, 'a'], [2, 'B']] }))
  assert.equal(caseOnly.outcome, 'fail', 'a SKU is compared exactly as each system holds it')
  assert.deepEqual(keys(caseOnly, 'onlyIms'), ['A|woocommerce', 'a|ims', 'a|mintsoft', 'a|qoblex'])
})

// [mutation: the exclusion not applied / applied to every system / applied by SKU alone / expiry not checked / acceptedAt in the future allowed]
test('R14 exclusions: valid covers exactly one SKU in one system; wrong system, other SKU, expired, not yet accepted, over 90 days cover nothing', async () => {
  const base: Rig = { woo: [[1, 'A']], mintsoft: ['A', 'B'] }
  const withFile = (rows: Array<Record<string, unknown>>) => runCoverageItem(ctx({ ...base, exclusions: exclusionFile(rows) }))
  const valid = await withFile([excl('B', 'woocommerce')])
  assert.equal(valid.outcome, 'pass', JSON.stringify([valid.reasons, keys(valid, 'onlyIms')]))
  assert.deepEqual(keys(valid, 'excluded'), ['B|woocommerce'])
  for (const [label, rows] of [
    ['wrong system', [excl('B', 'mintsoft')]],
    ['other SKU', [excl('A', 'woocommerce')]],
    ['expired', [excl('B', 'woocommerce', { expiresAt: '2026-10-20T11:59:59Z' })]],
    ['expires exactly now', [excl('B', 'woocommerce', { expiresAt: '2026-10-20T12:00:00Z' })]],
    ['not yet accepted', [excl('B', 'woocommerce', { acceptedAt: '2026-10-20T12:00:01Z', expiresAt: '2026-11-20T00:00:00Z' })]],
    ['over 90 days', [excl('B', 'woocommerce', { acceptedAt: '2026-10-01T00:00:00Z', expiresAt: '2027-01-01T00:00:00Z' })]],
  ] as const) {
    const item = await withFile([...rows])
    assert.equal(item.outcome, 'fail', label)
    assert.deepEqual(keys(item, 'onlyIms'), ['B|woocommerce'], label)
    assert.ok(!keys(item, 'excluded').includes('B|woocommerce'), label)
  }
  const exactly = await withFile([excl('B', 'woocommerce', { acceptedAt: '2026-10-20T12:00:00Z', expiresAt: '2026-10-20T12:00:01Z' })])
  assert.equal(exactly.outcome, 'pass', 'in force from the instant it is accepted')
  const none = await runCoverageItem(ctx({ ...base }))
  assert.equal(none.outcome, 'fail')
  // an exclusion for a pair the SKU is NOT missing from is simply listed as excluded, and excludes nothing else
  const present = await withFile([excl('A', 'qoblex'), excl('B', 'woocommerce')])
  assert.equal(present.outcome, 'pass')
  assert.deepEqual(keys(present, 'excluded'), ['A|qoblex', 'B|woocommerce'])
})

// [mutation: a rejected file's entries still used]
test('R14: an untrusted, malformed or ambiguous exclusion file accepts NOTHING (absent too)', async () => {
  const base: Rig = { woo: [[1, 'A']], mintsoft: ['A', 'B'] }
  const good = JSON.stringify({ schemaVersion: 1, exclusions: [excl('B', 'woocommerce')] })
  assert.equal(parseSkuExclusionFile(good).status, 'ok')
  const bad = (text: string | null) => parseSkuExclusionFile(text)
  const rejected = [
    '{not json', '[]', JSON.stringify({ schemaVersion: 2, exclusions: [] }), JSON.stringify({ schemaVersion: 1, exclusions: [], extra: 1 }),
    JSON.stringify({ schemaVersion: 1, exclusions: [{ ...excl('B', 'woocommerce'), extra: 1 }] }),
    JSON.stringify({ schemaVersion: 1, exclusions: [excl('B', 'woocommerce'), excl('B', 'woocommerce', { reason: 'a different long reason' })] }),
    JSON.stringify({ schemaVersion: 1, exclusions: 'all' }),
  ]
  for (const text of rejected) {
    const file = bad(text)
    assert.equal(file.status, 'rejected', text)
    const item = await runCoverageItem(ctx({ ...base, exclusions: file }))
    assert.equal(item.outcome, 'fail', text)
  }
  assert.equal((await runCoverageItem(ctx({ ...base, exclusions: bad(null) }))).outcome, 'fail')
  // an entry that is incomplete accepts nothing, and the others stand
  const mixed = bad(JSON.stringify({ schemaVersion: 1, exclusions: [excl('B', 'woocommerce'), excl('Z', 'qoblex', { reason: 'short' }), excl('Y', 'nowhere')] }))
  assert.equal(mixed.status === 'ok' && mixed.entries.length, 1)
  assert.equal(mixed.status === 'ok' && mixed.incomplete, 2)
  assert.equal((await runCoverageItem(ctx({ ...base, exclusions: mixed }))).outcome, 'pass')
})

// [mutation: a missing Mintsoft leg treated as an empty list / as a pass]
test('R14 without a Mintsoft source: the other three are compared, a finding there still fails, and nothing ever passes', async () => {
  const clean = await runCoverageItem(ctx({ mintsoft: 'absent' }))
  assert.deepEqual([clean.outcome, clean.reasons], ['inconclusive', ['LEG_UNAVAILABLE']])
  assert.equal(clean.proof ?? null, null)
  assert.ok(!(clean.sources ?? []).includes('mintsoft-api'))
  assert.deepEqual(keys(clean, 'bothEqual'), ['A|ims', 'A|qoblex', 'A|woocommerce', 'B|ims', 'B|qoblex', 'B|woocommerce'])
  const finding = await runCoverageItem(ctx({ mintsoft: 'absent', woo: [[1, 'A']] }))
  assert.deepEqual([finding.outcome, finding.reasons], ['fail', ['DIFFERENCES', 'LEG_UNAVAILABLE']])
  assert.deepEqual(keys(finding, 'onlyIms'), ['B|woocommerce'])
  // present but failing: the same, with its own closed reason
  const failing = await runCoverageItem(ctx({ mintsoft: async () => ({ ok: false, reason: 'VENDOR_READ_UNSTABLE' }) }))
  assert.deepEqual([failing.outcome, failing.reasons], ['inconclusive', ['LEG_UNAVAILABLE', 'VENDOR_READ_UNSTABLE']])
  const throwing = await runCoverageItem(ctx({ mintsoft: async () => { throw new Error('secret-token-123') } }))
  assert.deepEqual([throwing.outcome, throwing.reasons], ['inconclusive', ['LEG_UNAVAILABLE', 'SOURCE_UNREADABLE']])
  assert.ok(!JSON.stringify(throwing).includes('secret-token'))
  // a port that says ok with a list that is not a list of plain SKUs lied: the whole item is unreadable
  const lying = await runCoverageItem(ctx({ mintsoft: async () => ({ ok: true, skus: ['A', 'A'] }) }))
  assert.deepEqual([lying.outcome, lying.reasons], ['inconclusive', ['DUPLICATE_KEY']])
  const lying2 = await runCoverageItem(ctx({ mintsoft: (async () => ({ ok: true, skus: ['A', ''] })) as SkuListPort }))
  assert.deepEqual([lying2.outcome, lying2.reasons], ['inconclusive', ['BAD_KEY']])
})

test('R14 a Mintsoft list that is present and complete is a real leg: a SKU only Mintsoft has is a finding for the other three', async () => {
  const item = await runCoverageItem(ctx({ mintsoft: ['A', 'B', 'M'] }))
  assert.equal(item.outcome, 'fail')
  assert.deepEqual(keys(item, 'onlyIms'), ['M|ims', 'M|qoblex', 'M|woocommerce'])
})

// [mutation: variations not set aside / set aside from every system]
test('R14 sets aside, listed and never a finding, the storefront side of a variation and a storefront product with no SKU', async () => {
  const rig: Rig = { ims: [imsProduct('A'), imsProduct('B'), imsProduct('V-1', 'VARIANT')], qoblex: [qobProduct('A'), qobProduct('B'), qobProduct('V-1', 'VARIANT')], mintsoft: ['A', 'B', 'V-1'], woo: [[1, 'A'], [2, 'B'], [3, '']] }
  const item = await runCoverageItem(ctx(rig))
  assert.equal(item.outcome, 'pass', JSON.stringify([item.reasons, keys(item, 'onlyIms')]))
  assert.deepEqual(keys(item, 'outOfPopulation'), ['3|woocommerce', 'V-1|woocommerce'])
  // the variation is still required in the other three systems
  const missing = await runCoverageItem(ctx({ ...rig, mintsoft: ['A', 'B'] }))
  assert.deepEqual(keys(missing, 'onlyIms'), ['V-1|mintsoft'])
  // a variation in Qoblex only (typed VARIANT there) is also set aside in the storefront
  const qobOnly = await runCoverageItem(ctx({ ims: [imsProduct('A'), imsProduct('B'), imsProduct('V-1')], qoblex: rig.qoblex, mintsoft: rig.mintsoft, woo: [[1, 'A'], [2, 'B']] }))
  assert.equal(qobOnly.outcome, 'pass')
})

// [mutation: only type VARIANT set aside, so a KIT/BOM variation (a product with a parentId) fails R14 as missing from the storefront walk]
test('R14 sets aside the storefront side of a KIT or BOM variation (any IMS product with a parent), and still requires it elsewhere', async () => {
  const child = (sku: string, type: string): ProductRow => ({ ...imsProduct(sku, type), parentId: 'p-A' })
  const rig: Rig = { ims: [imsProduct('A'), child('K-1', 'KIT'), child('B-1', 'BOM')], qoblex: [qobProduct('A'), qobProduct('K-1', 'KIT'), qobProduct('B-1', 'BOM')], mintsoft: ['A', 'K-1', 'B-1'], woo: [[1, 'A']] }
  const item = await runCoverageItem(ctx(rig))
  assert.equal(item.outcome, 'pass', JSON.stringify([item.reasons, keys(item, 'onlyIms')]))
  assert.deepEqual(keys(item, 'outOfPopulation'), ['B-1|woocommerce', 'K-1|woocommerce'])
  const missing = await runCoverageItem(ctx({ ...rig, mintsoft: ['A', 'B-1'] }))
  assert.deepEqual(keys(missing, 'onlyIms'), ['K-1|mintsoft'])
  // a top-level KIT (no parent) is still expected in the storefront walk
  const topLevel = await runCoverageItem(ctx({ ...rig, ims: [imsProduct('A'), imsProduct('K-1', 'KIT'), child('B-1', 'BOM')] }))
  assert.deepEqual(keys(topLevel, 'onlyIms'), ['K-1|woocommerce'])
})

test('R14 refuses a repeated SKU inside one system, a SKU that is not plain, and every unreadable leg, as inconclusive', async () => {
  const dupWoo = await runCoverageItem(ctx({ woo: [[1, 'A'], [2, 'A'], [3, 'B']] }))
  assert.deepEqual([dupWoo.outcome, dupWoo.reasons], ['inconclusive', ['DUPLICATE_KEY']])
  const control = await runCoverageItem(ctx({ woo: [[1, 'A'], [2, 'B\u0007']] }))
  assert.equal(control.outcome, 'inconclusive')
  const qoblexDown = await runCoverageItem(ctx({ qoblex: 'fail' }))
  assert.deepEqual([qoblexDown.outcome, qoblexDown.reasons], ['inconclusive', ['SOURCE_UNREADABLE']])
  const stale = await runCoverageItem(ctx({}, { qoblex: sourceOf({ ok: false, reason: 'QOBLEX_EXPORT_STALE' }) }))
  assert.deepEqual([stale.outcome, stale.reasons], ['inconclusive', ['QOBLEX_EXPORT_STALE']])
  const imsDown = await runCoverageItem(ctx({ imsFail: true }))
  assert.deepEqual([imsDown.outcome, imsDown.reasons], ['inconclusive', ['READ_INCOMPLETE']])
  const wooDown = await runCoverageItem(ctx({}, { woo: { get: async () => ({ ok: false }) } }))
  assert.deepEqual([wooDown.outcome, wooDown.reasons], ['inconclusive', ['SOURCE_UNREADABLE']])
})

// [mutation: the opt-in checks reordered / removed]
test('R14 with no opt-in reads nothing (VENDOR_READS_OFF), and with no export named reads no file (QOBLEX_EXPORT_OFF) and makes no request', async () => {
  const off = ctx({})
  const a = await runCoverageItem({ ...off, vendorReads: false })
  assert.deepEqual([a.outcome, a.reasons, a.sources ?? []], ['inconclusive', ['VENDOR_READS_OFF'], []])
  assert.equal(off.fake.calls.length, 0)
  assert.equal(off.imsCalls.length, 0)
  const noExport = ctx({})
  const b = await runCoverageItem({ ...noExport, qoblex: undefined })
  assert.deepEqual([b.outcome, b.reasons, b.sources ?? []], ['inconclusive', ['QOBLEX_EXPORT_OFF'], []])
  assert.equal(noExport.fake.calls.length, 0)
  assert.equal(noExport.imsCalls.length, 0)
})

test('R14 uses the storefront walk only (GET of products), and returns no storefront row field beyond the SKU', async () => {
  const c = ctx({})
  const item = await runCoverageItem(c)
  assert.ok(c.fake.calls.length >= 2 && c.fake.calls.every((call) => call.collection === 'products'))
  assert.ok(!JSON.stringify(item).includes('publish'))
})

// [mutation: the stock-part requirement / the stock-against-products check removed]
test('R14 needs the export to agree with itself: a stocked SKU missing from the product list, or no readable stock part, is inconclusive, never a pass', async () => {
  // the regression: stock holds B, the product list only A, and every other leg only A
  const incomplete = await runCoverageItem(ctx({ ims: ['A'], woo: [[1, 'A']], qoblex: [qobProduct('A')], mintsoft: ['A'], stock: [lot('A', 'MIL1', '1'), lot('B', 'MIL1', '1')] }))
  assert.deepEqual([incomplete.outcome, incomplete.reasons], ['inconclusive', ['EXPORT_INCONSISTENT']])
  assert.equal(incomplete.entries, undefined)
  // a zero-quantity stock row and a 3PL location are still SKUs the export names
  const zero = await runCoverageItem(ctx({ ims: ['A'], woo: [[1, 'A']], qoblex: [qobProduct('A')], mintsoft: ['A'], stock: [lot('B', 'RXT2', '0')] }))
  assert.deepEqual(zero.reasons, ['EXPORT_INCONSISTENT'])
  // the case is exact: a stocked 'a' is not the listed 'A'
  const folded = await runCoverageItem(ctx({ ims: ['A'], woo: [[1, 'A']], qoblex: [qobProduct('A')], mintsoft: ['A'], stock: [lot('a', 'MIL1', '1')] }))
  assert.deepEqual(folded.reasons, ['EXPORT_INCONSISTENT'])
  // consistent: every stocked SKU is listed
  const ok = await runCoverageItem(ctx({ ims: ['A'], woo: [[1, 'A']], qoblex: [qobProduct('A')], mintsoft: ['A'], stock: [lot('A', 'MIL1', '1'), lot('A', 'CAMBRIDGE', '2')] }))
  assert.equal(ok.outcome, 'pass', JSON.stringify(ok.reasons))
  // no stock part to cross-check the list against
  const noStock = await runCoverageItem(ctx({ ims: ['A'], woo: [[1, 'A']], qoblex: [qobProduct('A')], mintsoft: ['A'], stock: 'fail' }))
  assert.deepEqual([noStock.outcome, noStock.reasons], ['inconclusive', ['SOURCE_UNREADABLE']])
})

// [mutation: the rows the Qoblex read skipped, dropped or renamed are not handed to the item]
test('R14 lists, REPORTED NOT JUDGED, the ghost rows, the skipped-row counts and the renames of the Qoblex read', async () => {
  const evidence = {
    stock: { rowsSkipped: { kit: 2 }, ghostRows: [], blankAsZero: [] },
    products: { rowsSkipped: { Deleted: 3, 'ghost row dropped': 1 }, ghostRows: [{ sku: 'G-1', quantity: '0', cells: '', zero: true }], blankAsZero: [] },
    skuRenames: [{ from: 'OLD-1', to: 'B', cells: 2 }, { from: 'TYPO-1', to: 'ZZ', cells: 0 }],
  }
  const item = await runCoverageItem(ctx({}, { qoblex: sourceOf({ products: [qobProduct('A'), qobProduct('B')], stock: [], evidence }) }))
  assert.equal(item.outcome, 'pass', JSON.stringify(item.reasons))
  assert.deepEqual(keys(item, 'outOfPopulation'), ['G-1|qoblex-ghost-row', 'OLD-1|qoblex-sku-renamed|B', 'TYPO-1|qoblex-sku-rename-unused', 'qoblex-rows-skipped|products|deleted|3', 'qoblex-rows-skipped|products|ghost-row-dropped|1', 'qoblex-rows-skipped|stock|kit|2'].sort())
})

// [mutation: an accepted ghost of the products part is listed as a zero ghost, or a stale entry of the list is not reported]
test('R14 lists an accepted ghost of the products part and a list entry no ghost matched, REPORTED NOT JUDGED', async () => {
  const evidence = {
    stock: { rowsSkipped: {}, ghostRows: [], blankAsZero: [] },
    products: { rowsSkipped: {}, ghostRows: [{ sku: 'G-2', quantity: '5', cells: '', zero: false, accepted: [{ cell: 'TOTAL', quantity: '5' }] }, { sku: 'G-1', quantity: '0', cells: '', zero: true }], blankAsZero: [] },
    skuRenames: [], acceptedGhostsSha256: D1, acceptedGhostsUnused: ['OLD-9'],
  }
  const item = await runCoverageItem(ctx({}, { qoblex: sourceOf({ products: [qobProduct('A'), qobProduct('B')], stock: [], evidence }) }))
  assert.equal(item.outcome, 'pass', JSON.stringify(item.reasons))
  assert.deepEqual(keys(item, 'outOfPopulation').filter((k) => /ghost/.test(k)), ['G-1|qoblex-ghost-row', 'G-2|qoblex-accepted-ghost|total', 'OLD-9|qoblex-accepted-ghost-unused'])
  assert.equal((item.entries?.outOfPopulation ?? []).find((e) => e.key === 'G-2|qoblex-accepted-ghost|total')!.vendor, '5')
})

const renameEvidence = (renames: Array<{ from: string; to: string; cells: number }>) => ({ stock: { rowsSkipped: {}, ghostRows: [], blankAsZero: [] }, products: { rowsSkipped: {}, ghostRows: [], blankAsZero: [] }, skuRenames: renames })

// [mutation: the rename list not checked against what IMS holds (a list that is not the one the first load ran with passes silently)]
test('R14 flags an applied rename whose FROM spelling IMS still holds (IMS does not carry the rename), and lists nothing for one IMS carries or that was unused', async () => {
  const qoblex = [qobProduct('A'), qobProduct('NEW-1')]
  const carried = await runCoverageItem(ctx({ ims: ['A', 'NEW-1'], woo: [[1, 'A'], [2, 'NEW-1']], mintsoft: ['A', 'NEW-1'] }, { qoblex: sourceOf({ products: qoblex, stock: [], evidence: renameEvidence([{ from: 'OLD-1', to: 'NEW-1', cells: 1 }]) }) }))
  assert.equal(carried.outcome, 'pass', JSON.stringify(carried.reasons))
  assert.ok(!keys(carried, 'outOfPopulation').some((k) => k.includes('from-in-ims')))
  const held = await runCoverageItem(ctx({ ims: ['A', 'OLD-1', 'NEW-1'], woo: [[1, 'A'], [2, 'NEW-1'], [3, 'OLD-1']], mintsoft: ['A', 'NEW-1', 'OLD-1'] }, { qoblex: sourceOf({ products: qoblex, stock: [], evidence: renameEvidence([{ from: 'OLD-1', to: 'NEW-1', cells: 1 }]) }) }))
  assert.ok(keys(held, 'outOfPopulation').includes('OLD-1|qoblex-sku-rename-from-in-ims|NEW-1'), JSON.stringify(keys(held, 'outOfPopulation')))
  assert.notEqual(held.outcome, 'pass', 'the same SKU is also an R14 finding')
  const unused = await runCoverageItem(ctx({ ims: ['A', 'OLD-1', 'NEW-1'], woo: [[1, 'A'], [2, 'NEW-1'], [3, 'OLD-1']], mintsoft: ['A', 'NEW-1', 'OLD-1'] }, { qoblex: sourceOf({ products: qoblex, stock: [], evidence: renameEvidence([{ from: 'OLD-1', to: 'NEW-1', cells: 0 }]) }) }))
  assert.ok(!keys(unused, 'outOfPopulation').some((k) => k.includes('from-in-ims')), 'an unused rename changed nothing')
})

// [mutation: the FROM spelling compared case-sensitively against the IMS SKUs]
test('R14 flags a rename FROM that IMS still holds under another case (SKUs compare case-insensitively)', async () => {
  const qoblex = [qobProduct('A'), qobProduct('NEW-1')]
  const held = await runCoverageItem(ctx({ ims: ['A', 'old-1', 'NEW-1'], woo: [[1, 'A'], [2, 'NEW-1'], [3, 'old-1']], mintsoft: ['A', 'NEW-1', 'old-1'] }, { qoblex: sourceOf({ products: qoblex, stock: [], evidence: renameEvidence([{ from: 'OLD-1', to: 'NEW-1', cells: 1 }]) }) }))
  assert.ok(keys(held, 'outOfPopulation').includes('OLD-1|qoblex-sku-rename-from-in-ims|NEW-1'), JSON.stringify(keys(held, 'outOfPopulation')))
})

const D1 = 'a'.repeat(64)
const D2 = 'b'.repeat(64)
const withDigest = (renames: Array<{ from: string; to: string; cells: number }>, sha: string | null) => ({ ...renameEvidence(renames), skuRenamesSha256: sha })

// [mutation: the fact recorded at apply is not compared with the manifest's, the sentinel is not told apart from "not recorded", or a run without the fact is judged by it]
test('R14 binds the manifest\'s sku-renames list to what the first load recorded: same digest passes; a different digest, a list against none, and none against a list are SKU_RENAMES_NOT_FIRST_LOAD; nothing recorded keeps the by-SKU check', async () => {
  const q = [qobProduct('A'), qobProduct('NEW-1')]
  const rig = (renamesFact: string | null | 'section-missing' | 'section-failed', evidenceSha: string | null) => ctx({ ims: ['A', 'NEW-1'], woo: [[1, 'A'], [2, 'NEW-1']], mintsoft: ['A', 'NEW-1'], renamesFact }, { qoblex: sourceOf({ products: q, stock: [], evidence: withDigest([{ from: 'OLD-1', to: 'NEW-1', cells: 1 }], evidenceSha) }) })
  const refused = (item: Awaited<ReturnType<typeof runCoverageItem>>) => [item.outcome, item.reasons]
  const same = await runCoverageItem(rig(D1, D1))
  assert.equal(same.outcome, 'pass', JSON.stringify(same.reasons))
  assert.ok(keys(same, 'outOfPopulation').includes('qoblex-sku-renames-digest|matches-first-load'))
  assert.deepEqual(refused(await runCoverageItem(rig(D1, D2))), ['inconclusive', ['SKU_RENAMES_NOT_FIRST_LOAD']], 'digest against another digest')
  assert.deepEqual(refused(await runCoverageItem(rig('none', D1))), ['inconclusive', ['SKU_RENAMES_NOT_FIRST_LOAD']], 'the first load ran without a list; the manifest names one')
  assert.deepEqual(refused(await runCoverageItem(rig(D1, null))), ['inconclusive', ['SKU_RENAMES_NOT_FIRST_LOAD']], 'the first load ran with a list; the manifest names none')
  // no list on either side is consistent and says nothing
  const noList = await runCoverageItem(rig('none', null))
  assert.equal(noList.outcome, 'pass', JSON.stringify(noList.reasons))
  assert.ok(!keys(noList, 'outOfPopulation').some((k) => k.startsWith('qoblex-sku-renames-digest')))
  // nothing recorded (a run from before the fact, or no run record): the by-SKU flag stays, nothing is judged by the digest, and a named list says it was not bound
  const unknown = await runCoverageItem(rig(null, D2))
  assert.equal(unknown.outcome, 'pass', JSON.stringify(unknown.reasons))
  assert.ok(keys(unknown, 'outOfPopulation').includes('qoblex-sku-renames-digest|not-recorded'))
  const unknownNoList = await runCoverageItem(rig(null, null))
  assert.ok(!keys(unknownNoList, 'outOfPopulation').some((k) => k.startsWith('qoblex-sku-renames-digest')))
})

// [mutation: a section that failed (or is missing) falls back to the by-SKU check instead of refusing]
test('R14 is inconclusive with the section\'s own reason when the sku-renames fact cannot be read, and with SOURCE_UNREADABLE when its section is missing', async () => {
  const failed = await runCoverageItem(ctx({ renamesFact: 'section-failed' }))
  assert.deepEqual([failed.outcome, failed.reasons], ['inconclusive', ['DUPLICATE_KEY']])
  const missing = await runCoverageItem(ctx({ renamesFact: 'section-missing' }))
  assert.deepEqual([missing.outcome, missing.reasons], ['inconclusive', ['SOURCE_UNREADABLE']])
})

// [mutation: the DUPLICATE_KEY guard on the reported evidence removed]
test('R14 refuses (DUPLICATE_KEY) when two reported evidence entries share one identity', async () => {
  const twice = renameEvidence([{ from: 'OLD-1', to: 'B', cells: 1 }, { from: 'OLD-1', to: 'B', cells: 2 }])
  const item = await runCoverageItem(ctx({}, { qoblex: sourceOf({ products: [qobProduct('A'), qobProduct('B')], stock: [], evidence: twice }) }))
  assert.deepEqual([item.outcome, item.reasons], ['inconclusive', ['DUPLICATE_KEY']])
})
