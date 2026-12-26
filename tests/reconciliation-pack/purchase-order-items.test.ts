import assert from 'node:assert/strict'
import test from 'node:test'

import { Prisma } from '../../app/generated/prisma/client.ts'
import { parseDiscountInput, percentDiscountOfTotal } from '../../lib/domain/purchasing/parse-discount.ts'
import { identityToken } from '../../lib/reconciliation-pack/identity.ts'
import { getPackItem } from '../../lib/reconciliation-pack/constants.ts'
import type { FirstLoadProvenance, FxRateRow, ImsRead, ImsReadOptions, PoLineRow, PoRow } from '../../lib/reconciliation-pack/ims-readers.ts'
import { R7_FX_MAX_RATE_AGE_DAYS } from '../../lib/reconciliation-pack/constants.ts'
import { ORDER_LINES_TOKEN, netUnitPrice, VALUE_EXACT_GBP_TOKEN, imsSide, qoblexSide, rateAt, runPoItem, type PoItemContext } from '../../lib/reconciliation-pack/purchase-order-items.ts'
import type { QoblexPoLine } from '../../lib/reconciliation-pack/qoblex-source.ts'
import { PO_PREFIX, poLine, poLines, sourceOf } from './qoblex-fixtures.ts'

const Dec = Prisma.Decimal

/**
 * R7 AND R8 over doubles of the IMS read and of the Qoblex source. The mutation each test closes is named above it.
 */

const line = (sku: string, qty: string, received: string, cost: string, id = `l-${sku}`): PoLineRow => ({ id, sku, qty, qtyReceived: received, qtyReopened: '0', qtyReplaced: '0', qtyClosedShort: '0', qtyClosedBilled: '0', unitCostBase: cost })
const po = (number: string, lines: PoLineRow[], over: Partial<PoRow> = {}): PoRow => ({ id: `po-${number}`, reference: `${PO_PREFIX}${number}`, status: 'PO_SENT', currency: 'GBP', createdAt: '2026-03-01T10:00:00.000Z', discount: '0', lines, ...over })

type Fixture = { orders?: PoRow[]; fx?: FxRateRow[]; native?: string[]; provenance?: Partial<FirstLoadProvenance> | null; fxSection?: 'fail'; firstLoad?: 'verified' | 'unverified' | 'absent'; fail?: Partial<Record<'purchaseOrders' | 'boundaries' | 'firstLoadProvenance', 'READ_INCOMPLETE'>>; whole?: 'fail' | 'throws'; noSection?: 'purchaseOrders' | 'boundaries' | 'firstLoadProvenance' }
function ims(fixture: Fixture = {}) {
  const calls: ImsReadOptions[] = []
  const firstLoad = fixture.firstLoad ?? 'verified'
  const values: Record<string, unknown> = {
    purchaseOrders: fixture.orders ?? [],
    // THE FIRST LOAD'S RECORDED PROVENANCE: every order of the fixture was created by it unless named in `native`; the run record's step counted one unit per order.
    firstLoadProvenance: fixture.provenance === null ? null : (() => {
      const attributed = (fixture.orders ?? []).filter((o) => !(fixture.native ?? []).includes(o.id))
      return { runId: 'run-1', status: 'VERIFIED', journalEmitted: attributed.length, journalFailed: 0, attributed: attributed.map((o) => o.id), attributedExisting: attributed.length, ...(fixture.provenance ?? {}) }
    })(),
    fxRates: fixture.fx ?? [],
    boundaries: { firstLoad: firstLoad === 'verified' ? { state: 'verified', cutAt: '2026-10-01T00:00:00.000Z' } : { state: firstLoad }, storefrontImport: { state: 'not-completed' }, retentionMonths: 0 },
  }
  const port = async (options: ImsReadOptions): Promise<ImsRead> => {
    calls.push(options)
    if (fixture.whole === 'throws') throw new Error('boom')
    if (fixture.whole === 'fail') return { ok: false, reason: 'READ_INCOMPLETE' }
    const sections: Record<string, unknown> = {}
    for (const name of options.sections) {
      if (fixture.noSection === name) continue
      const failure = name === 'fxRates' && fixture.fxSection === 'fail' ? 'READ_INCOMPLETE' : fixture.fail?.[name as 'purchaseOrders' | 'boundaries' | 'firstLoadProvenance']
      sections[name] = failure ? { ok: false, reason: failure } : { ok: true, value: values[name] }
    }
    return { ok: true, snapshotId: '1:2:', sections } as ImsRead
  }
  return { calls, port }
}
const lineKeys = (item: { entries?: Partial<Record<string, readonly { key: string }[]>> }, bucket: string) => (item.entries?.[bucket] ?? []).map((e) => e.key).filter((k) => !k.endsWith(`|${ORDER_LINES_TOKEN}`)).sort()
const keys = (item: { entries?: Partial<Record<string, readonly { key: string }[]>> }, bucket: string) => (item.entries?.[bucket] ?? []).map((e) => e.key).sort()

async function run(id: 'R7' | 'R8', orders: PoRow[], lines: QoblexPoLine[], over: Partial<PoItemContext> & { fixture?: Fixture; prefix?: string } = {}) {
  const port = ims({ orders, ...(over.fixture ?? {}) })
  const counter = { reads: 0 }
  const item = await runPoItem(id, { phase: 'P2', ims: port.port, qoblex: sourceOf({ purchaseOrders: poLines(lines, over.prefix) }, counter), ...(over.phase !== undefined ? { phase: over.phase } : {}) })
  return { item, port, counter }
}

// ---- R7 -----------------------------------------------------------------------------------------

test('R7 passes when every incoming order agrees (set exact, value in GBP), naming exactly the catalogue sources and asking IMS for the orders and the first-load record only', async () => {
  const { item, port, counter } = await run('R7', [po('PO1', [line('A', '10', '0', '2.5')]), po('PO2', [line('B', '4', '1', '10')])], [poLine('PO1', 'A', '10', '0', '2.5'), poLine('PO2', 'B', '4', '1', '10')])
  assert.equal(item.outcome, 'pass')
  assert.deepEqual(item.proof, { kind: 'compared' })
  assert.deepEqual(item.sources, [...getPackItem('R7').sources])
  assert.deepEqual(keys(item, 'bothEqual'), ['PO1', 'PO1|value-exact-gbp', 'PO2', 'PO2|value-exact-gbp'])
  assert.equal(port.calls.length, 1)
  assert.deepEqual([...port.calls[0]!.sections].sort(), ['boundaries', 'firstLoadProvenance', 'fxRates', 'purchaseOrders'])
  assert.equal(counter.reads, 1)
  const values = Object.fromEntries((item.entries!.bothEqual as unknown as Array<{ key: string; ims: string; vendor: string }>).map((e) => [e.key, [e.ims, e.vendor]]))
  // PO2: ordered 4, received 1, outstanding 3 at 10 each.
  assert.deepEqual(values['PO2'], ['30', '30'])
})

