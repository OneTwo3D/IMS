import assert from 'node:assert/strict'
import test from 'node:test'

import { buildAgainMessage } from '@/lib/domain/sales/invoice-rebuild-message'

test('what staff are told after Build again', async () => {
  assert.equal(await buildAgainMessage(async () => ({ success: true, invoiceNumber: 'INV-7' })), 'Invoice INV-7 was built again and is queued to be sent.')
  assert.equal(await buildAgainMessage(async () => ({ success: false, error: 'No.' })), 'No.')
  // A call that fails leaves open whether the change went through: the sentence claims neither.
  const lost = await buildAgainMessage(async () => { throw new Error('fetch failed') })
  assert.equal(lost, 'IMS could not confirm that the invoice was built again. Reload the page and look at the row.')
})
