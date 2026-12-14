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
  assert.equal(opened(run([parcel('a', 1, 10, { status: 'RESTOCKED', resolvedAt: day(13) })], [], [doc('l1', 'r1', 1, 12)]), 'l1'), '0', 'restocked after the document existed: still spent, an OPEN unit never takes it (#1444 M2)')
  assert.equal(booked(run([parcel('a', 1, 10, { status: 'RESTOCKED', resolvedAt: day(13) })], [booking('r0', 1, 12)], []), 'r0'), '1', 'a booking may take a parcel restocked after it existed')
  for (const status of ['REPLACED', 'REFUNDED_ONLY', 'INSPECT']) {
    assert.equal(opened(run([parcel('a', 1, 2, { status, resolvedAt: day(5) })], [], d1), 'l1'), '0', `${status} resolved before`)
    // Owner rule 2026-12-14: only REFUNDED_ONLY proves a document's open unit; Replaced and Inspect never do (the parcel being restocked right now is the exception).
    const proves = status === 'REFUNDED_ONLY' ? '1' : '0'
    assert.equal(opened(run([parcel('a', 1, 2, { status, resolvedAt: day(9) })], [], d1), 'l1'), proves, `${status} resolved after`)
    assert.equal(opened(run([parcel('a', 1, 2, { status })], [], d1), 'l1'), proves, `${status} with no resolve time is not fenced`)
    if (status === 'INSPECT') assert.equal(opened(assignReturnParcels({ parcels: [parcel('a', 1, 2, { status, resolvedAt: day(5) })], bookings: [], documents: d1, arrivingParcelId: 'a' }), 'l1'), '1', 'an Inspect row is not fenced: restocking it clears a later document')
    if (status !== 'REFUNDED_ONLY') assert.equal(opened(assignReturnParcels({ parcels: [parcel('a', 1, 2, { status, resolvedAt: day(9) })], bookings: [], documents: d1, arrivingParcelId: 'a' }), 'l1'), '1', `${status} being restocked clears its own document`)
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

// ---- #1444 review round 1 ----------------------------------------------------------------------------------------------------------------------

const pin = (...entries: Array<[string, number]>) => entries.map(([lineId, qty]) => ({ lineId, qty }))

test('#1444 M1: a document\'s received units stay on the parcel whose restock cleared them, whatever restocked parcels are earlier', () => {
  // R2 (booking, D2) <- P (qty 2, D3). R1 (doc, D4) cleared by P's restock (pin), R3 (doc, D5) cleared by Q's restock (pin). Q (qty 1) is dated AFTER P.
  const parcels = [
    parcel('P', 2, 3, { status: 'RESTOCKED', resolvedAt: day(9), clearedLines: pin(['l1', 1]) }),
    parcel('Q', 1, 6, { status: 'RESTOCKED', resolvedAt: day(8), clearedLines: pin(['l3', 1]) }),
  ]
  const result = run(parcels, [booking('r2', 1, 2)], [doc('l1', 'r1', 0, 4, { received: 1 }), doc('l3', 'r3', 0, 5, { received: 1 })])
  assert.equal(booked(result, 'r2'), '1', 'the released booking keeps its unit of P')
  assert.equal(result.parcelsLeft.get('P')?.toFixed(0), '0')
  assert.equal(result.parcelsLeft.get('Q')?.toFixed(0), '0')
  // The legacy fallback (no pin) would hand P#1 and P#2 to the two received units and leave R2 with nothing: the pin is what prevents it.
  const legacy = run(parcels.map((row) => ({ ...row, clearedLines: undefined })), [booking('r2', 1, 2)], [doc('l1', 'r1', 0, 4, { received: 1 }), doc('l3', 'r3', 0, 5, { received: 1 })])
  assert.equal(booked(legacy, 'r2'), '0', 'documented limit of the deterministic fallback for rows restocked before the pin existed')
})

test('#1444 M1: pinned units are capped by the parcel and by what the line received; the rest of a pinned row is free; an empty pin makes the row a non-candidate for the fallback', () => {
  const capped = run([parcel('P', 2, 3, { status: 'RESTOCKED', resolvedAt: day(9), clearedLines: pin(['l1', 5]) })], [booking('r2', 1, 5)], [doc('l1', 'r1', 0, 4, { received: 1 })])
  assert.equal(booked(capped, 'r2'), '1', 'the pin is capped at the 1 unit the line received; the other unit of P is free')
  const plain = run([parcel('P', 1, 3, { status: 'RESTOCKED', resolvedAt: day(9), clearedLines: [] })], [], [doc('l1', 'r1', 0, 4, { received: 1 })])
  assert.equal(plain.parcelsLeft.get('P')?.toFixed(0), '1', 'a row that recorded "cleared nothing" is never a fallback for received units')
})

test('#1444 M2: OPEN document units are never assigned to an already RESTOCKED parcel', () => {
  // Pre-restocked P (D2, resolved D3), then R4 goes in transit (D5): its unit cannot sit on the spent P.
  const result = run([parcel('P', 1, 2, { status: 'RESTOCKED', resolvedAt: day(6), clearedLines: [] })], [], [doc('l4', 'r4', 1, 5)])
  assert.equal(opened(result, 'l4'), '0')
  // The real parcel logged later is the document's.
  const later = run([parcel('P', 1, 2, { status: 'RESTOCKED', resolvedAt: day(6), clearedLines: [] }), parcel('Q', 1, 7)], [], [doc('l4', 'r4', 1, 5)])
  assert.equal(opened(later, 'l4'), '1')
  assert.equal(later.documents.get('l4')?.byParcel.get('Q')?.toFixed(0), '1')
  // An earlier parcel being DISMISSED moves the unit to the next un-restocked parcel, never to a restocked one.
  const moved = run([parcel('P2', 2, 4, { status: 'RESTOCKED', resolvedAt: day(5), clearedLines: [] })], [], [doc('l1', 'r1', 1, 3)])
  assert.equal(opened(moved, 'l1'), '0')
})

test('#1444: bookingsByParcel names the parcel units each restock-at-once booking took', () => {
  const result = run([parcel('P', 2, 3)], [booking('r2', 1, 2)], [])
  assert.equal(result.bookingsByParcel.get('P')?.toFixed(0), '1')
})
