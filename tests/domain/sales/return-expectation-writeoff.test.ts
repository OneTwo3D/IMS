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
const row = (id: string, qty: string, ageDays: number, extra: { status?: string; erasedAt?: Date | null; restockedAgeDays?: number } = {}) => ({
  id, orderId: 'o1', productId: 'p1', qty, status: extra.status ?? 'NEW', erasedAt: extra.erasedAt ?? null, at: day(ageDays),
  restockedAt: extra.restockedAgeDays != null ? day(extra.restockedAgeDays) : null,
})
const proven = (lines: ReturnType<typeof line>[], input: Parameters<typeof allocateProofToLines>[1], lineId: string) => allocateProofToLines(lines as never, input).get(lineId)?.toFixed(0)

test('a restock-at-once refund uses up the earliest logged rows and proves nothing for a document; a document\'s refund id never proves it', () => {
  assert.equal(proven([line('l1', 'r1', 5, 2)], { inboxRows: [row('a', '1', 1)], bookings: [{ orderId: 'o1', refundId: 'r2', productId: 'p1', qty: '1' }] }, 'l1'), '0')
  assert.equal(proven([line('l1', 'r1', 5, 2)], { inboxRows: [row('a', '2', 1)], bookings: [{ orderId: 'o1', refundId: 'r2', productId: 'p1', qty: '1' }] }, 'l1'), '1')
})

test('proof: logged rows count; a DISMISSED or erased row never does; a row logged BEFORE the document existed (not yet restocked) proves it', () => {
  const l = [line('l1', 'r1', 10, 9)]
  assert.equal(proven(l, { inboxRows: [row('a', '2', 5), row('b', '1', 5, { status: 'RESTOCKED' }), row('c', '5', 5, { status: 'DISMISSED' }), row('d', '5', 5, { erasedAt: new Date() }), row('e', '4', 20)], bookings: [] }, 'l1'), '7')
  // Logged on day 0, refunded two days later: the NEW row proves the refund.
  assert.equal(proven([line('l1', 'r1', 8, 1)], { inboxRows: [row('a', '1', 10)], bookings: [] }, 'l1'), '1')
})

test('a row already RESTOCKED before the document existed is not its proof (an earlier return, or adopted)', () => {
  assert.equal(proven([line('l1', 'r1', 8, 1)], { inboxRows: [row('a', '1', 10, { status: 'RESTOCKED', restockedAgeDays: 9 })], bookings: [] }, 'l1'), '0')
  assert.equal(proven([line('l1', 'r1', 8, 1)], { inboxRows: [row('a', '1', 10, { status: 'RESTOCKED', restockedAgeDays: 3 })], bookings: [] }, 'l1'), '1', 'restocked after the document existed')
})

test('rules (a)/(b): an ERASED row restocked into quarantine or a RESTOCK-type warehouse still counts as a returned parcel; an ordinary warehouse does not', () => {
  const erased = row('a', '1', 3, { status: 'RESTOCKED', erasedAt: new Date() })
  const run = (type: string, name = 'W') => proven([line('l1', 'r1', 8, 1)], { inboxRows: [erased], bookings: [], inboxBookings: new Map([['a', { type, name, code: name }]]) }, 'l1')
  assert.equal(run('QUARANTINE'), '1')
  assert.equal(run('RESTOCK', 'Returns bay'), '1')
  assert.equal(run('STANDARD', 'Restock'), '0')
})

