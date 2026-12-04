import type { Prisma } from '@/app/generated/prisma/client'
import { isRegisteredAccountingConnector, type AccountingConnectorId } from '@/lib/connectors/accounting-registry'
import { lockSalesOrder } from '@/lib/domain/sales/allocation-service'
import { VERIFIED_ABSENT_SETTLEMENT_BASIS } from '@/lib/domain/accounting/sync-row-settlement'
import {
  assessVerifyAbsentRow,
  handPostedSalesInvoiceRefusalWhere,
  HAND_POST_RECORDED_REFUSAL,
  classifyAbsenceAnswer,
  verifiedAbsentNote,
  VERIFY_ABSENT_SYNC_TYPE,
  type AbsenceAnswer,
  type AbsenceQuery,
  type VerifyAbsentRefusal,
  type VerifyAbsentRowFacts,
} from '@/lib/domain/accounting/verify-absent'

// ---------------------------------------------------------------------------
// VERIFY ABSENT IN THE ACCOUNTING SYSTEM - the flow (the decision is in verify-absent.ts, the connector lookup in
// lib/connectors/accounting-absence-lookup.ts). Network I/O, the read gate, the audit writer and the database client are injected so the
// whole flow is testable without a ledger.
//
// ORDER OF OPERATIONS, and why:
//   1. read the row and decide eligibility from it alone (no ledger call for a row that cannot be verified);
//   2. the READ GATE: refuse unless accounting reads are permitted now (a switchover-time feature: nothing is asked while preparing);
//   3. ask the ledger, OUTSIDE any transaction (a network call inside one holds the order's row lock for someone else's outage);
//   4. classify the answer; only a definitive "absent" from the organisation the row was raised against goes on;
//   5. in ONE transaction: lock the order, then compare-and-swap the row on exactly what was read (status, no id, basis, attempt) and stamp
//      VERIFIED_ABSENT, with the audit row in the same transaction. A row that moved meanwhile matches nothing and the whole thing refuses.
// ---------------------------------------------------------------------------

export type VerifyAbsentClient = {
  accountingSyncLog: Pick<Prisma.TransactionClient['accountingSyncLog'], 'findUnique' | 'findMany'>
  accountingPostingRefusal: Pick<Prisma.TransactionClient['accountingPostingRefusal'], 'findFirst'>
  $transaction: <T>(fn: (tx: Prisma.TransactionClient) => Promise<T>) => Promise<T>
}

export type VerifiedAbsentRecord = {
  syncLogId: string
  orderId: string
  connector: string
  type: string
  query: AbsenceQuery
  tenantId: string
  connectionGeneration: string | null
  checkedAt: Date
  priorStanding: string
  priorBasis: string | null
  attemptRevision: number
}

export type VerifyAbsentDeps = {
  client: VerifyAbsentClient
  /** The connector's read-only lookup. Called only after every refusal that can be decided from the row, and after the gate. */
  lookup: (connector: AccountingConnectorId, query: AbsenceQuery) => Promise<AbsenceAnswer>
  /** Why accounting reads are not permitted now, or null. Evaluated before the ledger is asked. */
  readGate: (connector: string) => Promise<string | null>
  /** The audit row of the STAMP, written in the same transaction (non-swallowing: a failure rolls the stamp back). */
  audit: (tx: Prisma.TransactionClient, recorded: VerifiedAbsentRecord, note: string) => Promise<void>
  /** An audit row for a lookup the ledger ANSWERED without proving absence (a document was found). Best effort; never blocks the refusal. */
  auditRefused?: (info: { syncLogId: string; orderId: string; connector: string; query: AbsenceQuery; answer: AbsenceAnswer; refusal: VerifyAbsentRefusal; checkedAt: Date }) => Promise<void>
  now?: () => Date
}

export type VerifyAbsentResult =
  | { ok: true; record: VerifiedAbsentRecord }
  | VerifyAbsentRefusal

const ROW_SELECT = {
  id: true,
  connector: true,
  type: true,
  status: true,
  referenceType: true,
  referenceId: true,
  externalTransactionId: true,
  settlementBasis: true,
  abandonedBeforeRemoteCall: true,
  attemptRevision: true,
  payload: true,
  connectionProvenance: true,
  backReferenceEvidenceCompactedAt: true,
  remoteAttemptedAt: true,
  attemptedInvoiceNumberAt: true,
  errorMessage: true,
} as const

const MOVED: VerifyAbsentRefusal = {
  ok: false,
  code: 'ROW_MOVED',
  error: 'This sync row changed while the accounting system was being asked (it was retried, released, settled or retired by something else), so nothing was recorded. Reload the order and look again.',
}

