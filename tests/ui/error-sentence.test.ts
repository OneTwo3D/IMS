import assert from 'node:assert/strict'
import test from 'node:test'
import { errorSentence } from '../../lib/ui/error-sentence.ts'

test('class names and "Error:" are removed from the front, the server text is kept', () => {
  assert.equal(errorSentence('Error: Only a draft can be edited'), 'Only a draft can be edited.')
  assert.equal(errorSentence('Error: Error: Stock is short.'), 'Stock is short.')
  assert.equal(errorSentence('TypeError: x is not a function'), 'x is not a function.')
  assert.equal(errorSentence(new RangeError('Quantity is too large')), 'Quantity is too large.')
  // A colon or the word "error" elsewhere is the message's own text.
  assert.equal(errorSentence('SKU AB-1: an Error: was reported'), 'SKU AB-1: an Error: was reported.')
  assert.equal(errorSentence('Is the parcel packed?'), 'Is the parcel packed?')
  assert.equal(errorSentence('Use "Reopen for repack."'), 'Use "Reopen for repack."')
})

test('known messages get the next step after the server text', () => {
  assert.equal(
    errorSentence('MissingFxRateError: Missing GBP FX rate for EUR on or before 2027-01-02'),
    'Missing GBP FX rate for EUR on or before 2027-01-02. Add the exchange rate under Settings, then try again.',
  )
  assert.equal(
    errorSentence('Error: All allocated lines are already covered by active shipments or refunds'),
    'All allocated lines are already covered by active shipments or refunds. Check the shipments on this order; reload the page if they look out of date.',
  )
  assert.equal(errorSentence('PermissionDeniedError: Forbidden: missing permission sales.process'), 'Forbidden: missing permission sales.process. Ask an administrator for access.')
  assert.match(errorSentence('Order not found'), /^Order not found\. Reload/)
})

test('nothing readable: the caller fallback, never an invented cause', () => {
  for (const raw of [undefined, null, '', '   ', 'Error: ', 'Failed', 42, {}]) {
    assert.equal(errorSentence(raw, 'The order was not cancelled.'), 'The order was not cancelled.')
  }
  assert.match(errorSentence(undefined), /^That did not work\./)
})