// [mutation: comparison by total / count instead of by order]
test('R7 IDENTITY SWAP: the same figures under the other order number are two findings, never equal; an order the export omits cannot pass', async () => {
  const swapped = await run('R7', [po('PO1', [line('A', '10', '0', '2')]), po('PO2', [line('B', '5', '0', '1')])], [poLine('PO1', 'B', '5', '0', '1'), poLine('PO2', 'A', '10', '0', '2')])
  assert.equal(swapped.item.outcome, 'fail')
  assert.deepEqual(keys(swapped.item, 'bothDiffer'), ['PO1', 'PO1|value-exact-gbp', 'PO2', 'PO2|value-exact-gbp'])
  // Same two values in the other order's slot, with the counts equal: a swapped number is a difference of value, not equality.
  const omitted = await run('R7', [po('PO1', [line('A', '1', '0', '1')]), po('PO2', [line('B', '1', '0', '1')])], [poLine('PO1', 'A', '1', '0', '1')])
  assert.equal(omitted.item.outcome, 'fail')
  assert.deepEqual(keys(omitted.item, 'onlyIms'), ['PO2'])
  const added = await run('R7', [po('PO1', [line('A', '1', '0', '1')])], [poLine('PO1', 'A', '1', '0', '1'), poLine('PO3', 'C', '1', '0', '1')])
  assert.equal(added.item.outcome, 'fail')
  assert.deepEqual(keys(added.item, 'onlyVendor'), ['PO3'])
  // Equal counts, one identity swapped: PO2 in IMS, PO3 in the file.
  const exchanged = await run('R7', [po('PO1', [line('A', '1', '0', '1')]), po('PO2', [line('B', '1', '0', '1')])], [poLine('PO1', 'A', '1', '0', '1'), poLine('PO3', 'B', '1', '0', '1')])
  assert.equal(exchanged.item.outcome, 'fail')
  assert.deepEqual([keys(exchanged.item, 'onlyIms'), keys(exchanged.item, 'onlyVendor')], [['PO2'], ['PO3']])
})

// [mutation: the match relaxed to case folding, trimming or digit extraction / the prefix guessed]
test('R7 matches only by the RECORDED reference (declared prefix + number): a reference without the prefix, in another case or with another prefix is never matched', async () => {
  const lines = [poLine('PO1', 'A', '1', '0', '1')]
  const cases: Array<[string, string]> = [['PO1', identityToken('ims-id', 'po-PO1')], ['qbx-PO1', identityToken('ims-id', 'po-PO1')], ['QBX-po1', 'po1'], ['QBX- PO1', identityToken('ims-id', 'po-PO1')], ['QBX-PO1 ', identityToken('ims-id', 'po-PO1')], ['XQBX-PO1', identityToken('ims-id', 'po-PO1')]]
  for (const [reference, onlyIms] of cases) {
    const { item } = await run('R7', [po('PO1', [line('A', '1', '0', '1')], { reference })], lines)
    assert.equal(item.outcome, 'fail', reference)
    assert.equal(keys(item, 'onlyVendor').join(), 'PO1', reference)
    assert.deepEqual(keys(item, 'onlyIms'), [onlyIms], reference)
  }
  // The declared prefix is the only thing that explains the reference: a different one explains nothing.
  const wrong = await run('R7', [po('PO1', [line('A', '1', '0', '1')])], lines, { prefix: 'OTHER-' })
  assert.equal(wrong.item.outcome, 'fail')
  assert.equal(keys(wrong.item, 'bothEqual').length, 0)
})

// [mutation: an unexplained IMS order dropped from the set]
test('R7 POPULATION NARROWING: an IMS incoming order that no export line explains (an order IMS made itself) is a finding, whatever the manifest declares', async () => {
  const { item } = await run('R7', [po('PO1', [line('A', '1', '0', '1')]), po('X', [line('B', '1', '0', '1')], { reference: 'PO-2026-0001' })], [poLine('PO1', 'A', '1', '0', '1')])
  assert.equal(item.outcome, 'fail')
  assert.deepEqual(keys(item, 'onlyIms'), [identityToken('ims-id', 'po-X')])
  // And a prefix that explains nothing leaves EVERY IMS order a finding, never a smaller population.
  const none = await run('R7', [po('PO1', [line('A', '1', '0', '1')])], [], { prefix: 'ZZ-' })
  assert.equal(none.item.outcome, 'fail')
  assert.deepEqual(keys(none.item, 'onlyIms'), [identityToken('ims-id', 'po-PO1')])
})

// [mutation: the value tolerance changed, or made exclusive]
test('R7 FX BOUNDARY: an order in another currency is within GBP 1 INCLUSIVE (1.00 passes, 1.000001 fails); an order in GBP must be exact', async () => {
  // USD at rate 1.25: price 12.5 -> 10 per unit; ordered 100 -> GBP 1000.
  const usd = (cost: string) => run('R7', [po('PO1', [line('A', '100', '0', cost)], { currency: 'USD' })], [poLine('PO1', 'A', '100', '0', '12.5')], { fixture: { fx: [fxRow('USD', '1.25', '2026-02-27T00:00:00.000Z')] } })
  assert.equal((await usd('10')).item.outcome, 'pass')
  assert.equal((await usd('10.01')).item.outcome, 'pass')
  assert.equal((await usd('10.01')).item.entries!.bothEqual!.length, 1)
  assert.equal((await usd('10.0100')).item.outcome, 'pass')
  assert.equal((await usd('10.010000')).item.outcome, 'pass')
  assert.equal((await usd('10.01000001')).item.outcome, 'fail')
  assert.equal((await usd('10.010001')).item.outcome, 'fail')
  assert.equal((await usd('9.99')).item.outcome, 'pass')
  assert.equal((await usd('9.989999')).item.outcome, 'fail')
  // GBP: any difference beyond the stored precision is a finding, even far inside GBP 1.
  const gbp = (cost: string) => run('R7', [po('PO1', [line('A', '100', '0', cost)])], [poLine('PO1', 'A', '100', '0', '10')])
  assert.equal((await gbp('10')).item.outcome, 'pass')
  const off = await gbp('10.005')
  assert.equal(off.item.outcome, 'fail')
  assert.deepEqual(keys(off.item, 'bothDiffer'), [`PO1|${VALUE_EXACT_GBP_TOKEN}`])
  assert.equal(keys(off.item, 'bothEqual').join(), 'PO1')
  // the stored precision is six decimals: ONE MILLIONTH of a pound is a difference, and a GBP order must not carry one
  assert.equal((await gbp('10.00000001')).item.outcome, 'fail')
  assert.equal((await gbp('10.0000001')).item.outcome, 'fail')
  const micro = (cost: string) => run('R7', [po('PO1', [line('A', '1', '0', cost)])], [poLine('PO1', 'A', '1', '0', '10')])
  for (const [cost, expected] of [['10', 'pass'], ['10.000001', 'fail'], ['9.999999', 'fail']] as const) {
    const m = await micro(cost)
    assert.equal(m.item.outcome, expected, cost)
    if (expected === 'fail') assert.deepEqual(keys(m.item, 'bothDiffer'), [`PO1|${VALUE_EXACT_GBP_TOKEN}`], cost)
  }
})

const fxRow = (currency: string, rate: string, fetchedAt: string, manualOverride = false): FxRateRow => ({ currency, rate, fetchedAt, manualOverride })

// [mutation: the foreign price used unconverted / the rate applied the wrong way round / the map's fixed table used]
test('R7 FX source: Qoblex converts price / rate (1 GBP = rate foreign) with the central fx_rates row, six decimals half-up per unit; IMS uses its stored base cost', async () => {
  const fx = [fxRow('EUR', '1.15', '2026-02-27T00:00:00.000Z')]
  // EUR rate 1.15, price 0.4 -> 0.347826 (0.3478260869...), x 6 outstanding = 2.086956
  const eur = poLine('PO901', 'S', '10', '4', '0.4')
  const mine = imsSide([po('PO901', [line('S', '6', '0', '0.347826')], { currency: 'EUR' })], PO_PREFIX)
  assert.ok(mine.ok)
  const side = qoblexSide([eur], { mine: mine.orders, fxRates: fx })
  assert.ok(side.ok)
  assert.equal([...side.orders.values()][0]!.value.toFixed(), '2.086956')
  const { item } = await run('R7', [po('PO901', [line('S', '6', '0', '0.347826')], { currency: 'EUR' })], [eur], { fixture: { fx } })
  assert.equal(item.outcome, 'pass')
  // the same order at a different central rate is a different Qoblex value (the rate is read, not carried by the pack)
  const large = poLine('PO902', 'S', '1000', '0', '0.4')
  const same = await run('R7', [po('PO902', [line('S', '1000', '0', '0.347826')], { currency: 'EUR' })], [large], { fixture: { fx } })
  assert.equal(same.item.outcome, 'pass')
  const other = await run('R7', [po('PO902', [line('S', '1000', '0', '0.347826')], { currency: 'EUR' })], [large], { fixture: { fx: [fxRow('EUR', '1.30', '2026-02-27T00:00:00.000Z')] } })
  assert.equal(other.item.outcome, 'fail')
  // an order no IMS order explains has no recorded currency: it is onlyVendor with its unconverted sum
  const orphan = await run('R7', [], [poLine('PX', 'S', '2', '0', '3')], { fixture: { fx } })
  assert.equal(orphan.item.outcome, 'fail')
  assert.equal((orphan.item.entries!.onlyVendor as unknown as Array<{ vendor: string }>)[0]!.vendor, '6')
})

