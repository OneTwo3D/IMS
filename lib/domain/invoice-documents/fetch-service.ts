/**
 * Fetch, validate, store and record ONE customer invoice (or credit note) PDF from the ledger.
 *
 * READ SIDE ONLY. This writes IMS's own tables and files and nothing else: no ledger write, no
 * storefront write, and never `SalesOrder.accountingInvoiceId` (the document may be one IMS did not post,
 * and that column drives payment polling and updates). The storefront publication is a separate step.
 *
 * Properties the rest of the design leans on:
 *  - THE DOCUMENT IS THIS ORDER'S, not merely the holder of a number. The storefront's invoice number is not unique in IMS
 *    and the ledger's filter answers for whatever holds the number, so a document is stored only when (a) no other IMS order
 *    carries the same number and (b) the ledger's own record of it agrees with the order on independent keys (total and
 *    currency, plus reference / customer / date): see order-evidence.ts. Anything else needs a person and stores nothing.
 *  - NOTHING IS PUBLISHED THROUGH A MUTABLE FILE. A version's bytes live in an immutable, hash-named file and only the DATABASE decides which
 *    one is current: promotion (set the new row current, supersede the previous, point `invoicePdfPath` at it) is ONE transaction whose first
 *    statement is the lease check, so an expired holder cannot publish and its bytes are never served. Readers resolve the current row
 *    (current-document.ts) and stream that file.
 *  - ONE FETCH PER DOCUMENT AT A TIME. A lease on the document's fetch state is taken BEFORE the ledger is read and held through
 *    lookup, download and version promotion, so two overlapping fetches run one after the other and
 *    the later one reads the ledger as it then is: an older PDF cannot be promoted over a newer one.
 *  - IDEMPOTENT. A version is keyed by (connector, ledger document id, sha256); fetching an unchanged
 *    document again creates nothing. A changed or re-issued document becomes a NEW row and the previous
 *    current one is marked superseded. Nothing is overwritten or deleted.
 *  - RECHECKED. The ledger can amend or re-issue a document after IMS stored it, so a stored document is looked at again after
 *    1 day, 7 days and then every 30 days (the fetch state's next time), and a changed one is promoted by the rule above.
 *  - FAIL CLOSED. The document is selected only from an unambiguous ledger answer (see claim-selection.ts), and a voided
 *    document is the customer's only on a cancelled order.
 *  - IMS'S OWN DOCUMENTS (ims/source.ts). An invoice or credit note IMS makes itself is never taken from the ledger's PDF: the posted entry is read as data,
 *    compared with the order, and rendered by IMS (ims/prepare.ts). The lease, the promotion and the versioning are the same.
 *  - BOUNDED. A document the ledger does not hold yet is retried on a widening schedule; a missing one (or one it returns without
 *    a Type) is escalated after a long time and an ambiguous one at once. Neither is retried by the sweep again until
 *    a person acts.
 */

import { refundPaymentHold } from '@/lib/domain/sales/refund-payment-hold'
import { createHash, randomUUID } from 'node:crypto'

import { INVOICE_DOCUMENT_PROMOTION_LOCK_NAMESPACE } from '@/lib/db/advisory-locks'

import { db } from '@/lib/db'
import { orderIsErasedInTx } from '@/lib/domain/erasure/order-state'
import { logActivity } from '@/lib/activity-log'
import { invoiceDocumentStoredPath, loadInvoiceDocumentFile, saveInvoiceDocumentFile } from '@/lib/invoice-pdf'
import type { PostedDocumentRead } from '@/lib/connectors/xero/posted-document-read'
import { ownershipFingerprintsMatch, selectDocumentClaim, type DocumentClaim } from './claim-selection'
import type { RequiredXeroConnection } from '@/lib/connectors/xero/api'
import { assessDocumentEvidence, expectedInvoiceGross, type EvidenceSubject } from './order-evidence'
import { nextAttemptDelayMs, recheckDelayMs, shouldEscalateMissing } from './backoff'
import { validateFetchedPdf } from './pdf-validate'
import { otherOrdersHoldingInvoiceNumber } from './number-uniqueness'
import { IMS_ORDER_EVIDENCE_SELECT, imsEvidenceFingerprint, orderEvidenceFingerprint, orderEvidenceKey } from './order-fingerprint'
import { prepareImsDocument, type ImsDocumentFacts, type LedgerTaxRatesRead } from './ims/prepare'
import { resolveCreditNotePdfSource, resolveInvoicePdfSource } from './ims/source'
import { invoiceDocumentResetRunning, tryShareResetLock } from './reset-lock'

export type InvoiceDocumentKindName = 'INVOICE' | 'CREDIT_NOTE'

export const INVOICE_DOCUMENT_CONNECTOR = 'xero'

/**
 * How long one fetch may hold a document before another may take it over (a crashed or stalled holder). The holder RENEWS it between
 * its steps (after the lookup, after the download, and as the first statement of the promotion), so this only has to cover the
 * longest single ledger step, retries included, with margin.
 */
export const INVOICE_DOCUMENT_LEASE_MS = 10 * 60_000

