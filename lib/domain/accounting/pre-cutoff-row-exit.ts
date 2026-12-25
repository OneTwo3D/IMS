import type { Prisma } from '@/app/generated/prisma/client'
import { PRE_CUTOFF_CLOSE_ACTIVITY_ACTION } from '@/lib/domain/accounting/pre-cutoff-closed-row'
import { logActivityInTransaction } from '@/lib/activity-log'
import { ATTEMPT_SETTLED_VOID_BASIS } from '@/lib/domain/accounting/accounting-event-void-basis'
import { updateMirroredAccountingEventStatus } from '@/lib/domain/accounting/accounting-event-mirror'
import { REVISION_BUMPING_CONNECTOR_WHERE } from '@/lib/domain/accounting/money-attempt-provenance'
import { OPERATOR_ASSERTION_SETTLEMENT_BASIS, settlementMirrorGuard } from '@/lib/domain/accounting/sync-row-settlement'
import { floorDestinationsForType, RETIRED_WRITER_SYNC_TYPES, xeroCutoffFloor } from '@/lib/domain/accounting/xero-producer-seam'
import { lockOrderForRow, recomputeInvoicingStateForRow } from '@/lib/domain/sales/invoicing-state-sites'
import { ADMIN_OUTBOX_STALE_PROCESSING_LOCK_MS } from '@/lib/domain/integrations/outbox-admin'
import { classifyXeroSyncRow, mirrorBlockedBySibling } from '@/lib/domain/outbound-shadow/retire-held-backlog'

/**
 * THE LIVE OPERATOR EXIT FOR AN ACCOUNTING ROW THAT PREDATES THE WRITER-SIDE CUT-OFF.
 *
 * A Xero write queued before the cut-off belongs to the system that owned the period: IMS never delivers it. But the row keeps its
 * snapshot of the old amount and would post it if the cut-off were lowered or removed, so work that must not run past it (the WooCommerce
 * coupon back-fill) declines for as long as the row exists. `retire:held-backlog` cannot be that exit on a live installation (its apply is
 * for scratch or development only, and it PARKS a row that was ever claimed as FAILED, which blocks too), and the settlement action
 * refuses a row that is still PENDING.
 *
 * This is the smallest live-safe exit. An operator, naming themselves and giving a reason, asserts that the incumbent system owns the
 * period and IMS must never deliver this row. The row becomes CANCELLED with the operator-assertion basis, which is a terminal status
 * no claim, retry or re-queue touches, whatever the cut-off later does. It is an ASSERTION and is recorded as one (the row reads as
 * ASSERTED_NOT_POSTED, never as proof that nothing reached the ledger). No Xero call is made, and no document is created or reversed.
 *
 * IT CLOSES ONLY A ROW IT CAN PROVE NEVER LEFT IMS, by the same classifier the retirement uses (`classifyXeroSyncRow`: a PENDING row that
 * was never claimed or retried, queued in attempt-stamping custody; or a money row in custody with no remote attempt) A FAILED or stale PROCESSING row that is not so proven (a sales invoice has no remote-attempt stamp, only an
 * attempted-invoice-number record) may be in the accounting system already: it is REFUSED and pointed at the existing settlement action
 * (app/actions/accounting-settlement.ts), where an operator who looked in the ledger settles it with the evidence.
 *
 * WHAT ELSE IT REFUSES, row by row: a document id, a create-dispatch marker, a remote-attempt stamp, an attempted invoice number, a row not
 * created before the cut-off, a row of a type the Xero cut-off does not judge, a row already settled, a PROCESSING row whose claim is recent
 * or unrecorded.
 *
 * The decision is pure (`classifyPreCutoffRow`); the apply re-reads and re-classifies under the order and row locks and compare-and-sets
 * on what it observed, so a row that moved since the plan is left alone and reported.
 */

export { PRE_CUTOFF_EXIT_COMMAND } from '@/lib/domain/accounting/pre-cutoff-row-exit-command'
export const PRE_CUTOFF_EXIT_NOTE_MAX = 500
/** The statuses the exit may close: queued, failed, or a claim nobody has released. */
export const PRE_CUTOFF_EXIT_STATUSES = ['PENDING', 'FAILED', 'PROCESSING'] as const

export type PreCutoffExitRow = {
  connector: string
  type: string
  status: string
  createdAt: Date
  externalTransactionId: string | null
  createDispatchedAt: Date | null
  remoteAttemptedAt: Date | null
  settlementBasis: string | null
  attemptRevision: number
  retryCount: number
  attemptStampingCustodyAt: Date | null
  attemptedInvoiceNumber: string | null
  attemptedInvoiceNumberAt: Date | null
  abandonedBeforeRemoteCall: boolean | null
  /** When the row was last claimed (the sync log's own claim-time column, renamed so this module never spells a claim-time write). */
  claimStartedAt: Date | null
}