// [mutation: the latest row picked without the instant bound / a tie broken silently / a missing row read as rate 1]
test('R7 RATE SELECTION: the latest fx_rates row on or before the IMS order\'s creation; none, a non-positive rate or a tie that disagrees is CURRENCY_UNKNOWN, never a pass', async () => {
  const at = '2026-03-01T10:00:00.000Z'
  const rows = [fxRow('USD', '1.20', '2026-02-24T00:00:00.000Z'), fxRow('USD', '1.25', '2026-02-27T00:00:00.000Z'), fxRow('USD', '9.99', '2026-03-02T00:00:00.000Z'), fxRow('EUR', '1.10', '2026-02-25T00:00:00.000Z')]
  assert.equal(rateAt('USD', at, rows)!.toFixed(), '1.25', 'the latest on or before; a later row is ignored')
  assert.equal(rateAt('USD', '2026-02-27T00:00:00.000Z', rows)!.toFixed(), '1.25', 'a row at exactly the instant is on or before it')
  assert.equal(rateAt('USD', '2026-02-26T23:59:59.999Z', rows)!.toFixed(), '1.2')
  assert.equal(rateAt('GBP', at, [])!.toFixed(), '1', 'the base currency needs no row')
  assert.equal(rateAt('USD', '2026-02-01T00:00:00.000Z', rows), null, 'no row on or before the instant')
  assert.equal(rateAt('JPY', at, rows), null, 'no row for the currency')
  assert.equal(rateAt('USD', 'soon', rows), null)
  assert.equal(rateAt('USD', at, [fxRow('USD', '0', '2026-02-27T00:00:00.000Z')]), null)
  assert.equal(rateAt('USD', at, [fxRow('USD', '-1.2', '2026-02-27T00:00:00.000Z')]), null)
  assert.equal(rateAt('USD', at, [fxRow('USD', '1.25', '2026-02-27T00:00:00.000Z'), fxRow('USD', '1.26', '2026-02-27T00:00:00.000Z')]), null, 'two rows at the latest instant that disagree')
  assert.equal(rateAt('USD', at, [fxRow('USD', '1.25', '2026-02-27T00:00:00.000Z'), fxRow('USD', '1.25', '2026-02-27T00:00:00.000Z')])!.toFixed(), '1.25', 'the same rate twice is not an ambiguity')
  assert.equal(rateAt('usd', at, rows), null, 'a currency code is exact')
  // through the item
  const order = [po('PO1', [line('A', '1', '0', '1')], { currency: 'USD' })]
  const lines = [poLine('PO1', 'A', '1', '0', '1')]
  for (const fx of [[], [fxRow('USD', '0', '2026-02-27T00:00:00.000Z')], [fxRow('USD', '1', '2026-03-02T00:00:00.000Z')], [fxRow('USD', '1', '2026-02-27T00:00:00.000Z'), fxRow('USD', '2', '2026-02-27T00:00:00.000Z')]]) {
    const r = await run('R7', order, lines, { fixture: { fx } })
    assert.deepEqual([r.item.outcome, r.item.reasons], ['inconclusive', ['CURRENCY_UNKNOWN']], JSON.stringify(fx))
  }
  const failed = await run('R7', order, lines, { fixture: { fx: [], fxSection: 'fail' } })
  assert.deepEqual([failed.item.outcome, failed.item.reasons], ['inconclusive', ['READ_INCOMPLETE']])
  // R8 does not need rates: the same orders compare without them
  assert.equal((await run('R8', order, lines)).item.outcome, 'pass')
})

// [mutation: ordered quantity used instead of ordered - received]
test('R7 PART-RECEIVED ARITHMETIC: the value is the OUTSTANDING quantity at the unit cost on both sides, a fully received line adds nothing and an order with nothing outstanding is not in the export\'s set', async () => {
  const lines = [poLine('PO1', 'A', '10', '4', '2'), poLine('PO1', 'B', '5', '5', '100'), poLine('PO2', 'C', '3', '3', '9')]
  const { item } = await run('R7', [po('PO1', [line('A', '10', '4', '2'), line('B', '5', '5', '100')])], lines)
  assert.equal(item.outcome, 'pass')
  assert.deepEqual(keys(item, 'bothEqual'), ['PO1', 'PO1|value-exact-gbp'])
  const [entry] = (item.entries!.bothEqual as unknown as Array<{ key: string; ims: string; vendor: string }>).filter((e) => e.key === 'PO1')
  assert.deepEqual([entry!.ims, entry!.vendor], ['12', '12'])
  // IMS holding the received-in-full order in an incoming status is a finding: Qoblex lists nothing outstanding for it.
  const stale = await run('R7', [po('PO1', [line('A', '10', '4', '2')]), po('PO2', [line('C', '3', '3', '9')])], lines)
  assert.equal(stale.item.outcome, 'fail')
  assert.deepEqual(keys(stale.item, 'onlyIms'), ['PO2'])
})

test('R7 EMPTY: nothing incoming on either side passes only on the named proof; an empty export beside an IMS order fails; an export beside no IMS order fails', async () => {
  const empty = await run('R7', [], [])
  assert.equal(empty.item.outcome, 'pass')
  assert.deepEqual(empty.item.proof, { kind: 'proven-empty', source: 'qoblex-incoming-report-empty' })
  const nothingOutstanding = await run('R7', [], [poLine('PO2', 'C', '3', '3', '9')])
  assert.equal(nothingOutstanding.item.outcome, 'pass')
  const imsOnly = await run('R7', [po('PO1', [line('A', '1', '0', '1')])], [])
  assert.equal(imsOnly.item.outcome, 'fail')
  assert.deepEqual(keys(imsOnly.item, 'onlyIms'), ['PO1'])
  const fileOnly = await run('R7', [], [poLine('PO1', 'A', '1', '0', '1')])
  assert.equal(fileOnly.item.outcome, 'fail')
  assert.deepEqual(keys(fileOnly.item, 'onlyVendor'), ['PO1'])
})

// [mutation: the phase check removed / the read made before it]
test('PHASES: at P0 and P1 R7 and R8 are not-applicable and NOTHING is read (no file, no database); at P2 they run; an unknown phase is an internal error, never a pass', async () => {
  for (const id of ['R7', 'R8'] as const) {
    for (const phase of ['P0', 'P1'] as const) {
      const port = ims({})
      const counter = { reads: 0 }
      const item = await runPoItem(id, { phase, ims: port.port, qoblex: sourceOf({}, counter) })
      assert.deepEqual([item.outcome, item.reasons], ['not-applicable', ['PHASE_NOT_APPLICABLE']], `${id} ${phase}`)
      assert.deepEqual([port.calls.length, counter.reads], [0, 0], `${id} ${phase}`)
    }
    const none = await runPoItem(id, { ims: ims({}).port, qoblex: sourceOf({}) })
    assert.equal(none.outcome, 'inconclusive')
    assert.deepEqual(none.reasons, ['INTERNAL_ERROR'])
    assert.equal((await runPoItem(id, { phase: 'P2', ims: ims({}).port, qoblex: sourceOf({}) })).outcome, 'pass')
  }
})

