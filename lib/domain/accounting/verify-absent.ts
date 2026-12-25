import {
  ACCOUNTING_CONNECTION_RAISED_DISCONNECTED,
  readAccountingOriginRecord,
} from '@/lib/connectors/accounting-connection-provenance'
import { withLedgerCheck } from '@/lib/domain/accounting/hand-post-instruction'
import { accountingIdProvenanceFor } from '@/lib/connectors/accounting-id-provenance'
import { ledgerStanding, type LedgerStanding } from '@/lib/domain/accounting/ledger-standing'
import { OPERATOR_ASSERTION_SETTLEMENT_BASIS, isDailyBatchSyncType } from '@/lib/domain/accounting/sync-row-settlement'

// ---------------------------------------------------------------------------
// VERIFY ABSENT IN THE ACCOUNTING SYSTEM - the decision, pure (no database, no network).
//
// THE GAP. Decision C1 (an operator's NOT_POSTED is not proof) made the order delete guard refuse a hard delete while a sales-invoice sync
// row stands ASSERTED_NOT_POSTED (an operator settled it "not posted") or UNKNOWN (retired with no pre-call proof). Nothing recorded the check
// an operator makes by looking in the accounting system, so for such an order "cancel instead of delete" was the only remedy for ever.
//
// THE REMEDY (owner ruling, option A). IMS asks the accounting system itself, READ-ONLY, by the document number the row's own stored request
// carries, and only when the system answers DEFINITIVELY "no such document" stamps VERIFIED_ABSENT (sync-row-settlement.ts), which
// ledger-standing reads as PROVEN_NOT_POSTED, in one compare-and-swap. This file is the whole decision; verify-absent-service.ts does the I/O.
//
// WHAT COUNTS AS "DEFINITIVELY ABSENT", AND WHAT DOES NOT. The ledger must have answered, for the organisation the row was raised against,
// and the answer must be EMPTY. Every other shape is a refusal that names itself:
//
//   a document is FOUND (any status)   -> NOT absent. The default, and deliberate: a VOIDED or DELETED document is still a document the ledger
//                                         holds a record of (a voided invoice stays in the books; a deleted one may be restorable), and "absent"
//                                         is a claim that deletes the only local record of it. The refusal names the status, so the operator is
//                                         told "it exists, as VOIDED" rather than "failed". A voided invoice needs its record kept: cancel the order.
//   the lookup fails (error, timeout, auth, not connected, rate limit, a page that cannot prove it is complete, a response with no
//   organisation)                       -> UNANSWERED: nothing is recorded. An unanswered question is never read as an empty answer.
//   a document came back that is not the one asked about, or the number is one the question cannot be asked of precisely -> UNANSWERED.
//   the organisation that answered is not the one the row was raised against, or the row records no organisation -> refused: an empty answer
//                                         from a different ledger says nothing about this row.
//
// THE RESIDUAL WINDOW, STATED. "Absent" is as of the instant of the lookup. A request already on the wire when the row was retired could in
// principle land afterwards; that is the same window C1 named for the operator's claim, and it is why the instant and the organisation are
// recorded in the audit row. The stamp is a ledger answer, not a promise about the future.
//
// WHAT IS NOT VERIFIABLE, AND WHY (left out on purpose).
//   * DAILY_BATCH_* rows: a batch journal is posted with a narration that names no batch reference and no key the ledger can be filtered by, so
//     there is nothing to ask "no such document" about. Refused by name; the batch remedies stand (cancel the order, reverse the journal).
//   * SALES_INVOICE_UPDATE and every other type: the update acts on an invoice that already exists, so the existence of the invoice says nothing
//     about whether the update landed. Refused by name.
//   * FAILED / PROCESSING rows: they have their own remedies (retry, or the per-row settlement), and a retry-able row must not be retired by a
//     lookup. Settle the row first; the resulting ASSERTED_NOT_POSTED row is what this verifies.
//   * Rows that name a document id: they are ASSERTED_POSTED or CONFIRMED_POSTED, never "absent".
// ---------------------------------------------------------------------------

