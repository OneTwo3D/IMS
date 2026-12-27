/** A return case's refund proposal on an order with a gift card and a discount over the whole order, against a real database. */
import './scratch-database-setup'
import './no-warehouse-connected'

import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'

import { mockRequestEnvironment, withCaseRefunds, RUN } from './return-case-refund-fixtures'

mockRequestEnvironment()
const skip = !RUN

test('[gift card case refund] a part refund that includes the card on a discounted order: the proposal says so as its warning and the request stops with nothing recorded', { skip }, async () => {
  await withCaseRefunds({ lines: [1, 2], layers: [{ wh: 'A' as const, qty: 3, cost: 4 }], discount: 5 }, async (w) => {
    const cardId = w.lines[0]!
    const suffix = randomUUID().slice(0, 8)
    const invoiceId = `INV-GC-CASE-${suffix}`
    await w.db.salesOrderLine.update({ where: { id: cardId }, data: { sku: `GIFT-${suffix}`, taxRateId: null, taxForeign: '0', taxBase: '0' } })
    await w.db.salesOrder.update({ where: { id: w.s.orderId }, data: { accountingInvoiceId: invoiceId } })
    const card = await w.db.salesOrderLine.findUniqueOrThrow({ where: { id: cardId }, select: { description: true, productId: true } })
    await w.db.accountingSyncLog.create({
      data: {
        connector: 'xero', type: 'SALES_INVOICE', status: 'SYNCED', externalTransactionId: invoiceId, referenceType: 'SalesOrder', referenceId: w.s.orderId,
        payload: { lines: [{ ...(card.productId ? { itemCode: `GIFT-${suffix}` } : {}), description: card.description, quantity: 1, unitAmount: 10, accountCode: '200', taxType: 'NONE', noTaxKind: 'gift-card-no-tax' }] },
      },
    })
    try {
      await w.batch()
      const caseId = await w.open('CANCEL', 1)
      const { proposeCaseRefund } = await import('@/lib/domain/returns/case-refund')
      const proposal = await w.db.$transaction((tx) => proposeCaseRefund(tx, caseId))
      assert.match(proposal.warning ?? '', /cannot tell how much of it belongs to the gift card/)
      await assert.rejects(() => w.request(caseId), /cannot tell how much of it belongs to the gift card/)
      assert.equal((await w.refunds()).length, 0)
    } finally {
      await w.db.accountingSyncLog.deleteMany({ where: { referenceId: w.s.orderId, type: 'SALES_INVOICE' } })
    }
  })
})
