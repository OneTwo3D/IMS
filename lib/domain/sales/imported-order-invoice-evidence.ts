/**
 * WHAT IMS KNOWS ABOUT HOW AN ORDER'S SALES INVOICE WAS TREATED FOR EU VAT: the order's regime stamp and the invoice CREATE that posted the document.
 *
 * Read by the two places that must not let an update of a treated invoice go out untreated: the builder of the update (imported-order-invoice-treatment.ts) and the Xero poster
 * (scheme-posting-check.ts). Both use this one reading, so an edit the builder leaves alone is never refused at posting for the same reason.
 *
 * THE ORIGINAL CREATE is the OLDEST Xero SALES_INVOICE row of the order (never a parallel-phase draft) that names the document. Never the latest row: an untreated update may already have posted.
 * An order with no such row has an invoice IMS did not post (nothing to judge it by), unless a create that may have reached Xero carried the scheme marker and was never linked (`unlinkedScheme`).
 */
import type { db } from '@/lib/db'
import { EU_VAT_TREATMENT_PAYLOAD_KEY } from '@/lib/domain/accounting/eu-vat-treatment'
import { ledgerStanding } from '@/lib/domain/accounting/ledger-standing'
import { isParallelDraftSyncRow } from '@/lib/domain/accounting/parallel-draft-invoice'

export type EvidenceReader = Pick<typeof db, 'salesOrder' | 'accountingSyncLog'>

export type TreatmentMarker = {
  applied?: unknown
  route?: unknown
  regime?: unknown
  vatAccount?: unknown
  schemePostingTaxType?: unknown
  feesRecoded?: unknown
  orderTotal?: unknown
}

export function treatmentMarkerOf(payload: unknown): TreatmentMarker | null {
  if (typeof payload !== 'object' || payload === null) return null
  const marker = (payload as Record<string, unknown>)[EU_VAT_TREATMENT_PAYLOAD_KEY]
  return typeof marker === 'object' && marker !== null ? (marker as TreatmentMarker) : null
}

/** The treatment changed the document: a scheme or B2B route, or a landed-cost fee re-coded. `applied: true` alone does not say so (a released ordinary hold writes route `none`). */
export function isTreatedMarker(marker: TreatmentMarker | null): boolean {
  if (marker === null || marker.applied !== true) return false
  return marker.route === 'scheme' || marker.route === 'b2b_zero_rate' || Number(marker.feesRecoded ?? 0) > 0
}

export function isSchemeMarker(marker: TreatmentMarker | null): boolean {
  return marker !== null && marker.applied === true && marker.route === 'scheme'
}

export type StampEvidence = {
  regime: string
  vatAccount: string | null
  destination: string | null
  vatTotal: string | null
  schemePostingTaxType: string | null
}

export type ImportedInvoiceEvidence = {
  /** The stamped regime, or null when the order has no stamp or was stamped as outside the scheme. */
  stamp: StampEvidence | null
  /** The payload of the create that posted `accountingInvoiceId`, or null when IMS has no row naming that document. */
  original: Record<string, unknown> | null
  /** No row names the document, but a create that may have reached Xero carried the scheme marker. */
  unlinkedScheme: boolean
}

const text = (value: unknown): string | null => (typeof value === 'string' && value.trim() !== '' ? value.trim() : null)
const record = (value: unknown): Record<string, unknown> => (typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {})

export async function readImportedInvoiceStamp(client: Pick<typeof db, 'salesOrder'>, orderId: string): Promise<StampEvidence | null> {
  const row = await client.salesOrder.findUnique({
    where: { id: orderId },
    select: { euVatRegime: true, euVatLineAccount: true, euVatRegimeBasis: true },
  })
  if (!row?.euVatRegime) return null
  const scheme = record(record(row.euVatRegimeBasis).scheme)
  return {
    regime: row.euVatRegime,
    vatAccount: text(row.euVatLineAccount),
    destination: text(scheme.destination),
    vatTotal: text(scheme.vatTotal),
    schemePostingTaxType: text(scheme.schemePostingTaxType),
  }
}

export async function readImportedInvoiceEvidence(client: EvidenceReader, orderId: string, accountingInvoiceId: string): Promise<ImportedInvoiceEvidence> {
  const stamp = await readImportedInvoiceStamp(client, orderId)
  const rows = (await client.accountingSyncLog.findMany({
    where: { connector: 'xero', type: 'SALES_INVOICE', referenceType: 'SalesOrder', referenceId: orderId },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: { status: true, externalTransactionId: true, abandonedBeforeRemoteCall: true, settlementBasis: true, payload: true },
  })).filter((row) => !isParallelDraftSyncRow(row))
  const original = rows.find((row) => row.externalTransactionId === accountingInvoiceId)
  if (original) return { stamp, original: record(original.payload), unlinkedScheme: false }
  const unlinkedScheme = rows.some((row) => {
    if (!isSchemeMarker(treatmentMarkerOf(row.payload))) return false
    const standing = ledgerStanding(row)
    if (standing === 'PROVEN_NOT_POSTED' || standing === 'SHADOW_NOT_SENT_BY_IMS' || standing === 'ASSERTED_NOT_POSTED') return false
    // Cancelled and naming no document: superseded or abandoned. A row naming ANOTHER document is that document's, not this one's.
    return !(row.status === 'CANCELLED' || (row.externalTransactionId ?? '').trim() !== '')
  })
  return { stamp, original: null, unlinkedScheme }
}
