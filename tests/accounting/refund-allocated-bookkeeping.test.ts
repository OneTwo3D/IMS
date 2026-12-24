import assert from 'node:assert/strict'
import test from 'node:test'

import { Prisma } from '@/app/generated/prisma/client'

import { cappedRelievedQty, reduceSnapshotTailByQty, refundRelievedQtyByAllocation, splitSnapshotByRefunds, unaccountedAllocationQty } from '@/lib/cost-layer-snapshots'
import { evaluateAccountingInvariantRows } from '@/lib/domain/accounting/invariants'
import { planAccountedRecordCarryOver } from '@/lib/domain/sales/allocation-service'

const pin = (costLayerId: string, qty: number, unitCostBase: number) => ({ costLayerId, qty: String(qty), unitCostBase: String(unitCostBase) })

test('the units refunds relieved are summed per allocation row, from allocation entries only', () => {
  const relieved = refundRelievedQtyByAllocation([
    { costLayerSnapshot: [{ ...pin('l1', 1, 4), source: 'allocation', orderAllocationId: 'a1' }, { ...pin('l1', 3, 4), source: 'shipment', shipmentLineId: 's1' }] },
    { costLayerSnapshot: [{ ...pin('l2', 2, 6), source: 'allocation', orderAllocationId: 'a1' }, { ...pin('l2', 1, 6), source: 'allocation', orderAllocationId: 'a2' }] },
    { costLayerSnapshot: null },
  ])
  assert.deepEqual([...relieved].map(([id, qty]) => [id, qty.toNumber()]), [['a1', 3], ['a2', 1]])
})

test('relieved units count against a row only up to what it pins', () => {
  assert.equal(cappedRelievedQty([pin('l1', 2, 4)], 5).toNumber(), 2)
  assert.equal(cappedRelievedQty([], 5).toNumber(), 0)
  assert.equal(cappedRelievedQty([pin('l1', 2, 4)], undefined).toNumber(), 0)
})

test('a row that grew after a refund owes the grown units: the relieved pin is not one of them', () => {
  // 5 pinned, 2 refunded (row 3), grown to 5: the 2 added units are not recorded yet.
  const snapshot = [pin('l1', 5, 4)]
  assert.equal(unaccountedAllocationQty({ allocatedQty: 5, snapshot, shippedQty: 0 }).toNumber(), 0)
  assert.equal(unaccountedAllocationQty({ allocatedQty: 5, snapshot, shippedQty: 0, relievedQty: 2 }).toNumber(), 2)
})

test('units that will never ship come off the newest pins', () => {
  const rest = reduceSnapshotTailByQty([pin('l1', 3, 4), pin('l2', 2, 6)], 3)
  assert.deepEqual(rest.map((entry) => [entry.costLayerId, Number(entry.qty)]), [['l1', 2]])
})

test('a finished, refunded order with Allocated Inventory still open is reported, and only then', () => {
  const findings = (over: Record<string, unknown>) => evaluateAccountingInvariantRows({
    salesOrders: [], postedShipments: [], syncLogs: [], unresolvedAllocationBasisRefunds: [], reversalNeverRecordedRefunds: [],
    finishedRefundedAllocations: [{
      id: 'so-1', orderNumber: 'SO-1', externalOrderNumber: null, status: 'SHIPPED', inventoryAllocatedDate: new Date(),
      allocationBatchAmount: '20', allocationDebitStanding: 'CONFIRMED_POSTED', allocationReversalAmount: '4',
      revenueDeferralUnwoundAmount: null, revenueDeferralUnwindOwedAt: null,
      shipments: [{ status: 'SHIPPED', shipmentJournalDate: new Date() }], refunds: [{ accountingRetryRequired: false }],
      allocationShipmentRelief: [{ allocatedReliefAmount: '12' }], allocationRefundRelief: [{ allocatedReliefAmount: null }], ...over,
    } as never],
  }).filter((finding) => finding.code === 'allocated_inventory_refunded_order_open')

  assert.deepEqual(findings({}).map((finding) => [finding.severity, (finding.details as { openAllocated: number }).openAllocated]), [['warning', 4]])
  assert.equal(findings({ allocationRefundRelief: [{ allocatedReliefAmount: '4' }] }).length, 0, 'closed')
  assert.equal(findings({ allocationRefundRelief: [{ allocatedReliefAmount: '8' }] }).length, 1, 'over-relieved')
  assert.equal(findings({ status: 'ALLOCATED' }).length, 0, 'still to ship')
  assert.equal(findings({ allocationDebitStanding: 'NOT_POSTED' }).length, 0, 'no debit reached the ledger')
  assert.equal(findings({ shipments: [{ status: 'SHIPPED', shipmentJournalDate: null }] }).length, 0, 'a dispatch not yet journaled')
  assert.equal(findings({ refunds: [{ accountingRetryRequired: true }] }).length, 0, 'an unresolved refund')
})