test('ONE OWNER PER PARCEL, the arrival\'s way: oldest OPEN document first; received units used up the restocked rows; written-off units take nothing', () => {
  const older = line('l1', 'r1', 30, 2, { received: 2 })
  const newer = line('l2', 'r2', 20, 2)
  // Two restocked rows were spent on the older document's two received units: they prove nothing for the newer one.
  assert.equal(proven([older, newer], { inboxRows: [row('a', '1', 25, { status: 'RESTOCKED', restockedAgeDays: 24 }), row('b', '1', 24, { status: 'RESTOCKED', restockedAgeDays: 23 })], bookings: [] }, 'l2'), '0')
  // A written-off (closed) older document takes no row: the parcel is the newer document's.
  const writtenOff = { ...line('l1', 'r1', 30, 2, { writtenOff: 2 }), expectation: { ...line('l1', 'r1', 30, 2).expectation, status: 'WRITTEN_OFF' } }
  assert.equal(proven([writtenOff, newer] as never, { inboxRows: [row('a', '2', 5)], bookings: [] }, 'l2'), '2')
  // Two OPEN documents: the older takes its units first, the newer gets the rest.
  assert.equal(proven([line('l1', 'r1', 30, 1), newer], { inboxRows: [row('a', '2', 25)], bookings: [] }, 'l2'), '1')
  // A partly received older document: received units come off the restocked row, the remainder (an unbooked row) proves the outstanding unit.
  const partly = line('l1', 'r1', 30, 2, { received: 1 })
  assert.equal(proven([partly, newer], { inboxRows: [row('a', '1', 25, { status: 'RESTOCKED', restockedAgeDays: 24 }), row('b', '1', 3)], bookings: [] }, 'l1'), '1')
  assert.equal(proven([partly, newer], { inboxRows: [row('a', '1', 25, { status: 'RESTOCKED', restockedAgeDays: 24 }), row('b', '1', 3)], bookings: [] }, 'l2'), '0', 'the older document\'s outstanding unit comes first')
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

test('M1: a restock-at-once booking takes only rows logged before the NEXT document of the order and product existed; a parcel logged after it is the document\'s (allocation follows the arrival)', () => {
  const doc = [line('l1', 'r1', 20, 1)] // document created 20 days ago
  const booking = { orderId: 'o1', refundId: 'r0', productId: 'p1', qty: '1', refundCreatedAt: day(40) }
  // The parcel was logged 5 days ago, after the document existed: it proves the document, the booking takes nothing of it.
  assert.equal(proven(doc, { inboxRows: [row('x', '1', 5)], bookings: [booking] }, 'l1'), '1')
  // A row logged 30 days ago (after the refund, before the document) belongs to the booking: the document gets nothing.
  assert.equal(proven(doc, { inboxRows: [row('x', '1', 30)], bookings: [booking] }, 'l1'), '0')
  // Both rows: the booking takes the earlier one only; the later one proves the document.
  assert.equal(proven(doc, { inboxRows: [row('a', '1', 30), row('b', '1', 5)], bookings: [booking] }, 'l1'), '1')
  // A booking whose refund date is unknown keeps the old behaviour (no fence).
  assert.equal(proven(doc, { inboxRows: [row('x', '1', 5)], bookings: [{ ...booking, refundCreatedAt: undefined }] }, 'l1'), '0')
  // A document older than the booking's refund is not "the next document": it does not fence the booking.
  assert.equal(proven([line('l1', 'r1', 50, 1)], { inboxRows: [row('x', '1', 5)], bookings: [booking] }, 'l1'), '0')
})

test('M2: a row resolved WITHOUT a restock (replaced, refunded only, inspected) before the document existed is not its proof; NEW, UNDER_REVIEW and QUARANTINED rows are never fenced', () => {
  const doc = [line('l1', 'r1', 8, 1)]
  for (const status of ['REPLACED', 'REFUNDED_ONLY', 'INSPECT']) {
    assert.equal(proven(doc, { inboxRows: [row('a', '1', 20, { status, restockedAgeDays: 15 })], bookings: [] }, 'l1'), '0', `${status} resolved before the document existed`)
    assert.equal(proven(doc, { inboxRows: [row('a', '1', 20, { status, restockedAgeDays: 3 })], bookings: [] }, 'l1'), '1', `${status} resolved after the document existed`)
    assert.equal(proven(doc, { inboxRows: [row('a', '1', 20, { status })], bookings: [] }, 'l1'), '1', `${status} with no resolve time is not fenced`)
  }
  for (const status of ['NEW', 'UNDER_REVIEW', 'QUARANTINED']) {
    assert.equal(proven(doc, { inboxRows: [row('a', '1', 20, { status, restockedAgeDays: 15 })], bookings: [] }, 'l1'), '1', `${status} is never fenced`)
  }
})
