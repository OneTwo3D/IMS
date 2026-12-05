import assert from 'node:assert/strict'
import test from 'node:test'
import {
  decideWmsMissingRepush,
  decideWmsPushReplay,
  describeBlockedWmsPush,
} from '../lib/domain/wms/push-recovery-affordance.ts'

/**
 * o3d-2k5r r5 — THE CONTROL AND THE ACTION READ THE SAME ANSWER.
 *
 * The exception inbox rendered Replay for every blocked state except VALIDATION_FAILED, from a
 * condition written in the client. `replayWmsOrderPush` refuses on four things, and the client knew
 * about one of them — so an AMBIGUOUS_CREATE row on such a connector got a button the action refuses every
 * single time, under a label ("Push failed") naming the one thing that row is not. The order-detail
 * chip had its own third version of the same condition, which omitted the externalOrderId refusal.
 *
 * These assert the rule the surfaces are now built on: everything decidable from the link's own
 * columns is decided HERE, once.
 */

const AMBIGUOUS = { attempts: 3, dispatchedCallFloor: 3, externalOrderId: null, pushedAt: null }
const NOTHING_SENT = { attempts: 0, dispatchedCallFloor: 0, externalOrderId: null, pushedAt: null }

/**
 * PR #680 (WMS connector removal): `acme-wms` stands in for the connector whose create cannot be repeated. It is
 * NOT in the shipped registry, so these calls refuse it as "no policy" rather than as
 * `client-side-dedupe-only` — the same refusal, reached by the adjacent route. That is adequate for
 * what this file measures (which affordance the inbox renders, and what the guidance says), and it
 * is deliberately NOT adequate for "the policy value still exists": that is asserted in
 * tests/wms-second-connector-seam.test.ts, against a registry that really carries the policy.
 */

test('o3d-2k5r r5 affordance: an unsafe-create park is NOT replayable — the row the inbox used to give a button', () => {
  const decision = decideWmsPushReplay({ connector: 'acme-wms', state: 'AMBIGUOUS_CREATE', ...AMBIGUOUS }, 'SO-1')
  assert.equal(decision.replayable, false)
  assert.equal(decision.replayable === false && decision.reason, 'create-not-repeatable')
  // And the guidance is WMS-side work a person can actually perform, not "try again".
  assert.match(decision.replayable === false ? decision.guidance : '', /not safe to repeat/)
  assert.match(decision.replayable === false ? decision.guidance : '', /Open the WMS/)
})

test('o3d-2k5r r5 affordance: the same park on a connector whose create refuses a duplicate IS replayable', () => {
  // Or the rule above would pass for a function that never offers the control at all.
  assert.deepEqual(decideWmsPushReplay({ connector: 'mintsoft', state: 'AMBIGUOUS_CREATE', ...AMBIGUOUS }, 'SO-1'), { replayable: true })
})

test('o3d-2k5r r5 affordance: a dead letter carrying a warehouse id is refused — the chip used to offer it', () => {
  // `state === 'DEAD_LETTER' || …` was the chip's hand-written condition, and it agreed with the
  // action on the case it was written for. This is the case it did not know about: the link names a
  // warehouse order, so a re-queue is a SECOND one.
  const decision = decideWmsPushReplay(
    { connector: 'mintsoft', state: 'DEAD_LETTER', attempts: 5, dispatchedCallFloor: 5, externalOrderId: 'wms-9', pushedAt: null },
    'SO-1',
  )
  assert.equal(decision.replayable, false)
  assert.equal(decision.replayable === false && decision.reason, 'already-linked')
  assert.match(decision.replayable === false ? decision.guidance : '', /already linked to WMS order wms-9/)
})

