/** Whether anything of an order is left to give back, where an old refund is stored with its VAT in it. */
import assert from 'node:assert/strict'
import test from 'node:test'

import { isRefundedInFull } from '@/lib/domain/returns/availability'

const full = (totalBase: number, totalsBasis: string | null) => isRefundedInFull({
  salesOrder: { findUniqueOrThrow: async () => ({ totalBase: 60, taxBase: 10, lines: [], refunds: [{ totalBase, totalsBasis }] }) },
} as never, 'o')

test('a gross refund that does not cover the gross total leaves something, one that covers it leaves nothing', async () => {
  // 50 net, 60 with VAT: 55 with VAT is not all of it, though it is more than the net total.
  assert.equal(await full(55, null), false)
  assert.equal(await full(60, null), true)
  assert.equal(await full(50, 'NET'), true)
  assert.equal(await full(49, 'NET'), false)
})

test('an order refunded to its net total is refunded in full, though its lines round to more', async () => {
  // Four lines of 20.83 make 83.32; the order's own net total is 83.30. The 0.02 is rounding, not something left to claim.
  const line = { totalForeign: 20.83, taxForeign: 4.17 }
  const refunded = (totalBase: number) => isRefundedInFull({
    salesOrder: { findUniqueOrThrow: async () => ({
      currency: 'GBP', fxRateToBase: 1, totalBase: 99.96, taxBase: 16.66, totalForeign: 99.96, taxForeign: 16.66, shippingForeign: 0, discountAmount: 0,
      taxRatePercent: 0.2, pricesIncludeVat: true, storeCreditForeign: 0, shoppingLinks: [], lines: [line, line, line, line],
      refunds: [{ totalBase, totalsBasis: 'NET' }],
    }) },
  } as never, 'o')
  assert.equal(await refunded(83.3), true)
  assert.equal(await refunded(83.28), false)
})
