/**
 * The connector side of "verify absent in the accounting system" (lib/domain/accounting/verify-absent.ts has the rule).
 *
 * READ-ONLY by construction: every call here is a GET, and it is made only from the verification's own server action, behind its read gate.
 * The domain asks a generic question (is there a document with this number?) and gets one of three shapes back; this adapter is where a
 * connector's own lookup is turned into them. An exhaustive `switch` over `AccountingConnectorId`: a ledger registered without an arm here is
 * a `tsc` error, because the caller would otherwise read the silence of a missing arm as "nothing found".
 *
 * WHAT THE XERO ARM DOES. It reuses the invoice-number lookup the sales-invoice create fence already trusts (lookupXeroInvoiceNumberClaim):
 * an explicitly paged `GET Invoices?InvoiceNumbers=<n>`, where a full page, a multi-page answer, an answer with no organisation, a comma in the
 * number (a list separator) and a document with no id are all LOOKUP FAILURES, never an empty answer. On top of that it refuses an answer in
 * which Xero returned documents that are NOT under the number asked (the filter was not honoured: the answer is not about this number), and
 * it reports every document that holds the number, whatever its status, as FOUND. The request names every status explicitly (DRAFT, SUBMITTED, AUTHORISED, PAID, VOIDED, DELETED) so that "DELETED = not absent" does not rest on the ledger's default filter.
 *
 * ACCREC only, like the create fence: a supplier bill sharing the number is not a claim on the sales-invoice sequence (lookupXeroInvoiceNumberClaim).
 */

import type { AccountingConnectorId } from '@/lib/connectors/accounting-registry'
import type { AbsenceAnswer, AbsenceQuery } from '@/lib/domain/accounting/verify-absent'
import { xeroInvoiceNumberIdentity } from '@/lib/domain/accounting/invoice-number-ownership'

export async function lookupDocumentAbsence(connector: AccountingConnectorId, query: AbsenceQuery): Promise<AbsenceAnswer> {
  switch (connector) {
    case 'xero': {
      const [{ xeroGet }, { lookupXeroInvoiceNumberClaim }] = await Promise.all([
        import('./xero/api'),
        import('./xero/invoice-number-claim'),
      ])
      const { lookupXeroInvoicesByReference } = await import('./xero/invoice-reference-claim')
      const deps = { get: (path: string) => xeroGet(path) } as never
      return lookupAbsenceByXeroInvoiceNumber(query, deps, lookupXeroInvoiceNumberClaim, lookupXeroInvoicesByReference)
    }
  }
}

type LookupGet = Parameters<typeof import('./xero/invoice-number-claim').lookupXeroInvoiceNumberClaim>[1]

/** Exported for tests: the Xero arm with the transport and the claim lookup injected, so no network is involved. */
export async function lookupAbsenceByXeroInvoiceNumber(
  query: AbsenceQuery,
  deps: NonNullable<LookupGet>,
  lookup: typeof import('./xero/invoice-number-claim').lookupXeroInvoiceNumberClaim,
  referenceLookup: typeof import('./xero/invoice-reference-claim').lookupXeroInvoicesByReference,
): Promise<AbsenceAnswer> {
  // Capture the raw rows so an answer that is NOT about the number asked can be told from an empty one.
  let rawNumbers: string[] | null = null
  const recording: NonNullable<LookupGet> = {
    get: async <T>(path: string) => {
      const response = await deps.get<T>(path)
      const data = response.data as { Invoices?: Array<{ InvoiceNumber?: unknown }> } | undefined
      if (response.ok && data && Array.isArray(data.Invoices)) {
        rawNumbers = data.Invoices.map((inv) => (typeof inv?.InvoiceNumber === 'string' ? inv.InvoiceNumber : ''))
      }
      return response
    },
  }
  const result = await lookup(query.documentNumber, recording, { allStatuses: true })
  if (!result.ok) {
    return { kind: 'UNANSWERED', reason: result.error, ...(result.unaskable ? { unaskable: true } : {}) }
  }
  if (result.claims.length > 0) {
    return {
      kind: 'FOUND',
      tenantId: result.tenantId,
      documents: result.claims.map((claim) => ({ id: claim.invoiceId, number: claim.invoiceNumber, status: claim.status })),
    }
  }
  // No claim. That is an EMPTY answer only if Xero returned nothing under any number: a document under a different number means the filter
  // was not honoured, and an answer that is not about this number is not evidence about it.
  const wanted = xeroInvoiceNumberIdentity(query.documentNumber)
  const strays = (rawNumbers ?? []).filter((number) => xeroInvoiceNumberIdentity(number) !== wanted)
  if (strays.length > 0) {
    return { kind: 'UNANSWERED', reason: `the lookup returned ${strays.length} document(s) that do not carry the number asked about, so its answer is not about that number` }
  }
  // SECOND QUESTION: any ACCREC invoice carrying the order's Reference, under ANY number (a hand post under the ledger's own number, or a renumbered document).
  // Absent needs BOTH lookups empty, from the same organisation.
  const byReference = await referenceLookup(query.reference, deps as never)
  if (!byReference.ok) {
    return { kind: 'UNANSWERED', reason: `the lookup by order reference failed: ${byReference.error}`, ...(byReference.unaskable ? { unaskable: true } : {}) }
  }
  if (byReference.tenantId !== result.tenantId) {
    return { kind: 'UNANSWERED', reason: 'the two lookups were answered by different organisations, so their answers cannot be combined' }
  }
  if (byReference.claims.length > 0) {
    return {
      kind: 'FOUND',
      tenantId: byReference.tenantId,
      documents: byReference.claims.map((claim) => ({ id: claim.invoiceId, number: claim.invoiceNumber, status: claim.status })),
    }
  }
  return { kind: 'ABSENT', tenantId: result.tenantId, connectionGeneration: result.connectionGeneration ?? null }
}
