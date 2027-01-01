import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { config } from 'dotenv'

import { Prisma } from '../../app/generated/prisma/client'

/** Two workers making the same IMS invoice PDF at once make ONE document. GATED on RUN_DB_CONCURRENCY_TESTS (npm run test:concurrency). */
const skip = process.env.RUN_DB_CONCURRENCY_TESTS !== '1'

test('two workers at once make one document', { skip }, async () => {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  process.env.INVOICE_PDF_STORAGE_DIR = mkdtempSync(path.join(os.tmpdir(), 'imsinv-'))
  const { db } = await import('../../lib/db')
  const { ensureInvoiceDocument } = await import('../../lib/domain/invoice-documents/fetch-service')
  // The order is marked as IMS's directly, so the test does not change the switch other files read.
  for (let pass = 0; pass < 5; pass++) {
    const suffix = randomUUID().slice(0, 8)
    const ledgerId = randomUUID()
    const order = await db.salesOrder.create({
      data: {
        orderNumber: `IMSRACE-${suffix}`, invoiceNumber: `INV-${suffix}`, accountingInvoiceId: ledgerId, customerName: 'Example Buyer', status: 'SHIPPED',
        currency: 'GBP', fxRateToBase: new Prisma.Decimal('1'), subtotalForeign: new Prisma.Decimal('100'), totalForeign: new Prisma.Decimal('100'),
        subtotalBase: new Prisma.Decimal('100'), taxBase: new Prisma.Decimal('0'), totalBase: new Prisma.Decimal('100'),
      },
      select: { id: true },
    })
    try {
      await db.invoiceDocumentFetchState.create({ data: { subjectKey: `${order.id}:INVOICE:-`, orderId: order.id, kind: 'INVOICE', source: 'IMS' } })
      let reads = 0
      const never = async (): Promise<never> => { throw new Error('the ledger PDF route must not be used') }
      const deps: import('../../lib/domain/invoice-documents/fetch-service').InvoiceDocumentDeps = {
        lookupInvoiceClaims: never, lookupCreditNoteClaims: never, downloadPdf: never, now: () => new Date(),
        readPostedInvoice: async () => {
          reads++
          await new Promise((resolve) => setTimeout(resolve, 50))
          return { ok: true, document: {
            id: ledgerId, number: `INV-${suffix}`, status: 'AUTHORISED', date: '2027-01-05', dueDate: null, currency: 'GBP', currencyRate: '1', amountsInclusive: false,
            subTotal: '100', totalTax: '0', total: '100', amountDue: '100', reference: null, contactName: null,
            lines: [{ description: 'Widget', quantity: '1', lineAmount: '100', taxAmount: '0', taxType: 'NONE', accountCode: '200', itemCode: '' }],
          } }
        },
        readLedgerTaxRates: async () => ({ ok: true, rates: new Map() }),
      }
      const run = () => ensureInvoiceDocument({ orderId: order.id, kind: 'INVOICE', ignoreBackoff: true }, deps)
      const outcomes = await Promise.all([run(), run()])
      assert.ok(outcomes.some((o) => o.status === 'stored'), JSON.stringify(outcomes))
      assert.ok(outcomes.every((o) => o.status === 'stored' || o.status === 'busy'), JSON.stringify(outcomes))
      assert.ok(reads >= 1)
      assert.equal(await db.salesOrderInvoiceDocument.count({ where: { orderId: order.id } }), 1)
    } finally {
      await db.salesOrderInvoiceDocument.deleteMany({ where: { orderId: order.id } })
      await db.invoiceDocumentFetchState.deleteMany({ where: { orderId: order.id } })
      await db.salesOrder.delete({ where: { id: order.id } })
    }
  }
})
