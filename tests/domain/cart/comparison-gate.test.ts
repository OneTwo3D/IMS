import assert from 'node:assert/strict'
import test from 'node:test'

import { evaluateGate, gateWindow, inGateWindow, type GateRow } from '@/lib/domain/cart/comparison/gate'
import type { Region } from '@/lib/domain/cart/comparison/region'

// Today is 28 December 2026 (London = UTC). `ago(n)`: noon, n London days before today.
const NOW = new Date('2026-12-28T15:00:00Z')
const ago = (days: number) => new Date(Date.UTC(2026, 11, 28 - days, 12))

let n = 0
function row(over: Partial<GateRow> = {}): GateRow {
  const orderCreatedAt = over.orderCreatedAt ?? ago(1)
  return {
    salesOrderId: `so-${++n}`, kind: 'LIVE', status: 'MATCH', cause: null, skipReason: null, region: 'GB', tradeAccount: false, currency: 'GBP',
    surchargeDiffers: false, orderCreatedAt, comparedAt: orderCreatedAt, ...over,
  }
}
const many = (count: number, over: Partial<GateRow> = {}) => Array.from({ length: count }, () => row(over))
const ALL: Region[] = ['GB', 'EU_PRIVATE', 'US', 'EU_BUSINESS', 'CH', 'NO']
/** A set that meets every count, with the first LIVE order `first` days ago. */
const full = (first = 29) => [row({ orderCreatedAt: ago(first), region: 'OTHER' }), ...ALL.flatMap((region) => many(20, { region }))]
const without = (rows: GateRow[], region: Region) => rows.filter((r) => r.region !== region)

test('ready after 30 clean days with 20 orders in every region that has a minimum', () => {
  const report = evaluateGate(full(), [], NOW)
  assert.deepEqual([report.ready, report.blockers, report.cleanDays, report.lastFailureDay], [true, [], 30, null])
  assert.deepEqual(report.counts.GB, { live: 20, replay: 0, needed: 20, met: true })
  assert.deepEqual(report.counts.OTHER, { live: 1, replay: 0, needed: 0, met: true })
})

test('29 clean days is not ready', () => {
  const report = evaluateGate(full(28), [], NOW)
  assert.deepEqual([report.ready, report.blockers], [false, ['30 days in a row without a failure are needed; 29 so far']])
})

test('no LIVE row at all is no clean day, and nothing is ready', () => {
  const report = evaluateGate(many(30, { kind: 'REPLAY', region: 'CH' }), [], NOW)
  assert.deepEqual([report.ready, report.cleanDays], [false, 0])
  assert.equal(evaluateGate([], [], NOW).cleanDays, 0)
})

test('one failure resets the count, on the day the order was created', () => {
  // Days 1 to 35, today the 35th; the failure on the 20th.
  const report = evaluateGate([...full(34), row({ status: 'FAIL', cause: 'unexplained', orderCreatedAt: ago(15), comparedAt: ago(0) })], [], NOW)
  assert.deepEqual([report.cleanDays, report.lastFailureDay, report.ready], [15, '2026-12-13', false])
  assert.deepEqual(report.blockers, ['30 days in a row without a failure are needed; 15 so far'])
  assert.equal(evaluateGate([...full(), row({ status: 'FAIL', orderCreatedAt: ago(0) })], [], NOW).cleanDays, 0)
})

test('a failure older than the window still counts the days since it', () => {
  const report = evaluateGate([...full(60), row({ status: 'FAIL', orderCreatedAt: ago(40) })], [], NOW)
  assert.deepEqual([report.cleanDays, report.ready, report.counts.GB.live], [40, true, 20])
})

test('a replay failure breaks the run on the day it was compared', () => {
  const report = evaluateGate([...full(), row({ kind: 'REPLAY', status: 'FAIL', region: 'CH', orderCreatedAt: ago(100), comparedAt: ago(3) })], [], NOW)
  assert.deepEqual([report.cleanDays, report.lastFailureDay], [3, '2026-12-25'])
})

test('a failure in any region, OTHER too, breaks the run of days', () => {
  for (const region of [...ALL, 'OTHER'] as Region[]) {
    assert.equal(evaluateGate([...full(), row({ status: 'FAIL', region, orderCreatedAt: ago(2) })], [], NOW).cleanDays, 2, region)
  }
})

