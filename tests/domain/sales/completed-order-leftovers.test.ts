import test from 'node:test'
import assert from 'node:assert/strict'
import {
  completedOrderLeftoversIsEmpty,
  completedOrderStillHoldsUndispatched,
  planCompletedOrderLeftovers,
  wmsDraftDiscardRefusal,
} from '@/lib/domain/sales/completed-order-leftovers'

const alloc = (id: string, lineId: string, productId: string, warehouseId: string, qty: number) => ({ id, lineId, productId, warehouseId, qty })
const ship = (id: string, status: string, warehouseId: string, lines: Array<[string, string, number]>) => ({
  id, status, warehouseId, lines: lines.map(([lineId, productId, qty]) => ({ lineId, productId, qty })),
})

test('release plan: allocation above what shipped is released, never below the shipped quantity', () => {
  const plan = planCompletedOrderLeftovers({
    allocations: [alloc('a1', 'L1', 'P1', 'W1', 5)],
    shipments: [ship('s1', 'SHIPPED', 'W1', [['L1', 'P1', 3]])],
    link: null,
  })
  assert.equal(plan.releases.length, 1)
  assert.equal(plan.releases[0].releaseQty, '2')
  assert.equal(plan.releases[0].keepQty, '3')
})

test('release plan: fully shipped or over-shipped scopes release nothing; a scope is judged on its own', () => {
  const plan = planCompletedOrderLeftovers({
    allocations: [alloc('a1', 'L1', 'P1', 'W1', 3), alloc('a2', 'L1', 'P2', 'W2', 1)],
    shipments: [ship('s1', 'SHIPPED', 'W1', [['L1', 'P1', 3]]), ship('s2', 'SHIPPED', 'W2', [['L1', 'P2', 2]])],
    link: null,
  })
  assert.deepEqual(plan.releases, [])
  assert.equal(completedOrderLeftoversIsEmpty(plan), true)
})

test('release plan: a picking or packed shipment keeps its committed quantity and is reported as blocked, not touched', () => {
  const plan = planCompletedOrderLeftovers({
    allocations: [alloc('a1', 'L1', 'P1', 'W1', 5)],
    shipments: [ship('s1', 'PACKED', 'W1', [['L1', 'P1', 2]])],
    link: null,
  })
  assert.equal(plan.releases[0].releaseQty, '3')
  assert.deepEqual(plan.blockedShipments, [{ id: 's1', status: 'PACKED' }])
  assert.equal(plan.drafts.length, 0)
})

test('draft discard: only PENDING shipments are listed; a warehouse order or despatch refuses them', () => {
  const base = {
    allocations: [],
    shipments: [ship('d1', 'PENDING', 'W1', [['L1', 'P1', 2]]), ship('s1', 'SHIPPED', 'W1', [['L1', 'P1', 2]])],
  }
  const free = planCompletedOrderLeftovers({ ...base, link: null })
  assert.deepEqual(free.drafts.map((d) => d.id), ['d1'])
  assert.equal(free.draftRefusal, null)
  const pushed = planCompletedOrderLeftovers({
    ...base,
    link: { externalOrderId: 'X1', pushedAt: new Date(), cancelledAt: null, despatchSettledAt: null, despatchApplicationCount: 0 },
  })
  assert.match(pushed.draftRefusal ?? '', /sent to the warehouse/)
  const despatched = planCompletedOrderLeftovers({
    ...base,
    link: { externalOrderId: null, pushedAt: null, cancelledAt: null, despatchSettledAt: null, despatchApplicationCount: 1 },
  })
  assert.match(despatched.draftRefusal ?? '', /despatch/)
})

test('wms refusal: a link that never created a warehouse order, or one that was cancelled there, does not block', () => {
  assert.equal(wmsDraftDiscardRefusal({ externalOrderId: null, pushedAt: null, cancelledAt: null, despatchSettledAt: null, despatchApplicationCount: 0 }), null)
  assert.equal(wmsDraftDiscardRefusal({ externalOrderId: 'X', pushedAt: new Date(), cancelledAt: new Date(), despatchSettledAt: null, despatchApplicationCount: 0 }), null)
})

test('the wait rule and the release rule agree: after the planned release and draft discard nothing is left to wait on', () => {
  const allocations = [alloc('a1', 'L1', 'P1', 'W1', 5)]
  const shipments = [ship('s1', 'SHIPPED', 'W1', [['L1', 'P1', 3]]), ship('d1', 'PENDING', 'W1', [['L1', 'P1', 2]])]
  assert.equal(completedOrderStillHoldsUndispatched(allocations, shipments), true)
  const plan = planCompletedOrderLeftovers({ allocations, shipments, link: null })
  const after = plan.releases.map((r) => ({ ...alloc(r.allocationId, r.lineId, r.productId, r.warehouseId, Number(r.keepQty)) }))
  const remaining = shipments.filter((s) => s.status !== 'PENDING')
  assert.equal(completedOrderStillHoldsUndispatched(after, remaining), false)
})
