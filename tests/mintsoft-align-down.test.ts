import assert from 'node:assert/strict'
import test from 'node:test'
import * as stockSyncHelpersNs from '../lib/connectors/mintsoft/sync/stock-sync-helpers.ts'
import { toDecimal } from '../lib/domain/math/decimal.ts'

const stockSyncHelpers = 'default' in stockSyncHelpersNs
  ? stockSyncHelpersNs.default as typeof import('../lib/connectors/mintsoft/sync/stock-sync-helpers.ts')
  : stockSyncHelpersNs

const { planMintsoftAlignDown, mintsoftAlignDownReasonState, adjustmentPostingWouldBeRefused, evaluateAlignDownBreaker, resolveAlignDownBreakerLimits, sanitizeMintsoftThresholds, parseMintsoftThresholds, ALIGN_DOWN_BREAKER_DEFAULTS, alignDownEvidenceWindowMinutes, ALIGN_DOWN_DAILY_CAP_DEFAULT, resolveAlignDownDailyCap, evaluateAlignDownDailyCap, UNLINKED_ORDER_ALERT_AFTER_DAYS, longUnlinkedHolds, describeLongUnlinkedBlock } = stockSyncHelpers

const RUN_START = new Date('2026-07-11T10:00:00Z')
const PRIOR_RUN = new Date('2026-07-11T09:00:00Z')

// A baseline input where every gate passes: IMS 10, Mintsoft 7, delta -3, a
// configured reason, thresholds that allow the delta, no pending inbound, a
// matching prior-run discrepancy, and no reservations in the way.
function baseInput(overrides: Partial<Parameters<typeof planMintsoftAlignDown>[0]> = {}) {
  return {
    delta: -3,
    imsQty: 10,
    wmsQty: 7,
    reservedQty: 0,
    reasonConfigured: true,
    thresholds: { absoluteDelta: 5, percentDelta: 90 },
    openAsnPendingQty: 0,
    inFlightDispatchQty: 0,
    priorDiscrepancy: { delta: -3, lastSeenAt: PRIOR_RUN },
    runStartedAt: RUN_START,
    ...overrides,
  }
}

test('planMintsoftAlignDown applies when every gate passes', () => {
  const decision = planMintsoftAlignDown(baseInput())
  assert.deepEqual(decision, { action: 'apply', qty: -3 })
})

test('planMintsoftAlignDown never handles non-negative deltas', () => {
  assert.equal(planMintsoftAlignDown(baseInput({ delta: 0 })).action, 'hold')
  assert.equal(planMintsoftAlignDown(baseInput({ delta: 4 })).action, 'hold')
})

test('planMintsoftAlignDown holds without a configured adjustment reason', () => {
  const decision = planMintsoftAlignDown(baseInput({ reasonConfigured: false }))
  assert.equal(decision.action, 'hold')
  assert.match((decision as { reason: string }).reason, /adjustment reason/)
})

test('planMintsoftAlignDown holds when no thresholds are configured (unbounded auto-fix)', () => {
  const decision = planMintsoftAlignDown(baseInput({ thresholds: { absoluteDelta: null, percentDelta: null } }))
  assert.equal(decision.action, 'hold')
  assert.match((decision as { reason: string }).reason, /BOTH discrepancy thresholds/)
})

test('planMintsoftAlignDown holds when the delta breaches the absolute threshold', () => {
  const decision = planMintsoftAlignDown(baseInput({ thresholds: { absoluteDelta: 3, percentDelta: 90 } }))
  // |delta| = 3 >= 3 breaches (threshold semantics are >=, matching the alert path)
  assert.equal(decision.action, 'hold')
  assert.match((decision as { reason: string }).reason, /breaches/)
})

test('planMintsoftAlignDown holds when the delta breaches the percent threshold', () => {
  const decision = planMintsoftAlignDown(baseInput({ thresholds: { absoluteDelta: 50, percentDelta: 20 } }))
  // 3/10 = 30% >= 20%
  assert.equal(decision.action, 'hold')
  assert.match((decision as { reason: string }).reason, /breaches/)
})

test('planMintsoftAlignDown holds while open ASN lines still expect inbound stock', () => {
  const decision = planMintsoftAlignDown(baseInput({ openAsnPendingQty: 2 }))
  assert.equal(decision.action, 'hold')
  assert.match((decision as { reason: string }).reason, /receipt timing/)
})

