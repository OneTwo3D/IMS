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