test('o3d-2k5r r5 affordance: payload-invalid and not-blocked rows are refused', () => {
  const invalid = decideWmsPushReplay({ connector: 'mintsoft', state: 'VALIDATION_FAILED', ...NOTHING_SENT }, 'SO-1')
  assert.equal(invalid.replayable === false && invalid.reason, 'payload-invalid')
  for (const state of ['PENDING_CREATE', 'SYNCED', 'MERGED', 'HELD', 'CANCELLED', 'PENDING_VERIFY']) {
    const decision = decideWmsPushReplay({ connector: 'mintsoft', state, ...NOTHING_SENT }, 'SO-1')
    assert.equal(decision.replayable === false && decision.reason, 'not-a-blocked-push', `${state} offered a replay`)
  }
})

test('o3d-2k5r r5 affordance: an unknown connector fails CLOSED', () => {
  // A link can outlive the connector that wrote it (a renamed plugin, a restored row), and "we have
  // never heard of this connector" is not a reason to believe its warehouse refuses duplicates.
  const decision = decideWmsPushReplay({ connector: 'warehouse-of-the-future', state: 'AMBIGUOUS_CREATE', ...AMBIGUOUS }, 'SO-1')
  assert.equal(decision.replayable, false)
  assert.equal(decision.replayable === false && decision.reason, 'create-not-repeatable')
})

test('o3d-2k5r r5 affordance: the Why column is derived from the evidence, not the state name', () => {
  // "Push failed" on an AMBIGUOUS_CREATE row is precisely wrong: nothing is known to have failed,
  // and the hazard is that the create SUCCEEDED and IMS never heard.
  assert.equal(describeBlockedWmsPush({ connector: 'acme-wms', state: 'AMBIGUOUS_CREATE', ...AMBIGUOUS }), 'Create outcome unknown')
  assert.equal(describeBlockedWmsPush({ connector: 'mintsoft', state: 'VALIDATION_FAILED', ...NOTHING_SENT }), 'Payload invalid')
  assert.equal(describeBlockedWmsPush({ connector: 'mintsoft', state: 'DEAD_LETTER', ...AMBIGUOUS }), 'Push failed')
  assert.equal(
    describeBlockedWmsPush({ connector: 'mintsoft', state: 'DEAD_LETTER', attempts: 5, dispatchedCallFloor: 5, externalOrderId: 'wms-9', pushedAt: null }),
    'Linked, unverified',
  )
})

test('o3d-2k5r r5 affordance: the MISSING_IN_WMS re-push takes the same connector contract', () => {
  // A lookup that came back empty is not proof the order is gone — it is the same lookup whose
  // answer is in doubt. Only the remote's own contract covers the case where it was wrong.
  const unsafe = decideWmsMissingRepush({ connector: 'acme-wms', reference: 'SO-1', createEligible: true })
  assert.equal(unsafe.repushable, false)
  assert.match(unsafe.repushable === false ? unsafe.guidance : '', /does not refuse a duplicate/)
  assert.match(unsafe.repushable === false ? unsafe.guidance : '', /second order under the same reference/)
  assert.deepEqual(decideWmsMissingRepush({ connector: 'mintsoft', reference: 'SO-1', createEligible: true }), { repushable: true })
  // Fails closed on a connector this build does not know, like every other reader of the policy.
  assert.equal(decideWmsMissingRepush({ connector: '', reference: 'SO-1', createEligible: true }).repushable, false)
})

// --- the ROW the client receives -------------------------------------------------------

test('o3d-2k5r r5 row: an unsafe-create park reaches the inbox with NO replay affordance and the guidance instead', async () => {
  // The finding, at the point it is observable: the client renders `replayable`, so if the row says
  // true the button is on screen whatever the action does. This is the row that used to get one.
  const { buildBlockedWmsPushRow } = await import('../lib/domain/wms/push-recovery-affordance.ts')
  const row = buildBlockedWmsPushRow({
    orderId: 'so-1',
    connector: 'acme-wms',
    state: 'AMBIGUOUS_CREATE',
    attempts: 1,
    dispatchedCallFloor: 1,
    externalOrderId: null,
    pushedAt: null,
    lastError: null,
    lastAttemptAt: new Date('2026-08-20T09:00:00.000Z'),
    order: { id: 'so-1', orderNumber: 'SO-1', externalOrderNumber: null },
  })
  assert.equal(row.replayable, false)
  assert.match(row.replayRefusal!, /not safe to repeat/)
  assert.equal(row.why, 'Create outcome unknown', 'and it is not called an ordinary push failure')
})