export type DocumentClaimsResult =
  | { ok: true; claims: DocumentClaim[]; /** The organisation and connection that answered: the download must be built from the same. */ connection?: RequiredXeroConnection }
  | { ok: false; error: string; unaskable?: boolean; /** The ledger refused or is rate-limited: the sweep stops. */ stop?: boolean; /** A document came back without a Type: retried, then escalated like a missing one. */ untyped?: boolean }

export type DocumentDownloadResult = { ok: true; buffer: Buffer } | { ok: false; error: string; stop: boolean }

export type InvoiceDocumentDeps = {
  lookupInvoiceClaims: (invoiceNumber: string) => Promise<DocumentClaimsResult>
  lookupCreditNoteClaims: (creditNoteNumber: string) => Promise<DocumentClaimsResult>
  downloadPdf: (kind: InvoiceDocumentKindName, documentId: string, connection?: RequiredXeroConnection) => Promise<DocumentDownloadResult>
  now: () => Date
  /** For IMS-made invoices and credit notes: the posted entry as data, and the rate of each ledger tax type. Without them such a document waits. */
  readPostedInvoice?: (documentId: string) => Promise<PostedDocumentRead>
  readPostedCreditNote?: (documentId: string) => Promise<PostedDocumentRead>
  readLedgerTaxRates?: () => Promise<LedgerTaxRatesRead>
  /** Calls left in the ledger's rolling day, or null when unknown. The sweep defers on-demand requests while it is low OR unknown (o3d-hvzdx). */
  dayCallsRemaining?: () => number | null | Promise<number | null>
}

export type EnsureInvoiceDocumentInput = {
  orderId: string
  kind: InvoiceDocumentKindName
  /** Required for a credit note: the refund it documents. */
  refundId?: string
  /** Ignore the per-document backoff (an operator asked). The ledger is still only asked once. */
  ignoreBackoff?: boolean
  /** Looked at only in case IMS makes this PDF itself: where it does not, the ledger's PDF is not fetched. */
  onlyImsMade?: boolean
}

/** The note on a fetch state that `onlyImsMade` found to be the ledger's: still PENDING, so that a ledger fetch that is wanted later runs. */
export const LEFT_TO_LEDGER_NOTE = 'posted before IMS made credit note PDFs: its PDF is the ledger\'s'

export type EnsureInvoiceDocumentOutcome =
  | { status: 'stored'; documentId: string; created: boolean }
  | { status: 'backoff'; nextAttemptAt: Date | null }
  /** Another fetch of this document is running right now. */
  | { status: 'busy' }
  | { status: 'waiting'; reason: string }
  | { status: 'needs-attention'; reason: string }
  /** `final`: there will never be a document, so whatever waits for this one is not retried. */
  | { status: 'not-applicable'; reason: string; final?: true }
  | { status: 'failed'; reason: string; stop: boolean }

export function invoiceDocumentSubjectKey(orderId: string, kind: InvoiceDocumentKindName, refundId?: string | null): string {
  return `${orderId}:${kind}:${refundId ?? '-'}`
}

function lockKeyOf(subjectKey: string): number {
  // A stable 32-bit key from the subject, for pg_advisory_xact_lock(int4, int4).
  return createHash('sha256').update(subjectKey).digest().readInt32BE(0)
}

type StatePatch = {
  status: 'PENDING' | 'NEEDS_ATTENTION' | 'DONE'
  error?: string | null
  nextAttemptAt?: Date | null
  attempted: boolean
  /** Set only by a stored result: the number of completed rechecks. */
  rechecks?: number
}

/** A fetch that no longer holds its lease writes NOTHING. */
class LeaseLost extends Error {
  constructor() {
    super('the document lease was taken over by another fetch')
  }
}

/**
 * Write the fetch state, but only as the CURRENT lease holder: the compare-and-set is on the holder token, so a fetch whose lease was
 * taken over (it stalled past the expiry) cannot overwrite the new holder's state.
 */
async function recordState(input: EnsureInvoiceDocumentInput, subjectKey: string, token: string, patch: StatePatch, now: Date): Promise<void> {
  const updated = await db.invoiceDocumentFetchState.updateMany({
    where: { subjectKey, leaseHolder: token },
    data: {
      status: patch.status,
      ...(patch.attempted ? { attempts: { increment: 1 }, lastAttemptAt: now } : {}),
      nextAttemptAt: patch.nextAttemptAt ?? null,
      lastError: patch.error ?? null,
      ...(patch.rechecks !== undefined ? { rechecks: patch.rechecks } : {}),
    },
  })
  if (updated.count === 0) throw new LeaseLost()
}

/** Extend the lease, as its holder. False when it was taken over: the caller must stop and write nothing. */
async function renewLease(subjectKey: string, token: string, now: Date): Promise<boolean> {
  const renewed = await db.invoiceDocumentFetchState.updateMany({
    where: { subjectKey, leaseHolder: token },
    data: { leaseUntil: new Date(now.getTime() + INVOICE_DOCUMENT_LEASE_MS) },
  })
  return renewed.count > 0
}

