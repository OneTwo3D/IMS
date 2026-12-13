import assert from 'node:assert/strict'
import test from 'node:test'

import { assignReturnParcels, bookingKey, type LedgerBooking, type LedgerDocumentLine, type LedgerParcel } from '../../../lib/domain/inventory/return-parcel-ledger'

/**
 * The pure parcel ledger: ONE assignment of logged return parcels to claimants (restock-at-once bookings and return documents), per (order, product).
 * See lib/domain/inventory/return-parcel-ledger.ts. The sequences below are the double-proof paths the review rounds found.
 */
const day = (n: number) => new Date(Date.UTC(2026, 11, n))
const parcel = (id: string, qty: number, at: number, extra: Partial<LedgerParcel> = {}): LedgerParcel => ({ id, orderId: 'o', productId: 'p', qty, at: day(at), status: 'NEW', ...extra })
const booking = (refundId: string, qty: number, at: number): LedgerBooking => ({ refundId, orderId: 'o', productId: 'p', qty, at: day(at) })
const doc = (lineId: string, refundId: string, open: number, at: number, extra: Partial<LedgerDocumentLine> = {}): LedgerDocumentLine => ({ lineId, orderId: 'o', productId: 'p', refundId, expectationId: `e-${refundId}`, at: day(at), lineAt: day(at), open, received: 0, ...extra })
const run = (parcels: LedgerParcel[], bookings: LedgerBooking[], documents: LedgerDocumentLine[]) => assignReturnParcels({ parcels, bookings, documents })
const units = (value: { toFixed: (n: number) => string } | undefined) => value?.toFixed(0)
const booked = (result: ReturnType<typeof run>, refundId: string) => units(result.bookings.get(bookingKey(refundId, 'p')))
const opened = (result: ReturnType<typeof run>, lineId: string) => units(result.documents.get(lineId)?.open)

test('one parcel unit is assigned to at most one claimant, whoever asks first in claim order', () => {
  const result = run([parcel('a', 1, 5)], [booking('r2', 1, 2)], [doc('l1', 'r1', 1, 1)])
  assert.equal(opened(result, 'l1'), '1', 'the older claimant (the document) takes the single parcel')
  assert.equal(booked(result, 'r2'), '0')
  const flipped = run([parcel('a', 1, 1)], [booking('r2', 1, 1)], [doc('l1', 'r1', 1, 2)])
  assert.equal(booked(flipped, 'r2'), '1')
  assert.equal(opened(flipped, 'l1'), '0')
})

test('the same inputs in any order give the same assignment (fixed order, no input-order dependence)', () => {
  const parcels = [parcel('a', 1, 3), parcel('b', 1, 4), parcel('c', 2, 5)]
  const bookings = [booking('r2', 1, 2), booking('r4', 2, 6)]
  const documents = [doc('l1', 'r1', 2, 1), doc('l3', 'r3', 1, 2)]
  const forward = run(parcels, bookings, documents)
  const reversed = run([...parcels].reverse(), [...bookings].reverse(), [...documents].reverse())
  assert.deepEqual([...forward.bookings].map(([k, v]) => [k, v.toFixed(0)]).sort(), [...reversed.bookings].map(([k, v]) => [k, v.toFixed(0)]).sort())
  assert.deepEqual(['l1', 'l3'].map((id) => opened(forward, id)), ['l1', 'l3'].map((id) => opened(reversed, id)))
})

test('#1441 M2: a restock-at-once booking into quarantine still claims its parcel: the parcel is not free for another refund', () => {
  // The booking is the claim whatever the warehouse; the kernel never learns the warehouse type.
  const result = run([parcel('a', 1, 5)], [booking('r0', 1, 1), booking('r2', 1, 2)], [])
  assert.equal(booked(result, 'r0'), '1')
  assert.equal(booked(result, 'r2'), '0')
})

test('#1441 M1: a parcel logged before a later document existed goes to the earlier booking, and the document is NOT also cleared by it', () => {
  const result = run([parcel('p', 1, 3)], [booking('r2', 1, 2)], [doc('l1', 'r1', 1, 4)])
  assert.equal(booked(result, 'r2'), '1')
  assert.equal(opened(result, 'l1'), '0')
  assert.equal(result.documents.get('l1')?.byParcel.get('p'), undefined, 'the arrival of the parcel clears nothing of the document')
})