// [mutation: a missing input read as empty]
test('R7 and R8: no export named, an unreadable part, an unreadable IMS section, a missing section, a failed or thrown read and an unverified first load are each inconclusive with a closed reason', async () => {
  for (const id of ['R7', 'R8'] as const) {
    const off = await runPoItem(id, { phase: 'P2', ims: ims({}).port })
    assert.deepEqual([off.outcome, off.reasons], ['inconclusive', ['QOBLEX_EXPORT_OFF']])
    const noIms = await runPoItem(id, { phase: 'P2', qoblex: sourceOf({}) })
    assert.deepEqual([noIms.outcome, noIms.reasons], ['inconclusive', ['SOURCE_UNREADABLE']])
    const part = await runPoItem(id, { phase: 'P2', ims: ims({}).port, qoblex: sourceOf({ purchaseOrders: 'fail' }) })
    assert.deepEqual([part.outcome, part.reasons], ['inconclusive', ['SOURCE_UNREADABLE']])
    const unreadable = await runPoItem(id, { phase: 'P2', ims: ims({}).port, qoblex: sourceOf({ stock: 'fail', purchaseOrders: 'fail' }) })
    assert.equal(unreadable.outcome, 'inconclusive')
    const section = await runPoItem(id, { phase: 'P2', ims: ims({ fail: { purchaseOrders: 'READ_INCOMPLETE' } }).port, qoblex: sourceOf({}) })
    assert.deepEqual([section.outcome, section.reasons], ['inconclusive', ['READ_INCOMPLETE']])
    const boundary = await runPoItem(id, { phase: 'P2', ims: ims({ fail: { boundaries: 'READ_INCOMPLETE' } }).port, qoblex: sourceOf({}) })
    assert.deepEqual([boundary.outcome, boundary.reasons], ['inconclusive', ['READ_INCOMPLETE']])
    for (const missing of ['purchaseOrders', 'boundaries'] as const) {
      const m = await runPoItem(id, { phase: 'P2', ims: ims({ noSection: missing }).port, qoblex: sourceOf({}) })
      assert.deepEqual([m.outcome, m.reasons], ['inconclusive', ['SOURCE_UNREADABLE']], missing)
    }
    const whole = await runPoItem(id, { phase: 'P2', ims: ims({ whole: 'fail' }).port, qoblex: sourceOf({}) })
    assert.deepEqual([whole.outcome, whole.reasons], ['inconclusive', ['READ_INCOMPLETE']])
    const thrown = await runPoItem(id, { phase: 'P2', ims: ims({ whole: 'throws' }).port, qoblex: sourceOf({}) })
    assert.deepEqual([thrown.outcome, thrown.reasons], ['inconclusive', ['INTERNAL_ERROR']])
    for (const firstLoad of ['absent', 'unverified'] as const) {
      const f = await runPoItem(id, { phase: 'P2', ims: ims({ firstLoad }).port, qoblex: sourceOf({}) })
      assert.deepEqual([f.outcome, f.reasons], ['inconclusive', ['NO_POPULATION_RECORD']], firstLoad)
    }
  }
})

test('R7 and R8: an IMS line with received above ordered is BAD_VALUE; a repeated SKU in an IMS order or a repeated (order, SKU) in the export is DUPLICATE_KEY; two IMS orders that print one number cannot both be read', async () => {
  for (const id of ['R7', 'R8'] as const) {
    const over = await run(id, [po('PO1', [line('A', '1', '2', '1')])], [])
    assert.deepEqual([over.item.outcome, over.item.reasons], ['inconclusive', ['BAD_VALUE']], id)
    const twice = await run(id, [po('PO1', [line('A', '1', '0', '1', 'l1'), line('A', '2', '0', '1', 'l2')])], [])
    assert.deepEqual([twice.item.outcome, twice.item.reasons], ['inconclusive', ['DUPLICATE_KEY']], id)
    const dupFile = await run(id, [], [poLine('PO1', 'A', '1', '0', '1'), poLine('PO1', 'A', '2', '0', '1')])
    assert.deepEqual([dupFile.item.outcome, dupFile.item.reasons], ['inconclusive', ['DUPLICATE_KEY']], id)
    const dupOrder = await run(id, [po('PO1', [line('A', '1', '0', '1')]), po('PO1b', [line('A', '1', '0', '1')], { reference: `${PO_PREFIX}PO1`, id: 'other' })], [])
    assert.deepEqual([dupOrder.item.outcome, dupOrder.item.reasons], ['inconclusive', ['DUPLICATE_KEY']], id)
    const badValue = await run(id, [po('PO1', [line('A', '1e3', '0', '1')])], [])
    assert.deepEqual([badValue.item.outcome, badValue.item.reasons], ['inconclusive', ['BAD_VALUE']], id)
  }
})

// ---- R8 -----------------------------------------------------------------------------------------

test('R8 passes when every open line\'s outstanding quantity agrees; a part-received line is compared on ordered - received; a line with nothing outstanding is no line on either side', async () => {
  const lines = [poLine('PO1', 'A', '10', '4', '2'), poLine('PO1', 'B', '5', '5', '1'), poLine('PO2', 'C', '3', '0', '9')]
  const { item, port } = await run('R8', [po('PO1', [line('A', '10', '4', '2'), line('B', '5', '5', '1')]), po('PO2', [line('C', '3', '0', '9')])], lines)
  assert.equal(item.outcome, 'pass')
  assert.deepEqual(item.sources, [...getPackItem('R8').sources])
  assert.deepEqual(lineKeys(item, 'bothEqual'), ['PO1|A', 'PO2|C'])
  const entry = (item.entries!.bothEqual as unknown as Array<{ key: string; ims: string; vendor: string }>).find((e) => e.key === 'PO1|A')!
  assert.deepEqual([entry.ims, entry.vendor], ['6', '6'])
  assert.deepEqual([...port.calls[0]!.sections].sort(), ['boundaries', 'firstLoadProvenance', 'purchaseOrders'])
  // IMS booked the load as a smaller order with nothing received: the same outstanding quantity is the same line.
  const loaded = await run('R8', [po('PO1', [line('A', '6', '0', '2')])], [poLine('PO1', 'A', '10', '4', '2')])
  assert.equal(loaded.item.outcome, 'pass')
})

// [mutation: ordered quantity compared instead of the outstanding / the line key reduced to the order]
test('R8 LINE IDENTITY: the same quantities on the other SKU or the other order are two findings; a line missing from the export cannot pass; an extra line fails', async () => {
  const mine = [po('PO1', [line('A', '10', '0', '1'), line('B', '3', '0', '1')])]
  const swappedSku = await run('R8', mine, [poLine('PO1', 'A', '3', '0', '1'), poLine('PO1', 'B', '10', '0', '1')])
  assert.equal(swappedSku.item.outcome, 'fail')
  assert.deepEqual(lineKeys(swappedSku.item, 'bothDiffer'), ['PO1|A', 'PO1|B'])
  const elsewhere = await run('R8', mine, [poLine('PO2', 'A', '10', '0', '1'), poLine('PO2', 'B', '3', '0', '1')])
  assert.equal(elsewhere.item.outcome, 'fail')
  assert.deepEqual(lineKeys(elsewhere.item, 'onlyIms'), ['PO1|A', 'PO1|B'])
  assert.deepEqual(lineKeys(elsewhere.item, 'onlyVendor'), ['PO2|A', 'PO2|B'])
  const omitted = await run('R8', mine, [poLine('PO1', 'A', '10', '0', '1')])
  assert.equal(omitted.item.outcome, 'fail')
  assert.deepEqual(lineKeys(omitted.item, 'onlyIms'), ['PO1|B'])
  const extra = await run('R8', mine, [poLine('PO1', 'A', '10', '0', '1'), poLine('PO1', 'B', '3', '0', '1'), poLine('PO1', 'C', '1', '0', '1')])
  assert.deepEqual(lineKeys(extra.item, 'onlyVendor'), ['PO1|C'])
  // An IMS order the references do not explain is an IMS-only line, never dropped.
  const native = await run('R8', [po('PO1', [line('A', '10', '0', '1')]), po('N', [line('Z', '1', '0', '1')], { reference: 'PO-1' })], [poLine('PO1', 'A', '10', '0', '1')])
  assert.deepEqual(lineKeys(native.item, 'onlyIms'), [`${identityToken('ims-id', 'po-N')}|Z`])
})