test('19 live US orders is not ready, however many replays', () => {
  const rows = [...without(full(), 'US'), ...many(19, { region: 'US' }), ...many(40, { region: 'US', kind: 'REPLAY' })]
  const report = evaluateGate(rows, [], NOW)
  assert.deepEqual(report.counts.US, { live: 19, replay: 40, needed: 20, met: false })
  assert.deepEqual([report.ready, report.blockers], [false, ['US needs 20 live orders in the last 30 days; 19 so far']])
})

test('EU business, CH and NO count live and replayed orders together, each order once', () => {
  const together = evaluateGate([...without(full(), 'NO'), ...many(6, { region: 'NO' }), ...many(14, { region: 'NO', kind: 'REPLAY' })], [], NOW)
  assert.deepEqual([together.counts.NO, together.ready], [{ live: 6, replay: 14, needed: 20, met: true }, true])
  const live = many(10, { region: 'NO' })
  const again = live.map((r) => ({ ...r, kind: 'REPLAY' as const }))
  const report = evaluateGate([...without(full(), 'NO'), ...live, ...again, ...many(9, { region: 'NO', kind: 'REPLAY' })], [], NOW)
  assert.deepEqual([report.counts.NO.live, report.counts.NO.replay, report.counts.NO.met], [10, 19, false])
  assert.deepEqual(report.blockers, ['NO needs 20 orders (live or replayed) in the last 30 days; 19 so far'])
})

test('PASS_INPUT_CHANGED counts as an order and is not a failure; SKIPPED counts as neither', () => {
  const passed = evaluateGate([...without(full(), 'GB'), ...many(20, { status: 'PASS_INPUT_CHANGED', cause: 'price_changed' })], [], NOW)
  assert.deepEqual([passed.ready, passed.counts.GB.live], [true, 20])
  const skipped = evaluateGate([...without(full(), 'GB'), ...many(19), row({ status: 'SKIPPED', skipReason: 'cancelled' })], [], NOW)
  assert.deepEqual([skipped.counts.GB.live, skipped.cleanDays, skipped.lastFailureDay], [19, 30, null])
})

test('only LIVE orders created inside the window of 30 days count, and replays compared inside it', () => {
  const rows = [
    ...without(without(full(60), 'GB'), 'CH'), ...many(19), row({ orderCreatedAt: ago(30), comparedAt: ago(1) }),
    ...many(19, { region: 'CH', kind: 'REPLAY', orderCreatedAt: ago(200), comparedAt: ago(29) }), row({ region: 'CH', kind: 'REPLAY', comparedAt: ago(30) }),
  ]
  const report = evaluateGate(rows, [], NOW)
  assert.deepEqual([report.counts.GB.live, report.counts.CH.replay], [19, 19])
  assert.equal(evaluateGate([...rows, row({ orderCreatedAt: ago(29) })], [], NOW).counts.GB.live, 20)
})

test('trade-account orders are reported and left out', () => {
  const trade = many(3, { status: 'FAIL', tradeAccount: true, orderCreatedAt: ago(1) })
  const report = evaluateGate([...full(), ...trade], [], NOW)
  assert.deepEqual([report.tradeAccount, report.ready, report.cleanDays, report.counts.GB.live], [{ compared: 3, failed: 3 }, true, 30, 20])
  const skipped = evaluateGate([...full(), row({ tradeAccount: true, status: 'SKIPPED' })], [], NOW)
  assert.deepEqual(skipped.tradeAccount, { compared: 0, failed: 0 })
})

test('a day with no orders does not break the run', () => {
  assert.equal(evaluateGate([row({ orderCreatedAt: ago(9) })], [], NOW).cleanDays, 10)
})

test('an order left uncompared for more than 48 hours blocks, and the blocker names the count', () => {
  const at = (hours: number) => ({ orderCreatedAt: new Date(NOW.getTime() - hours * 3_600_000) })
  assert.deepEqual(evaluateGate(full(), [at(1), at(48)], NOW).blockers, [])
  const report = evaluateGate(full(), [at(48.001), at(100), at(1)], NOW)
  assert.deepEqual([report.uncomparedOlderThanTwoDays, report.ready, report.blockers], [2, false, ['2 orders have waited more than two days to be compared']])
  assert.deepEqual(evaluateGate(full(), [at(50)], NOW).blockers, ['1 order has waited more than two days to be compared'])
})

test('a start of the comparison that cannot be read is its own blocker, never 0 uncompared', () => {
  const report = evaluateGate(full(), null, NOW)
  assert.deepEqual([report.uncomparedOlderThanTwoDays, report.ready, report.blockers], [null, false, ['the start of the comparison cannot be read, so it is not known which orders are still to be compared']])
})