test('the fence: a booking never takes a parcel logged once a LATER document existed (even a written-off one); the document keeps it', () => {
  const result = run([parcel('p', 1, 5)], [booking('r0', 1, 1)], [doc('l1', 'r1', 1, 4)])
  assert.equal(booked(result, 'r0'), '0')
  assert.equal(opened(result, 'l1'), '1')
  const closed = run([parcel('p', 1, 5)], [booking('r0', 1, 1)], [doc('l1', 'r1', 0, 4, { received: 0 })])
  assert.equal(booked(closed, 'r0'), '0', 'a document with nothing open still fences the booking before it')
})

test('written-off units claim nothing; received units take RESTOCKED parcels first', () => {
  const written = run([parcel('a', 1, 5)], [], [doc('l1', 'r1', 0, 1), doc('l2', 'r2', 1, 2)])
  assert.equal(opened(written, 'l2'), '1')
  const older = doc('l1', 'r1', 0, 1, { received: 2 })
  const newer = doc('l2', 'r2', 1, 2)
  const spent = run([parcel('a', 1, 3, { status: 'RESTOCKED', resolvedAt: day(3) }), parcel('b', 1, 4, { status: 'RESTOCKED', resolvedAt: day(4) })], [], [older, newer])
  assert.equal(opened(spent, 'l2'), '0', 'two restocked rows were spent on the older document\'s two received units')
  const partly = doc('l1', 'r1', 1, 1, { received: 1 })
  const mixed = run([parcel('a', 1, 3, { status: 'RESTOCKED', resolvedAt: day(3) }), parcel('b', 1, 4)], [], [partly, newer])
  assert.equal(opened(mixed, 'l1'), '1')
  assert.equal(opened(mixed, 'l2'), '0', 'the older document\'s outstanding unit comes first')
})

test('a received document with no RESTOCKED parcel left (erased) claims nothing from the free ones', () => {
  const received = doc('l1', 'r1', 0, 1, { received: 2 })
  const result = run([parcel('a', 1, 4)], [booking('r2', 1, 3)], [received])
  assert.equal(booked(result, 'r2'), '1')
})

test('a row already RESTOCKED before the claimant existed is an earlier return\'s; one resolved without a restock is fenced only when it says when; NEW/UNDER_REVIEW/QUARANTINED never', () => {
  const d1 = [doc('l1', 'r1', 1, 8)]
  assert.equal(opened(run([parcel('a', 1, 10, { status: 'RESTOCKED', resolvedAt: day(9) })], [], [doc('l1', 'r1', 1, 12)]), 'l1'), '0')
  assert.equal(opened(run([parcel('a', 1, 10, { status: 'RESTOCKED', resolvedAt: day(13) })], [], [doc('l1', 'r1', 1, 12)]), 'l1'), '1', 'restocked after the document existed')
  for (const status of ['REPLACED', 'REFUNDED_ONLY', 'INSPECT']) {
    assert.equal(opened(run([parcel('a', 1, 2, { status, resolvedAt: day(5) })], [], d1), 'l1'), '0', `${status} resolved before`)
    assert.equal(opened(run([parcel('a', 1, 2, { status, resolvedAt: day(9) })], [], d1), 'l1'), '1', `${status} resolved after`)
    assert.equal(opened(run([parcel('a', 1, 2, { status })], [], d1), 'l1'), '1', `${status} with no resolve time is not fenced`)
  }
  for (const status of ['NEW', 'UNDER_REVIEW', 'QUARANTINED']) assert.equal(opened(run([parcel('a', 1, 2, { status, resolvedAt: day(5) })], [], d1), 'l1'), '1', `${status} is never fenced`)
})

test('a row with no quantity proves nothing; fractional parcels and claims add up', () => {
  assert.equal(opened(run([parcel('a', null as never, 1)], [], [doc('l1', 'r1', 1, 2)]), 'l1'), '0')
  const result = run([parcel('a', 0.5, 1), parcel('b', 0.5, 2)], [], [doc('l1', 'r1', 1, 3)])
  assert.equal(result.documents.get('l1')?.open.toFixed(1), '1.0')
})

test('the arrival order is the claim order: oldest document first, ties broken by document then line', () => {
  const result = run([], [], [doc('l2', 'r2', 1, 5), doc('l1', 'r1', 1, 3), doc('l3', 'r3', 1, 5)])
  assert.deepEqual(result.documentOrder, ['l1', 'l2', 'l3'])
})