test('planMintsoftAlignDown arms on the first run that sees the mismatch', () => {
  const decision = planMintsoftAlignDown(baseInput({ priorDiscrepancy: null }))
  assert.equal(decision.action, 'hold')
  assert.match((decision as { reason: string }).reason, /Armed/)
})

test('planMintsoftAlignDown does not treat a discrepancy written by THIS run as prior evidence', () => {
  const decision = planMintsoftAlignDown(baseInput({
    priorDiscrepancy: { delta: -3, lastSeenAt: new Date('2026-07-11T10:00:01Z') },
  }))
  assert.equal(decision.action, 'hold')
  assert.match((decision as { reason: string }).reason, /Armed/)
})

test('planMintsoftAlignDown re-arms when the delta changed since the previous run', () => {
  const decision = planMintsoftAlignDown(baseInput({
    priorDiscrepancy: { delta: -1, lastSeenAt: PRIOR_RUN },
  }))
  assert.equal(decision.action, 'hold')
  assert.match((decision as { reason: string }).reason, /Armed/)
})

test('planMintsoftAlignDown re-arms when the prior discrepancy has no recorded delta', () => {
  const decision = planMintsoftAlignDown(baseInput({
    priorDiscrepancy: { delta: null, lastSeenAt: PRIOR_RUN },
  }))
  assert.equal(decision.action, 'hold')
  assert.match((decision as { reason: string }).reason, /Armed/)
})

test('planMintsoftAlignDown never drives on-hand below the reserved quantity', () => {
  const decision = planMintsoftAlignDown(baseInput({ reservedQty: 8 }))
  // target on-hand would be 7 < 8 reserved
  assert.equal(decision.action, 'hold')
  assert.match((decision as { reason: string }).reason, /reserved/)
})

test('planMintsoftAlignDown allows aligning down exactly to the reserved quantity', () => {
  const decision = planMintsoftAlignDown(baseInput({ reservedQty: 7 }))
  assert.deepEqual(decision, { action: 'apply', qty: -3 })
})

test('planMintsoftAlignDown accepts a prior delta equal within tolerance (Decimal round-trip)', () => {
  const beyondTolerance = planMintsoftAlignDown(baseInput({
    priorDiscrepancy: { delta: -3.001, lastSeenAt: PRIOR_RUN },
  }))
  assert.equal(beyondTolerance.action, 'hold')

  const withinTolerance = planMintsoftAlignDown(baseInput({
    priorDiscrepancy: { delta: -3.00001, lastSeenAt: PRIOR_RUN },
  }))
  assert.equal(withinTolerance.action, 'apply')
})

test('planMintsoftAlignDown holds while a despatch is in flight, even when the delta has persisted', () => {
  const decision = planMintsoftAlignDown(baseInput({ inFlightDispatchQty: 2 }))
  assert.equal(decision.action, 'hold')
  if (decision.action === 'hold') assert.match(decision.reason, /despatched at the WMS but not yet recorded as shipped/)
})

test('planMintsoftAlignDown applies again once no despatch is in flight', () => {
  assert.equal(planMintsoftAlignDown(baseInput({ inFlightDispatchQty: 0 })).action, 'apply')
})

// o3d-jwa8m MED-5 / F5: with the reason/cost switch ON, a missing inventory account degrades to a hold (a manual discrepancy, not a per-SKU sweep
// error) ONLY where applyStockAdjustment's assertAdjustmentPostable would refuse: connector present, verdict post/chart-retired, value non-zero.
test('mintsoftAlignDownReasonState: switch on, no inventory account and the refusal applies is not configured, naming the inventory account', () => {
  const reason = { active: true, accountCode: '500' }
  assert.deepEqual(
    mintsoftAlignDownReasonState({ reason, reasonCostRequired: true, inventoryAccount: null, adjustmentWouldBeRefused: true }),
    { reasonConfigured: false, inventoryAccountMissing: true },
  )
  assert.deepEqual(
    mintsoftAlignDownReasonState({ reason, reasonCostRequired: true, inventoryAccount: '', adjustmentWouldBeRefused: true }),
    { reasonConfigured: false, inventoryAccountMissing: true },
  )
  assert.deepEqual(
    mintsoftAlignDownReasonState({ reason, reasonCostRequired: true, inventoryAccount: '630', adjustmentWouldBeRefused: true }),
    { reasonConfigured: true, inventoryAccountMissing: false },
  )
})