export type PreCutoffExitVerdict = { eligible: true; note: string } | { eligible: false; reason: string }

export function classifyPreCutoffRow(row: PreCutoffExitRow, floor: Date | null, now: Date): PreCutoffExitVerdict {
  if (row.connector !== 'xero') return { eligible: false, reason: `it belongs to ${row.connector}, not Xero` }
  if (!(PRE_CUTOFF_EXIT_STATUSES as readonly string[]).includes(row.status)) {
    return { eligible: false, reason: `it is already ${row.status}: a recorded outcome is never rewritten` }
  }
  if (floor === null) return { eligible: false, reason: 'no writer-side cut-off is in force for Xero, so no row is pre-cut-off' }
  const destinations = floorDestinationsForType(row.type)
  if (destinations.length !== 1 || destinations[0] !== 'xero' || RETIRED_WRITER_SYNC_TYPES.includes(row.type)) {
    return { eligible: false, reason: `a ${row.type} row is not judged by the Xero cut-off` }
  }
  if (!(row.createdAt.getTime() < floor.getTime())) {
    return { eligible: false, reason: `it was created ${row.createdAt.toISOString()}, not before the cut-off ${floor.toISOString()}: it is live work` }
  }
  if (row.externalTransactionId) return { eligible: false, reason: 'a document id is recorded against it: a document exists or may exist' }
  if (row.createDispatchedAt) return { eligible: false, reason: 'a create request was recorded as dispatched for it, so IMS may have sent it' }
  if (row.remoteAttemptedAt) return { eligible: false, reason: 'a remote attempt was recorded for it, so IMS may have sent it' }
  if (row.settlementBasis !== null) return { eligible: false, reason: `it already carries the settlement basis ${row.settlementBasis}` }
  if (row.attemptedInvoiceNumber || row.attemptedInvoiceNumberAt) {
    return { eligible: false, reason: `an invoice number was recorded as attempted for it, so a document may exist in the accounting system. ${SETTLE_POINTER}` }
  }
  if (row.status === 'PROCESSING') {
    if (!row.claimStartedAt) return { eligible: false, reason: `it is PROCESSING with no recorded claim time, so whether a worker holds it is unknown. ${SETTLE_POINTER}` }
    if (now.getTime() - row.claimStartedAt.getTime() < ADMIN_OUTBOX_STALE_PROCESSING_LOCK_MS) {
      return { eligible: false, reason: 'a worker claimed it recently and may be sending it now; run this again once it has settled' }
    }
  }
  const proof = classifyXeroSyncRow({
    type: row.type, status: row.status, externalTransactionId: row.externalTransactionId, createDispatchedAt: row.createDispatchedAt,
    attemptRevision: row.attemptRevision, retryCount: row.retryCount, remoteAttemptedAt: row.remoteAttemptedAt,
    attemptStampingCustodyAt: row.attemptStampingCustodyAt, claimStartedAt: row.claimStartedAt,
  }, now)
  if (proof.disposition === 'SHADOW') return { eligible: true, note: `proven never sent: ${proof.reason}` }
  return {
    eligible: false,
    reason: `its record does not prove that IMS never sent it (${proof.reason}). ${SETTLE_POINTER}`,
  }
}

const SETTLE_POINTER = 'If you have checked the accounting system, settle it with the existing settlement action on the sync log (it records your assertion for a FAILED or stale PROCESSING row with its evidence).'

/** The sentence written onto the row: an operator's claim about the OUTSIDE world, never IMS's own proof. */
export function preCutoffExitNote(by: string, reason: string): string {
  return `Closed by operator ${by}: asserted that the incumbent system owns this period and IMS must never deliver this row (created before the writer-side cut-off). `
    + `An operator's assertion; IMS did not check the accounting system and sent nothing. Reason: ${reason}`
}

/** `includeBatch`: with --order, also offer the batch-level deferral row(s), which carry the deferral of EVERY order stamped with the batch. */
export type PreCutoffExitSelector = { rowId: string } | { orderId: string; includeBatch?: boolean }

export type PreCutoffExitItem = {
  id: string
  subject: string
  status: string
  createdAt: Date
  verdict: PreCutoffExitVerdict
}

const ROW_SELECT = {
  id: true, connector: true, type: true, status: true, referenceType: true, referenceId: true, payload: true, createdAt: true,
  externalTransactionId: true, createDispatchedAt: true, remoteAttemptedAt: true, settlementBasis: true, attemptRevision: true, processingStartedAt: true,
  retryCount: true, attemptStampingCustodyAt: true, attemptedInvoiceNumber: true, attemptedInvoiceNumberAt: true, abandonedBeforeRemoteCall: true, errorMessage: true,
} as const