/** The sync types a verification can be asked of: the document is looked up by the number its own stored request carries. */
export const VERIFY_ABSENT_SYNC_TYPE = 'SALES_INVOICE'

/** One claim lease (INTEGRATION_OUTBOX_DRAIN_LEASES_MS.xeroAccountingEntry, 15 min) plus five minutes for the ledger call and its retries. */
export const VERIFY_ABSENT_IN_FLIGHT_WINDOW_MS = 900_000 + 300_000

/**
 * A SALES_INVOICE posting refusal an operator RESOLVED BY HAND (handled_manually), SUPPRESSED, or CLAIMED for hand posting: the invoice may stand in the
 * ledger under a number IMS never asked about (hand-posted under the ledger's own number, or renumbered there), which the number lookup cannot see.
 * Verification refuses while one exists (including one still outstanding), and the order delete guard keeps blocking on it whatever the standing of the sync rows.
 */
export function handPostedSalesInvoiceRefusalWhere(orderId: string) {
  return {
    type: { in: ['SALES_INVOICE', 'SALES_INVOICE_UPDATE'] },
    referenceType: 'SalesOrder',
    referenceId: orderId,
    // resolvedAt null = still OUTSTANDING: the operator may have keyed the hand post into the ledger and not marked it yet.
    OR: [{ resolution: 'handled_manually' }, { suppressedAt: { not: null } }, { handPostClaimedAt: { not: null } }, { resolvedAt: null }],
  }
}

export const HAND_POST_RECORDED_REFUSAL = withLedgerCheck('A sales-invoice posting for this order is marked handled after hand posting, suppressed, claimed for hand posting or still outstanding (a hand post may be keyed in and not yet marked), so the invoice may stand in the accounting system under a number IMS never asked about, which a number lookup cannot see. IMS will not call this order proven absent and keeps blocking its hard delete: check the accounting system by hand, and cancel the order instead.')

/** Only these roles may run it (checked by the server action; stated here so the UI and the test share it). */
export const VERIFY_ABSENT_ROLES = ['ADMIN', 'MANAGER'] as const

/** The standings a verification may lift. Anything else is refused: a confirmed or asserted POSTED row is not "absent", and PROVEN needs nothing. */
const LIFTABLE_STANDINGS: readonly LedgerStanding[] = ['ASSERTED_NOT_POSTED', 'UNKNOWN']

/** What the ledger is asked. Generic: a connector adapter turns it into its own lookup. */
export type AbsenceQuery = {
  /** The kind of document, in the generic vocabulary. */
  documentKind: 'SALES_INVOICE'
  /** The document number the row's own stored request carries. */
  documentNumber: string
  /** The Reference the create sent (the order number): the second thing the ledger is asked about, under ANY invoice number. */
  reference: string
}

export type LedgerDocumentFound = {
  /** The ledger's own id for the document. */
  id: string
  number: string
  /** The ledger's status for it, verbatim (e.g. AUTHORISED, VOIDED, DELETED). */
  status: string
}

/** What the connector adapter reports. Three shapes, never a boolean: an unanswered question must not be representable as "absent". */
export type AbsenceAnswer =
  | {
    kind: 'ABSENT'
    /** The organisation that answered, exactly as the request that asked it carried it. Required: an answer nobody can attribute proves nothing. */
    tenantId: string
    connectionGeneration: string | null
  }
  | { kind: 'FOUND'; tenantId: string; documents: LedgerDocumentFound[] }
  | {
    kind: 'UNANSWERED'
    reason: string
    /** The question cannot be asked precisely (e.g. a number containing the filter's list separator): no retry will change it. */
    unaskable?: boolean
  }

