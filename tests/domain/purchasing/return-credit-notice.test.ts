import { test } from 'node:test'
import assert from 'node:assert/strict'
import { handEnteredCreditNotice, returnCreditNotice } from '@/lib/domain/purchasing/return-credit-notice'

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

test('a hand-entered credit note is said: check the draft, and earlier units only when there are any', () => {
  const said = (creditNote: unknown, earlierUnitsUnpaid: boolean) => returnCreditNotice({ creditNote, suppressedReturnCredit: 0, severalBills: false, handEnteredCredit: true, earlierUnitsUnpaid })
  assert.equal(said(null, false), null)
  assert.match(said({ id: 'c' }, false)!, /covers only this return/)
  assert.doesNotMatch(said({ id: 'c' }, false)!, /returned earlier/)
  assert.match(said(null, true)!, /^Units returned earlier/)
  assert.match(said({ id: 'c' }, true)!, /covers only this return[\s\S]*returned earlier/)
  assert.equal(handEnteredCreditNotice({ creditNote: { id: 'c' }, suppressedReturnCredit: 0, severalBills: false }), null)
  assert.doesNotMatch(said({ id: 'c' }, true)!, /[0-9£$€]/)
})
