import test from 'node:test'
import assert from 'node:assert/strict'
import {
  completedOrderLeftoverPlanFingerprint,
  completedOrderLeftoversIsEmpty,
  completedOrderStillHoldsUndispatched,
  planCompletedOrderLeftovers,
} from '@/lib/domain/sales/completed-order-leftovers'
import { planUnshippedTrim } from '@/lib/domain/sales/refund-unshipped-trim-plan'
import { Prisma } from '@/app/generated/prisma/client'
import { assessWarehouseOrderFinished, type NoRefundCloseWmsLink } from '@/lib/domain/sales/no-refund-close'

const alloc = (id: string, lineId: string, productId: string, warehouseId: string, qty: number) => ({ id, lineId, productId, warehouseId, qty })
const ship = (id: string, status: string, warehouseId: string, lines: Array<[string, string, number]>) => ({
  id, status, warehouseId, lines: lines.map(([lineId, productId, qty]) => ({ lineId, productId, qty })),
})

/** The shared trim's steps for these rows (no demand), exactly as the loader gets them: one SIMPLE requirement per (line, product). */
function stepsFor(allocations: Array<ReturnType<typeof alloc>>, shipments: Array<ReturnType<typeof ship>>) {
  const lineIds = [...new Set(allocations.map((a) => a.lineId))]
  return planUnshippedTrim({
    lines: lineIds.map((id) => ({ id, qty: 0, requirements: [...new Set(allocations.filter((a) => a.lineId === id).map((a) => a.productId))].map((productId) => ({ productId, factor: new Prisma.Decimal(1) })) })),
    rows: allocations,
    committed: shipments.filter((s) => s.status !== 'PENDING').flatMap((s) => s.lines.map((l) => ({ ...l, warehouseId: s.warehouseId }))),
    refundedByLine: new Map(),
    noDemand: true,
    perRowFloor: true,
  })
}

test('release plan: allocation above what shipped is released, never below the shipped quantity', () => {
  const allocations = [alloc('a1', 'L1', 'P1', 'W1', 5)]
  const shipments = [ship('s1', 'SHIPPED', 'W1', [['L1', 'P1', 3]])]
  const plan = planCompletedOrderLeftovers({ allocations, shipments, trimSteps: stepsFor(allocations, shipments), warehouseRefusal: null })
  assert.equal(plan.releases.length, 1)
  assert.equal(plan.releases[0].releaseQty, '2')
  assert.equal(plan.releases[0].keepQty, '3')
})

test('release plan: per row, with no pooling across warehouses and no recipe reading: an over-shipped sibling row never hides a scope that still holds units', () => {
  const allocations = [alloc('a1', 'L1', 'P1', 'W1', 4), alloc('a2', 'L1', 'P1', 'W2', 1), alloc('a3', 'L1', 'PX', 'W3', 2)]
  const shipments = [ship('s1', 'SHIPPED', 'W1', [['L1', 'P1', 2]]), ship('s2', 'SHIPPED', 'W2', [['L1', 'P1', 3]])]
  const plan = planCompletedOrderLeftovers({ allocations, shipments, trimSteps: stepsFor(allocations, shipments), warehouseRefusal: null })
  assert.deepEqual(plan.releases.map((r) => [r.allocationId, r.releaseQty, r.keepQty]), [['a1', '2', '2'], ['a3', '2', '0']])
  const after = [alloc('a1', 'L1', 'P1', 'W1', 2), alloc('a2', 'L1', 'P1', 'W2', 1)]
  assert.equal(completedOrderStillHoldsUndispatched(after, shipments), false, 'the wait rule agrees: nothing left once the plan ran')
})

test('release plan: fully shipped or over-shipped scopes release nothing; a scope is judged on its own', () => {
  const allocations = [alloc('a1', 'L1', 'P1', 'W1', 3), alloc('a2', 'L1', 'P2', 'W2', 1)]
  const shipments = [ship('s1', 'SHIPPED', 'W1', [['L1', 'P1', 3]]), ship('s2', 'SHIPPED', 'W2', [['L1', 'P2', 2]])]
  const plan = planCompletedOrderLeftovers({ allocations, shipments, trimSteps: stepsFor(allocations, shipments), warehouseRefusal: null })
  assert.deepEqual(plan.releases, [])
  assert.equal(completedOrderLeftoversIsEmpty(plan), true)
})

test('release plan: a picking or packed shipment keeps its committed quantity and is reported as blocked, not touched', () => {
  const allocations = [alloc('a1', 'L1', 'P1', 'W1', 5)]
  const shipments = [ship('s1', 'PACKED', 'W1', [['L1', 'P1', 2]])]
  const plan = planCompletedOrderLeftovers({ allocations, shipments, trimSteps: stepsFor(allocations, shipments), warehouseRefusal: null })
  assert.equal(plan.releases[0].releaseQty, '3')
  assert.deepEqual(plan.blockedShipments, [{ id: 's1', status: 'PACKED' }])
  assert.equal(plan.drafts.length, 0)
})

test('draft discard: only PENDING shipments are listed, and the warehouse refusal is carried through for the whole plan', () => {
  const base = {
    allocations: [alloc('a1', 'L1', 'P1', 'W1', 5)],
    shipments: [ship('d1', 'PENDING', 'W1', [['L1', 'P1', 2]]), ship('s1', 'SHIPPED', 'W1', [['L1', 'P1', 3]])],
  }
  const trimSteps = stepsFor(base.allocations, base.shipments)
  const free = planCompletedOrderLeftovers({ ...base, trimSteps, warehouseRefusal: null })
  assert.deepEqual(free.drafts.map((d) => d.id), ['d1'])
  assert.equal(free.warehouseRefusal, null)
  const refused = planCompletedOrderLeftovers({ ...base, trimSteps, warehouseRefusal: 'The warehouse could still pick goods' })
  assert.equal(refused.warehouseRefusal, 'The warehouse could still pick goods')
})