export type VerifyAbsentRefusalCode =
  | 'ROW_MISSING'
  | 'NOT_SALES_INVOICE'
  | 'DAILY_BATCH_NOT_LOOKUPABLE'
  | 'NOT_CANCELLED'
  | 'NAMES_A_DOCUMENT'
  | 'ALREADY_PROVEN'
  | 'NOT_UNPROVEN'
  | 'NO_DOCUMENT_NUMBER'
  | 'ORIGIN_UNKNOWN'
  | 'HAND_POST_RECORDED'
  | 'POSSIBLY_IN_FLIGHT'
  | 'READS_NOT_PERMITTED'
  | 'LEDGER_UNANSWERED'
  | 'LEDGER_HOLDS_DOCUMENT'
  | 'WRONG_ORGANISATION'
  | 'ROW_MOVED'
  | 'NOT_RECORDED'

export type VerifyAbsentRefusal = { ok: false; code: VerifyAbsentRefusalCode; error: string }

export type VerifyAbsentRowFacts = {
  id: string
  connector: string
  type: string
  status: string
  referenceType: string
  referenceId: string
  externalTransactionId: string | null
  settlementBasis: string | null
  abandonedBeforeRemoteCall: boolean | null
  attemptRevision: number
  payload: unknown
  connectionProvenance: string | null
  backReferenceEvidenceCompactedAt: Date | null
  remoteAttemptedAt?: Date | null
  attemptedInvoiceNumberAt?: Date | null
}

export type VerifyAbsentAssessment =
  | {
    ok: true
    query: AbsenceQuery
    /** The organisation the row was raised against, as "<connector>:<tenantId>". */
    expectedProvenance: string
    priorStanding: LedgerStanding
  }
  | VerifyAbsentRefusal

const refuse = (code: VerifyAbsentRefusalCode, error: string): VerifyAbsentRefusal => ({ ok: false, code, error })

function payloadReference(payload: unknown): string | null {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return null
  const value = (payload as Record<string, unknown>).reference
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null
}

function payloadInvoiceNumber(payload: unknown): string | null {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return null
  const value = (payload as Record<string, unknown>).invoiceNumber
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null
}

/**
 * MAY THIS ROW BE VERIFIED, AND WHAT WOULD BE ASKED? Every refusal is decided on the row alone, before the ledger is troubled.
 *
 * Eligible: a SALES_INVOICE row that is CANCELLED, names no document, carries no basis other than the operator's own assertion (or none), and
 * stands ASSERTED_NOT_POSTED or UNKNOWN. The standing is asked of `ledgerStanding`, never re-derived here.
 */