test('mintsoftAlignDownReasonState: no hold when the adjustment would not be refused (F5)', () => {
  const reason = { active: true, accountCode: '500' }
  assert.deepEqual(
    mintsoftAlignDownReasonState({ reason, reasonCostRequired: true, inventoryAccount: null, adjustmentWouldBeRefused: false }),
    { reasonConfigured: true, inventoryAccountMissing: false },
  )
  assert.deepEqual(
    mintsoftAlignDownReasonState({ reason, reasonCostRequired: true, inventoryAccount: null }),
    { reasonConfigured: true, inventoryAccountMissing: false },
    'omitted = not refused',
  )
})

test('adjustmentPostingWouldBeRefused: same test as assertAdjustmentPostable (connector, verdict post/chart-retired, value non-zero at 2dp)', () => {
  const v = (s: string) => toDecimal(s)
  assert.equal(adjustmentPostingWouldBeRefused({ connectorPresent: true, verdict: 'post', valueBase: v('-12.50') }), true)
  assert.equal(adjustmentPostingWouldBeRefused({ connectorPresent: true, verdict: 'chart-retired', valueBase: v('3') }), true)
  assert.equal(adjustmentPostingWouldBeRefused({ connectorPresent: false, verdict: 'post', valueBase: v('3') }), false, 'no connector')
  for (const verdict of ['no-chart', 'not-configured', null, undefined]) {
    assert.equal(adjustmentPostingWouldBeRefused({ connectorPresent: true, verdict, valueBase: v('3') }), false, `verdict ${String(verdict)}`)
  }
  assert.equal(adjustmentPostingWouldBeRefused({ connectorPresent: true, verdict: 'post', valueBase: v('0') }), false, 'zero value')
  assert.equal(adjustmentPostingWouldBeRefused({ connectorPresent: true, verdict: 'post', valueBase: v('0.004') }), false, 'rounds to 0.00')
  assert.equal(adjustmentPostingWouldBeRefused({ connectorPresent: true, verdict: 'post', valueBase: v('-0.005') }), true, 'rounds to 0.01')
})

test('mintsoftAlignDownReasonState: switch off never looks at the inventory account (unchanged)', () => {
  const reason = { active: true, accountCode: '500' }
  assert.deepEqual(
    mintsoftAlignDownReasonState({ reason, reasonCostRequired: false, inventoryAccount: null }),
    { reasonConfigured: true, inventoryAccountMissing: false },
  )
  assert.equal(mintsoftAlignDownReasonState({ reason: { active: false, accountCode: '500' }, reasonCostRequired: false, inventoryAccount: '630' }).reasonConfigured, false)
  assert.equal(mintsoftAlignDownReasonState({ reason: { active: true, accountCode: null }, reasonCostRequired: true, inventoryAccount: '630' }).reasonConfigured, false)
  assert.equal(mintsoftAlignDownReasonState({ reason: null, reasonCostRequired: true, inventoryAccount: null, adjustmentWouldBeRefused: true }).inventoryAccountMissing, false)
})

test('planMintsoftAlignDown holds naming the inventory account when it is the missing piece', () => {
  const decision = planMintsoftAlignDown(baseInput({ reasonConfigured: false, inventoryAccountMissing: true }))
  assert.equal(decision.action, 'hold')
  assert.match((decision as { reason: string }).reason, /no inventory account is mapped.*could not post to the ledger/)
  // Without the flag the message is the one it always was.
  assert.match((planMintsoftAlignDown(baseInput({ reasonConfigured: false })) as { reason: string }).reason, /adjustment reason/)
})

test('planMintsoftAlignDown needs BOTH thresholds: either alone holds and names the missing one', () => {
  for (const [thresholds, missing] of [
    [{ absoluteDelta: 5, percentDelta: null }, /Percent Delta Threshold is not set/],
    [{ absoluteDelta: null, percentDelta: 90 }, /Absolute Delta Threshold is not set/],
    [{ absoluteDelta: null, percentDelta: null }, /Absolute Delta Threshold and Percent Delta Threshold are not set/],
  ] as const) {
    const decision = planMintsoftAlignDown(baseInput({ thresholds }))
    assert.equal(decision.action, 'hold')
    assert.match((decision as { reason: string }).reason, missing)
  }
})

test('planMintsoftAlignDown holds for an IGNORED discrepancy and for open orders with no IMS push link', () => {
  const ignored = planMintsoftAlignDown(baseInput({ ignoredDiscrepancy: true }))
  assert.equal(ignored.action, 'hold')
  assert.match((ignored as { reason: string }).reason, /ignored/)
  const unlinked = planMintsoftAlignDown(baseInput({ unlinkedOrderQty: 2 }))
  assert.equal(unlinked.action, 'hold')
  assert.match((unlinked as { reason: string }).reason, /no IMS push link/)
  assert.equal(planMintsoftAlignDown(baseInput({ unlinkedOrderQty: 0, ignoredDiscrepancy: false })).action, 'apply')
})