const link = (over: Partial<NoRefundCloseWmsLink>): NoRefundCloseWmsLink => ({
  state: 'SYNCED', externalOrderId: 'X1', dispatchedCallFloor: 1, pushedAt: new Date(), despatchSettledAt: null, scopeOpen: false, sentScopeDespatched: false, ...over,
})

test('warehouse predicate: a despatched SYNCED / MERGED order, a cancelled one and one that never sent anything are finished', () => {
  assert.equal(assessWarehouseOrderFinished(link({ sentScopeDespatched: true, despatchSettledAt: new Date() })).eligible, true)
  assert.equal(assessWarehouseOrderFinished(link({ state: 'MERGED', sentScopeDespatched: true })).eligible, true)
  assert.equal(assessWarehouseOrderFinished(link({ state: 'CANCELLED' })).eligible, true)
  assert.equal(assessWarehouseOrderFinished(link({ state: 'VALIDATION_FAILED', externalOrderId: null, pushedAt: null, dispatchedCallFloor: 0 })).eligible, true)
})

test('warehouse predicate: every state that may still pick goods refuses', () => {
  for (const state of ['PENDING_CREATE', 'PENDING_VERIFY', 'PENDING_CANCEL', 'AMBIGUOUS_CREATE', 'HELD']) {
    assert.equal(assessWarehouseOrderFinished(link({ state })).eligible, false, state)
  }
  assert.equal(assessWarehouseOrderFinished(link({ state: 'SYNCED' })).eligible, false, 'synced and undespatched')
  assert.equal(assessWarehouseOrderFinished(link({ sentScopeDespatched: true, scopeOpen: true })).eligible, false, 'scope changed after the despatch')
  assert.equal(assessWarehouseOrderFinished(link({ state: 'DEAD_LETTER' })).eligible, false, 'dead-lettered with an order that may exist')
  assert.equal(assessWarehouseOrderFinished(link({ state: 'VALIDATION_FAILED', externalOrderId: null, pushedAt: null, dispatchedCallFloor: 2 })).eligible, false, 'a create may have been dispatched')
  const refused = assessWarehouseOrderFinished(link({}), 'try again here')
  assert.ok(!refused.eligible && /try again here/.test(refused.reason))
})

test('the wait rule and the release rule agree: after the planned release and draft discard nothing is left to wait on', () => {
  const allocations = [alloc('a1', 'L1', 'P1', 'W1', 5)]
  const shipments = [ship('s1', 'SHIPPED', 'W1', [['L1', 'P1', 3]]), ship('d1', 'PENDING', 'W1', [['L1', 'P1', 2]])]
  assert.equal(completedOrderStillHoldsUndispatched(allocations, shipments), true)
  const plan = planCompletedOrderLeftovers({ allocations, shipments, trimSteps: stepsFor(allocations, shipments), warehouseRefusal: null })
  const after = plan.releases.map((r) => ({ ...alloc(r.allocationId, r.lineId, r.productId, r.warehouseId, Number(r.keepQty)) }))
  const remaining = shipments.filter((s) => s.status !== 'PENDING')
  assert.equal(completedOrderStillHoldsUndispatched(after, remaining), false)
})

test('plan fingerprint: stable for the same plan whatever the row order, and changes when a draft, a release or a kept shipment changes', () => {
  const base = {
    allocations: [alloc('a1', 'L1', 'P1', 'W1', 5), alloc('a2', 'L2', 'P2', 'W1', 2)],
    shipments: [ship('s1', 'SHIPPED', 'W1', [['L1', 'P1', 2]]), ship('s2', 'PENDING', 'W1', [['L1', 'P1', 2]]), ship('s3', 'PACKED', 'W1', [['L2', 'P2', 1]])],
    warehouseRefusal: null,
  }
  const fp = (input: typeof base) => completedOrderLeftoverPlanFingerprint(planCompletedOrderLeftovers({ ...input, trimSteps: stepsFor(input.allocations, input.shipments) }))
  const reference = fp(base)
  assert.match(reference, /^[0-9a-f]{64}$/)
  assert.equal(fp({ ...base, allocations: [...base.allocations].reverse(), shipments: [...base.shipments].reverse() }), reference, 'row order does not matter')
  assert.equal(fp({ ...base, warehouseRefusal: 'x' as never }), reference, 'the live warehouse refusal is not part of the plan identity')
  // A packed shipment reopened for repack becomes a draft: it was listed as kept, it would now be deleted.
  assert.notEqual(fp({ ...base, shipments: base.shipments.map((s) => (s.id === 's3' ? { ...s, status: 'PENDING' } : s)) }), reference)
  // A different release quantity.
  assert.notEqual(fp({ ...base, allocations: [alloc('a1', 'L1', 'P1', 'W1', 4), base.allocations[1]] }), reference)
  // A draft's tracking number changes what the operator is told to cancel.
  assert.notEqual(fp({ ...base, shipments: base.shipments.map((s) => (s.id === 's2' ? { ...s, trackingNumber: 'T1' } : s)) }), reference)
})
