import assert from 'node:assert/strict'
import test from 'node:test'

import { Prisma } from '@/app/generated/prisma/client'
import type { CostLayerSnapshotEntry } from '@/lib/cost-layer-snapshots'
import {
  a2PostedBasisForShipment,
  lateCostTransitTotal,
  parseLateCostShares,
  splitShipmentCogsForLateCost,
  transitSharesByPurchaseOrder,
} from '@/lib/domain/accounting/group-b-late-cost-transit'

const base = { cogs: 36, transit: 6, a2PostedBasis: null, costedOnShipment: false, transitAccountMapped: true }
const show = (input: Parameters<typeof splitShipmentCogsForLateCost>[0]) => {
  const split = splitShipmentCogsForLateCost(input)
  return { relief: split.relief.toString(), transit: split.transit.toString(), inventoryRestore: split.inventoryRestore.toString() }
}

test('A2 posted the old cost (or the basis cannot be resolved): relief at the old cost, the share to Transit', () => {
  assert.deepEqual(show(base), { relief: '30', transit: '6', inventoryRestore: '0' })
  assert.deepEqual(show({ ...base, a2PostedBasis: 30 }), { relief: '30', transit: '6', inventoryRestore: '0' })
})

test('A2 valued the units at the revalued cost: Group B relieves what A2 debited and puts the over-relief back in Inventory', () => {
  assert.deepEqual(show({ ...base, a2PostedBasis: 36 }), { relief: '36', transit: '6', inventoryRestore: '6' })
})

test('A2 valued part of the units at the revalued cost (several passes): only that part is put back', () => {
  assert.deepEqual(show({ ...base, a2PostedBasis: 33 }), { relief: '33', transit: '6', inventoryRestore: '3' })
})

test('the give-back never exceeds the late cost (a basis sliced from other pins cannot move more)', () => {
  assert.deepEqual(show({ cogs: 60, transit: 10, a2PostedBasis: 100, costedOnShipment: false, transitAccountMapped: true }), { relief: '60', transit: '10', inventoryRestore: '10' })
  assert.deepEqual(show({ cogs: 60, transit: 10, a2PostedBasis: 20, costedOnShipment: false, transitAccountMapped: true }), { relief: '50', transit: '10', inventoryRestore: '0' })
  assert.deepEqual(show({ cogs: 40, transit: -10, a2PostedBasis: 80, costedOnShipment: false, transitAccountMapped: true }), { relief: '50', transit: '-10', inventoryRestore: '0' })
  assert.deepEqual(show({ cogs: 40, transit: -10, a2PostedBasis: 5, costedOnShipment: false, transitAccountMapped: true }), { relief: '40', transit: '-10', inventoryRestore: '-10' })
})

test('costed straight from Inventory: relief at the old cost whatever the basis says', () => {
  assert.deepEqual(show({ ...base, costedOnShipment: true, a2PostedBasis: 36 }), { relief: '30', transit: '6', inventoryRestore: '0' })
})

test('a decrease debits Transit', () => {
  assert.deepEqual(show({ ...base, cogs: 24, transit: -6 }), { relief: '30', transit: '-6', inventoryRestore: '0' })
})

test('nothing recorded, no Transit account, or a split that would relieve a negative amount: the journal is unchanged', () => {
  const unchanged = { relief: '36', transit: '0', inventoryRestore: '0' }
  assert.deepEqual(show({ ...base, transit: null }), unchanged)
  assert.deepEqual(show({ ...base, transit: 0 }), unchanged)
  assert.deepEqual(show({ ...base, transitAccountMapped: false }), unchanged)
  assert.deepEqual(show({ ...base, transit: 40 }), unchanged)
})

