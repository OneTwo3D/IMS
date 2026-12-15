import type { Prisma } from '@/app/generated/prisma/client'
import { db } from '@/lib/db'
import { logActivity } from '@/lib/activity-log'
import { INTEGRATION_OUTBOX_STATUS } from '@/lib/domain/integrations/outbox'
import { isParallelDraftSyncRow } from '@/lib/domain/accounting/parallel-draft-invoice'
import { isParallelDraftInvoiceEnabled, isParallelDraftInvoiceEnabledLocked } from '@/lib/domain/accounting/parallel-draft-invoice-settings'
import { buildXeroAccountingOutboxIdempotencyKey } from '@/lib/connectors/xero/outbox'
import { INTEGRATION_OUTBOX_DRAIN_LEASES_MS } from '@/lib/domain/integrations/outbox-leases'

/**
 * WHAT HAPPENS TO QUEUED PARALLEL-PHASE DRAFTS WHEN THE SWITCH IS TURNED OFF.
 *
 * A draft queued while the switch was ON is a comparison document and nothing is owed for it. With the switch OFF the delivery gate holds every SALES_INVOICE row (a draft
 * is exempt from the hold only while the switch is ON), so a still-PENDING draft is never claimed: it would sit in the queue for ever, counted as outstanding work. The decision:
 * a PENDING draft is RETIRED, not delivered and not left. It becomes CANCELLED with a sentence that says so, its outbox job is closed, and ONE warning names how many were
 * retired and which orders they belonged to (so the operator sees that the comparison for those orders will not appear in Xero). Turning the switch back ON queues a fresh
 * draft the next time the order's invoice is enqueued; nothing is resurrected.
 *
 * A draft left PROCESSING by a worker that died is retired the same way once its claim is stale (the processor's own stale-claim threshold): with the switch OFF no drain re-claims it
 * (SALES_INVOICE is held), so without this it would stay PROCESSING for ever. It was being posted, so it is worded as possibly sent.
 *
 * Only rows that never recorded a document id are touched. A row with a recorded attempt may have created a draft in Xero: it is retired just the same
 * (nothing is owed), but its sentence says the outcome is unknown and that a stray DRAFT may exist in Xero, and its outbox job is not recorded as proof of "never sent".
 *
 * The switch is re-read before each row, so a switch turned back ON during a batch stops the sweep at once (a row not yet reached is never cancelled as "switched off"). It is read
 * AGAIN inside the row's own cancel transaction with the setting row share-locked, so a flip to ON between the pre-read and the cancel cannot cancel that one row either: the flip waits
 * for the transaction's commit, or this transaction sees it.
 *
 * Cost with the switch OFF and nothing to retire: at most one settings read and one indexed-by-status query per throttle window ({@link SWEEP_MIN_INTERVAL_MS}).
 */
export const SWEEP_MIN_INTERVAL_MS = 5 * 60_000
const SWEEP_BATCH = 200
let lastSweepAt = 0

export const DRAFT_SWITCH_OFF_REASON =
  'Parallel-phase comparison draft retired: the "IMS draft sales invoices beside Xeroom" switch was turned off before it was sent. It is a comparison draft only (Xeroom\'s invoice is the real one); nothing is owed and nothing needs to be posted. Turn the switch on and re-send the order\'s invoice to get a fresh draft.'
export const DRAFT_SWITCH_OFF_REASON_ATTEMPTED =
  `${DRAFT_SWITCH_OFF_REASON} An earlier attempt of this row may have reached Xero, so a stray DRAFT under the IMS number may exist there: check it and void it if it is not wanted.`

/** The processor's stale-claim threshold (the longest drain lease): a PROCESSING row older than this has no live worker. */
export const SWEEP_STALE_CLAIM_MS = INTEGRATION_OUTBOX_DRAIN_LEASES_MS.xeroAccountingEntry

export type StrandedDraftSweepResult = { skipped: 'throttled' | 'switch-on' | 'none'; retired: number }

/** Test seam: forget the throttle. */
export function resetStrandedDraftSweepThrottle(): void {
  lastSweepAt = 0
}