// [mutation: the exact tolerance widened]
test('R8 is exact to the stored precision: 0.0001 apart is equal (inclusive), 0.0002 is not', async () => {
  const at = (qty: string) => run('R8', [po('PO1', [line('A', qty, '0', '1')])], [poLine('PO1', 'A', '10', '0', '1')])
  assert.equal((await at('10')).item.outcome, 'pass')
  assert.equal((await at('10.0001')).item.outcome, 'pass')
  assert.equal((await at('9.9999')).item.outcome, 'pass')
  assert.equal((await at('10.0002')).item.outcome, 'fail')
  assert.equal((await at('9.9998')).item.outcome, 'fail')
})

test('R8 EMPTY: no outstanding line on either side passes only on the named proof; an IMS incoming order with nothing outstanding is not proven empty', async () => {
  const empty = await run('R8', [], [])
  assert.equal(empty.item.outcome, 'pass')
  assert.deepEqual(empty.item.proof, { kind: 'proven-empty', source: 'qoblex-incoming-report-empty' })
  // an IMS order in an incoming status with every line received, absent from the export, is an ORDER-level finding (it has no open line to show)
  const noLines = await run('R8', [po('PO1', [line('A', '2', '2', '1')])], [])
  assert.equal(noLines.item.outcome, 'fail')
  assert.deepEqual(keys(noLines.item, 'onlyIms'), [`PO1|${ORDER_LINES_TOKEN}`])
})

// ---- the sides -----------------------------------------------------------------------------------

test('the sides: IMS orders are keyed by vendor number when the prefix explains the reference and by their own reference when not; the export side drops fully received lines and keeps the rest per order', () => {
  const mine = imsSide([po('PO1', [line('A', '2', '0', '1')]), po('Q', [], { reference: 'X-9' })], PO_PREFIX)
  assert.ok(mine.ok)
  assert.deepEqual([...mine.orders.values()].map((o) => [o.key[0]!.kind, o.key[0]!.raw, o.native]), [['order-ref', 'PO1', false], ['ims-id', 'po-Q', true]])
  // an IMS reference that is the prefix alone, or the prefix and an unusable number, is unexplained
  const odd = imsSide([po('A', [], { reference: PO_PREFIX }), po('B', [], { reference: `${PO_PREFIX}a/b`, id: 'b' })], PO_PREFIX)
  assert.ok(odd.ok)
  assert.deepEqual([...odd.orders.values()].map((o) => o.native), [true, true])
  const theirs = qoblexSide([poLine('PO1', 'A', '2', '1', '3'), poLine('PO1', 'B', '1', '1', '3')], { mine: new Map(), fxRates: [] })
  assert.ok(theirs.ok)
  const order = [...theirs.orders.values()][0]!
  assert.equal(order.value.toFixed(), '3')
  assert.equal(order.lines.size, 1)
})

// [mutation: R8 emits rows only for nonzero-outstanding lines]
test('R8 ORDER PRESENCE: PO1 matching plus an IMS incoming order PO2 whose lines are all received and which the export omits cannot pass; the order-level count is judged on a matched order too', async () => {
  const mine = [po('PO1', [line('A', '10', '4', '2')]), po('PO2', [line('B', '5', '5', '1')])]
  const lines = [poLine('PO1', 'A', '10', '4', '2')]
  const r = await run('R8', mine, lines)
  assert.equal(r.item.outcome, 'fail')
  assert.deepEqual(keys(r.item, 'onlyIms'), [`PO2|${ORDER_LINES_TOKEN}`])
  assert.deepEqual(keys(r.item, 'bothEqual'), [`PO1|${ORDER_LINES_TOKEN}`, 'PO1|A'].sort())
  // with the order in the export too, R8 has nothing to compare for PO2 beyond its (zero) count, and Qoblex lists none: still a finding, never a pass
  const both = await run('R8', mine, [...lines, poLine('PO2', 'B', '5', '5', '1')])
  assert.equal(both.item.outcome, 'fail')
  // an order whose count of open lines differs is a difference even when the lines it shares are equal
  const extra = await run('R8', [po('PO1', [line('A', '10', '4', '2'), line('C', '1', '0', '1')])], lines)
  assert.equal(extra.item.outcome, 'fail')
})

// ---- the population: first-load provenance, order-level discount ------------------------------------------------------------------

// [mutation: the population taken from the reference prefix / from the export / native orders judged]
test('POPULATION BY RECORDED PROVENANCE: an incoming IMS order the first load did not create is listed out of the population and never judged or matched (whatever its reference looks like); an export order with no in-scope IMS match is onlyVendor; a first-load order the export omits is onlyIms', async () => {
  const loaded = po('PO1', [line('A', '10', '4', '2')])
  const native = po('PO2', [line('B', '5', '0', '1')])   // its reference carries the prefix, but nothing records the first load creating it
  const fixture = { native: [native.id] }
  for (const id of ['R7', 'R8'] as const) {
    const ok = await run(id, [loaded, native], [poLine('PO1', 'A', '10', '4', '2')], { fixture })
    assert.equal(ok.item.outcome, 'pass', id)
    const outside = keys(ok.item, 'outOfPopulation')
    assert.ok(outside.length >= 1 && outside.every((k) => k.startsWith(identityToken('ims-id', native.id))), `${id} ${outside.join()}`)
    assert.ok(!keys(ok.item, 'bothEqual').some((k) => k.startsWith(identityToken('ims-id', native.id))))
    // an export order carrying the native order's number does not match it: onlyVendor
    const claims = await run(id, [loaded, native], [poLine('PO1', 'A', '10', '4', '2'), poLine('PO2', 'B', '5', '0', '1')], { fixture })
    assert.equal(claims.item.outcome, 'fail', id)
    assert.ok(keys(claims.item, 'onlyVendor').some((k) => k.startsWith('PO2')), id)
    // a first-load order the export omits cannot pass
    const omitted = await run(id, [loaded, native], [], { fixture })
    assert.equal(omitted.item.outcome, 'fail', id)
    assert.ok(keys(omitted.item, 'onlyIms').some((k) => k.startsWith('PO1')), id)
  }
  // with only native orders in IMS and an empty report the named empty proof holds (nothing the first load created is incoming), the natives listed
  const onlyNative = await run('R8', [native], [], { fixture })
  assert.deepEqual([onlyNative.item.outcome, onlyNative.item.reasons], ['inconclusive', ['EMPTY_UNPROVEN']])
})

