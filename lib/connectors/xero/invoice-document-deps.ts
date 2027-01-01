import { db } from '@/lib/db'
import { toDecimal } from '@/lib/domain/math/decimal'
import { readStoredXeroList, type Client } from '@/lib/tax/purchase-tax-import'
import type { InvoiceDocumentDeps } from '@/lib/domain/invoice-documents/fetch-service'
import { xeroDayCallsRemaining } from './api'
import { organisationDayCallsRemaining } from './day-limit-observation'
import { getStoredXeroTenantId } from './auth'
import { readPostedXeroCreditNote, readPostedXeroInvoice } from './posted-document-read'
import { downloadLedgerDocumentPdf, lookupInvoiceDocumentClaims, lookupSalesCreditNoteDocumentClaims } from './invoice-document-source'

/** The ledger-backed dependencies of the invoice-document fetch: read-only Xero calls behind the connector's budget. */
export function xeroInvoiceDocumentDeps(): InvoiceDocumentDeps {
  return {
    lookupInvoiceClaims: lookupInvoiceDocumentClaims,
    lookupCreditNoteClaims: lookupSalesCreditNoteDocumentClaims,
    downloadPdf: downloadLedgerDocumentPdf,
    // For the invoices and credit notes IMS renders itself (lib/domain/invoice-documents/ims): the posted entry as data, and the rates of its tax types.
    readPostedInvoice: (documentId) => readPostedXeroInvoice(documentId),
    readPostedCreditNote: (documentId) => readPostedXeroCreditNote(documentId),
    readLedgerTaxRates: async () => {
      const read = await readStoredXeroList(db as unknown as Client, new Date(), await getStoredXeroTenantId())
      if (!read.ok) return { ok: false, error: `the stored Xero tax-rate list cannot be relied on (${read.refusal.code}: ${read.refusal.detail})` }
      const rates = new Map<string, string>()
      for (const row of read.list.rows) {
        const percent = row.effectiveRate ?? row.displayTaxRate
        if (percent !== null) rates.set(row.taxType, toDecimal(percent).div(100).toFixed())
      }
      return { ok: true, rates }
    },
    now: () => new Date(),
    // o3d-hvzdx: the organisation's allowance as every worker last saw it, not only this process (null when nothing fresh is known: the sweep waits).
    // #1132 LOW-7: read for the organisation IMS is connected to now (no tenant connected: unknown, the sweep waits).
    dayCallsRemaining: async () => organisationDayCallsRemaining(xeroDayCallsRemaining(), await getStoredXeroTenantId().catch(() => null)),
  }
}