test('orders passed as fixed_currency_price are counted, as orders and not as failures', () => {
  const report = evaluateGate([...full(), ...many(2, { status: 'PASS_INPUT_CHANGED', cause: 'fixed_currency_price', currency: 'EUR' })], [], NOW)
  assert.deepEqual([report.fixedCurrencyPrice, report.counts.GB.live, report.ready], [2, 22, true])
})

test('a surcharge that differs from the markup of Aelia blocks, by the latest LIVE row of the currency', () => {
  const nok = (over: Partial<GateRow>) => row({ currency: 'NOK', region: 'NO', ...over })
  const report = evaluateGate([...full(), nok({ surchargeDiffers: true })], [], NOW)
  assert.deepEqual([report.ready, report.surchargeMismatch, report.blockers], [false, ['NOK'], ["the surcharge for NOK is not Aelia's markup"]])
  // A later row that agrees puts it right; a later skip and a replay say nothing of the shop now.
  const older = nok({ surchargeDiffers: true, comparedAt: ago(5) })
  assert.deepEqual(evaluateGate([...full(), older, nok({ comparedAt: ago(2) })], [], NOW).surchargeMismatch, [])
  assert.deepEqual(evaluateGate([...full(), older, nok({ status: 'SKIPPED', comparedAt: ago(2) })], [], NOW).surchargeMismatch, ['NOK'])
  assert.deepEqual(evaluateGate([...full(), older, nok({ kind: 'REPLAY', comparedAt: ago(2) })], [], NOW).surchargeMismatch, ['NOK'])
  // Of rows of the same instant (one run), one that differs is enough.
  assert.deepEqual(evaluateGate([...full(), nok({ comparedAt: ago(2) }), nok({ surchargeDiffers: true, comparedAt: ago(2) }), nok({ comparedAt: ago(2) })], [], NOW).surchargeMismatch, ['NOK'])
  // Outside the window it is gone.
  assert.deepEqual(evaluateGate([...full(), nok({ surchargeDiffers: true, orderCreatedAt: ago(45), comparedAt: ago(30) })], [], NOW).surchargeMismatch, [])
})

test('given-up LIVE orders of the window are counted and do not block', () => {
  const report = evaluateGate([...full(), row({ status: 'SKIPPED', skipReason: 'not_comparable_provider' }), row({ status: 'SKIPPED', skipReason: 'not_comparable_shop_read' }),
    row({ status: 'SKIPPED', skipReason: 'cancelled' }), row({ status: 'SKIPPED', skipReason: 'not_comparable_error', orderCreatedAt: ago(45), comparedAt: ago(40) })], [], NOW)
  assert.deepEqual([report.gaveUp, report.ready], [2, true])
})

test('days are London days: 23:30 UTC in summer is the next day', () => {
  const now = new Date('2026-07-11T08:00:00Z')
  const report = evaluateGate([row({ status: 'FAIL', orderCreatedAt: new Date('2026-07-10T23:30:00Z') })], [], now)
  assert.deepEqual([report.lastFailureDay, report.cleanDays], ['2026-07-11', 0])
})

test('days across the two clock changes', () => {
  // Spring: 29 March 2026. 23:30 UTC on the 28th is still the 28th; 23:30 UTC on the 29th is the 30th.
  const spring = new Date('2026-03-30T00:30:00Z')
  const failAt = (iso: string, now: Date) => evaluateGate([row({ status: 'FAIL', orderCreatedAt: new Date(iso) })], [], now)
  assert.deepEqual([failAt('2026-03-28T23:30:00Z', spring).lastFailureDay, failAt('2026-03-28T23:30:00Z', spring).cleanDays], ['2026-03-28', 2])
  assert.equal(failAt('2026-03-29T23:30:00Z', spring).cleanDays, 0)
  // Autumn: 25 October 2026. 23:30 UTC on the 24th is the 25th, on the 25th still the 25th.
  const autumn = new Date('2026-10-26T12:00:00Z')
  assert.deepEqual([failAt('2026-10-24T23:30:00Z', autumn).lastFailureDay, failAt('2026-10-24T23:30:00Z', autumn).cleanDays], ['2026-10-25', 1])
  assert.equal(failAt('2026-10-25T23:30:00Z', autumn).lastFailureDay, '2026-10-25')
  // The window's first day starts at London midnight: in summer 23:00 UTC the day before.
  const now = new Date('2026-07-30T12:00:00Z') // the window runs from 1 July
  const inside = row({ orderCreatedAt: new Date('2026-06-30T23:00:00Z') })
  const outside = row({ orderCreatedAt: new Date('2026-06-30T22:59:59Z') })
  assert.equal(evaluateGate([inside, outside], [], now).counts.GB.live, 1)
  assert.equal(evaluateGate([inside], [], now).cleanDays, 30)
})