// [mutation: the provenance checks removed / completeness reverted to a LINE count]
test('PROVENANCE MUST BE RECORDED, OF THE VERIFIED RUN, AND COMPLETE AGAINST ORDERS: none, an unverified run, no run-record count, a failed unit, a count that differs from the distinct attributed orders (a pruned log, however many lines the rest hold), a repeated id, or an attributed order that no longer exists is NO_POPULATION_RECORD', async () => {
  const orders = [po('PO1', [line('A', '10', '4', '2')])]
  const lines = [poLine('PO1', 'A', '10', '4', '2')]
  const arms: Array<[string, Fixture['provenance']]> = [['no run', null], ['unverified run', { status: 'APPLIED' }], ['no count', { journalEmitted: null }], ['a failed unit', { journalFailed: 1 }], ['no failed count', { journalFailed: null }], ['pruned (fewer orders attributed)', { attributed: [] }], ['more orders recorded than attributed', { journalEmitted: 2 }], ['a repeated id', { attributed: [orders[0]!.id, orders[0]!.id], journalEmitted: 2, attributedExisting: 2 }], ['an attributed order deleted since', { attributedExisting: 0 }]]
  for (const id of ['R7', 'R8'] as const) {
    for (const [label, provenance] of arms) {
      const r = await run(id, orders, lines, { fixture: { provenance } })
      assert.deepEqual([r.item.outcome, r.item.reasons], ['inconclusive', ['NO_POPULATION_RECORD']], `${id} ${label}`)
    }
    const missing = await runPoItem(id, { phase: 'P2', ims: ims({ orders, noSection: 'firstLoadProvenance' }).port, qoblex: sourceOf({ purchaseOrders: poLines(lines) }) })
    assert.deepEqual([missing.outcome, missing.reasons], ['inconclusive', ['SOURCE_UNREADABLE']], id)
  }
})

// [mutation: the guard compares lines (or the run's created count) instead of distinct orders]
test('COMPLETENESS IS ORDERS, NOT LINES: the run created A (2 lines) and B (1 line); B\'s attribution pruned leaves 1 order against 2 emitted - NO_POPULATION_RECORD although the lines of A alone equal 2; a resumed run (created counts only the last attempt) is judged on the emitted total; editing a line changes nothing', async () => {
  const a = po('PA', [line('A', '10', '0', '2', 'la1'), line('B', '3', '0', '1', 'la2')])
  const b = po('PB', [line('C', '5', '0', '1', 'lb1')])
  const export_ = [poLine('PA', 'A', '10', '0', '2'), poLine('PA', 'B', '3', '0', '1')]
  for (const id of ['R7', 'R8'] as const) {
    // B's creation row pruned: the guard sees 1 distinct order against 2 emitted, whatever the line counts, and the export that omits B cannot pass
    const pruned = await run(id, [a, b], export_, { fixture: { provenance: { attributed: [a.id], journalEmitted: 2, attributedExisting: 1 } } })
    assert.deepEqual([pruned.item.outcome, pruned.item.reasons], ['inconclusive', ['NO_POPULATION_RECORD']], id)
    // complete: both attributed, and the export omitting B is then a finding
    const omitted = await run(id, [a, b], export_)
    assert.equal(omitted.item.outcome, 'fail', id)
    // a resumed run: the first attempt created A, the second created B and skipped A (created 1, skippedExisting 1, emitted 2); both rows carry the one run id
    const resumed = await run(id, [a, b], [...export_, poLine('PB', 'C', '5', '0', '1')], { fixture: { provenance: { journalEmitted: 2 } } })
    assert.equal(resumed.item.outcome, 'pass', id)
    // a line edited after the load (an added line) does not change the order count
    const edited = po('PA', [line('A', '10', '0', '2', 'la1'), line('B', '3', '0', '1', 'la2'), line('D', '1', '0', '1', 'la3')])
    const afterEdit = await run(id, [edited, b], [...export_, poLine('PA', 'D', '1', '0', '1'), poLine('PB', 'C', '5', '0', '1')])
    assert.equal(afterEdit.item.outcome, 'pass', id)
  }
})

// [mutation: the discount check removed / applied to out-of-scope orders / to R8]
test('ORDER-LEVEL DISCOUNT: an in-scope order with a non-zero order discount makes R7 inconclusive (the export cannot express it, so it could pass with the discount on one side only); a native order\'s discount is out of scope; R8 compares quantities and is unaffected', async () => {
  const discounted = po('PO1', [line('A', '10', '4', '2')], { discount: '5.00' })
  const lines = [poLine('PO1', 'A', '10', '4', '2')]
  const r7 = await run('R7', [discounted], lines)
  assert.deepEqual([r7.item.outcome, r7.item.reasons], ['inconclusive', ['VALUE_SHAPE_MISMATCH']])
  assert.equal((await run('R8', [discounted], lines)).item.outcome, 'pass')
  assert.equal((await run('R7', [discounted], lines, { fixture: { native: [discounted.id] } })).item.reasons[0], 'DIFFERENCES', 'a native order is out of scope; the export order is then onlyVendor')
  assert.equal((await run('R7', [po('PO1', [line('A', '10', '4', '2')], { discount: '0.000000' })], lines)).item.outcome, 'pass')
})

// [mutation: the discount not applied on the report's side (gross against net) / applied to a fully received line / applied to the received quantity / a blank discount treated as non-zero / the net unit rounded at the wrong place]
test('LINE DISCOUNT: an open Qoblex line with a Discount (%) is compared NET with IMS\'s stored (discounted) cost: net passes, the gross price is a finding; a fully received discounted line, a blank or 0 discount and R8 are unaffected', async () => {
  // outstanding 6 at price 2 less 15%: 12 - 1.8 = 10.2, so a unit cost of 1.7
  const open15 = [poLine('PO1', 'A', '10', '4', '2', { lineDiscountPercent: '15' })]
  const net = [po('PO1', [line('A', '10', '4', '1.7')])]
  assert.equal((await run('R7', net, open15)).item.outcome, 'pass', 'IMS holds the net cost the first load stored')
  const gross = await run('R7', [po('PO1', [line('A', '10', '4', '2')])], open15)
  assert.equal(gross.item.outcome, 'fail', 'IMS at the gross price is not the discounted figure')
  assert.deepEqual(keys(gross.item, 'bothDiffer'), ['PO1', 'PO1|value-exact-gbp'])
  assert.equal((await run('R8', net, open15)).item.outcome, 'pass', 'R8 compares quantities only')
  assert.equal((await run('R7', [po('PO1', [line('A', '10', '4', '2')])], [poLine('PO1', 'A', '10', '4', '2')])).item.outcome, 'pass', 'no discount: the gross price is the cost')
  const receivedOnly = [poLine('PO1', 'A', '10', '4', '2'), poLine('PO1', 'B', '5', '5', '9', { lineDiscountPercent: '15' })]
  assert.equal((await run('R7', [po('PO1', [line('A', '10', '4', '2')])], receivedOnly)).item.outcome, 'pass', 'a fully received discounted line is not compared')
  for (const zero of ['0', '', '0.00']) assert.equal((await run('R7', [po('PO1', [line('A', '10', '4', '2')])], [poLine('PO1', 'A', '10', '4', '2', { lineDiscountPercent: zero })])).item.outcome, 'pass', JSON.stringify(zero))
  // the discount is on the OUTSTANDING quantity (the quantity the line was loaded at): 3 outstanding of 9 at price 4 less 20% = 9.6 / 3 = 3.2
  assert.equal((await run('R7', [po('PO2', [line('A', '3', '0', '3.2')])], [poLine('PO2', 'A', '9', '6', '4', { lineDiscountPercent: '20' })])).item.outcome, 'pass')
})