test('planMintsoftAlignDown: the prior sighting must come from the immediately previous completed run (any wall-clock gap), else it re-arms', () => {
  const at = (minutesBeforeRun: number) => new Date(RUN_START.getTime() - minutesBeforeRun * 60_000)
  // an hourly cron whose real gap is about 120 minutes (interval plus run time, stamped at completion): the sighting is from the previous run
  assert.equal(planMintsoftAlignDown(baseInput({ previousRunStartedAt: at(121), priorDiscrepancy: { delta: -3, lastSeenAt: at(120) } })).action, 'apply')
  // a 15-minute frequency on a cron that runs hourly (and any other gap)
  assert.equal(planMintsoftAlignDown(baseInput({ previousRunStartedAt: at(61), priorDiscrepancy: { delta: -3, lastSeenAt: at(60) } })).action, 'apply')
  assert.equal(planMintsoftAlignDown(baseInput({ previousRunStartedAt: at(60 * 24 * 3), priorDiscrepancy: { delta: -3, lastSeenAt: at(60 * 24 * 3 - 1) } })).action, 'apply', 'a long gap between consecutive runs is still consecutive')
  // sighted BEFORE the previous run started: that run did not see it (a skipped/failed run in between, or an old row)
  const old = planMintsoftAlignDown(baseInput({ previousRunStartedAt: at(60), priorDiscrepancy: { delta: -3, lastSeenAt: at(61) } }))
  assert.equal(old.action, 'hold')
  assert.match((old as { reason: string }).reason, /Re-armed/)
  // no previous completed run
  const none = planMintsoftAlignDown(baseInput({ previousRunStartedAt: null }))
  assert.equal(none.action, 'hold')
  assert.match((none as { reason: string }).reason, /Re-armed/)
})

test('planMintsoftAlignDown tags the gate that decided an in-flight or unlinked hold, and no other', () => {
  assert.equal((planMintsoftAlignDown(baseInput({ inFlightDispatchQty: 2 })) as { gate?: string }).gate, 'in_flight')
  assert.equal((planMintsoftAlignDown(baseInput({ unlinkedOrderQty: 2 })) as { gate?: string }).gate, 'unlinked')
  assert.equal((planMintsoftAlignDown(baseInput({ reservedQty: 9, inFlightDispatchQty: 0 })) as { gate?: string }).gate, undefined)
  assert.equal((planMintsoftAlignDown(baseInput({ reasonConfigured: false, inFlightDispatchQty: 2, unlinkedOrderQty: 2 })) as { gate?: string }).gate, undefined, 'an earlier gate decided')
})

test('align-down circuit breaker: defaults, overrides, and each limit trips on its own', () => {
  assert.deepEqual(ALIGN_DOWN_BREAKER_DEFAULTS, { maxSkus: 10, maxPercent: 10, maxValue: 500 })
  const defaults = resolveAlignDownBreakerLimits({ absoluteDelta: 5, percentDelta: 5 })
  assert.deepEqual(defaults, { maxSkus: 10, maxPercent: 10, maxValue: 500 })
  const custom = resolveAlignDownBreakerLimits({ absoluteDelta: 5, percentDelta: 5, alignDownMaxSkus: 3, alignDownMaxPercent: 50, alignDownMaxValue: 40 })
  assert.deepEqual(custom, { maxSkus: 3, maxPercent: 50, maxValue: 40 })
  assert.deepEqual(resolveAlignDownBreakerLimits({ absoluteDelta: 5, percentDelta: 5, alignDownMaxSkus: 0, alignDownMaxValue: -1 }), defaults, 'non-positive values fall back to the default')
  const big = { maxSkus: 1000, maxPercent: 100, maxValue: 1e9 }
  assert.equal(evaluateAlignDownBreaker({ candidateCount: 0, totalValue: 0, skusChecked: 0, limits: defaults }).tripped, false)
  assert.equal(evaluateAlignDownBreaker({ candidateCount: 10, totalValue: 10, skusChecked: 1000, limits: defaults }).tripped, false, 'at the limits')
  assert.equal(evaluateAlignDownBreaker({ candidateCount: 11, totalValue: 10, skusChecked: 1000, limits: defaults }).tripped, true, 'count')
  assert.equal(evaluateAlignDownBreaker({ candidateCount: 3, totalValue: 10, skusChecked: 20, limits: { ...big, maxPercent: 10 } }).tripped, true, 'percent')
  assert.equal(evaluateAlignDownBreaker({ candidateCount: 1, totalValue: 500.01, skusChecked: 1000, limits: defaults }).tripped, true, 'value')
  const both = evaluateAlignDownBreaker({ candidateCount: 400, totalValue: 9999, skusChecked: 1000, limits: defaults })
  assert.equal(both.tripped, true)
  assert.match((both as { reason: string }).reason, /400 SKUs.*\(limit 10\).*40\.0%.*9999\.00/)
})