// --- Fix round 1 ---

test('a replay failure from before the first new order gives no clean day from before the comparison', () => {
  const failed = row({ kind: 'REPLAY', status: 'FAIL', region: 'CH', orderCreatedAt: ago(200), comparedAt: ago(40) })
  const report = evaluateGate([...full(2), failed], [], NOW)
  assert.deepEqual([report.cleanDays, report.ready], [3, false])
  assert.equal(evaluateGate(full(2), [], NOW).cleanDays, 3)
})

test('the days start at the first judged LIVE row that is not of a trade account', () => {
  const rows = [row({ status: 'SKIPPED', orderCreatedAt: ago(60) }), row({ tradeAccount: true, orderCreatedAt: ago(50) }), row({ orderCreatedAt: ago(10) })]
  assert.equal(evaluateGate(rows, [], NOW).cleanDays, 11)
  assert.equal(evaluateGate(rows.slice(0, 2), [], NOW).cleanDays, 0)
})

test('a row with an unknown status or kind is no order, matches nothing and blocks', () => {
  const odd = many(120, { status: 'ERROR_NEW' as never })
  const report = evaluateGate([row({ orderCreatedAt: ago(29), region: 'OTHER' }), ...odd], [], NOW)
  assert.deepEqual([report.ready, report.counts.GB.live, report.unreadable.length], [false, 0, 120])
  assert.ok(report.blockers.includes('120 results cannot be read'))
  const kind = row({ kind: 'ODD' as never, region: 'CH' })
  const other = evaluateGate([...full(), kind], [], NOW)
  assert.deepEqual([other.ready, other.counts.CH.replay, other.blockers, other.unreadable], [false, 0, ['1 result cannot be read'], [{ salesOrderId: kind.salesOrderId, kind: 'ODD' }]])
})

test('a judged row without a known region blocks; a skipped one needs none', () => {
  for (const region of [null, 'XX' as never]) assert.deepEqual(evaluateGate([...full(), row({ region })], [], NOW).blockers, ['1 result cannot be read'], String(region))
  assert.equal(evaluateGate([...full(), row({ status: 'SKIPPED', region: null })], [], NOW).ready, true)
})

test('a row dated more than five minutes ahead blocks and hides no surcharge mismatch', () => {
  const in_ = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000)
  assert.equal(evaluateGate([...full(), row({ comparedAt: in_(4) })], [], NOW).ready, true)
  for (const over of [{ comparedAt: in_(6) }, { orderCreatedAt: in_(6), comparedAt: NOW }, { orderCreatedAt: in_(60 * 24 * 40), comparedAt: NOW }]) {
    assert.deepEqual(evaluateGate([...full(), row(over)], [], NOW).blockers, ['1 result cannot be read'], JSON.stringify(over))
  }
  const nok = (over: Partial<GateRow>) => row({ currency: 'NOK', region: 'NO', ...over })
  const report = evaluateGate([...full(), nok({ surchargeDiffers: true, comparedAt: ago(3) }), nok({ comparedAt: in_(600) })], [], NOW)
  assert.deepEqual(report.surchargeMismatch, ['NOK'])
})

test('a waiting order dated in the future counts as waiting', () => {
  const report = evaluateGate(full(), [{ orderCreatedAt: new Date(NOW.getTime() + 3_600_000) }], NOW)
  assert.deepEqual([report.uncomparedOlderThanTwoDays, report.ready, report.blockers], [1, false, ['1 order waiting to be compared is dated in the future']])
})

test('a linked order without a creation date blocks', () => {
  const report = evaluateGate(full(), [{ orderCreatedAt: null }, { orderCreatedAt: null }], NOW)
  assert.deepEqual([report.ready, report.blockers], [false, ['2 orders have no creation date, so they cannot be compared']])
})