test('o3d-2k5r r5 row: the same park on Mintsoft keeps its button', async () => {
  const { buildBlockedWmsPushRow } = await import('../lib/domain/wms/push-recovery-affordance.ts')
  const row = buildBlockedWmsPushRow({
    orderId: 'so-1',
    connector: 'mintsoft',
    state: 'AMBIGUOUS_CREATE',
    attempts: 1,
    dispatchedCallFloor: 1,
    externalOrderId: null,
    pushedAt: null,
    lastError: null,
    lastAttemptAt: null,
    order: { id: 'so-1', orderNumber: 'SO-1', externalOrderNumber: null },
  })
  assert.equal(row.replayable, true)
  assert.equal(row.replayRefusal, null)
  assert.equal(row.lastAttemptAt, null)
})

test('o3d-2k5r r5 row: a MISSING_IN_WMS drift row carries the re-push affordance, other categories carry none', async () => {
  const { buildOrderReconcileDriftRow } = await import('../lib/domain/wms/push-recovery-affordance.ts')
  const base = {
    orderId: 'so-1',
    connector: 'acme-wms',
    detail: null,
    externalOrderNumber: 'WMS-1',
    lastSeenAt: new Date('2026-08-20T09:00:00.000Z'),
    order: { id: 'so-1', orderNumber: 'SO-1', externalOrderNumber: null },
    createEligible: true,
  }
  const missing = buildOrderReconcileDriftRow({ ...base, category: 'MISSING_IN_WMS' })
  assert.equal(missing.repushable, false)
  assert.match(missing.repushRefusal!, /does not refuse a duplicate/)

  assert.equal(buildOrderReconcileDriftRow({ ...base, connector: 'mintsoft', category: 'MISSING_IN_WMS' }).repushable, true)

  // NOT_PUSHED and ACTIVE_AFTER_CANCEL are resolved at the order or in the WMS — no control, and
  // therefore no refusal text either, or the row would explain the absence of a button that was
  // never offered for this category in the first place.
  for (const category of ['NOT_PUSHED', 'ACTIVE_AFTER_CANCEL']) {
    const row = buildOrderReconcileDriftRow({ ...base, connector: 'mintsoft', category })
    assert.equal(row.repushable, false, category)
    assert.equal(row.repushRefusal, null, category)
  }
})

// --- o3d-2k5r r6: the control cannot render for an order the sweep would not select --------

test('o3d-2k5r r6 row: an INELIGIBLE order gets no Re-push control, even on a replay-safe connector', async () => {
  // The affordance and the action have to refuse for the SAME reasons, or the operator gets a
  // button that always fails. `createEligible` is the shared create predicate's own verdict — the
  // where-clause `createCandidates` selects on, evaluated by the database — so a disabled warehouse
  // binding takes the button away instead of producing a click that resets the link, resolves the
  // finding and strands the order.
  //
  // Route: decideWmsMissingRepush -> connector policy passes (mintsoft) -> createEligible false ->
  // `not-create-eligible`.
  //
  // Mutation: default `createEligible` to true in decideWmsMissingRepush (or drop the branch) and
  // this fails on `repushable` — the row renders the control for an order nothing will ever push.
  const { buildOrderReconcileDriftRow, decideWmsMissingRepush } = await import('../lib/domain/wms/push-recovery-affordance.ts')
  const row = buildOrderReconcileDriftRow({
    orderId: 'so-1',
    connector: 'mintsoft',
    category: 'MISSING_IN_WMS',
    detail: null,
    externalOrderNumber: 'WMS-1',
    lastSeenAt: new Date('2026-08-20T09:00:00.000Z'),
    order: { id: 'so-1', orderNumber: 'SO-1', externalOrderNumber: null },
    createEligible: false,
  })
  assert.equal(row.repushable, false)
  assert.match(row.repushRefusal!, /ACTIVE binding/)
  assert.match(row.repushRefusal!, /SO-1/, 'and it names the order the operator has to go and fix')

  // The connector contract is still asked FIRST, so such a row says the duplicate thing rather
  // than the eligibility thing — the two refusals have different remedies.
  const unsafe = decideWmsMissingRepush({ connector: 'acme-wms', reference: 'SO-1', createEligible: false })
  assert.equal(unsafe.repushable, false)
  assert.equal(unsafe.repushable === false ? unsafe.reason : '', 'create-not-repeatable')
})

