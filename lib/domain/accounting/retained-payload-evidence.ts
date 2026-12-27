import { Prisma } from '@/app/generated/prisma/client'
import { ACCOUNTING_PAYLOAD_CONNECTION_KEY } from '@/lib/connectors/accounting-connection-provenance'
import { ADJUSTMENT_COGS_MARK } from '@/lib/domain/accounting/adjustment-cogs-row'

/**
 * WHAT DATA RETENTION MUST LEAVE IN AN `AccountingSyncLog.payload` IT EMPTIES, and what a reader does about a row emptied before this existed.
 *
 * Emptying a payload removes the personal data, but some of its fields are the record of WHICH posting the row was. A row whose outcome was never
 * proven (cancelled after a claim, or typed in by an operator) is only found again through them: without `_idempotencyKey` the prior-attempt
 * lookup misses it, and the same document can be queued, and posted, a second time.
 *
 * NONE OF THESE MAY HOLD PERSONAL DATA: internal ids, content hashes, ledger document ids, the connection id, a yes/no mark and the EU VAT treatment facts.
 * A new reader of an emptied payload adds its field here (tests/domain/accounting/retained-payload-evidence.test.ts pins the list).
 */
export const RETAINED_EVIDENCE_PAYLOAD_KEYS = [
  /** Which posting this is: the prior-attempt lookup, the partial unique index, the accounting event mirror and reconciliation read it. */
  '_idempotencyKey',
  /** The ledger document an update or follow-up is about: the bill-deletion check, the document anchors and the posted-invoice walk. */
  'accountingInvoiceId',
  'creditNoteId',
  /** Whether the invoice was sent under an EU VAT scheme: a later credit note is built in the same shape. */
  '_euVatTreatment',
  /** That a stock adjustment journal has a row in the COGS sub-ledger: without it the cross-check would leave the emptied journal out but count the row. */
  ADJUSTMENT_COGS_MARK,
  /** The organisation the row was raised against. */
  ACCOUNTING_PAYLOAD_CONNECTION_KEY,
] as const

/** The evidence fields of a payload, or null when it holds none (the row then empties to `{}`, as before). */
export function retainedPayloadEvidence(payload: unknown): Record<string, unknown> | null {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return null
  const record = payload as Record<string, unknown>
  const kept: Record<string, unknown> = {}
  for (const key of RETAINED_EVIDENCE_PAYLOAD_KEYS) if (record[key] !== undefined && record[key] !== null) kept[key] = record[key]
  return Object.keys(kept).length > 0 ? kept : null
}

/** Types that restate an existing document: sending one again cannot create a second document, so an unidentifiable old row does not stop them. */
const RESTATING_TYPES: ReadonlySet<string> = new Set(['SALES_INVOICE_UPDATE', 'PURCHASE_INVOICE_UPDATE'])

/** (type, referenceType) pairs with one posting per record: any posted row of the record IS that posting. */
const ONE_POSTING_PER_RECORD: ReadonlySet<string> = new Set([
  'CREDIT_NOTE:SalesOrderRefund',
  'COGS_REVERSAL:SalesOrderRefund',
  // One journal per booking of returned goods on a return case, and one per booking taken back.
  'COGS_REVERSAL:ReturnCaseReceipt',
  'COGS_REVERSAL:ReturnCaseReceiptReversal',
  'PURCHASE_INVOICE:PurchaseInvoice',
  'PURCHASE_CREDIT_NOTE:SupplierCreditNote',
])

/**
 * ROWS EMPTIED BEFORE THE KEY WAS KEPT. Such a row cannot say which posting it was, so it is identified by what its columns still say: the
 * connector, type and record it belongs to (the caller's scope). It is returned as a prior attempt, so the enqueue asks for a check instead of
 * posting past it:
 *   - a FAILED or CANCELLED row with no document id (nothing proves it never reached the ledger), for any type that creates a document;
 *   - additionally, a row naming a document, where the record has one posting of this type, so that posting is already there.
 * Null for a restating type. The ledger standing of what matches is judged by the caller's classifyPriorAttempts, as for any other row.
 */
export function emptiedWithoutKeyWhere(scope: { type: string; referenceType: string }): Prisma.AccountingSyncLogWhereInput | null {
  if (RESTATING_TYPES.has(scope.type)) return null
  return {
    backReferenceEvidenceCompactedAt: { not: null },
    payload: { path: ['_idempotencyKey'], equals: Prisma.AnyNull },
    ...(ONE_POSTING_PER_RECORD.has(`${scope.type}:${scope.referenceType}`)
      ? {}
      : { externalTransactionId: null, status: { in: ['FAILED', 'CANCELLED'] } }),
  }
}