export async function retireStrandedParallelDrafts(options: { now?: () => number; switchOn?: () => Promise<boolean>; /** test seam: the in-transaction locked read */ switchOnInTx?: (tx: Prisma.TransactionClient) => Promise<boolean> } = {}): Promise<StrandedDraftSweepResult> {
  const now = (options.now ?? Date.now)()
  if (now - lastSweepAt < SWEEP_MIN_INTERVAL_MS && now >= lastSweepAt) return { skipped: 'throttled', retired: 0 }
  // The switch is read FRESH (a stale ON would leave drafts stranded for a window; a stale OFF would retire a draft the operator has just re-enabled). A read that fails retires nothing.
  let on: boolean
  try { on = await (options.switchOn ?? isParallelDraftInvoiceEnabled)() } catch { return { skipped: 'switch-on', retired: 0 } }
  if (on) return { skipped: 'switch-on', retired: 0 }
  lastSweepAt = now
  const candidates = await db.accountingSyncLog.findMany({
    where: {
      connector: 'xero',
      type: 'SALES_INVOICE',
      externalTransactionId: null,
      OR: [{ status: 'PENDING' }, { status: 'PROCESSING', processingStartedAt: { lt: new Date(now - SWEEP_STALE_CLAIM_MS) } }],
      payload: { path: ['_parallelDraft', 'version'], equals: 1 },
    },
    orderBy: { createdAt: 'asc' },
    take: SWEEP_BATCH,
    select: { id: true, referenceId: true, payload: true, status: true, processingStartedAt: true, remoteAttemptedAt: true, retryCount: true, attemptRevision: true, attemptedInvoiceNumber: true, abandonedBeforeRemoteCall: true },
  })
  const drafts = candidates.filter((row) => isParallelDraftSyncRow(row))
  if (drafts.length === 0) return { skipped: 'none', retired: 0 }
  const orders = new Set<string>()
  let retired = 0
  const readSwitchOn = options.switchOn ?? isParallelDraftInvoiceEnabled
  for (const row of drafts) {
    // The switch is re-read before EVERY row: an OFF -> ON flip part-way through the batch must not cancel the rows not yet claimed ("switched off before it was sent" would be untrue).
    // A read that fails, or that says ON, stops the loop; the rows left are picked up by a later sweep.
    let onNow: boolean
    try { onNow = await readSwitchOn() } catch { break }
    if (onNow) break
    const stale = row.status === 'PROCESSING'
    // A stale PROCESSING row was being posted when its worker died: it is always worded as possibly sent.
    // A STAMPED row (attemptedInvoiceNumber) was set to post: its retryCount may have been reset to 0 by an operator Retry or a follow-up revival, so the stamp counts too. abandonedBeforeRemoteCall is deliberately NOT a carve-out here: it only ever sits on a terminal CANCELLED row (every writer sets both together) and this sweep reads only PENDING / PROCESSING rows, so a flag on a claimable row would mean a revival left it behind, and a possibly-sent draft must then read as attempted, never as unsent: the retirement also CLEARS the flag for an attempted row so its ledger standing agrees with its message.
    const attempted = stale || row.remoteAttemptedAt != null || (row.retryCount ?? 0) > 0 || (row.attemptedInvoiceNumber?.trim() ?? '') !== ''
    let flippedOn = false
    const done = await db.$transaction(async (tx) => {
      // The authoritative read: inside this transaction, the setting row share-locked. An ON here, or a read that fails, cancels nothing and stops the sweep.
      let onInTx = true
      try { onInTx = await (options.switchOnInTx ?? isParallelDraftInvoiceEnabledLocked)(tx) } catch { onInTx = true }
      if (onInTx) { flippedOn = true; return false }
      // Compare-and-set on what was read, ATTEMPT STATE INCLUDED: a row that was claimed, attempted, posted or retired since is left alone (a row read as never attempted that
      // a worker has attempted in between must not be stamped abandonedBeforeRemoteCall).
      const moved = await tx.accountingSyncLog.updateMany({
        where: {
          id: row.id,
          status: { in: ['PENDING', 'PROCESSING'] },
          externalTransactionId: null,
          attemptRevision: row.attemptRevision,
          remoteAttemptedAt: row.remoteAttemptedAt,
          retryCount: row.retryCount,
          attemptedInvoiceNumber: row.attemptedInvoiceNumber,
          // the exact claim / retry-gate instant that was read: a PENDING row claimed since (PROCESSING, new instant) no longer matches, and a PROCESSING row is retired only under the claim it was judged stale under
          processingStartedAt: { equals: row.processingStartedAt },
        },
        data: {
          status: 'CANCELLED',
          errorMessage: attempted ? DRAFT_SWITCH_OFF_REASON_ATTEMPTED : DRAFT_SWITCH_OFF_REASON,
          processingStartedAt: null,
          // Attempted: any stale flag a revival left is cleared (it would read as PROVEN_NOT_POSTED beside a "possibly sent" message); never attempted: stamped.
          abandonedBeforeRemoteCall: !attempted,
        },
      })
      if (moved.count === 0) return false
      await tx.integrationOutbox.updateMany({
        where: { idempotencyKey: buildXeroAccountingOutboxIdempotencyKey(row.id), status: { in: stale ? [INTEGRATION_OUTBOX_STATUS.PENDING, INTEGRATION_OUTBOX_STATUS.RETRYABLE_FAILED, INTEGRATION_OUTBOX_STATUS.PROCESSING] : [INTEGRATION_OUTBOX_STATUS.PENDING, INTEGRATION_OUTBOX_STATUS.RETRYABLE_FAILED] } },
        data: { status: attempted ? INTEGRATION_OUTBOX_STATUS.SUCCEEDED : INTEGRATION_OUTBOX_STATUS.SHADOWED, lastError: null, lockedAt: null, lockedBy: null },
      })
      return true
    })
    if (flippedOn) break
    if (done) {
      retired += 1
      orders.add(row.referenceId)
    }
  }
  if (retired > 0) {
    await logActivity({
      entityType: 'SYSTEM',
      action: 'xero_parallel_drafts_retired_switch_off',
      tag: 'accounting',
      level: 'WARNING',
      description: `${retired} queued parallel-phase draft sales invoice(s) were retired unsent because the draft switch is off (orders: ${[...orders].slice(0, 20).join(', ')}${orders.size > 20 ? ', ...' : ''}). They were comparison drafts only; nothing is owed.`,
      metadata: { retired, orderIds: [...orders].slice(0, 100) },
      resolveUser: false,
    }).catch(() => { /* logging must never turn a safe retirement into a failure */ })
  }
  return { skipped: 'none', retired }
}