// [mutation: the discount amount not rounded to 4 decimal places / not half-up / the net unit rounded before the discount]
test('LINE DISCOUNT: the net unit follows the purchase-order form\'s rounding: the discount to 4 decimal places half-up, the unit at six places (a repeating decimal agrees at the sixth, not the seventh)', async () => {
  // 9 x 1 less 12.345%: discount 1.11105 -> 1.1111 (half-up), net 7.8889 / 9 = 0.876544...
  const report = [poLine('PO1', 'A', '9', '0', '1', { lineDiscountPercent: '12.345' })]
  assert.equal((await run('R7', [po('PO1', [line('A', '9', '0', '0.876544')])], report)).item.outcome, 'pass')
  assert.equal((await run('R7', [po('PO1', [line('A', '9', '0', '0.876545')])], report)).item.outcome, 'pass', 'one millionth off a DISCOUNTED unit is within the 1 millionth per unit allowance on discounted lines (R7_NET_UNIT_TIE)')
  assert.equal((await run('R7', [po('PO1', [line('A', '9', '0', '0.876546')])], report)).item.outcome, 'fail', 'two millionths off is a finding')
  assert.equal((await run('R7', [po('PO1', [line('A', '9', '0', '0.876543')])], report)).item.outcome, 'pass', 'one millionth under is tolerated too')
  assert.equal((await run('R7', [po('PO1', [line('A', '9', '0', '0.876542')])], report)).item.outcome, 'fail')
})

// [mutation: lines with nothing outstanding kept on the IMS side but dropped on the report's (the per-line allowance lost) / the zero-outstanding filter applied to the line match of R8 / the allowance given to an undiscounted line]
test('LINE DISCOUNT ALLOWANCE WITH A FULLY RECEIVED LINE: the order is still judged line by line, so a discounted line one millionth off passes; an undiscounted line one millionth off is still a finding', async () => {
  const received = line('B', '5', '5', '3')
  const reportReceived = poLine('PO1', 'B', '5', '5', '3')
  // 9 x 1 less 12.345%: net unit 0.876544 (see the rounding test), stored one millionth higher with 9 outstanding, beside a line that is fully received
  const discounted = [poLine('PO1', 'A', '9', '0', '1', { lineDiscountPercent: '12.345' }), reportReceived]
  assert.equal((await run('R7', [po('PO1', [line('A', '9', '0', '0.876545'), received])], discounted)).item.outcome, 'pass', 'one millionth off a discounted unit passes although IMS also holds a fully received line')
  assert.equal((await run('R7', [po('PO1', [line('A', '9', '0', '0.876546'), received])], discounted)).item.outcome, 'fail', 'two millionths off is still a finding')
  const plain = [poLine('PO1', 'A', '9', '0', '2'), reportReceived]
  assert.equal((await run('R7', [po('PO1', [line('A', '9', '0', '2'), received])], plain)).item.outcome, 'pass', 'exact undiscounted line passes')
  assert.equal((await run('R7', [po('PO1', [line('A', '9', '0', '2.000001'), received])], plain)).item.outcome, 'fail', 'an undiscounted line one millionth off is a finding')
  // a line outstanding on one side only is not hidden by the filter
  assert.equal((await run('R7', [po('PO1', [line('A', '9', '0', '0.876544'), line('B', '5', '4', '3')])], discounted)).item.outcome, 'fail', 'a line still outstanding in IMS but received in the report is a finding')
})

// [mutation: the pack rounds the discount by another rule than the form (decimal half-up of the exact product) / the shared helper is bypassed]
test('LINE DISCOUNT PARITY: the net unit uses the purchase-order form\'s ONE rounding (Math.round on the float product), the same function the first load calls', () => {
  // 1 x 0.57 less 12.5%: the float product 0.57 x 12.5 / 100 = 0.07125 rounds UP at the fourth place on the form's rule (0.0713); the form is what IMS stores
  const formDiscount = Math.round((1 * 0.57 * 12.5 / 100) * 10000) / 10000
  assert.equal(percentDiscountOfTotal(1 * 0.57, 12.5), formDiscount)
  assert.equal(parseDiscountInput('12.5%', 1 * 0.57), formDiscount)
  const unit = netUnitPrice(new Dec('0.57'), new Dec('1'), '12.5')
  assert.equal(unit?.toFixed(), new Dec('0.57').minus(new Dec(formDiscount.toFixed(4))).toFixed())
  // a sweep of qty/price/percent combinations: the pack's net unit is exactly the form's (total - formDiscount) / qty
  for (const qty of [1, 3, 7, 12, 250]) for (const price of ['0.57', '1.05', '0.015', '4.2', '19.99']) for (const pct of ['5', '12.5', '12.345', '33.333', '100']) {
    const total = qty * Number(price)
    const got = netUnitPrice(new Dec(price), new Dec(qty), pct)!
    const expectedUnit = new Dec(String(total)).minus(new Dec(percentDiscountOfTotal(total, Number(pct)).toFixed(4))).div(qty)
    assert.ok(got.minus(expectedUnit).abs().lt('0.0000005'), `${qty} x ${price} less ${pct}%`)
  }
  assert.equal(netUnitPrice(new Dec('2'), new Dec('5'), '')?.toFixed(), '2', 'a blank discount leaves the price exactly')
  assert.equal(netUnitPrice(new Dec('2'), new Dec('5'), '0')?.toFixed(), '2')
  assert.equal(netUnitPrice(new Dec('2'), new Dec('5'), '100')?.toFixed(), '0', 'a 100% discount is a zero net unit')
})

// [mutation: the discount spread over the CURRENT outstanding quantity instead of the quantity IMS stored the line at]
test('LINE DISCOUNT AFTER A PART-RECEIPT: R7 stays stable when IMS received part of a discounted line (the discount was fixed at the load-time quantity)', async () => {
  // loaded at 10 x 0.015 less 15%: discount 0.0225, net unit 0.01275. Five are received; Qoblex now reports 5 outstanding, where the discount over 5 would give 0.01274
  const report = [poLine('PO1', 'A', '10', '5', '0.015', { lineDiscountPercent: '15' })]
  assert.equal((await run('R7', [po('PO1', [line('A', '10', '5', '0.01275')])], report)).item.outcome, 'pass', 'the stored unit is the load-time net')
  assert.equal((await run('R7', [po('PO1', [line('A', '10', '5', '0.01274')])], report)).item.outcome, 'fail', 'a different stored unit is still a finding')
  // undiscounted lines stay GBP-exact
  assert.equal((await run('R7', [po('PO2', [line('A', '10', '5', '0.015001')])], [poLine('PO2', 'A', '10', '5', '0.015')])).item.outcome, 'fail')
})

// [mutation: the discounted unit converted before the discount / the unrounded unit converted twice]
test('LINE DISCOUNT: a foreign order converts the NET unit at the central rate (EUR 0.4 less 20% = 0.32, / 1.15 = 0.278261)', async () => {
  const fx = [fxRow('EUR', '1.15', '2026-02-27T00:00:00.000Z')]
  const report = [poLine('PO901', 'S', '10000', '0', '0.4', { lineDiscountPercent: '20' })]
  const ok = await run('R7', [po('PO901', [line('S', '10000', '0', '0.278261')], { currency: 'EUR' })], report, { fixture: { fx } })
  assert.equal(ok.item.outcome, 'pass')
  const gross = await run('R7', [po('PO901', [line('S', '10000', '0', '0.347826')], { currency: 'EUR' })], report, { fixture: { fx } })
  assert.equal(gross.item.outcome, 'fail', 'the gross converted cost (0.347826) is not the discounted one')
})

// [mutation: the empty proof granted when only first-load orders are counted]
test('THE EMPTY PROOF NEEDS NO INCOMING GOODS ORDER AT ALL: a verified first load with no incoming first-load order, a NATIVE incoming order and an empty report is EMPTY_UNPROVEN (never a pass); with no incoming order at all it passes on the named proof', async () => {
  const native = po('PN', [line('B', '5', '0', '1')])
  for (const id of ['R7', 'R8'] as const) {
    const withNative = await run(id, [native], [], { fixture: { native: [native.id] } })
    assert.deepEqual([withNative.item.outcome, withNative.item.reasons], ['inconclusive', ['EMPTY_UNPROVEN']], id)
    assert.ok(keys(withNative.item, 'outOfPopulation').length >= 1 || withNative.item.entries === undefined, id)
    const none = await run(id, [], [])
    assert.deepEqual([none.item.outcome, none.item.proof], ['pass', { kind: 'proven-empty', source: 'qoblex-incoming-report-empty' }], id)
  }
})