async function escalate(input: EnsureInvoiceDocumentInput, reason: string, verb: 'fetched' | 'made' = 'fetched'): Promise<void> {
  await logActivity({
    entityType: 'SALES_ORDER',
    entityId: input.orderId,
    action: 'invoice_document_needs_attention',
    tag: 'accounting',
    level: 'WARNING',
    description: `The ${input.kind === 'INVOICE' ? 'invoice' : 'credit note'} PDF for this order was not ${verb} and needs a person: ${reason}`,
    metadata: { kind: input.kind, refundId: input.refundId ?? null, reason },
    resolveUser: false,
  }).catch(() => { /* logging must never change the outcome */ })
}

/**
 * A PERSON'S REVIEW of a document that needs attention (an ambiguous or conflicting ledger answer): puts it back to be looked at on the next
 * pass. Nothing is un-withdrawn here: a withdrawn document is served again only if the next fetch validates it, or a replacement is promoted.
 */
export async function releaseInvoiceDocumentForReview(subject: { orderId: string; kind: InvoiceDocumentKindName; refundId?: string }): Promise<boolean> {
  const released = await db.invoiceDocumentFetchState.updateMany({
    where: { subjectKey: invoiceDocumentSubjectKey(subject.orderId, subject.kind, subject.refundId), status: 'NEEDS_ATTENTION' },
    data: { status: 'PENDING', nextAttemptAt: null, lastError: null },
  })
  return released.count > 0
}

async function storedFileIntact(orderId: string, sha256: string): Promise<boolean> {
  const bytes = await loadInvoiceDocumentFile(orderId, sha256)
  return bytes !== null && createHash('sha256').update(bytes).digest('hex') === sha256
}

export async function ensureInvoiceDocument(
  input: EnsureInvoiceDocumentInput,
  deps: InvoiceDocumentDeps,
): Promise<EnsureInvoiceDocumentOutcome> {
  const now = deps.now()
  if (input.kind === 'CREDIT_NOTE' && !input.refundId) {
    return { status: 'not-applicable', reason: 'a credit note document needs the refund it documents' }
  }
  const subjectKey = invoiceDocumentSubjectKey(input.orderId, input.kind, input.refundId)

  // A database reset holds its lock exclusive for its whole run: skip rather than call the ledger for a document that cannot be stored.
  if (await invoiceDocumentResetRunning()) return { status: 'busy' }

  // THE LEASE, BEFORE THE LEDGER IS READ. The state row is the lock: created if missing, then taken by an atomic compare-and-set on its
  // expiry that also writes a holder token unique to this fetch. Everything below (lookup, download, promotion, pointer) happens under it,
  // renews it between steps, and requires the token for every write and for the release.
  await db.invoiceDocumentFetchState.upsert({
    where: { subjectKey },
    create: { subjectKey, orderId: input.orderId, refundId: input.refundId ?? null, kind: input.kind },
    update: {},
  }).catch(() => { /* a concurrent creator won: the row exists */ })
  const token = randomUUID()
  const leased = await db.invoiceDocumentFetchState.updateMany({
    where: { subjectKey, OR: [{ leaseUntil: null }, { leaseUntil: { lt: now } }] },
    data: { leaseUntil: new Date(now.getTime() + INVOICE_DOCUMENT_LEASE_MS), leaseHolder: token },
  })
  if (leased.count === 0) return { status: 'busy' }
  try {
    return await ensureUnderLease(input, deps, subjectKey, token, now)
  } catch (error) {
    // A fetch that lost its lease aborts without having written anything after the loss.
    if (error instanceof LeaseLost) return { status: 'busy' }
    throw error
  } finally {
    // Release only OUR lease: if it was taken over, the new holder's lease is not ours to clear.
    await db.invoiceDocumentFetchState.updateMany({ where: { subjectKey, leaseHolder: token }, data: { leaseUntil: null, leaseHolder: null } }).catch(() => { /* an expired lease is taken over */ })
  }
}