test('breaker limits survive the thresholds sanitize/parse round trip, and a save with no caps at all still clears to null', () => {
  const saved = sanitizeMintsoftThresholds({ absoluteDelta: 5, percentDelta: 10, alignDownMaxSkus: 7.9, alignDownMaxPercent: 12.5, alignDownMaxValue: 250 })
  assert.deepEqual(saved, { absoluteDelta: 5, percentDelta: 10, alignDownMaxSkus: 7, alignDownMaxPercent: 12.5, alignDownMaxValue: 250 })
  assert.deepEqual(parseMintsoftThresholds(saved), { absoluteDelta: 5, percentDelta: 10, alignDownMaxSkus: 7, alignDownMaxPercent: 12.5, alignDownMaxValue: 250 })
  assert.deepEqual(sanitizeMintsoftThresholds({ absoluteDelta: 5, percentDelta: 10 }), { absoluteDelta: 5, percentDelta: 10 }, 'unset limits are not stored: the default applies')
  assert.equal(sanitizeMintsoftThresholds({ absoluteDelta: null, percentDelta: null, alignDownMaxSkus: 0 }), null)
})

test('alignDownEvidenceWindowMinutes: 3 intervals plus the cron\'s longest gap (hourly default unchanged), null when the schedule is unknown', () => {
  assert.equal(alignDownEvidenceWindowMinutes(15, 60 * 60_000), 105, 'hourly cron, freq 15: the old fixed window')
  assert.equal(alignDownEvidenceWindowMinutes(60, 60 * 60_000), 240)
  assert.equal(alignDownEvidenceWindowMinutes(15, 120 * 60_000), 165, 'a 2-hourly cron (~120 min between runs) now fits')
  assert.ok(alignDownEvidenceWindowMinutes(15, 120 * 60_000)! > 120)
  assert.equal(alignDownEvidenceWindowMinutes(0, 60 * 60_000), 63, 'a non-positive frequency counts as 1 minute')
  assert.equal(alignDownEvidenceWindowMinutes(15, 24 * 3_600_000), 45 + 26 * 60, 'a daily cron gets 26h: a DST day is 25h')
  assert.equal(alignDownEvidenceWindowMinutes(15, 7 * 24 * 3_600_000), 45 + 26 * 60, 'a weekly cron is capped at 26h')
  assert.equal(alignDownEvidenceWindowMinutes(15, 366 * 24 * 3_600_000), 45 + 26 * 60, 'a yearly cron is capped too')
  assert.equal(alignDownEvidenceWindowMinutes(1000, 24 * 3_600_000), 48 * 60, 'the whole window never exceeds 48h')
  assert.equal(alignDownEvidenceWindowMinutes(15, null), null)
  assert.equal(alignDownEvidenceWindowMinutes(15, 0), null)
  assert.equal(alignDownEvidenceWindowMinutes(15, Number.NaN), null)
})

test('daily write-off cap: default 1000, overridable, non-positive falls back, and it survives the thresholds round trip', () => {
  assert.equal(ALIGN_DOWN_DAILY_CAP_DEFAULT, 1000)
  assert.equal(resolveAlignDownDailyCap({ absoluteDelta: 5, percentDelta: 5 }), 1000)
  assert.equal(resolveAlignDownDailyCap({ absoluteDelta: 5, percentDelta: 5, alignDownDailyCap: 250 }), 250)
  assert.equal(resolveAlignDownDailyCap({ absoluteDelta: 5, percentDelta: 5, alignDownDailyCap: 0 }), 1000)
  assert.equal(resolveAlignDownDailyCap({ absoluteDelta: 5, percentDelta: 5, alignDownDailyCap: -3 }), 1000)
  const saved = sanitizeMintsoftThresholds({ absoluteDelta: 5, percentDelta: 10, alignDownDailyCap: 750 })
  assert.deepEqual(saved, { absoluteDelta: 5, percentDelta: 10, alignDownDailyCap: 750 })
  assert.equal(parseMintsoftThresholds(saved).alignDownDailyCap, 750)
  assert.deepEqual(sanitizeMintsoftThresholds({ absoluteDelta: 5, percentDelta: 10, alignDownDailyCap: 0 }), { absoluteDelta: 5, percentDelta: 10 }, 'a non-positive cap is not stored')
  assert.equal(sanitizeMintsoftThresholds({ absoluteDelta: null, percentDelta: null, alignDownDailyCap: 500 })?.valueOf() != null, true, 'a cap alone is a saved setting')
})