export async function verifyAbsentInAccountingSystem(
  input: { syncLogId: string; userId: string | null; actorLabel: string },
  deps: VerifyAbsentDeps,
): Promise<VerifyAbsentResult> {
  const now = deps.now ?? (() => new Date())
  const row = await deps.client.accountingSyncLog.findUnique({ where: { id: input.syncLogId }, select: ROW_SELECT })
  if (!row) {
    return { ok: false, code: 'ROW_MISSING', error: 'That accounting sync row no longer exists, so nothing was recorded. Reload the order.' }
  }
  const facts: VerifyAbsentRowFacts = row
  const assessed = assessVerifyAbsentRow(facts, now())
  if (!assessed.ok) return assessed
  const handPosted = await deps.client.accountingPostingRefusal.findFirst({ where: handPostedSalesInvoiceRefusalWhere(row.referenceId) as never, select: { id: true } })
  if (handPosted) return { ok: false, code: 'HAND_POST_RECORDED', error: HAND_POST_RECORDED_REFUSAL }
  if (row.referenceType !== 'SalesOrder' || !isRegisteredAccountingConnector(row.connector)) {
    return {
      ok: false,
      code: 'NOT_SALES_INVOICE',
      error: 'This row is not a sales invoice raised for an order on a connector this build can ask, so it cannot be verified from here.',
    }
  }
  const connector: AccountingConnectorId = row.connector

  const gated = await deps.readGate(connector)
  if (gated !== null) return { ok: false, code: 'READS_NOT_PERMITTED', error: gated }

  const checkedAt = now()
  let answer: AbsenceAnswer
  try {
    answer = await deps.lookup(connector, assessed.query)
  } catch (error) {
    // A throw is an unanswered question like any other, never an empty answer.
    answer = { kind: 'UNANSWERED', reason: `the lookup threw: ${String(error)}` }
  }
  const verdict = classifyAbsenceAnswer(answer, {
    connector,
    expectedProvenance: assessed.expectedProvenance,
    documentNumber: assessed.query.documentNumber,
  })
  if (verdict.outcome === 'REFUSED') {
    if (verdict.ledgerAnswered && deps.auditRefused) {
      await deps.auditRefused({ syncLogId: row.id, orderId: row.referenceId, connector, query: assessed.query, answer, refusal: verdict.refusal, checkedAt }).catch(() => undefined)
    }
    return verdict.refusal
  }

  const note = verifiedAbsentNote({
    documentNumber: assessed.query.documentNumber,
    connector,
    tenantId: verdict.tenantId,
    checkedAt,
    previousNote: row.errorMessage,
  })
  const record: VerifiedAbsentRecord = {
    syncLogId: row.id,
    orderId: row.referenceId,
    connector,
    type: row.type,
    query: assessed.query,
    tenantId: verdict.tenantId,
    connectionGeneration: verdict.connectionGeneration,
    checkedAt,
    priorStanding: assessed.priorStanding,
    priorBasis: row.settlementBasis,
    attemptRevision: row.attemptRevision,
  }

  return deps.client.$transaction(async (tx): Promise<VerifyAbsentResult> => {
    // The order's row lock FIRST, as the delete does: a verification and a hard delete of the same order serialise.
    await lockSalesOrder(tx, row.referenceId)
    // THE COMPARE-AND-SWAP, on exactly what the ledger answer was about: this row, still CANCELLED, still naming no document, still on the
    // basis it had, still the same attempt. Anything else moved the row under the question and matches nothing.
    const stamped = await tx.accountingSyncLog.updateMany({
      where: {
        id: row.id,
        type: VERIFY_ABSENT_SYNC_TYPE,
        status: 'CANCELLED',
        externalTransactionId: row.externalTransactionId,
        settlementBasis: row.settlementBasis,
        attemptRevision: row.attemptRevision,
      },
      data: {
        settlementBasis: VERIFIED_ABSENT_SETTLEMENT_BASIS,
        errorMessage: note,
        attemptRevision: { increment: 1 },
      },
    })
    if (stamped.count !== 1) return MOVED
    await deps.audit(tx, record, note)
    return { ok: true, record }
  })
}

/** What the order page shows: one entry per sync row a verification could be asked of. */
export type VerifyAbsentCandidate = {
  syncLogId: string
  connector: string
  type: string
  invoiceNumber: string
  standing: string
  attemptRevision: number
}

/** The rows of ONE order that a verification could lift. Read-only; ineligible rows are simply not offered (the order's delete refusal still names them). */
export async function listVerifyAbsentCandidates(
  client: Pick<VerifyAbsentClient, 'accountingSyncLog'>,
  orderId: string,
): Promise<VerifyAbsentCandidate[]> {
  const rows = await client.accountingSyncLog.findMany({
    where: { referenceType: 'SalesOrder', referenceId: orderId, type: VERIFY_ABSENT_SYNC_TYPE, status: 'CANCELLED' },
    select: ROW_SELECT,
    orderBy: { createdAt: 'asc' },
  })
  const out: VerifyAbsentCandidate[] = []
  for (const row of rows) {
    const assessed = assessVerifyAbsentRow(row)
    if (!assessed.ok) continue
    out.push({
      syncLogId: row.id,
      connector: row.connector,
      type: row.type,
      invoiceNumber: assessed.query.documentNumber,
      standing: assessed.priorStanding,
      attemptRevision: row.attemptRevision,
    })
  }
  return out
}
