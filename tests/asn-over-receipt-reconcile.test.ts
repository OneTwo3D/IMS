import assert from 'node:assert/strict'
import test from 'node:test'
import { buildBookedInDryRun, reconcileBookedInQuantities, resolveManualReceiptPool } from '../lib/domain/wms/asn-reconciliation.ts'
import { reviewedTransferOverReceiptExcessQty, transferExcessSourceShortfall, transferLineInTransitAfterBooking, transferOverReceiptExcessQty } from '../lib/domain/wms/transfer-over-receipt.ts'

const pool = resolveManualReceiptPool({ lineQtyReceived: 0, lineReconciledAcrossAsns: 0, rowManualQtyBaseline: 0 })

test('o3d-hqvrp.119: the default clamps to the expected quantity (unchanged for transfers)', () => {
  const r = reconcileBookedInQuantities({ expectedQty: 10, currentReceivedQty: 12, manualReceiptPool: pool, lastProcessedReceivedQty: 0 })
  assert.equal(r.stockQtyToAdd, 10)
  assert.equal(r.newlyProcessedQty, 10)
})

test('o3d-hqvrp.119: an approved over-receipt receives the full booked quantity', () => {
  const r = reconcileBookedInQuantities({ expectedQty: 10, currentReceivedQty: 12, manualReceiptPool: pool, lastProcessedReceivedQty: 0, allowOverReceipt: true })
  assert.equal(r.stockQtyToAdd, 12)
  assert.equal(r.qtyReceived, 12)
  assert.equal(r.newlyProcessedQty, 12)
})

test('o3d-hqvrp.119: after the over-receipt is accounted a re-read books nothing more, and a further excess books only the difference', () => {
  const same = reconcileBookedInQuantities({ expectedQty: 10, currentReceivedQty: 12, manualReceiptPool: pool, lastProcessedReceivedQty: 12, allowOverReceipt: true })
  assert.equal(same.newlyProcessedQty, 0)
  const more = reconcileBookedInQuantities({ expectedQty: 10, currentReceivedQty: 13, manualReceiptPool: pool, lastProcessedReceivedQty: 12, allowOverReceipt: true })
  assert.equal(more.newlyProcessedQty, 1)
  assert.equal(more.stockQtyToAdd, 1)
})

function dry(overrides: { remote: number; last?: number; allowOverReceipt?: boolean }) {
  return buildBookedInDryRun({
    externalAsnId: 'A', generatedAt: new Date('2026-11-16T00:00:00Z'),
    lines: [{
      asnLineMapId: 'l', externalAsnLineId: 'x', sourceType: 'PURCHASE_ORDER_LINE', sourceLineId: 'p', productId: 'pr', sku: 's',
      expectedQty: 10, currentRemoteReceivedQty: overrides.remote, manualReceiptPool: pool, lastProcessedReceivedQty: overrides.last ?? 0,
      localLineExists: true, parentReceivable: true, allowOverReceipt: overrides.allowOverReceipt,
    }],
  })
}

test('o3d-hqvrp.119: the review shows the quantity approval will book', () => {
  const run = dry({ remote: 12, allowOverReceipt: true })
  assert.ok(run.warnings.includes('received_over_expected'))
  assert.equal(run.lines[0]!.stockQtyToAdd, 12)
  assert.equal(dry({ remote: 12 }).lines[0]!.stockQtyToAdd, 10, 'without the flag the review shows the clamp')
})

test('o3d-hqvrp.119: an over-receipt already accounted does not raise the warning again; a new excess does', () => {
  assert.equal(dry({ remote: 12, last: 12, allowOverReceipt: true }).warnings.includes('received_over_expected'), false)
  assert.equal(dry({ remote: 13, last: 12, allowOverReceipt: true }).warnings.includes('received_over_expected'), true)
})

test('transfer over-receipt: the excess is what is booked above the expected quantity, never more than the stock added', () => {
  assert.equal(transferOverReceiptExcessQty({ expectedQty: 10, currentReceivedQty: 15, lastProcessedReceivedQty: 0, stockQtyToAdd: 15 }), 5)
  assert.equal(transferOverReceiptExcessQty({ expectedQty: 10, currentReceivedQty: 10, lastProcessedReceivedQty: 0, stockQtyToAdd: 10 }), 0)
  // an earlier approved excess is not counted twice
  assert.equal(transferOverReceiptExcessQty({ expectedQty: 10, currentReceivedQty: 15, lastProcessedReceivedQty: 12, stockQtyToAdd: 3 }), 3)
  // manual receipts / snapshot credit absorb the ordinary part, so the excess is capped by the stock actually added
  assert.equal(transferOverReceiptExcessQty({ expectedQty: 10, currentReceivedQty: 15, lastProcessedReceivedQty: 0, stockQtyToAdd: 3 }), 3)
  assert.equal(transferOverReceiptExcessQty({ expectedQty: 10, currentReceivedQty: 8, lastProcessedReceivedQty: 0, stockQtyToAdd: 8 }), 0)
})