test('daily write-off cap: this run plus what was already written off in the last 24 hours may not exceed the cap; exactly at the cap passes', () => {
  assert.equal(evaluateAlignDownDailyCap({ candidateCount: 0, totalValue: 0, appliedValue: 5000, cap: 1000 }).tripped, false, 'nothing to write off: nothing to hold')
  assert.equal(evaluateAlignDownDailyCap({ candidateCount: 2, totalValue: 400, appliedValue: 600, cap: 1000 }).tripped, false, 'exactly at the cap')
  const over = evaluateAlignDownDailyCap({ candidateCount: 2, totalValue: 400.01, appliedValue: 600, cap: 1000 })
  assert.equal(over.tripped, true)
  assert.match((over as { reason: string }).reason, /daily write-off cap/i)
  assert.match((over as { reason: string }).reason, /1000\.00/)
  assert.match((over as { reason: string }).reason, /600\.00/)
  assert.match((over as { reason: string }).reason, /400\.01/)
  assert.match((over as { reason: string }).reason, /approv|review/i)
})

test('unlinked orders older than 14 days are the ones that raise an operator row', () => {
  assert.equal(UNLINKED_ORDER_ALERT_AFTER_DAYS, 14)
  const now = new Date('2026-12-03T12:00:00Z')
  const hold = (orderId: string, iso: string) => ({ orderId, orderNumber: orderId, qty: 1, orderDate: new Date(iso) })
  const picked = longUnlinkedHolds([
    hold('old', '2026-11-19T11:59:59Z'),
    hold('exactly14', '2026-11-19T12:00:00Z'),
    hold('young', '2026-11-19T12:00:01Z'),
    hold('dupe', '2026-10-01T00:00:00Z'),
    hold('dupe', '2026-10-01T00:00:00Z'),
  ], now)
  assert.deepEqual(picked.map((h) => h.orderId).sort(), ['dupe', 'exactly14', 'old'], 'older than or exactly 14 days, one entry per order')
  const text = describeLongUnlinkedBlock({ orderId: 'old', orderNumber: 'SO-1', qty: 3, orderDate: new Date('2026-11-01T00:00:00Z') }, 'WH1', now)
  assert.match(text, /SO-1/)
  assert.match(text, /WH1/)
  assert.match(text, /32 days/)
  assert.doesNotMatch(text, /mintsoft/i)
})

test('planMintsoftAlignDown holds while ASN creation is shadowed: an ASN made by hand is not in IMS, so zero pending is not "no inbound"', () => {
  const decision = planMintsoftAlignDown(baseInput({ openAsnPendingQty: 0, asnCreateShadowNotice: 'writes to Mintsoft are held' }))
  assert.equal(decision.action, 'hold')
  assert.match((decision as { reason: string }).reason, /part received or was received recently/)
  assert.match((decision as { reason: string }).reason, /writes to Mintsoft are held/)
  assert.equal((decision as { gate?: string }).gate, 'asn_shadow')
})

test('planMintsoftAlignDown: the in-flight and unlinked gates (with their records) come BEFORE the ASN-shadow hold', () => {
  const inFlight = planMintsoftAlignDown(baseInput({ inFlightDispatchQty: 2, asnCreateShadowNotice: 'held' })) as { gate?: string }
  assert.equal(inFlight.gate, 'in_flight')
  const unlinked = planMintsoftAlignDown(baseInput({ unlinkedOrderQty: 3, asnCreateShadowNotice: 'held' })) as { gate?: string }
  assert.equal(unlinked.gate, 'unlinked')
})

test('planMintsoftAlignDown control: with ASN creation live (no notice) a zero pending quantity does not hold', () => {
  assert.notEqual(planMintsoftAlignDown(baseInput({ openAsnPendingQty: 0, asnCreateShadowNotice: null })).action, 'hold')
})