export function assessVerifyAbsentRow(row: VerifyAbsentRowFacts, now: Date = new Date()): VerifyAbsentAssessment {
  if (isDailyBatchSyncType(row.type)) {
    return refuse(
      'DAILY_BATCH_NOT_LOOKUPABLE',
      withLedgerCheck(
        'A daily accounting batch journal cannot be verified absent: it is posted without any reference the accounting system can be searched by, so there is nothing to ask it. '
        + 'Check the journal in the accounting system by hand; the batch remedies (reverse the journal only if it exists, cancel the order instead of deleting it) stand.',
      ),
    )
  }
  if (row.type !== VERIFY_ABSENT_SYNC_TYPE) {
    return refuse(
      'NOT_SALES_INVOICE',
      'Only a sales invoice row can be verified absent: it is looked up by the invoice number its stored request carries. '
      + 'An update or any other kind of posting says nothing about whether a document exists, so IMS cannot ask the accounting system about it.',
    )
  }
  if (row.status !== 'CANCELLED') {
    return refuse(
      'NOT_CANCELLED',
      `This sync row is ${row.status}, not CANCELLED. A failed or in-flight row has its own remedies (retry it, or settle it with the per-row settlement); `
      + 'settle it as not posted first, and the resulting row can then be verified.',
    )
  }
  if ((row.externalTransactionId ?? '').trim() !== '') {
    return refuse(
      'NAMES_A_DOCUMENT',
      'This row names a document id, so it is a claim that a document EXISTS, not that it is absent. Open that document in the accounting system; if it exists it needs a reversal or credit note, and the order cannot be hard-deleted.',
    )
  }
  // A basis other than the operator's own assertion (or none) is something this build does not know how to lift: VERIFIED_* is already proven,
  // HELD_SHADOW is a statement about IMS only (the owner of the operation may have posted it) and anything unrecognised fails closed.
  const basis = row.settlementBasis
  const standing = ledgerStanding({
    status: row.status,
    externalTransactionId: row.externalTransactionId,
    abandonedBeforeRemoteCall: row.abandonedBeforeRemoteCall,
    settlementBasis: basis,
  })
  if (standing === 'PROVEN_NOT_POSTED') {
    return refuse('ALREADY_PROVEN', 'This row is already proven not to have reached the accounting system; there is nothing to verify.')
  }
  if (!LIFTABLE_STANDINGS.includes(standing) || (basis !== null && basis !== OPERATOR_ASSERTION_SETTLEMENT_BASIS)) {
    return refuse(
      'NOT_UNPROVEN',
      'This row is not one a verification can lift: only a cancelled row that an operator settled as not posted, or that was retired with no pre-call proof, can be verified. '
      + 'A shadow IMS recorded instead of sending, or a row whose basis this build does not recognise, stays unproven.',
    )
  }
  // A REQUEST THAT MAY STILL BE LANDING. A row retired while its worker was mid-POST can be verified seconds later, before the ledger has committed the
  // create: the lookup would be empty and the late invoice would have nothing to attach to. Refuse until one claim lease plus a margin for the ledger call
  // has passed since the last time a request was attempted for this row.
  const lastAttempt = [row.remoteAttemptedAt, row.attemptedInvoiceNumberAt]
    .filter((at): at is Date => at instanceof Date)
    .reduce<Date | null>((latest, at) => (latest === null || at > latest ? at : latest), null)
  if (lastAttempt !== null) {
    const safeAt = new Date(lastAttempt.getTime() + VERIFY_ABSENT_IN_FLIGHT_WINDOW_MS)
    if (safeAt > now) {
      return refuse(
        'POSSIBLY_IN_FLIGHT',
        `A request for this invoice was attempted at ${lastAttempt.toISOString()} and may still be landing in the accounting system, so an empty answer now would prove nothing. Try again after ${safeAt.toISOString()}.`,
      )
    }
  }
  const documentNumber = payloadInvoiceNumber(row.payload)
  const reference = payloadReference(row.payload)
  if (documentNumber === null) {
    return refuse(
      'NO_DOCUMENT_NUMBER',
      'This row\'s stored request carries no invoice number (it was never given one, or retention has emptied it), so there is no number to ask the accounting system about. Check it there by hand.',
    )
  }
  // WHICH ORGANISATION THE ROW WAS RAISED AGAINST. An empty answer from a different organisation proves nothing about this row, so a row that
  // records no comparable origin cannot be verified: the answer could not be bound to anything.
  if (reference === null) {
    return refuse('NO_DOCUMENT_NUMBER', 'This row\'s stored request carries no order reference, so IMS cannot also ask the accounting system whether the invoice stands under another number. Check it there by hand.')
  }
  const origin = readAccountingOriginRecord({
    payload: row.payload,
    connectionProvenance: row.connectionProvenance,
    backReferenceEvidenceCompactedAt: row.backReferenceEvidenceCompactedAt,
  })
  if (origin.state !== 'stamped') {
    return refuse(
      'ORIGIN_UNKNOWN',
      origin.state === 'raised-disconnected'
        ? `This row was raised while no accounting connection existed (${ACCOUNTING_CONNECTION_RAISED_DISCONNECTED}), so no organisation can vouch for it and a lookup in the connected one would prove nothing about it. Check the accounting system by hand.`
        : 'This row records no organisation it was raised against, so an answer from the connected organisation could not be tied to it. Check the accounting system by hand.',
    )
  }
  return {
    ok: true,
    query: { documentKind: 'SALES_INVOICE', documentNumber, reference },
    expectedProvenance: origin.provenance,
    priorStanding: standing,
  }
}

export type VerifyAbsentClassification =
  | { outcome: 'VERIFIED_ABSENT'; tenantId: string; connectionGeneration: string | null }
  | { outcome: 'REFUSED'; refusal: VerifyAbsentRefusal; /** Whether the ledger actually answered (found a document) rather than failed to. */ ledgerAnswered: boolean }