test('transfer over-receipt: the source must cover the excess in stock (net of reservations) and in cost layers', () => {
  const base = { sku: 'S', sourceWarehouseCode: 'SRC', requestedQty: 5, quantity: 8, reservedQty: 0, layerCoveredQty: 8 }
  assert.equal(transferExcessSourceShortfall(base), null)
  assert.match(transferExcessSourceShortfall({ ...base, quantity: 4 }) ?? '', /only 4 available/)
  assert.match(transferExcessSourceShortfall({ ...base, reservedQty: 4 }) ?? '', /only 4 available/)
  assert.match(transferExcessSourceShortfall({ ...base, layerCoveredQty: 2 }) ?? '', /covered by cost layers/)
  assert.match(transferExcessSourceShortfall({ ...base, quantity: null }) ?? '', /only 0 available/)
})

test('transfer over-receipt: the reviewed excess comes from the persisted review line, and an unknown line counts as none', () => {
  const lines = [{ asnLineMapId: 'a', currentRemoteReceivedQty: 17, expectedQty: 12, lastProcessedReceivedQty: 0 }, { asnLineMapId: 'b', currentRemoteReceivedQty: 17, expectedQty: 12, lastProcessedReceivedQty: 15 }]
  assert.equal(reviewedTransferOverReceiptExcessQty(lines, 'a'), 5)
  assert.equal(reviewedTransferOverReceiptExcessQty(lines, 'b'), 2)
  assert.equal(reviewedTransferOverReceiptExcessQty(lines, 'zzz'), 0)
  assert.equal(reviewedTransferOverReceiptExcessQty(null, 'a'), 0)
  assert.equal(reviewedTransferOverReceiptExcessQty([{ asnLineMapId: 'a', currentRemoteReceivedQty: 'x' }], 'a'), 0)
})

test('transfer over-receipt: units of the line still in transit after this booking are reported', () => {
  assert.equal(transferLineInTransitAfterBooking({ lineQty: 12, landedQty: 0, ordinaryStockQtyAdded: 12 }), 0)
  assert.equal(transferLineInTransitAfterBooking({ lineQty: 12, landedQty: 0, ordinaryStockQtyAdded: 8 }), 4)
  assert.equal(transferLineInTransitAfterBooking({ lineQty: 12, landedQty: 4, ordinaryStockQtyAdded: 8 }), 0)
})

test('transfer over-receipt: a snapshot-credited row is not counted twice in the in-transit measure (the qtyReceived-based figure would hide row B)', () => {
  // Line of 12 = row A 8 + row B 4. Row A was credited 8 by the dispatch snapshot (landed = 8); the warehouse books 11 on A.
  const reconciled = reconcileBookedInQuantities({ expectedQty: 8, currentReceivedQty: 11, manualReceiptPool: pool, lastProcessedReceivedQty: 0, qtyAccountedViaSnapshot: 8, qtyAccountedViaReceipt: 0, allowOverReceipt: true })
  assert.equal(reconciled.coveredBySnapshotQty, 8)
  assert.equal(reconciled.stockQtyToAdd, 3)
  const excess = transferOverReceiptExcessQty({ expectedQty: 8, currentReceivedQty: 11, lastProcessedReceivedQty: 0, stockQtyToAdd: reconciled.stockQtyToAdd })
  assert.equal(excess, 3)
  // WRONG measure (the one this replaces): qtyReceived counts the 8 snapshot-covered units a second time, so row B's 4 vanish.
  assert.equal(transferLineInTransitAfterBooking({ lineQty: 12, landedQty: 8, ordinaryStockQtyAdded: reconciled.qtyReceived - excess }), 0)
  // Right measure: the booking lands stockQtyToAdd - excess units, here none, so row B's 4 are still outstanding.
  assert.equal(transferLineInTransitAfterBooking({ lineQty: 12, landedQty: 8, ordinaryStockQtyAdded: reconciled.stockQtyToAdd - excess }), 4)
})