test('carry-over after a refund: a kept row holds its relieved pins, a dropped row lets the newest go with no reversal', () => {
  const posted = (costLayerId: string, qty: number, unit: number) => ({ ...pin(costLayerId, qty, unit), postedUnitCostBase: String(unit) })
  const row = (id: string, warehouseId: string, snapshot: unknown[]) => ({ id, lineId: 'line', productId: 'p', warehouseId, costLayerSnapshot: snapshot as never })
  const existing = [row('a1', 'w1', [posted('l1', 3, 4)]), row('a2', 'w2', [posted('l1', 1, 4), posted('l2', 2, 6)])]
  // One unit of w2 was refunded (its newest, at 6); the re-allocation drops w2 and keeps w1 at 3.
  const { records, orphaned } = planAccountedRecordCarryOver(existing, [{ lineId: 'line', productId: 'p', warehouseId: 'w1', qty: new Prisma.Decimal(3) }], new Map([['a2', [{ ...pin('l2', 1, 6) }]]]))
  assert.deepEqual(orphaned.map((entry) => [entry.costLayerId, Number(entry.qty)]), [['l1', 1], ['l2', 1]])
  assert.equal([...records.values()].find((record) => record.write)?.write ?? null, null, 'the kept row is left as it was')

  // With one unit of w1 refunded as well, its 3 pins stay although the row now holds 2.
  const kept = planAccountedRecordCarryOver([existing[0]!], [{ lineId: 'line', productId: 'p', warehouseId: 'w1', qty: new Prisma.Decimal(2) }], new Map([['a1', [pin('l1', 1, 4)]]]))
  assert.deepEqual(kept.orphaned, [])
})

test('a refund is netted against its own layer, newest pin first, and only then by quantity from the newest', () => {
  const units = (entries: Array<{ costLayerId: string; qty?: unknown }>) => entries.map((entry) => [entry.costLayerId, Number(entry.qty)])
  const pins = [pin('l1', 3, 4), pin('l2', 2, 6), pin('l1', 1, 4)]
  assert.deepEqual(units(splitSnapshotByRefunds(pins, [pin('l2', 1, 6)]).rest), [['l1', 3], ['l2', 1], ['l1', 1]])
  assert.deepEqual(units(splitSnapshotByRefunds(pins, [pin('l1', 2, 4)]).rest), [['l1', 2], ['l2', 2]])
  const unknown = splitSnapshotByRefunds(pins, [pin('gone', 2, 9), pin('l2', 1, 6)])
  assert.deepEqual([units(unknown.rest), units(unknown.relieved)], [[['l1', 3]], [['l2', 2], ['l1', 1]]])
})

test('carry-over nets the layer the refund named, on a dropped row and on a shrunk one', () => {
  const posted = (costLayerId: string, qty: number, unit: number) => ({ ...pin(costLayerId, qty, unit), postedUnitCostBase: String(unit) })
  const scope = { lineId: 'line', productId: 'p', warehouseId: 'w1' }
  const row = (snapshot: unknown[]) => ({ id: 'a1', ...scope, costLayerSnapshot: snapshot as never })
  const relieved = new Map([['a1', [pin('l2', 1, 6)]]])
  const value = (entries: Array<{ qty?: unknown; postedUnitCostBase?: unknown }>) => entries.reduce((sum, entry) => sum + Number(entry.qty) * Number(entry.postedUnitCostBase), 0)

  const dropped = planAccountedRecordCarryOver([row([posted('l1', 3, 4), posted('l2', 2, 6), posted('l1', 1, 4)])], [], relieved)
  assert.equal(value(dropped.orphaned), 3 * 4 + 6 + 4, 'one unit at 6 left with its refund, not the newest pin')

  // 5 pinned, 1 refunded (row 4), 3 units then leave the row: 1 un-relieved unit stays, at 4, and the refunded pin with it.
  const shrunk = planAccountedRecordCarryOver([row([posted('l1', 3, 4), posted('l2', 2, 6)])], [{ ...scope, qty: new Prisma.Decimal(1) }], relieved)
  assert.equal(value(shrunk.orphaned), 2 * 4 + 6)
  const [kept] = [...shrunk.records.values()]
  assert.deepEqual([value(kept!.entries), kept!.amount], [4 + 6, 10])
})
