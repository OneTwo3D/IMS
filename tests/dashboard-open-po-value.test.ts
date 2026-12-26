import assert from 'node:assert/strict'
import test from 'node:test'

import { outstandingPoValueBase as valueBase } from '@/lib/domain/purchasing/outstanding-po-value'
import { resolvePurchaseOrderLineLandedQty, resolvePurchaseOrderLineOutstandingQty } from '@/lib/domain/inventory/po-line-landed-quantity'
import { INCOMING_PO_STATUSES } from '@/lib/domain/inventory/po-status-sets'

// o3d-1di: the 'Open POs' KPI must value only the OUTSTANDING (not-yet-received) portion of each
// committed PO, and must use the canonical committed-incoming population (SHIPPED in, RFQ_SENT out).

type Line = { qty: unknown; qtyReceived: unknown; unitCostBase: unknown; booked?: number; absorbed?: number }

function outstandingPoValueBase(pos: Array<{ subtotalBase?: unknown; status?: string; lines: Line[] }>): number {
  let n = 0
  const byId = new Map()
  const withIds = pos.map((po) => ({
    subtotalBase: po.subtotalBase,
    lines: po.lines.map((l) => {
      const id = `l${n++}`
      const landed = resolvePurchaseOrderLineLandedQty({
        poLineId: id, qtyReceived: l.qtyReceived as number,
        wmsAsnLines: [{ qtyAccountedViaSnapshot: l.booked ?? 0, qtyAccountedViaReceipt: l.absorbed ?? 0 }],
      })
      byId.set(id, resolvePurchaseOrderLineOutstandingQty({ qty: l.qty as number, qtyReopened: 0, qtyReplaced: 0, qtyClosedShort: 0, qtyClosedBilled: 0, landed, poStatus: po.status ?? 'PO_SENT' }))
      return { id, qty: l.qty, unitCostBase: l.unitCostBase }
    }),
  }))
  return valueBase(withIds, byId)
}

test('units booked in by the warehouse stock sync are no longer valued as still to come', () => {
  const value = (line: Partial<Line>, status?: string) => outstandingPoValueBase([{ status, lines: [{ qty: 10, qtyReceived: 0, unitCostBase: 5, ...line }] }])
  // Before this rule each of these read qty - qtyReceived: 50, 30, 30.
  assert.equal(value({ booked: 4 }), 30, 'sync-booked')
  assert.equal(value({ qtyReceived: 4, booked: 4, absorbed: 2 }), 20, 'partly folded into qtyReceived: landed 6')
  assert.equal(value({ qtyReceived: 4, booked: 4, absorbed: 4 }), 30, 'wholly folded in: unchanged')
  assert.equal(value({ qtyReceived: 12 }), 0, 'over-received: unchanged')
  for (const status of ['CLOSED', 'CANCELLED']) assert.equal(value({ booked: 4 }, status), 0, status)
})

test('outstandingPoValueBase values only the un-received line qty', () => {
  // qty 10, received 0 @ £5 => £50 outstanding
  assert.equal(
    outstandingPoValueBase([{ lines: [{ qty: 10, qtyReceived: 0, unitCostBase: 5 }] }]),
    50,
  )
})

test('a partially-received PO contributes only the remaining qty', () => {
  // qty 10, received 8 @ £5 => remaining 2 => £10
  assert.equal(
    outstandingPoValueBase([{ lines: [{ qty: 10, qtyReceived: 8, unitCostBase: 5 }] }]),
    10,
  )
})

test('a fully- or over-received line contributes nothing (floored at 0)', () => {
  assert.equal(
    outstandingPoValueBase([{ lines: [{ qty: 10, qtyReceived: 10, unitCostBase: 5 }] }]),
    0,
  )
  assert.equal(
    outstandingPoValueBase([{ lines: [{ qty: 10, qtyReceived: 12, unitCostBase: 5 }] }]),
    0,
  )
})

test('sums across multiple lines and POs; Decimal-like string inputs coerce', () => {
  const value = outstandingPoValueBase([
    { lines: [
      { qty: '10', qtyReceived: '3', unitCostBase: '2.5' }, // remaining 7 * 2.5 = 17.5
      { qty: '4', qtyReceived: '4', unitCostBase: '9' },    // 0
    ] },
    { lines: [{ qty: '6', qtyReceived: '0', unitCostBase: '1.5' }] }, // 9
  ])
  assert.equal(value, 26.5)
})

test('empty input is zero', () => {
  assert.equal(outstandingPoValueBase([]), 0)
})

test('an order-level header discount uses net subtotalBase, scaled by the outstanding fraction (o3d-1di)', () => {
  // qty 10 received 0 @ £10 => gross 100, fully outstanding; header discount reduced net goods to
  // subtotalBase £50 => 50 * (100/100) = £50. (subtotalBase already reflects the discount, in net base.)
  assert.equal(
    outstandingPoValueBase([
      { subtotalBase: 50, lines: [{ qty: 10, qtyReceived: 0, unitCostBase: 10 }] },
    ]),
    50,
  )
})

test('net subtotalBase is scaled by only the outstanding fraction on a partially-received PO', () => {
  // qty 10 received 5 @ £10 => gross 100, outstanding 50 => fraction 0.5; net subtotalBase £50
  // => 50 * 0.5 = £25
  assert.equal(
    outstandingPoValueBase([
      { subtotalBase: 50, lines: [{ qty: 10, qtyReceived: 5, unitCostBase: 10 }] },
    ]),
    25,
  )
})

test('subtotalBase is already base currency and net of VAT — no FX/VAT reconstruction', () => {
  // A foreign PO: subtotalBase £30 (net base), qty 10 @ £5 gross 50 all outstanding => 30 * 1 = £30.
  assert.equal(
    outstandingPoValueBase([
      { subtotalBase: 30, lines: [{ qty: 10, qtyReceived: 0, unitCostBase: 5 }] },
    ]),
    30,
  )
})

test('a fully-discounted PO (subtotalBase 0) contributes nothing', () => {
  assert.equal(
    outstandingPoValueBase([
      { subtotalBase: 0, lines: [{ qty: 10, qtyReceived: 0, unitCostBase: 10 }] },
    ]),
    0,
  )
})

test('committed-incoming population includes SHIPPED and excludes the quote pipeline (o3d-1di)', () => {
  // Regression for the reported contradiction: a SHIPPED PO must count as Open;
  // an RFQ_SENT / QUOTE_RECEIVED PO must not.
  assert.ok(INCOMING_PO_STATUSES.includes('SHIPPED'), 'SHIPPED is committed incoming supply')
  assert.ok(!INCOMING_PO_STATUSES.includes('RFQ_SENT'), 'RFQ_SENT is not committed')
  assert.ok(!INCOMING_PO_STATUSES.includes('QUOTE_RECEIVED'), 'QUOTE_RECEIVED is not committed')
})