test('no recorded start blocks where new orders have been compared, and only there', () => {
  const report = evaluateGate(full(), 'not_started', NOW)
  assert.deepEqual([report.ready, report.uncomparedOlderThanTwoDays, report.blockers],
    [false, null, ['the start of the comparison is not recorded although new orders have been compared, so it is not known which orders are still to be compared']])
  const skippedOnly = evaluateGate([row({ status: 'SKIPPED' })], 'not_started', NOW)
  assert.equal(skippedOnly.uncomparedOlderThanTwoDays, null)
  const replays = evaluateGate(many(3, { kind: 'REPLAY', region: 'CH' }), 'not_started', NOW)
  assert.equal(replays.uncomparedOlderThanTwoDays, 0)
})

test('the report names the order of the last failure', () => {
  const old = row({ status: 'FAIL', orderCreatedAt: ago(40) })
  const report = evaluateGate([...full(60), old, row({ status: 'FAIL', orderCreatedAt: ago(50) })], [], NOW)
  assert.deepEqual(report.lastFailure, { salesOrderId: old.salesOrderId, kind: 'LIVE' })
  assert.equal(evaluateGate(full(), [], NOW).lastFailure, null)
})

// --- Leftovers of the report review ---

test('a trade order compared live and replayed is one trade order, failed once', () => {
  const live = row({ tradeAccount: true, status: 'FAIL' })
  const report = evaluateGate([...full(), live, { ...live, kind: 'REPLAY' }, row({ tradeAccount: true })], [], NOW)
  assert.deepEqual(report.tradeAccount, { compared: 2, failed: 1 })
})

test('given up counts new orders only, and the window ends before its end', () => {
  const given = { status: 'SKIPPED' as const, skipReason: 'not_comparable_provider' }
  assert.equal(evaluateGate([row(given), row({ ...given, kind: 'REPLAY' })], [], NOW).gaveUp, 1)
  const { toExclusive } = gateWindow(NOW)
  assert.equal(inGateWindow(row({ orderCreatedAt: toExclusive }), gateWindow(NOW)), false)
  assert.equal(inGateWindow(row({ orderCreatedAt: new Date(toExclusive.getTime() - 1) }), gateWindow(NOW)), true)
  assert.equal(evaluateGate([row({ ...given, orderCreatedAt: toExclusive })], [], NOW).gaveUp, 0)
})

test('a row that cannot be read is in no count and starts no day, but an unreadable failure still ends the run of days', () => {
  const ahead = row({ orderCreatedAt: new Date(NOW.getTime() + 3_600_000) })
  assert.equal(evaluateGate([ahead], [], NOW).counts.GB.live, 0)
  assert.equal(evaluateGate([ahead], [], NOW).cleanDays, 0)
  assert.deepEqual(evaluateGate([{ ...ahead, tradeAccount: true }], [], NOW).tradeAccount, { compared: 0, failed: 0 })
  assert.equal(evaluateGate([...full(), row({ status: 'FAIL', region: null, orderCreatedAt: ago(2) })], [], NOW).cleanDays, 2)
})

test('an odd row older than the window blocks nothing', () => {
  const report = evaluateGate([...full(), row({ status: 'ODD' as never, orderCreatedAt: ago(40) })], [], NOW)
  assert.deepEqual([report.ready, report.unreadable], [true, []])
})

// --- An order given up after an error of the comparison itself ---

test('an order given up after an error, inside the window, blocks with a reason of its own; the other words do not', () => {
  const given = (word: string, over: Partial<GateRow> = {}) => row({ status: 'SKIPPED', skipReason: `not_comparable_${word}`, ...over })
  const one = given('error')
  const report = evaluateGate([...full(), one], [], NOW)
  assert.deepEqual([report.ready, report.gaveUp, report.gaveUpOnError], [false, 1, [{ salesOrderId: one.salesOrderId, kind: 'LIVE' }]])
  assert.deepEqual(report.blockers, ['1 order was given up after an error of the comparison and has not been judged; the report lists it under "Given up after an error"'])
  assert.deepEqual(evaluateGate([...full(), given('error'), given('error')], [], NOW).blockers,
    ['2 orders were given up after an error of the comparison and have not been judged; the report lists them under "Given up after an error"'])
  const others = ['provider', 'balances', 'business_id', 'not_found', 'shop_read'].map((word) => given(word))
  const passed = evaluateGate([...full(), ...others], [], NOW)
  assert.deepEqual([passed.ready, passed.gaveUp, passed.gaveUpOnError], [true, 5, []])
  // Outside the window it is gone.
  const old = evaluateGate([...full(), given('error', { orderCreatedAt: ago(45), comparedAt: ago(40) })], [], NOW)
  assert.deepEqual([old.ready, old.gaveUpOnError], [true, []])
})