/**
 * ONE CONNECTOR ANSWER -> A BASIS OR A NAMED REFUSAL. The whole of "what counts as definitive".
 *
 * `connector` is the row's connector id: it is only used to build the provenance the answering organisation is compared against.
 */
export function classifyAbsenceAnswer(
  answer: AbsenceAnswer,
  ctx: { connector: string; expectedProvenance: string; documentNumber: string },
): VerifyAbsentClassification {
  const number = ctx.documentNumber
  if (answer.kind === 'UNANSWERED') {
    return {
      outcome: 'REFUSED',
      ledgerAnswered: false,
      refusal: refuse(
        'LEDGER_UNANSWERED',
        `The accounting system did not answer whether invoice ${number} exists (${answer.reason}), so nothing was recorded. `
        + (answer.unaskable
          ? 'This number cannot be looked up precisely, so a retry will not help: check it in the accounting system by hand.'
          : 'An unanswered question is never read as "no such document"; try again when the connection is healthy.'),
      ),
    }
  }
  const answered = accountingIdProvenanceFor(ctx.connector, answer.tenantId)
  if (answered === null || answered !== ctx.expectedProvenance) {
    return {
      outcome: 'REFUSED',
      ledgerAnswered: false,
      refusal: refuse(
        'WRONG_ORGANISATION',
        `The accounting organisation that answered (${answered ?? 'unidentified'}) is not the one this row was raised against (${ctx.expectedProvenance}), so its answer says nothing about this row and nothing was recorded. `
        + 'Reconnect the original organisation, or check by hand.',
      ),
    }
  }
  if (answer.kind === 'FOUND') {
    // A found document is NOT absent, whatever its status (see the header): VOIDED and DELETED are named so the operator knows what they are looking at.
    if (answer.documents.length === 0) {
      // A FOUND answer that lists nothing is a malformed adapter answer, not an empty ledger.
      return {
        outcome: 'REFUSED',
        ledgerAnswered: false,
        refusal: refuse('LEDGER_UNANSWERED', `The accounting system's answer for invoice ${number} was inconsistent (reported a match but listed no document), so nothing was recorded.`),
      }
    }
    const listed = answer.documents.map((doc) => `${doc.number} (${doc.id}, ${doc.status})`).join('; ')
    const gone = answer.documents.every((doc) => ['VOIDED', 'DELETED'].includes(doc.status.trim().toUpperCase()))
    return {
      outcome: 'REFUSED',
      ledgerAnswered: true,
      refusal: refuse(
        'LEDGER_HOLDS_DOCUMENT',
        withLedgerCheck(
          `The accounting system HOLDS a document with invoice number ${number}: ${listed}. `
          + (gone
            ? 'It is VOIDED or DELETED there, which is not the same as never having existed: the ledger keeps a record of it, so this is not treated as absent and the order cannot be hard-deleted. Cancel the order instead, which keeps the record. '
            : 'The row is therefore NOT proven absent. ')
          + 'If this invoice belongs to the order, it needs an explicit reversal or credit note in the accounting system.',
        ),
      ),
    }
  }
  return { outcome: 'VERIFIED_ABSENT', tenantId: answer.tenantId, connectionGeneration: answer.connectionGeneration }
}

/** The text stored in the row's `errorMessage` when it is stamped (the settlement note it replaces is kept, truncated, so the history is not lost). */
export function verifiedAbsentNote(params: { documentNumber: string; connector: string; tenantId: string; checkedAt: Date; previousNote: string | null }): string {
  const previous = (params.previousNote ?? '').trim()
  const kept = previous === '' ? '' : ` Previous note: ${previous.length > 300 ? `${previous.slice(0, 300)}...` : previous}`
  return `Verified absent: ${params.connector} (organisation ${params.tenantId}) was asked read-only at ${params.checkedAt.toISOString()} for invoice number ${params.documentNumber} and answered that no such document exists.${kept}`
}
