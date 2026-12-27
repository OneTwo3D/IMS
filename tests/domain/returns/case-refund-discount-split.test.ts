/**
 * The order discount of a refund from a return case, on an order whose discount was taxed per rate. Money paid back without the discount
 * having been taken off it (goodwill, an agreed amount) must not count as sale already refunded: it would make a few units "complete" their
 * rate and take the rate's whole discount off them.
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { orderDiscountReversalParts } from '@/lib/domain/sales/refund-service'

// Lines of 50 at one rate and 50 at another; 50 off the order, half on each.
const entry = (taxRateId: string, rate: number) => ({ taxRateId, accountingTaxType: taxRateId, reverseCharge: false, rate, netForeign: 25, taxForeign: 25 * rate, netBase: 25, taxBase: 25 * rate })
const order = {
  discountAmount: 50, discountTaxSplit: [entry('std', 0.2), entry('low', 0.05)], discountRestatement: null, taxRatePercent: 0.2,
  pricesIncludeVat: false, currency: 'GBP',
  lines: [{ id: 'a', taxRateId: 'std', totalForeign: 50 }, { id: 'b', taxRateId: 'low', totalForeign: 50 }],
}
const row = (returnCaseLineId: string | null, totalForeign: number, agreedNet: number | null = null, returnCaseId: string | null = 'case') => ({
  salesOrderLineId: 'a', lineKind: 'sale', totalForeign, totalBase: totalForeign, discountTaxRateId: null,
  returnCaseLineId, returnCaseLine: returnCaseLineId ? { agreedNet } : null, refund: { returnCaseId },
})

async function reversedOn(rows: ReturnType<typeof row>[], caseRefund: boolean): Promise<number> {
  const tx = { salesOrderRefundLine: { findMany: async () => rows }, taxRate: { findMany: async () => [] } }
  // Two units of 10 of line a.
  const result = await orderDiscountReversalParts(tx as never, {
    orderId: 'o', order: order as never, fxRate: 1, refundedNetByLine: new Map([['a', 20]]), postedInvoiceCodes: null, caseRefund,
  })
  assert.ok('parts' in result)
  return result.parts.reduce((sum, part) => sum + part.foreign, 0)
}

test('goodwill and agreed amounts of earlier cases take nothing off the discount of units claimed after them', async () => {
  assert.equal(await reversedOn([row(null, 30)], true), 10, 'goodwill on the line')
  assert.equal(await reversedOn([row('claim', 30, 30)], true), 10, 'an agreed amount')
  // Units paid at their price did take their share, and count: these two complete the rate.
  assert.equal(await reversedOn([row('claim', 30)], true), 25)
  // A refund that is not from a case keeps counting every sale row, as before.
  assert.equal(await reversedOn([row(null, 30, null, null)], true), 25)
  assert.equal(await reversedOn([row(null, 30)], false), 25)
})