function exitRowOf(row: Omit<PreCutoffExitRow, 'claimStartedAt'> & Record<'processingStartedAt', Date | null>): PreCutoffExitRow {
  const { processingStartedAt, ...rest } = row
  return { ...rest, claimStartedAt: processingStartedAt }
}

/** The rows an operator can name: one row, or every closable invoice / deferral row that blocks a sales order. */
async function selectRows(client: Pick<Prisma.TransactionClient, 'accountingSyncLog' | 'salesOrder'>, selector: PreCutoffExitSelector) {
  if ('rowId' in selector) {
    return client.accountingSyncLog.findMany({ where: { id: selector.rowId }, select: ROW_SELECT })
  }
  const order = await client.salesOrder.findUnique({ where: { id: selector.orderId }, select: { revenueDeferredBatchRef: true } })
  if (!order) return []
  const batchRef = selector.includeBatch ? order.revenueDeferredBatchRef : null
  return client.accountingSyncLog.findMany({
    where: {
      connector: 'xero',
      status: { in: ['PENDING', 'FAILED', 'PROCESSING'] },
      OR: [
        { referenceType: 'SalesOrder', referenceId: selector.orderId, type: { in: ['SALES_INVOICE', 'SALES_INVOICE_UPDATE'] as never } },
        ...(batchRef
          ? [{ referenceType: 'DailyBatch', referenceId: batchRef, type: 'DAILY_BATCH_REVENUE_DEFERRAL' as never }]
          : []),
      ],
    },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: ROW_SELECT,
  })
}

export async function planPreCutoffExit(
  client: Pick<Prisma.TransactionClient, 'accountingSyncLog' | 'salesOrder'>,
  selector: PreCutoffExitSelector,
  options: { now?: Date; floor?: Date | null } = {},
): Promise<{ floor: Date | null; items: PreCutoffExitItem[] }> {
  const now = options.now ?? new Date()
  const floor = options.floor === undefined ? xeroCutoffFloor() : options.floor
  const rows = await selectRows(client, selector)
  const items: PreCutoffExitItem[] = []
  for (const row of rows) {
    const verdict = classifyPreCutoffRow(exitRowOf(row), floor, now)
    let subject = `${row.type} ${row.referenceType} ${row.referenceId}`
    if (row.referenceType === 'DailyBatch') {
      // A batch-level row carries the deferral of every order stamped with the batch: say how many it releases.
      const orders = await client.salesOrder.count({ where: { revenueDeferredBatchRef: row.referenceId } })
      subject += ` [batch-level: closing it releases the coupon back-fill for ${orders} order(s) stamped with this batch]`
    }
    items.push({ id: row.id, subject, status: row.status, createdAt: row.createdAt, verdict })
  }
  return { floor, items }
}

export type PreCutoffExitOutcome = { id: string; result: 'closed' | 'refused' | 'changed_since_plan'; detail: string }

class ExitConflict extends Error {}

/**
 * Close the rows of a plan that are eligible. One transaction per row: the sales order lock first (the canonical order), then the row,
 * re-read and re-classified, then a compare-and-set on exactly what was observed, the audit entry in the same transaction.
 */
export async function applyPreCutoffExit(
  client: { $transaction: <T>(fn: (tx: Prisma.TransactionClient) => Promise<T>) => Promise<T> },
  plan: { items: readonly PreCutoffExitItem[] },
  input: { by: string; reason: string; now?: Date; floor?: Date | null },
): Promise<PreCutoffExitOutcome[]> {
  const by = input.by.trim()
  const reason = input.reason.trim()
  if (by === '') throw new Error('Say who is asserting this (--by).')
  if (reason === '' || reason.length > PRE_CUTOFF_EXIT_NOTE_MAX) throw new Error(`Give a reason of 1 to ${PRE_CUTOFF_EXIT_NOTE_MAX} characters (--note).`)
  const now = input.now ?? new Date()
  const out: PreCutoffExitOutcome[] = []
  for (const item of plan.items) {
    if (!item.verdict.eligible) {
      out.push({ id: item.id, result: 'refused', detail: item.verdict.reason })
      continue
    }
    try {
      out.push(await client.$transaction((tx) => closeOne(tx, item.id, by, reason, now, input.floor)))
    } catch (error) {
      if (error instanceof ExitConflict) {
        out.push({ id: item.id, result: 'changed_since_plan', detail: error.message })
        continue
      }
      throw error
    }
  }
  return out
}