async function ensureUnderLease(
  input: EnsureInvoiceDocumentInput,
  deps: InvoiceDocumentDeps,
  subjectKey: string,
  token: string,
  now: Date,
): Promise<EnsureInvoiceDocumentOutcome> {
  const order = await db.salesOrder.findUnique({
    where: { id: input.orderId },
    select: {
      id: true,
      status: true,
      invoiceNumber: true,
      orderNumber: true,
      externalOrderNumber: true,
      customerName: true,
      currency: true,
      totalForeign: true,
      storeCreditForeign: true,
      storeCreditAssessment: true,
      createdAt: true,
      accountingInvoiceId: true,
    },
  })
  if (!order) return { status: 'not-applicable', reason: 'the order does not exist' }

  let number: string | null
  let sharedByOthers = 0
  let evidenceSubject: EvidenceSubject
  let grossUnderivable: string | null = null
  let snapshotCreditNote: string | null = null
  /** The ledger id IMS recorded for the refund's credit note. */
  let creditNoteLedgerId: string | null = null
  const orderNumbers = [order.externalOrderNumber, order.orderNumber].flatMap((value) => (value ? [value] : []))
  if (input.kind === 'INVOICE') {
    number = order.invoiceNumber?.trim() || null
    if (number) {
      sharedByOthers = await otherOrdersHoldingInvoiceNumber(db, order.id, number)
    }
    const gross = expectedInvoiceGross(order)
    if (!gross.ok) grossUnderivable = gross.reason
    evidenceSubject = {
      orderNumbers,
      customerName: order.customerName ?? null,
      currency: order.currency,
      expectedTotal: gross.ok ? gross.total : null,
      anchorDate: order.createdAt,
      dateToleranceDays: 14,
    }
  } else {
    const refund = await db.salesOrderRefund.findUnique({
      where: { id: input.refundId!, deletedAt: null }, // a soft-deleted refund has no credit note to fetch
      select: { orderId: true, creditNoteNumber: true, createdAt: true, accountingCreditNoteId: true, accountingCreditNoteConnector: true },
    })
    if (!refund || refund.orderId !== input.orderId) return { status: 'not-applicable', reason: 'the refund is not on this order' }
    if (refund.accountingCreditNoteConnector === null || refund.accountingCreditNoteConnector === INVOICE_DOCUMENT_CONNECTOR) creditNoteLedgerId = refund.accountingCreditNoteId ?? null
    if (await refundPaymentHold(db, input.refundId!)) return { status: 'not-applicable', reason: 'the refund is waiting for its payment' }
    number = refund.creditNoteNumber?.trim() || null
    snapshotCreditNote = refund.creditNoteNumber ?? ''
    if (number) {
      sharedByOthers = await db.salesOrderRefund.count({ where: { id: { not: input.refundId! }, creditNoteNumber: { equals: number, mode: 'insensitive' } } })
    }
    evidenceSubject = {
      orderNumbers,
      customerName: order.customerName ?? null,
      currency: order.currency,
      // A refund stores NET amounts, so there is no gross total to compare: currency plus customer or reference decide.
      expectedTotal: null,
      anchorDate: refund.createdAt,
      dateToleranceDays: 30,
    }
  }

  const evidenceKeyAtStart = orderEvidenceKey(order, snapshotCreditNote)
  const fingerprintAtStart = orderEvidenceFingerprint(order, snapshotCreditNote)
  const state = await db.invoiceDocumentFetchState.findUnique({ where: { subjectKey } })
  if (state?.status === 'NEEDS_ATTENTION') {
    return { status: 'needs-attention', reason: state.lastError ?? 'needs attention' }
  }
  if (!input.ignoreBackoff && state?.nextAttemptAt && state.nextAttemptAt.getTime() > now.getTime()) {
    return { status: 'backoff', nextAttemptAt: state.nextAttemptAt }
  }
  const existingCurrent = await db.salesOrderInvoiceDocument.findFirst({
    where: { orderId: input.orderId, kind: input.kind, refundId: input.refundId ?? null, supersededAt: null },
    select: { id: true, source: true, externalDocumentId: true, sha256: true, facts: true, evidenceKey: true, withdrawnAt: true, documentNumber: true },
  })
  // Who makes this PDF.
  const sourceOf = (ledgerDate?: string) => input.kind === 'INVOICE'
    ? resolveInvoicePdfSource(input.orderId, { ledgerDate })
    : resolveCreditNotePdfSource(input.orderId, input.refundId!, { ledgerDate })
  let makesOwn = (await sourceOf()) === 'IMS'
  const noun = input.kind === 'INVOICE' ? 'invoice' : 'credit note'
  // A document already stored is being RECHECKED: a failure or a wait leaves it in place and never escalates a "missing" document.
  const isRecheck = existingCurrent !== null
  const firstSeenAt = state?.createdAt ?? now
  const attemptsSoFar = (state?.attempts ?? 0) + 1
  const rechecksDone = isRecheck && state?.status === 'DONE' ? state.rechecks + 1 : (state?.rechecks ?? 0)
  const label = input.kind === 'INVOICE' ? `invoice ${number ?? '(no number)'}` : `credit note ${number ?? '(no number)'}`

  const defer = async (reason: string, outcome: 'waiting' | 'failed', stop = false): Promise<EnsureInvoiceDocumentOutcome> => {
    await recordState(input, subjectKey, token, {
      status: isRecheck ? 'DONE' : 'PENDING',
      error: reason,
      nextAttemptAt: new Date(now.getTime() + (isRecheck ? recheckDelayMs(rechecksDone) : nextAttemptDelayMs(attemptsSoFar))),
      attempted: true,
    }, now)
    return outcome === 'waiting' ? { status: 'waiting', reason } : { status: 'failed', reason, stop }
  }
  const needsAttention = async (reason: string): Promise<EnsureInvoiceDocumentOutcome> => {
    await recordState(input, subjectKey, token, { status: 'NEEDS_ATTENTION', error: reason, attempted: true }, now)
    // An IMS invoice is tried again by its posting follow-up: the same finding is reported once.
    if (!makesOwn || state?.lastError !== reason) await escalate(input, reason, makesOwn ? 'made' : 'fetched')
    return { status: 'needs-attention', reason }
  }
  // Stop showing the stored document to the customer: bytes and history stay, the lease is checked in the same transaction, staff can still
  // open it (labelled). Used only for a POSITIVE finding about a stored document (voided on a live order, or an ownership conflict).
  const withdrawStored = async (action: string, description: string): Promise<void> => {
    const withdrawn = await db.$transaction(async (tx) => {
      const held = await tx.invoiceDocumentFetchState.updateMany({ where: { subjectKey, leaseHolder: token }, data: { leaseUntil: new Date(deps.now().getTime() + INVOICE_DOCUMENT_LEASE_MS) } })
      if (held.count === 0) return false
      await tx.salesOrderInvoiceDocument.updateMany({
        where: { orderId: input.orderId, kind: input.kind, refundId: input.refundId ?? null, supersededAt: null, withdrawnAt: null },
        data: { withdrawnAt: deps.now() },
      })
      return true
    })
    if (!withdrawn) throw new LeaseLost()
    await logActivity({
      entityType: 'SALES_ORDER',
      entityId: input.orderId,
      action,
      tag: 'accounting',
      level: 'WARNING',
      description,
      metadata: { kind: input.kind, refundId: input.refundId ?? null },
      resolveUser: false,
    }).catch(() => { /* logging must never change the outcome */ })
  }
  /** A positive ownership finding on a stored document: withdraw it from the customer, then ask for a person. */
  const conflictNeedsAttention = async (reason: string): Promise<EnsureInvoiceDocumentOutcome> => {
    if (isRecheck) await withdrawStored('invoice_document_withdrawn', `The ${input.kind === 'INVOICE' ? 'invoice' : 'credit note'} stored for this order no longer matches it in the ledger and is no longer shown to the customer: ${reason}`)
    return needsAttention(reason)
  }
  const escalationDue = !isRecheck && shouldEscalateMissing(firstSeenAt, now)
  const missing = (reason: string) => (escalationDue ? needsAttention(reason) : defer(reason, 'waiting'))
  // A document the ledger returns without a Type is refused (it can never be shown to a customer). It stays a failure while it is
  // retried, and after the same long time as a missing document it asks for a person rather than retrying for ever.
  const untypedAnswer = (reason: string) => (escalationDue ? needsAttention(reason) : defer(reason, 'failed'))

  if (!number) return missing(`${label}: the order carries no number for this document yet`)
  if (sharedByOthers > 0) {
    return conflictNeedsAttention(`${label}: ${sharedByOthers} other IMS ${input.kind === 'INVOICE' ? 'order(s) carry' : 'refund(s) carry'} the same number, so the ledger document cannot be tied to this one`)
  }

  if (grossUnderivable) return needsAttention(`${label}: ${grossUnderivable}`)

  // AN ERASED CUSTOMER (ims/prepare.ts): an issued IMS invoice is kept as it is, and none is ever made from the anonymised order.
  const erased = makesOwn && await orderIsErasedInTx(db, input.orderId)
  const refusedAfterErasure = async (): Promise<EnsureInvoiceDocumentOutcome> => {
    const reason = `${label}: the customer's personal data was erased before IMS had made this ${noun}, so none is made from the anonymised order`
    await recordState(input, subjectKey, token, { status: 'DONE', error: reason, nextAttemptAt: null, attempted: true }, now)
    if (state?.lastError !== reason) await escalate(input, reason, 'made')
    return { status: 'not-applicable', reason, final: true }
  }
  if (erased && existingCurrent?.source !== 'IMS') return refusedAfterErasure()

  // The entry: the one IMS posted (named by its id), or the one found under the number and shown to be this order's.
  let claim: DocumentClaim
  let connection: RequiredXeroConnection | undefined
  let matched: string[] = ['ledger-id']
  // After an erasure the ledger's customer no longer matches the order's, so the entry already recorded on the version is read by its id.
  const knownId = erased ? existingCurrent!.externalDocumentId : input.kind === 'CREDIT_NOTE' ? creditNoteLedgerId : order.accountingInvoiceId
  if (makesOwn && knownId) {
    claim = { documentId: knownId, documentNumber: number, status: 'UNKNOWN' }
  } else {
    const lookup = input.kind === 'INVOICE' ? await deps.lookupInvoiceClaims(number) : await deps.lookupCreditNoteClaims(number)
    if (!(await renewLease(subjectKey, token, deps.now()))) throw new LeaseLost()
    if (!lookup.ok) {
      const reason = `${label}: ${lookup.error}`
      // A number the ledger's filter cannot express will never come right by waiting.
      if (lookup.unaskable) return needsAttention(reason)
      if (lookup.untyped) return untypedAnswer(reason)
      return defer(reason, 'failed', lookup.stop === true)
    }

    const selection = selectDocumentClaim(lookup.claims, label, { orderCancelled: order.status === 'CANCELLED' })
    if (selection.outcome === 'attention') return needsAttention(selection.reason)
    if (selection.outcome === 'wait') {
      if (selection.voidedOnActiveOrder && isRecheck) {
        await withdrawStored('invoice_document_withdrawn', `The ledger voided ${label} on an order that is not cancelled: the stored PDF is no longer shown to the customer until a replacement is issued`)
      }
      return missing(selection.reason)
    }
    claim = selection.claim

    const evidence = assessDocumentEvidence(evidenceSubject, claim)
    if (!evidence.ok) return evidence.conflict ? conflictNeedsAttention(`${label}: ${evidence.reason}`) : needsAttention(`${label}: ${evidence.reason}`)
    matched = evidence.matched
    connection = lookup.connection
    // A document another system posted: its own date says whether IMS makes its PDF.
    const decided = await sourceOf(claim.dateString)
    if (decided === 'UNDECIDED') return defer(`${label}: the ledger gives no date for it, so it cannot be told who makes its PDF`, 'waiting')
    makesOwn = decided === 'IMS'
  }
  if (input.onlyImsMade && !makesOwn) {
    await recordState(input, subjectKey, token, { status: 'PENDING', error: LEFT_TO_LEDGER_NOTE, nextAttemptAt: null, attempted: true }, now)
    return { status: 'not-applicable', reason: LEFT_TO_LEDGER_NOTE }
  }

  let bytes: Buffer
  let documentStatus = claim.status
  let documentNumber = claim.documentNumber
  let fingerprint = fingerprintAtStart
  /** What only an IMS-made version carries. */
  let own: { source: 'IMS'; language: string | null; facts: ImsDocumentFacts } | null = null
  /** The version is a re-render of frozen facts for an erased customer: the order is not what it is checked against. */
  let keptAfterErasure = false

  if (makesOwn) {
    const readPosted = input.kind === 'INVOICE' ? deps.readPostedInvoice : deps.readPostedCreditNote
    if (!readPosted || !deps.readLedgerTaxRates) return defer(`${label}: IMS cannot read the posted entry here`, 'failed')
    const read = await readPosted(claim.documentId)
    if (!(await renewLease(subjectKey, token, deps.now()))) throw new LeaseLost()
    if (!read.ok) return defer(`${label}: ${read.error}`, 'failed', read.stop === true)
    if (connection && (read.connection?.tenantId !== connection.tenantId || (read.connection?.connectionGeneration ?? null) !== connection.connectionGeneration)) {
      return defer(`${label}: the Xero connection changed between the lookup and the read`, 'failed')
    }
    const ledgerStatus = read.document.status
    if (ledgerStatus !== 'AUTHORISED' && ledgerStatus !== 'PAID') {
      // VOIDED OR DELETED: a PDF IMS made would still look valid (the ledger's own carries a VOID mark), so it is withdrawn, cancelled order or not.
      if ((ledgerStatus === 'VOIDED' || ledgerStatus === 'DELETED') && isRecheck) {
        await withdrawStored('invoice_document_withdrawn', `The ledger ${ledgerStatus === 'VOIDED' ? 'voided' : 'deleted'} ${label}: the stored PDF is no longer shown to the customer`)
      }
      return defer(`${label}: the ledger entry is ${ledgerStatus}, so no ${noun} is made from it`, 'waiting')
    }
    const current = existingCurrent?.source === 'IMS'
      ? {
          facts: existingCurrent.facts,
          evidenceKey: existingCurrent.evidenceKey,
          withdrawn: existingCurrent.withdrawnAt !== null,
          fileIntact: await storedFileIntact(input.orderId, existingCurrent.sha256),
        }
      : null
    const prepared = await prepareImsDocument({ orderId: input.orderId, refundId: input.kind === 'CREDIT_NOTE' ? input.refundId : undefined, document: read.document, current, readRates: deps.readLedgerTaxRates })
    if (!(await renewLease(subjectKey, token, deps.now()))) throw new LeaseLost()
    if (prepared.kind === 'erased-without-document') return refusedAfterErasure()
    if (prepared.kind === 'wait') return defer(`${label}: ${prepared.reason}`, 'waiting')
    if (prepared.kind === 'refused') return conflictNeedsAttention(`${label}: ${prepared.reason}`)
    if (prepared.kind === 'unchanged') {
      await recordState(input, subjectKey, token, { status: 'DONE', error: null, nextAttemptAt: new Date(now.getTime() + recheckDelayMs(rechecksDone)), attempted: true, rechecks: rechecksDone }, now)
      return { status: 'stored', documentId: existingCurrent!.id, created: false }
    }
    bytes = prepared.bytes
    documentStatus = ledgerStatus
    documentNumber = read.document.number
    fingerprint = prepared.fingerprint
    own = { source: 'IMS', language: prepared.language, facts: prepared.facts }
    keptAfterErasure = prepared.afterErasure === true
  } else {
    // The download is built from the connection that answered the lookup (a change refuses it before it is sent)...
    const download = await deps.downloadPdf(input.kind, claim.documentId, connection)
    if (!(await renewLease(subjectKey, token, deps.now()))) throw new LeaseLost()
    if (!download.ok) return defer(`${label}: ${download.error}`, 'failed', download.stop)

    // ...and the document is read AGAIN: ownership was judged on the lookup, the bytes came from a separate request, and the ledger can
    // change a document (or the connection can move to another organisation) in between. The re-read must name the same connection and
    // the same document with the same status, total, currency, customer, reference, date and last-modified stamp, and must pass
    // selection and the order evidence again; otherwise the bytes are discarded and the next pass starts again.
    const recheck = input.kind === 'INVOICE' ? await deps.lookupInvoiceClaims(number) : await deps.lookupCreditNoteClaims(number)
    if (!(await renewLease(subjectKey, token, deps.now()))) throw new LeaseLost()
    if (!recheck.ok) {
      const reason = `${label}: the document could not be re-read after the download, so its bytes are discarded: ${recheck.error}`
      if (recheck.untyped) return untypedAnswer(reason)
      return defer(reason, 'failed', recheck.stop === true)
    }
    if (connection && (recheck.connection?.tenantId !== connection.tenantId || (recheck.connection?.connectionGeneration ?? null) !== connection.connectionGeneration)) {
      return defer(`${label}: the Xero connection changed between the lookup and the re-read, so the downloaded bytes are discarded`, 'failed')
    }
    const reselected = selectDocumentClaim(recheck.claims, label, { orderCancelled: order.status === 'CANCELLED' })
    if (reselected.outcome !== 'select' || !ownershipFingerprintsMatch(claim, reselected.claim) || !assessDocumentEvidence(evidenceSubject, reselected.claim).ok) {
      return defer(`${label}: the ledger document changed between the lookup and the download, so the downloaded bytes are discarded`, 'failed')
    }
    bytes = download.buffer
  }

  const validation = validateFetchedPdf(bytes)
  if (!validation.ok) return defer(`${label}: ${validation.reason}`, 'failed')

  // The bytes go to disk BEFORE the row that points at them, content-addressed so a crash in between leaves
  // an unreferenced file that the next attempt reuses, never a row without its file.
  await saveInvoiceDocumentFile(input.orderId, validation.sha256, bytes)
  const storedPath = invoiceDocumentStoredPath(input.orderId, validation.sha256)

  const recorded = await db.$transaction(async (tx) => {
    // A DATABASE RESET IN PROGRESS: it holds the reset lock exclusive, so nothing is promoted under it (the fetch is retried afterwards).
    if (!(await tryShareResetLock(tx))) return { kind: 'reset-running' as const }
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${INVOICE_DOCUMENT_PROMOTION_LOCK_NAMESPACE}::int4, ${lockKeyOf(subjectKey)}::int4)`
    // THE PROMOTION REQUIRES THE LEASE: the first statement renews it as its holder, and a fetch that was taken over writes nothing.
    const stillHeld = await tx.invoiceDocumentFetchState.updateMany({
      where: { subjectKey, leaseHolder: token },
      data: { leaseUntil: new Date(deps.now().getTime() + INVOICE_DOCUMENT_LEASE_MS) },
    })
    if (stillHeld.count === 0) return { kind: 'lost' as const }
    // THE ORDER IS PINNED WHILE IT IS RE-READ: a share lock on its row keeps the importer from correcting the invoice number (or the credit,
    // or the customer) between this read and the commit. If any of what the document was judged against has moved, nothing is published.
    await tx.$queryRaw`SELECT id FROM sales_orders WHERE id = ${input.orderId} FOR SHARE`
    const nowOrder = await tx.salesOrder.findUnique({
      where: { id: input.orderId },
      select: { status: true, invoiceNumber: true, orderNumber: true, externalOrderNumber: true, customerName: true, currency: true, totalForeign: true, storeCreditForeign: true, storeCreditAssessment: true },
    })
    let nowCreditNote: string | null = null
    if (input.kind === 'CREDIT_NOTE') {
      nowCreditNote = (await tx.salesOrderRefund.findUnique({ where: { id: input.refundId! }, select: { creditNoteNumber: true } }))?.creditNoteNumber ?? ''
    }
    if (!nowOrder || orderEvidenceKey(nowOrder, nowCreditNote) !== evidenceKeyAtStart) return { kind: 'order-changed' as const }
    // An IMS document also prints the language and addresses it was rendered with.
    // An erasure that committed after the order was read wins too: the share lock above keeps a later one out until this commits.
    if (own && !keptAfterErasure && (await orderIsErasedInTx(tx, input.orderId)
      || imsEvidenceFingerprint(await tx.salesOrder.findUniqueOrThrow({ where: { id: input.orderId }, select: IMS_ORDER_EVIDENCE_SELECT }), nowCreditNote) !== fingerprint)) {
      return { kind: 'order-changed' as const }
    }
    // AND THE NUMBER IS STILL ONLY THIS ORDER'S: another order may have been given it since the uniqueness check at the start.
    const heldBy = input.kind === 'INVOICE'
      ? await otherOrdersHoldingInvoiceNumber(tx, input.orderId, number)
      : await tx.salesOrderRefund.count({ where: { id: { not: input.refundId! }, creditNoteNumber: { equals: number, mode: 'insensitive' } } })
    if (heldBy > 0) return { kind: 'number-shared' as const }
    const existing = await tx.salesOrderInvoiceDocument.findUnique({
      where: {
        connector_externalDocumentId_sha256: {
          connector: INVOICE_DOCUMENT_CONNECTOR,
          externalDocumentId: claim.documentId,
          sha256: validation.sha256,
        },
      },
      select: { id: true, supersededAt: true, orderId: true },
    })
    if (existing && existing.orderId !== input.orderId) {
      // The same ledger document and bytes already belong to ANOTHER order: one document, one order.
      return { kind: 'conflict' as const, reason: `${label}: this ledger document is already recorded against a different order` }
    }
    let documentId: string
    let created = false
    if (existing) {
      documentId = existing.id
      if (!existing.supersededAt) {
        // Already the current version (a recheck found it unchanged, or a withdrawn one is valid again): make sure it is served.
        await tx.salesOrderInvoiceDocument.update({ where: { id: existing.id }, data: { withdrawnAt: null, evidenceKey: fingerprint, ...own } })
      }
      if (existing.supersededAt) {
        // The ledger reverted to bytes seen before: that version is current again.
        await tx.salesOrderInvoiceDocument.updateMany({
          where: { orderId: input.orderId, kind: input.kind, refundId: input.refundId ?? null, supersededAt: null },
          data: { supersededAt: deps.now() },
        })
        await tx.salesOrderInvoiceDocument.update({ where: { id: existing.id }, data: { supersededAt: null, withdrawnAt: null, evidenceKey: fingerprint, ...own } })
      }
    } else {
      await tx.salesOrderInvoiceDocument.updateMany({
        where: { orderId: input.orderId, kind: input.kind, refundId: input.refundId ?? null, supersededAt: null },
        data: { supersededAt: deps.now() },
      })
      // Each new IMS version of the order's invoice is numbered, and its download name says so.
      const earlier = own ? await tx.salesOrderInvoiceDocument.count({ where: { orderId: input.orderId, kind: input.kind, refundId: input.refundId ?? null, source: 'IMS' } }) : 0
      const row = await tx.salesOrderInvoiceDocument.create({
        data: {
          orderId: input.orderId,
          refundId: input.refundId ?? null,
          kind: input.kind,
          connector: INVOICE_DOCUMENT_CONNECTOR,
          externalDocumentId: claim.documentId,
          documentNumber,
          externalStatus: documentStatus.toUpperCase(),
          sha256: validation.sha256,
          byteSize: validation.byteSize,
          storedPath,
          fetchedAt: deps.now(),
          evidenceKey: fingerprint,
          ...(own ? { ...own, version: earlier + 1 } : {}),
        },
        select: { id: true },
      })
      documentId = row.id
      created = true
    }
    if (input.kind === 'INVOICE') {
      // Compatibility pointer for readers that only ask whether an invoice PDF exists: set in the SAME fenced transaction as the
      // promotion, never by a separate write. It names the immutable file of the current version.
      await tx.salesOrder.update({ where: { id: input.orderId }, data: { invoicePdfPath: storedPath } })
    }
    return { kind: 'stored' as const, documentId, created }
  })

  if (recorded.kind === 'lost') throw new LeaseLost()
  if (recorded.kind === 'reset-running') return defer(`${label}: a database reset is running, so nothing is stored; the fetch is retried afterwards`, 'failed')
  if (recorded.kind === 'number-shared') return conflictNeedsAttention(`${label}: another IMS ${input.kind === 'INVOICE' ? 'order' : 'refund'} was given the same number while the document was being fetched, so it cannot be tied to this one`)
  if (recorded.kind === 'order-changed') return defer(`${label}: the order changed while the document was being fetched (invoice number, total, credit or customer), so the downloaded bytes are discarded`, 'failed')
  if (recorded.kind === 'conflict') return needsAttention(recorded.reason)

  await recordState(input, subjectKey, token, {
    status: 'DONE',
    error: null,
    // When this stored document is looked at again.
    nextAttemptAt: new Date(now.getTime() + recheckDelayMs(rechecksDone)),
    attempted: true,
    rechecks: rechecksDone,
  }, now)
  if (recorded.created) {
    await logActivity({
      entityType: 'SALES_ORDER',
      entityId: input.orderId,
      action: isRecheck ? 'invoice_document_amended' : 'invoice_document_fetched',
      tag: 'accounting',
      level: 'INFO',
      description: isRecheck
        ? own
          ? `IMS made a new version of the ${noun} PDF for ${label} and kept the previous one`
          : `The ledger amended the ${input.kind === 'INVOICE' ? 'invoice' : 'credit note'} for ${label}: stored the new version and kept the previous one`
        : own
          ? `IMS made the ${noun} PDF for ${label} from the posted entry`
          : `Stored the ${input.kind === 'INVOICE' ? 'invoice' : 'credit note'} PDF for ${label} from the ledger`,
      metadata: { kind: input.kind, refundId: input.refundId ?? null, externalDocumentId: claim.documentId, sha256: validation.sha256, byteSize: validation.byteSize, evidence: matched },
      resolveUser: false,
    }).catch(() => { /* logging must never change the outcome */ })
  }
  return { status: 'stored', documentId: recorded.documentId, created: recorded.created }
}
