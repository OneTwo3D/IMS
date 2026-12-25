import { test } from 'node:test'
import assert from 'node:assert/strict'
import { returnCreditNotice } from '@/lib/domain/purchasing/return-credit-notice'

const credit = (creditNote: unknown, suppressedReturnCredit = 0, severalBills = false) => returnCreditNotice({ creditNote, suppressedReturnCredit, severalBills })

test('a full draft, or nothing owed, says nothing', () => {
  assert.equal(credit({ id: 'c' }), null)
  assert.equal(credit(null), null)
  assert.equal(credit(null, 0.009), null)
})

test('a missing or short draft is said, without an amount', () => {
  assert.match(credit(null, 0, true)!, /more than one bill/)
  assert.match(credit({ id: 'c' }, 12.5)!, /for less than is owed/)
  assert.match(credit(null, 12.5)!, /No draft supplier credit note was created/)
  for (const text of [credit(null, 0, true), credit({ id: 'c' }, 12.5), credit(null, 12.5)]) assert.doesNotMatch(text!, /[0-9£$€]/)
})