async function closeOne(
  tx: Prisma.TransactionClient, id: string, by: string, reason: string, now: Date, floorOverride: Date | null | undefined,
): Promise<PreCutoffExitOutcome> {
  const peek = await tx.accountingSyncLog.findUnique({ where: { id }, select: { type: true, referenceType: true, referenceId: true } })
  if (!peek) return { id, result: 'changed_since_plan', detail: 'the row is gone' }
  await lockOrderForRow(tx, peek)
  await tx.$queryRaw`SELECT id FROM accounting_sync_logs WHERE id = ${id} FOR UPDATE`
  const row = await tx.accountingSyncLog.findUnique({ where: { id }, select: ROW_SELECT })
  if (!row) return { id, result: 'changed_since_plan', detail: 'the row is gone' }
  const floor = floorOverride === undefined ? xeroCutoffFloor() : floorOverride
  const verdict = classifyPreCutoffRow(exitRowOf(row), floor, now)
  if (!verdict.eligible) return { id, result: 'refused', detail: verdict.reason }

  // A batch-level row stands for one journal: if another attempt under the same batch reference could have posted it, closing this one says nothing
  // about the batch. The count of every OTHER row is kept in the audit record, which is what the back-fill reads to trust the close.
  let otherRowsAtClose = 0
  if (row.referenceType === 'DailyBatch') {
    const others = await tx.accountingSyncLog.findMany({
      where: { referenceType: 'DailyBatch', referenceId: row.referenceId, type: row.type as never, id: { not: id } },
      select: { id: true, status: true },
    })
    const maybePosted = others.find((other) => other.status === 'SYNCED' || other.status === 'FAILED' || other.status === 'PROCESSING')
    if (maybePosted) {
      return { id, result: 'refused', detail: `another attempt under the same batch reference (${maybePosted.id}, ${maybePosted.status}) may have posted it, so closing this row says nothing about the batch. ${SETTLE_POINTER}` }
    }
    otherRowsAtClose = others.length
  }

  const note = preCutoffExitNote(by, reason)
  const updated = await tx.accountingSyncLog.updateMany({
    where: {
      id, connector: 'xero', status: { in: ['PENDING', 'FAILED', 'PROCESSING'] }, createdAt: row.createdAt, attemptRevision: row.attemptRevision,
      retryCount: row.retryCount, externalTransactionId: null, createDispatchedAt: null, remoteAttemptedAt: null, settlementBasis: null,
      attemptedInvoiceNumber: null, attemptedInvoiceNumberAt: null,
      // The abandoned-before-remote-call stamp is written only for a connector whose processor fences its attempts.
      AND: [REVISION_BUMPING_CONNECTOR_WHERE],
    },
    data: {
      status: 'CANCELLED',
      settlementBasis: OPERATOR_ASSERTION_SETTLEMENT_BASIS,
      // The machine-readable half of "closed by the operator, never sent by IMS" (see pre-cutoff-closed-row.ts): the row was proven never to have left IMS above.
      abandonedBeforeRemoteCall: true,
      // The note is APPENDED to the failure text, never replacing it: for a FAILED row that text is often the only record of why it failed.
      errorMessage: row.errorMessage ? `${note} Prior error: ${row.errorMessage}`.slice(0, 2000) : note,
      processingStartedAt: null,
      attemptRevision: { increment: 1 },
    },
  })
  if (updated.count === 0) throw new ExitConflict('the row changed while it was being closed')
  await recomputeInvoicingStateForRow(tx, row)
  const mirrorNote = await mirrorBlockedBySibling(tx, row)
  if (mirrorNote === null) {
    await updateMirroredAccountingEventStatus(tx, {
      connector: 'xero', syncLogId: row.id, type: row.type, referenceType: row.referenceType, referenceId: row.referenceId,
      payload: row.payload, status: 'VOID', voidBasis: ATTEMPT_SETTLED_VOID_BASIS, message: note, guard: settlementMirrorGuard(),
    })
  }
  // In the SAME transaction and durable: the only record of who closed a ledger-affecting row.
  await logActivityInTransaction(tx, {
    entityType: 'SYNC',
    entityId: id,
    userId: null,
    action: PRE_CUTOFF_CLOSE_ACTIVITY_ACTION,
    tag: 'sync',
    level: 'WARNING',
    description: `Operator ${by} closed xero ${row.type} for ${row.referenceType} ${row.referenceId} from ${row.status} as owned by the incumbent system. ${note}${mirrorNote ? ` ${mirrorNote}.` : ''}`,
    metadata: {
      syncLogId: id, otherRowsAtClose, type: row.type, referenceType: row.referenceType, referenceId: row.referenceId, priorStatus: row.status,
      priorErrorMessage: row.errorMessage, priorRetryCount: row.retryCount, priorAttemptRevision: row.attemptRevision,
      priorClaimStartedAt: row.processingStartedAt?.toISOString() ?? null, priorAttemptStampingCustodyAt: row.attemptStampingCustodyAt?.toISOString() ?? null,
      createdAt: row.createdAt.toISOString(), cutoff: floor?.toISOString() ?? null, by, reason, basis: OPERATOR_ASSERTION_SETTLEMENT_BASIS, proof: verdict.note,
    },
  })
  return { id, result: 'closed', detail: verdict.note }
}
