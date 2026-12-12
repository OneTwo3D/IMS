import assert from 'node:assert/strict'
import test from 'node:test'

import { Prisma } from '../../../app/generated/prisma/client'
import { ageInDays, allocateProofToLines, tailValue } from '../../../lib/domain/sales/return-expectation-writeoff'

const day = (n: number) => new Date(Date.UTC(2026, 11, 12) - n * 86_400_000)
const snapshot = [{ qty: '1.000000', unitCostBase: '10' }]
const line = (id: string, refundId: string, ageDays: number, qty: number, extra: { received?: number; writtenOff?: number; orderId?: string } = {}) => ({
  id,
  expectationId: `e-${refundId}`,
  productId: 'p1',
  sku: 'S',
  qty: new Prisma.Decimal(qty),
  qtyReceived: new Prisma.Decimal(extra.received ?? 0),
  qtyWrittenOff: new Prisma.Decimal(extra.writtenOff ?? 0),
  costSnapshot: snapshot,
  createdAt: day(ageDays),
  expectation: {
    id: `e-${refundId}`, reference: `RX-${refundId}`, orderId: extra.orderId ?? 'o1', refundId, status: 'IN_TRANSIT', valuedAt: day(ageDays), createdAt: day(ageDays),
    order: { orderNumber: 'O1', externalOrderNumber: null }, refund: { creditNoteNumber: null },
  },
})
const row = (id: string, qty: string, ageDays: number, extra: { status?: string; erasedAt?: Date | null } = {}) => ({ id, orderId: 'o1', productId: 'p1', qty, status: extra.status ?? 'NEW', erasedAt: extra.erasedAt ?? null, at: day(ageDays) })
const proven = (lines: ReturnType<typeof line>[], input: Parameters<typeof allocateProofToLines>[1], lineId: string) => allocateProofToLines(lines as never, input).get(lineId)?.toFixed(0)

test('proof by booking reads the refund\'s own RETURN_INBOUND booking by warehouse TYPE: Restock under any name counts, a STANDARD warehouse named Restock does not', () => {
  const run = (warehouse: { type: string; name: string; code: string }) =>
    proven([line('l1', 'r1', 5, 3)], { inboxRows: [], bookings: [{ orderId: 'o1', refundId: 'r1', productId: 'p1', qty: '3', toWarehouse: warehouse, refundHasExpectation: true }] }, 'l1')
  assert.equal(run({ type: 'RESTOCK', name: 'Returns bay', code: 'RB' }), '3')
  assert.equal(run({ type: 'QUARANTINE', name: 'Q', code: 'Q' }), '3')
  assert.equal(run({ type: 'STANDARD', name: 'Restock', code: 'RESTOCK' }), '0')
})

test('a booking by ANOTHER refund proves nothing for the document, and a restock-at-once refund uses up the earliest logged rows', () => {
  const restock = { type: 'RESTOCK', name: 'R', code: 'R' }
  assert.equal(proven([line('l1', 'r1', 5, 2)], { inboxRows: [], bookings: [{ orderId: 'o1', refundId: 'r2', productId: 'p1', qty: '2', toWarehouse: restock, refundHasExpectation: true }] }, 'l1'), '0')
  assert.equal(proven([line('l1', 'r1', 5, 2)], { inboxRows: [row('a', '1', 1)], bookings: [{ orderId: 'o1', refundId: 'r2', productId: 'p1', qty: '1', toWarehouse: restock, refundHasExpectation: false }] }, 'l1'), '0')
})

test('proof: logged rows count; a DISMISSED or erased row never does; only rows logged on or after the document count', () => {
  const l = [line('l1', 'r1', 10, 9)]
  assert.equal(proven(l, { inboxRows: [row('a', '2', 5), row('b', '1', 5, { status: 'RESTOCKED' }), row('c', '5', 5, { status: 'DISMISSED' }), row('d', '5', 5, { erasedAt: new Date() }), row('e', '4', 20)], bookings: [] }, 'l1'), '3')
})

test('rows are allocated oldest document first: a row that covered an older document (received, written off or over-returned) proves nothing for a newer one', () => {
  const older = line('l1', 'r1', 30, 2, { received: 2 })
  const newer = line('l2', 'r2', 20, 2)
  // Two rows spent on the older document's two received units.
  assert.equal(proven([older, newer], { inboxRows: [row('a', '1', 15), row('b', '1', 14)], bookings: [] }, 'l2'), '0')
  // A parcel after the older document was written off covers the older document first.
  const writtenOff = line('l1', 'r1', 30, 2, { writtenOff: 2 })
  assert.equal(proven([writtenOff, newer], { inboxRows: [row('a', '2', 5)], bookings: [] }, 'l2'), '0')
  assert.equal(proven([writtenOff, newer], { inboxRows: [row('a', '4', 5)], bookings: [] }, 'l2'), '2')
  // An over-return logged before the newer refund is the older document's, not the newer's.
  assert.equal(proven([line('l1', 'r1', 30, 1), newer], { inboxRows: [row('a', '3', 25)], bookings: [] }, 'l2'), '0')
})

test('age is whole days: 30 days old is 30, 29 days 23 hours is 29', () => {
  const now = new Date('2026-12-12T12:00:00Z')
  assert.equal(ageInDays(new Date('2026-11-12T12:00:00Z'), now), 30)
  assert.equal(ageInDays(new Date('2026-11-12T12:00:01Z'), now), 29)
  assert.equal(ageInDays(new Date('2027-01-01T00:00:00Z'), now), 0)
})

test('tailValue prices the LAST units of a snapshot', () => {
  const entries = [{ qty: '1.000000', unitCostBase: '10', poLineId: null, sourceCostLayerId: null }, { qty: '2.000000', unitCostBase: '20', poLineId: null, sourceCostLayerId: null }]
  assert.equal(tailValue(entries, 3, 1).toFixed(2), '20.00')
  assert.equal(tailValue(entries, 3, 3).toFixed(2), '50.00')
  assert.equal(tailValue(entries, 2, 1).toFixed(2), '20.00', 'with one unit already written off the tail ends at unit 2 (the first unit of the 20 entry)')
  assert.equal(tailValue(entries, 1, 1).toFixed(2), '10.00')
})
