/**
 * The SECOND read-only question "verify absent" asks: does ANY ACCREC invoice carry this REFERENCE (the order number IMS sends as `Reference` on the create)?
 *
 * The invoice-number lookup cannot see a document hand-posted under the ledger's own number, or renumbered there afterwards. The Reference is the one other
 * thing the create sends that identifies the order, so a hit under ANY number counts as found. Same fail-closed rules as the number lookup
 * (invoice-number-claim.ts): a full page, a multi-page answer, a response naming no organisation, an error, a document returned that does not carry the
 * reference asked for (the filter was not honoured) or a reference that would break the where clause are all lookup failures, never an empty answer.
 * Every status is named explicitly so the answer does not rest on the ledger's default filter.
 */

import { xeroGet } from './api'
import { PAGE_SIZE } from './invoice-delta'
import { ALL_INVOICE_STATUSES } from './invoice-number-claim'
import type { InvoiceNumberLookup, LedgerInvoiceClaim } from '@/lib/domain/accounting/invoice-number-ownership'

type LookupDeps = {
  get: <T>(path: string) => Promise<{ ok: boolean; status: number; data?: T; error?: string; tenantId?: string; connectionGeneration?: string | null }>
}

type Row = { InvoiceID?: unknown; InvoiceNumber?: unknown; Type?: unknown; Status?: unknown; Reference?: unknown }

const asString = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() ? value.trim() : undefined)

/** Characters that could end the quoted string of the where clause, or are not plain text. */
// eslint-disable-next-line no-control-regex
const UNSAFE_REFERENCE = /["\\\u0000-\u001f\u007f]/

export async function lookupXeroInvoicesByReference(
  reference: string,
  deps: LookupDeps = { get: (path) => xeroGet(path) },
): Promise<InvoiceNumberLookup & { strays?: number }> {
  const wanted = reference.trim()
  if (!wanted) return { ok: false, error: 'no reference to look up' }
  if (UNSAFE_REFERENCE.test(wanted)) {
    return { ok: false, unaskable: true, error: `reference ${JSON.stringify(wanted)} contains a quote, backslash or control character that cannot be placed in the where clause safely, so IMS cannot ask precisely` }
  }
  const where = `Type=="ACCREC"&&Reference=="${wanted}"`
  let res: Awaited<ReturnType<LookupDeps['get']>> & { data?: { Invoices?: Row[]; pagination?: { pageCount?: unknown } } }
  try {
    res = await deps.get(`Invoices?where=${encodeURIComponent(where)}&Statuses=${ALL_INVOICE_STATUSES}&page=1&pageSize=${PAGE_SIZE}`)
  } catch (error) {
    return { ok: false, error: `the reference lookup threw: ${String(error)}` }
  }
  if (!res.ok) return { ok: false, error: res.error ?? `reference lookup failed with HTTP ${res.status}`, httpStatus: res.status }
  if (!res.data || !Array.isArray(res.data.Invoices)) return { ok: false, error: 'the reference lookup returned no Invoices array' }
  const tenantId = typeof res.tenantId === 'string' ? res.tenantId.trim() : ''
  if (!tenantId) return { ok: false, error: `the reference lookup for ${wanted} did not report which organisation answered it` }
  const rows = res.data.Invoices
  if (rows.length >= PAGE_SIZE) return { ok: false, error: `the reference lookup filled its page (${rows.length} documents) for ${wanted}, so it cannot show that it saw every match` }
  const pageCount = res.data.pagination?.pageCount
  if (typeof pageCount === 'number' && pageCount > 1) return { ok: false, error: `the reference lookup for ${wanted} spans ${pageCount} pages, so one page is not the whole answer` }

  const claims: LedgerInvoiceClaim[] = []
  for (const row of rows) {
    const rowReference = asString(row?.Reference)
    if (rowReference === undefined || rowReference.toLowerCase() !== wanted.toLowerCase()) {
      return { ok: false, error: `the reference lookup returned a document that does not carry the reference ${wanted}, so its answer is not about that reference` }
    }
    const type = asString(row?.Type)
    if (type !== undefined && type.toUpperCase() !== 'ACCREC') continue
    const invoiceId = asString(row?.InvoiceID)
    if (!invoiceId) return { ok: false, error: `a document carries reference ${wanted} but the lookup returned no InvoiceID` }
    claims.push({ invoiceId, invoiceNumber: asString(row?.InvoiceNumber) ?? '(no number)', status: asString(row?.Status) ?? 'UNKNOWN' })
  }
  return { ok: true, claims, tenantId, ...(res.connectionGeneration !== undefined ? { connectionGeneration: res.connectionGeneration } : {}) }
}
