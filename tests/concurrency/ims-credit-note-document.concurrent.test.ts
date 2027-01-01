import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { config } from 'dotenv'

import { Prisma } from '../../app/generated/prisma/client'

/** Two workers making the same IMS credit note PDF at once make ONE document. GATED on RUN_DB_CONCURRENCY_TESTS (npm run test:concurrency). */
const skip = process.env.RUN_DB_CONCURRENCY_TESTS !== '1'

test('two workers at once make one credit note document', { skip }, async () => {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  process.env.INVOICE_PDF_STORAGE_DIR = mkdtempSync(path.join(os.tmpdir(), 'imscn-'))
  const { db } = await import('../../lib/db')
  const { ensureInvoiceDocument } = await import('../../lib/domain/invoice-documents/fetch-service')
  const money = (value: string) => new Prisma.Decimal(value)
  // The refund is marked as IMS's directly, so the test does not change the switch other files read.
  for (let pass = 0; pass < 5; pass++) {
    const suffix = randomUUID().slice(0, 8)
    const ledgerId = randomUUID()
    const order = await db.salesOrder.create({
      data: {
        orderNumber: `IMSCNRACE-${suffix}`, invoiceNumber: `INV-${suffix}`, customerName: 'Example Buyer', status: 'SHIPPED',
        currency: 'GBP', fxRateToBase: money('1'), subtotalForeign: money('100'), totalForeign: money('100'), subtotalBase: money('100'), taxBase: money('0'), totalBase: money('100'),
      },
      select: { id: true },
    })
    const refund = await db.salesOrderRefund.create({
      data: {
        orderId: order.id, creditNoteNumber: `CN-${suffix}`, totalForeign: money('100'), totalBase: money('100'), totalsBasis: 'NET',
        accountingCreditNoteId: ledgerId, accountingCreditNoteConnector: 'xero',
        lines: { create: [{ description: 'Widget', qty: money('1'), unitPriceForeign: money('100'), unitPriceBase: money('100'), totalForeign: money('100'), totalBase: money('100') }] },
      },
      select: { id: true },
    })
    try {
      await db.accountingSyncLog.create({
        data: {
          connector: 'xero', type: 'CREDIT_NOTE', status: 'SYNCED', referenceType: 'SalesOrderRefund', referenceId: refund.id, externalTransactionId: ledgerId,
          payload: { lineAmountsIncludeTax: false, lines: [{ description: 'Widget', quantity: 1, unitAmount: 100, taxType: 'NONE' }] },
        },
      })
      await db.invoiceDocumentFetchState.create({ data: { subjectKey: `${order.id}:CREDIT_NOTE:${refund.id}`, orderId: order.id, refundId: refund.id, kind: 'CREDIT_NOTE', source: 'IMS' } })
      const never = async (): Promise<never> => { throw new Error('the ledger PDF route must not be used') }
      const deps: import('../../lib/domain/invoice-documents/fetch-service').InvoiceDocumentDeps = {
        lookupInvoiceClaims: never, lookupCreditNoteClaims: never, downloadPdf: never, now: () => new Date(),
        readPostedCreditNote: async () => {
          await new Promise((resolve) => setTimeout(resolve, 50))
          return { ok: true, document: {
            id: ledgerId, number: `CN-${suffix}`, status: 'AUTHORISED', date: '2027-01-06', dueDate: null, currency: 'GBP', currencyRate: '1', amountsInclusive: false,
            subTotal: '100', totalTax: '0', total: '100', amountDue: null, reference: null, contactName: null,
            lines: [{ description: 'Widget', quantity: '1', lineAmount: '100', taxAmount: '0', taxType: 'NONE', accountCode: '200', itemCode: '' }],
          } }
        },
        readLedgerTaxRates: async () => ({ ok: true, rates: new Map() }),
      }
      const run = () => ensureInvoiceDocument({ orderId: order.id, kind: 'CREDIT_NOTE', refundId: refund.id, ignoreBackoff: true }, deps)
      const outcomes = await Promise.all([run(), run()])
      assert.ok(outcomes.some((o) => o.status === 'stored'), JSON.stringify(outcomes))
      assert.ok(outcomes.every((o) => o.status === 'stored' || o.status === 'busy'), JSON.stringify(outcomes))
      assert.equal(await db.salesOrderInvoiceDocument.count({ where: { orderId: order.id } }), 1)
    } finally {
      await db.accountingSyncLog.deleteMany({ where: { referenceId: refund.id } })
      await db.salesOrderInvoiceDocument.deleteMany({ where: { orderId: order.id } })
      await db.invoiceDocumentFetchState.deleteMany({ where: { orderId: order.id } })
      await db.salesOrderRefundLine.deleteMany({ where: { refundId: refund.id } })
      await db.salesOrderRefund.delete({ where: { id: refund.id } })
      await db.salesOrder.delete({ where: { id: order.id } })
    }
  }
})
