/** The approval form of a return case: a single part of a kit is approved with the amount to pay for it. */
import assert from 'node:assert/strict'
import test from 'node:test'

import { approvalFormLines, approvalPayload } from '@/lib/domain/returns/approval-form'

const item = { caseLineId: 'l', description: 'Kit (part)', asked: 1, wanted: 'RETURN' as const, isPart: true }
const options = [{ caseLineId: 'l', requested: 1, max: 1, maxCancel: 0, maxReturn: 1, unreadable: false }]

test('a single part cannot be approved without an amount, and the amount typed is sent', () => {
  const without = approvalPayload(approvalFormLines([item], options, {}))
  assert.ok(!without.ok && /amount to pay for the single part/.test(without.error))
  const typed = approvalPayload(approvalFormLines([item], options, { l: { agreed: ' 4.50 ' } }))
  assert.deepEqual(typed.ok && typed.lines, [{ caseLineId: 'l', approvedQty: '1', agreedNet: '4.50', route: 'RETURN' }])
  // Nothing approved of it: no amount is needed.
  assert.ok(approvalPayload(approvalFormLines([item], options, { l: { qty: '0' } })).ok)
})