test('every split balances: DR COGS + DR Inventory = CR relief + CR Transit', () => {
  for (const input of [base, { ...base, a2PostedBasis: 36 }, { ...base, a2PostedBasis: 33 }, { ...base, costedOnShipment: true }, { ...base, cogs: 24, transit: -6 }]) {
    const split = splitShipmentCogsForLateCost(input)
    assert.equal(split.relief.add(split.transit).toString(), String(input.cogs + Number(split.inventoryRestore)))
  }
})

const entry = (qty: number, unit: number, posted?: number, extra: Partial<CostLayerSnapshotEntry> = {}): CostLayerSnapshotEntry => ({
  costLayerId: 'L1', qty: String(qty), unitCostBase: String(unit), ...(posted !== undefined ? { postedUnitCostBase: String(posted) } : {}), ...extra,
})
const alloc = [{ id: 'a1', lineId: 'l1', productId: 'p1', warehouseId: 'w1' }]
const lines = (qty: number) => [{ lineId: 'l1', productId: 'p1', qty }]

test('a2 basis: a pin posted at the old cost and units A2 recorded later at the revalued cost add up to what A2 debited', () => {
  // 6 pinned at 10 (the layer is now 11), then 4 recorded from the shipment at 11: 60 + 44.
  const availability = new Map([['a1', [entry(6, 11, 10), entry(4, 11, 11, { source: 'shipment' })]]])
  const basis = a2PostedBasisForShipment({ warehouseId: 'w1', lines: lines(10), allocations: alloc, availability })
  assert.equal(basis?.toString(), '104')
  assert.equal(availability.get('a1')?.length ?? 0, 0, 'the entries are consumed')
})

test('a2 basis: a later shipment of the same order starts after the earlier one', () => {
  const availability = new Map([['a1', [entry(3, 12, 10), entry(3, 12, 12)]]])
  assert.equal(a2PostedBasisForShipment({ warehouseId: 'w1', lines: lines(3), allocations: alloc, availability })?.toString(), '30')
  assert.equal(a2PostedBasisForShipment({ warehouseId: 'w1', lines: lines(3), allocations: alloc, availability })?.toString(), '36')
})

test('a2 basis: null when an entry has no recorded posted cost (it can only be valued at a pin a revaluation rewrote)', () => {
  const availability = new Map([['a1', [entry(10, 11)]]])
  assert.equal(a2PostedBasisForShipment({ warehouseId: 'w1', lines: lines(10), allocations: alloc, availability }), null)
})

test('a2 basis: null when the rows cannot cover the shipment (A2 has not recorded all its units)', () => {
  const availability = new Map([['a1', [entry(4, 11, 10)]]])
  assert.equal(a2PostedBasisForShipment({ warehouseId: 'w1', lines: lines(10), allocations: alloc, availability }), null)
})

test('a2 basis: rows of another line or warehouse are not drawn on', () => {
  const availability = new Map([['a1', [entry(10, 11, 10)]]])
  assert.equal(a2PostedBasisForShipment({ warehouseId: 'w2', lines: lines(10), allocations: alloc, availability }), null)
})

test('shares: parsed leniently, totalled, and split per funding purchase order to the penny', () => {
  const shares = parseLateCostShares([
    { costLayerId: 'L1', purchaseOrderId: 'po1', amount: 1.005 }, { costLayerId: 'L2', purchaseOrderId: 'po1', amount: 1.005 },
    { costLayerId: 'L3', purchaseOrderId: 'po2', amount: 2 }, { nonsense: true }, null,
  ])
  assert.equal(shares.length, 3)
  const total = lateCostTransitTotal(shares)
  assert.equal(total.toString(), '4.01')
  const parts = transitSharesByPurchaseOrder(shares, new Prisma.Decimal('4.01'))
  assert.equal(parts.reduce((sum, part) => sum.add(part.amount), new Prisma.Decimal(0)).toString(), '4.01')
  assert.deepEqual(parts.map((part) => part.purchaseOrderId), ['po1', 'po2'])
  assert.deepEqual(parseLateCostShares('x'), [])
})
