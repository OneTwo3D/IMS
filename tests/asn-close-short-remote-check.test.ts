import assert from 'node:assert/strict'
import test from 'node:test'

import { assessRemoteBookedAheadOfIms } from '@/lib/domain/wms/asn-close-short'
import { liveMintsoftBookedInAsnRef } from '@/tests/helpers/live-mintsoft-asn-ref'

const line = { sku: 'SKU-A', sourceLineId: 'pol-1', externalAsnLineId: '501', lastProcessedReceivedQty: '6.0000' }
const remote = (bookedQty: number) =>
  liveMintsoftBookedInAsnRef({ externalAsnId: 'ASN-1', externalLineId: '501', sourceLineId: 'pol-1', sku: 'SKU-A', expectedQty: 10, bookedQty })

test('the warehouse agreeing with IMS does not block the close', () => {
  assert.equal(assessRemoteBookedAheadOfIms('ASN-1', { kind: 'read', asn: remote(6) }, [line]), null)
})

test('the warehouse showing LESS than IMS recorded does not block the close (that is a regression for the booked-in review, not a late booking)', () => {
  assert.equal(assessRemoteBookedAheadOfIms('ASN-1', { kind: 'read', asn: remote(5) }, [line]), null)
})

test('the warehouse showing more booked in than IMS recorded refuses, naming the SKU and both quantities', () => {
  const reason = assessRemoteBookedAheadOfIms('ASN-1', { kind: 'read', asn: remote(8) }, [line])
  assert.equal(reason?.code, 'ahead')
  assert.match(String(reason?.message), /SKU-A: warehouse 8, IMS 6/)
  assert.match(String(reason?.message), /Recheck booked-in/)
})

test('an unreachable warehouse refuses with try-again and is not offered the override', () => {
  const reason = assessRemoteBookedAheadOfIms('ASN-1', { kind: 'unreachable' }, [line], { acceptAbsentRemote: true })
  assert.equal(reason?.code, 'unreachable')
  assert.match(String(reason?.message), /Try again/)
})

test('an ASN the warehouse no longer holds is refused as absent (not try-again), and only the override lets it through', () => {
  const reason = assessRemoteBookedAheadOfIms('ASN-1', { kind: 'absent' }, [line])
  assert.equal(reason?.code, 'absent')
  assert.doesNotMatch(String(reason?.message), /Try again/)
  assert.equal(assessRemoteBookedAheadOfIms('ASN-1', { kind: 'absent' }, [line], { acceptAbsentRemote: true }), null)
})

test('a line the warehouse has no item for is absent; the override skips it but not an ahead sibling', () => {
  const ref = remote(6)
  const gone = assessRemoteBookedAheadOfIms('ASN-1', { kind: 'read', asn: { ...ref, lines: [] } }, [line])
  assert.equal(gone?.code, 'absent')
  assert.match(String(gone?.message), /SKU-A/)
  assert.equal(assessRemoteBookedAheadOfIms('ASN-1', { kind: 'read', asn: { ...ref, lines: [] } }, [line], { acceptAbsentRemote: true }), null)
  const sibling = { sku: 'SKU-B', sourceLineId: 'pol-2', externalAsnLineId: '502', lastProcessedReceivedQty: '1.0000' }
  const mixed = assessRemoteBookedAheadOfIms('ASN-1', { kind: 'read', asn: remote(9) }, [line, sibling], { acceptAbsentRemote: true })
  assert.equal(mixed?.code, 'ahead')
})

test('a served body IMS could not interpret is unreadable (never absent), and the override does not skip it', () => {
  const reason = assessRemoteBookedAheadOfIms('ASN-1', { kind: 'unreadable' }, [line], { acceptAbsentRemote: true })
  assert.equal(reason?.code, 'unreadable')
})

test('a missing line is unreadable, not absent, when the served body had items that were dropped', () => {
  const ref = remote(6)
  const reason = assessRemoteBookedAheadOfIms('ASN-1', { kind: 'read', asn: { ...ref, lines: [] }, itemsDropped: true }, [line], { acceptAbsentRemote: true })
  assert.equal(reason?.code, 'unreadable')
})
