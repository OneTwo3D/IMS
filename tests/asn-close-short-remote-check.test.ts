import assert from 'node:assert/strict'
import test from 'node:test'

import { describeRemoteBookedAheadOfIms } from '@/lib/domain/wms/asn-close-short'
import { liveMintsoftBookedInAsnRef } from '@/tests/helpers/live-mintsoft-asn-ref'

const line = { sku: 'SKU-A', sourceLineId: 'pol-1', externalAsnLineId: '501', lastProcessedReceivedQty: '6.0000' }
const remote = (bookedQty: number) =>
  liveMintsoftBookedInAsnRef({ externalAsnId: 'ASN-1', externalLineId: '501', sourceLineId: 'pol-1', sku: 'SKU-A', expectedQty: 10, bookedQty })

test('the warehouse agreeing with IMS does not block the close', () => {
  assert.equal(describeRemoteBookedAheadOfIms('ASN-1', remote(6), [line]), null)
})

test('the warehouse showing LESS than IMS recorded does not block the close (that is a regression for the booked-in review, not a late booking)', () => {
  assert.equal(describeRemoteBookedAheadOfIms('ASN-1', remote(5), [line]), null)
})

test('the warehouse showing more booked in than IMS recorded refuses, naming the SKU and both quantities', () => {
  const reason = describeRemoteBookedAheadOfIms('ASN-1', remote(8), [line])
  assert.match(String(reason), /SKU-A: warehouse 8, IMS 6/)
  assert.match(String(reason), /Recheck booked-in/)
})

test('an ASN the warehouse could not be asked about refuses', () => {
  assert.match(String(describeRemoteBookedAheadOfIms('ASN-1', null, [line])), /could not be read/)
})

test('a line the warehouse returned no item for refuses rather than reading as zero', () => {
  const ref = remote(6)
  assert.match(String(describeRemoteBookedAheadOfIms('ASN-1', { ...ref, lines: [] }, [line])), /SKU-A/)
})