// [mutation: the age bound removed / the bound made exclusive / the override exemption widened to a row that is no longer the latest]
test('R7 RATE FRESHNESS: the row may be at most R7_FX_MAX_RATE_AGE_DAYS (7, INCLUSIVE) days older than the order\'s creation; an admin-pinned manual override is accepted at any age only while it is still the latest row; a stale non-override row, or a stale row that superseded an override, is CURRENCY_UNKNOWN; GBP needs no row', async () => {
  assert.equal(R7_FX_MAX_RATE_AGE_DAYS, 7)
  const at = '2026-03-08T00:00:00.000Z'
  const day = (n: number) => new Date(Date.parse(at) - n * 86_400_000).toISOString()
  assert.equal(rateAt('USD', at, [fxRow('USD', '1.25', day(7))])!.toFixed(), '1.25', 'exactly 7 days is accepted (inclusive)')
  assert.equal(rateAt('USD', at, [fxRow('USD', '1.25', new Date(Date.parse(day(7)) - 1).toISOString())]), null, 'a millisecond past 7 days is stale')
  assert.equal(rateAt('USD', at, [fxRow('USD', '1.25', day(8))]), null, '8 days is stale')
  assert.equal(rateAt('USD', at, [fxRow('USD', '1.25', day(400))]), null, 'a feed that stopped long ago')
  assert.equal(rateAt('USD', at, [fxRow('USD', '1.25', day(0))])!.toFixed(), '1.25')
  // a pinned override is in force until cleared: accepted at any age while it is the latest...
  assert.equal(rateAt('USD', at, [fxRow('USD', '1.25', day(400), true)])!.toFixed(), '1.25')
  assert.equal(rateAt('USD', at, [fxRow('USD', '1.20', day(500)), fxRow('USD', '1.25', day(400), true)])!.toFixed(), '1.25')
  // ...but not once a newer non-override row exists: that row is judged, and it is stale
  assert.equal(rateAt('USD', at, [fxRow('USD', '1.25', day(400), true), fxRow('USD', '1.30', day(30))]), null, 'an old override superseded by a newer STALE non-override row')
  assert.equal(rateAt('USD', at, [fxRow('USD', '1.25', day(400), true), fxRow('USD', '1.30', day(3))])!.toFixed(), '1.3', 'superseded by a FRESH row: that row is used')
  // a mixed instant (override and non-override at the same time) gets no exemption
  assert.equal(rateAt('USD', at, [fxRow('USD', '1.25', day(30), true), fxRow('USD', '1.25', day(30), false)]), null)
  // an override posted AFTER the order is not in force at its creation
  assert.equal(rateAt('USD', at, [fxRow('USD', '1.25', day(400)), fxRow('USD', '1.25', new Date(Date.parse(at) + 1000).toISOString(), true)]), null)
  assert.equal(rateAt('GBP', at, [])!.toFixed(), '1')
  // through the item: an 8-day-old rate that otherwise balances is CURRENCY_UNKNOWN; 7 days passes
  const order = [po('PO1', [line('A', '100', '0', '10')], { currency: 'USD', createdAt: at })]
  const lines = [poLine('PO1', 'A', '100', '0', '12.5')]
  const stale = await run('R7', order, lines, { fixture: { fx: [fxRow('USD', '1.25', day(8))] } })
  assert.deepEqual([stale.item.outcome, stale.item.reasons], ['inconclusive', ['CURRENCY_UNKNOWN']])
  assert.equal((await run('R7', order, lines, { fixture: { fx: [fxRow('USD', '1.25', day(7))] } })).item.outcome, 'pass')
  assert.equal((await run('R7', order, lines, { fixture: { fx: [fxRow('USD', '1.25', day(900), true)] } })).item.outcome, 'pass')
  assert.deepEqual((await run('R7', order, lines, { fixture: { fx: [fxRow('USD', '1.25', day(900), true), fxRow('USD', '1.25', day(20))] } })).item.reasons, ['CURRENCY_UNKNOWN'])
  assert.equal((await run('R7', [po('PO1', [line('A', '100', '0', '12.5')], { createdAt: at })], lines, { fixture: { fx: [] } })).item.outcome, 'pass', 'GBP needs no row')
})

// [mutation: the clamp at zero removed]
test('LINE DISCOUNT: a 100% discount over a product with more than 4 decimals nets to zero, never a negative unit', () => {
  // 3 x 0.33333 = 0.99999 as doubles 0.9999899999999999 (or 0.99999): the 4-place discount (1.0000 at 100%) exceeds the exact total of 0.99999
  const unit = netUnitPrice(new Dec('0.33333'), new Dec('3'), '100')
  assert.equal(unit?.toFixed(), '0')
  assert.ok(netUnitPrice(new Dec('0.123456'), new Dec('7'), '100')!.gte(0))
  assert.equal(netUnitPrice(new Dec('0.123456'), new Dec('7'), '100')?.toFixed(), '0')
})

// [mutation: the tolerance applied to undiscounted lines too]
test('R7 TIE: an undiscounted GBP line stays exact (one millionth off is a finding)', async () => {
  assert.equal((await run('R7', [po('PO2', [line('A', '10', '5', '0.015001')])], [poLine('PO2', 'A', '10', '5', '0.015')])).item.outcome, 'fail')
})

// [mutation: Math.round(x * 10000) / 10000 replaced by another rounding; expected values worked out by hand, not by percentDiscountOfTotal]
test('LINE DISCOUNT PARITY: hand-computed net units pin Math.round(x * 10000) / 10000 independently of the shared helper', () => {
  // price, qty, percent, expected net unit (each worked out by hand: total, the discount to 4 places half-up, the remainder over the quantity)
  const cases: Array<[string, string, string, string]> = [
    ['10', '3', '12.5', '8.75'],        // 30, discount 3.75, 26.25 / 3
    ['19.99', '3', '7', '18.5907'],     // 59.97, discount 4.1979, 55.7721 / 3
    ['0.015', '10', '15', '0.01275'],   // 0.15, discount 0.0225, 0.1275 / 10
    ['9', '1', '12.345', '7.8889'],     // discount 1.11105 -> 1.1111: 7.8889
    ['2', '5', '33.333', '1.33334'],    // 10, discount 3.3333, 6.6667 / 5
    ['1', '3', '33.3333', '0.666667'],  // 3, discount 0.999999 -> 1.0000, 2 / 3
  ]
  for (const [price, qty, pct, expected] of cases) {
    const got = netUnitPrice(new Dec(price), new Dec(qty), pct)!
    assert.ok(got.minus(new Dec(expected)).abs().lt('0.0000005'), `${qty} x ${price} less ${pct}%: got ${got.toFixed()}`)
  }
})

// [mutation: the allowance pooled per order, so a discounted line's allowance absorbs an undiscounted line's error]
test('R7 TIE: the allowance is per line; a large discounted line does not absorb an undiscounted line\'s error in the same order', async () => {
  // A: 20000 outstanding, 10% off 1 = 0.9 (allowance 0.02 in total). B: 10 outstanding at 2, stored 2.000005 (50 millionths of a pound over)
  const report = [poLine('PO1', 'A', '20000', '0', '1', { lineDiscountPercent: '10' }), poLine('PO1', 'B', '10', '0', '2')]
  const bad = await run('R7', [po('PO1', [line('A', '20000', '0', '0.9'), line('B', '10', '0', '2.000005')])], report)
  assert.equal(bad.item.outcome, 'fail')
  const ok = await run('R7', [po('PO1', [line('A', '20000', '0', '0.900001'), line('B', '10', '0', '2')])], report)
  assert.equal(ok.item.outcome, 'pass', 'the discounted line alone may be a millionth per unit off')
})