test('o3d-2k5r r6 wiring: the inbox feeds the row the DATABASE\'s eligibility verdict, not a default', async () => {
  // A shared rule nobody passes real evidence to is a shared rule that always says yes. This
  // asserts the one thing the pure test above cannot: that `loadOrderReconcileDrift` computes
  // eligibility with the shared query and hands it to the row builder.
  //
  // Route: loadOrderReconcileDrift -> wmsCreateEligibleOrderIds(activeConnector, missing ids) ->
  // buildOrderReconcileDriftRow({ ...row, createEligible }).
  //
  // Mutation: pass `createEligible: true` (or drop the query and default it) and this fails —
  // which is exactly how the previous round's fix looked complete while the affordance still
  // rendered for orders the sweep would never select.
  const { readFile } = await import('node:fs/promises')
  const source = await readFile(new URL('../app/actions/sync-exceptions.ts', import.meta.url), 'utf8')
  const start = source.indexOf('async function loadOrderReconcileDrift(')
  assert.notEqual(start, -1)
  const body = source.slice(start, source.indexOf('\n}\n', start))
  assert.match(body, /await wmsCreateEligibleOrderIds\(/)
  assert.match(body, /createEligible: eligible\.has\(row\.orderId\)/)
})

test('INBOX ROW: a withdrawn order whose cancel could not be confirmed says the order IS ours and to cancel it in the warehouse (PENDING_VERIFY at the budget, and DEAD_LETTER)', async () => {
  const { buildBlockedWmsPushRow } = await import('../lib/domain/wms/push-recovery-affordance.ts')
  const { WITHDRAWN_CANCEL_UNCONFIRMED_PREFIX } = await import('../lib/domain/wms/withdrawn-cancel-text.ts')
  for (const state of ['PENDING_VERIFY', 'DEAD_LETTER']) {
    const row = buildBlockedWmsPushRow({
      orderId: 'so-9', connector: 'mintsoft', state, attempts: 5, dispatchedCallFloor: 5, externalOrderId: 'M-7', pushedAt: new Date(),
      lastError: `${WITHDRAWN_CANCEL_UNCONFIRMED_PREFIX} the customer withdrew this order but the warehouse cancel could not be confirmed (timeout) — IMS will retry`,
      lastAttemptAt: new Date(), order: { id: 'so-9', orderNumber: 'SO-9', externalOrderNumber: null },
    })
    assert.equal(row.why, 'Withdrawn order: cancel not confirmed', state)
    assert.equal(row.replayable, false)
    assert.match(String(row.replayRefusal), /M-7 IS this order's own[^]*withdrew the order[^]*Cancel it in the warehouse/, state)
    assert.doesNotMatch(String(row.replayRefusal), /could not prove|not proved/, state)
  }
  // Control: the same state without the marker keeps the ownership wording.
  const plain = buildBlockedWmsPushRow({
    orderId: 'so-9', connector: 'mintsoft', state: 'PENDING_VERIFY', attempts: 5, dispatchedCallFloor: 5, externalOrderId: 'M-7', pushedAt: new Date(),
    lastError: 'unverified', lastAttemptAt: new Date(), order: { id: 'so-9', orderNumber: 'SO-9', externalOrderNumber: null },
  })
  assert.equal(plain.why, 'Warehouse order not proved to be ours')
})
