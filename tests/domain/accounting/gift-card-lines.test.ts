import assert from 'node:assert/strict'
import test from 'node:test'

import { isStampedGiftCardLine } from '@/lib/domain/accounting/gift-card-lines'

/** The order's stamp never calls a line a gift card that its own mark (`giftCard`, which decides the account) does not. */
test('a line is a stamped gift card only where its own mark says so too, and it carries no tax', () => {
  const basis = { giftCardProductIds: ['card'] }
  assert.equal(isStampedGiftCardLine(basis, { productId: 'card', taxForeign: 0, giftCard: true }), true)
  for (const giftCard of [false, null, undefined]) assert.equal(isStampedGiftCardLine(basis, { productId: 'card', taxForeign: 0, giftCard }), false, String(giftCard))
  assert.equal(isStampedGiftCardLine(basis, { productId: 'card', taxForeign: '0.01', giftCard: true }), false)
  assert.equal(isStampedGiftCardLine(basis, { productId: 'other', taxForeign: 0, giftCard: true }), false)
  assert.equal(isStampedGiftCardLine(null, { productId: 'card', taxForeign: 0, giftCard: true }), false)
})
