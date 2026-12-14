'use server'

import { revalidatePath } from 'next/cache'
import { db } from '@/lib/db'
import { freshAuthFailureResult, requireFreshPermission } from '@/lib/auth/server'
import { logActivity } from '@/lib/activity-log'
import { getAccountingSettings, queueAccountingSyncTxWithOutcome } from '@/lib/accounting'
import { confirmAssertedUnearnedReversal } from '@/lib/domain/sales/refund-unearned-hold'
import type { FreshAuthFailureResult } from '@/lib/auth/session-gates'
import { isAccountingConnectorRetired } from '@/lib/domain/accounting/connector-retired'
import {
  confirmJournalVerifiedInLedger,
  type ObservedSyncRow,
  type VerifyRefusalCode,
  type VerifyShape,
} from '@/lib/domain/accounting/journal-verified-in-ledger'
import { orderIdsOfConfirmedJournal, releaseWithheldFullRefundAllocationReversals, recordReliefDecision, type ReliefOperatorExit, type ReliefOutcome, type WithheldRefundReleaseResult } from '@/lib/domain/sales/refund-allocation-release'
import { orderIdOfSyncRow, releaseParkedRefundsForOrder, type ReleaseFailure } from '@/lib/domain/sales/refund-unearned-hold'
import { stillParkedNotice, type StillParkedEntry } from '@/lib/domain/sales/refund-unearned-notice'

type ConfirmAssertedJournalResult =
  | FreshAuthFailureResult
  | { success: false; error: string; code: string }
  | {
      success: true
      alreadyConfirmed: boolean
      /** The parked refund reversals this confirmation released (queued once, under their own key). */
      released: Array<{ refundId: string; amount: number }>
      /** Parked refunds that stay parked, and why. */
      stillParked: StillParkedEntry[]
      /** Set when refunds are still parked: names each with its reason (only a retryable one says to confirm again). */
      notice?: string
    }

/**
 * Owner decision C: confirm that the journal behind an operator-asserted UNEARNED_REV_REVERSAL exists in the ledger for the stated
 * unearned revenue amount. That releases the unearned-revenue reversal a refund parked on it (re-derived against the open balance now,
 * queued once) and lifts the daily-batch true-up hold-out on the order. Idempotent. A ledger-affecting assertion on a person's word, so
 * `requireFreshPermission('sync')` exactly as `settleAccountingSyncRow`: a session re-verified in the last 15 minutes.
 */
export async function confirmAssertedUnearnedReversalAction(input: {
  syncLogId: string
  /** The unearned revenue debit the journal carries in the ledger. */
  amount: number | string
  note?: string | null
}): Promise<ConfirmAssertedJournalResult> {
  try {
    const session = await requireFreshPermission('sync')
    const settings = await getAccountingSettings()
    const result = await confirmAssertedUnearnedReversal(
      {
        syncLogId: String(input?.syncLogId ?? ''),
        amount: typeof input?.amount === 'number' ? input.amount : String(input?.amount ?? ''),
        note: typeof input?.note === 'string' ? input.note : null,
        userId: session.user.id,
      },
      {
        client: db,
        settings: { connector: settings.connector, unearnedRevenueAccount: settings.unearnedRevenueAccount, salesAccount: settings.salesAccount },
        // In the release's own transaction (it holds the order lock), pinned to the ledger the account codes were read from.
        queueJournal: (tx, request) => queueAccountingSyncTxWithOutcome(tx, { ...request, chartConnector: settings.connector, connector: settings.connector ?? undefined }),
      },
    )
    if (!result.ok) {
      if (result.code === 'AMOUNT_MISMATCH') {
        // Every refused attempt is recorded: a mismatch is either a typo or someone probing for the figure without opening the ledger.
        await logActivity({
          entityType: 'SYSTEM',
          action: 'asserted_unearned_reversal_confirmation_mismatch',
          tag: 'accounting',
          level: 'WARNING',
          description: `${session.user.name ?? session.user.email ?? session.user.id} stated £${Number(input.amount).toFixed(2)} for the operator-asserted UNEARNED_REV_REVERSAL ${input.syncLogId}; it did not match the figure IMS queued, so nothing was confirmed.`,
          metadata: { syncLogId: input.syncLogId, statedAmount: String(input.amount) },
          userId: session.user.id,
        })
      }
      return { success: false, error: result.error, code: result.code }
    }
    await logUnearnedReleaseFailures(result.failed, session.user.id, (session.user.name ?? session.user.email ?? session.user.id), `confirming sync entry ${input.syncLogId}`)
    if (!result.alreadyConfirmed || result.released.length > 0 || result.failed.length > 0) {
      await logActivity({
        entityType: 'SYSTEM',
        action: 'asserted_unearned_reversal_confirmed',
        tag: 'accounting',
        level: 'WARNING',
        description: `${session.user.name ?? session.user.email ?? session.user.id} confirmed in the ledger the operator-asserted UNEARNED_REV_REVERSAL ${input.syncLogId} for £${Number(input.amount).toFixed(2)} (an operator assertion; IMS did not read the journal). `
          + (result.released.length > 0
            ? `Released ${result.released.length} parked refund reversal(s): ${result.released.map((entry) => `${entry.refundId} £${entry.amount.toFixed(2)}`).join(', ')}.`
            : result.stillParked.some((entry) => entry.kind !== 'released')
              ? `${result.stillParked.filter((entry) => entry.kind !== 'released').length} parked refund reversal(s) are still parked and none was released: ${result.stillParked.filter((entry) => entry.kind !== 'released').map((entry) => `${entry.refundId} (${entry.reason})`).join('; ')}.${result.failed.length > 0 ? ' The failures are in the refund_unearned_reversal_release_failed entries.' : ''}`
              : 'No parked refund reversal was waiting on it.'),
        metadata: { syncLogId: input.syncLogId, released: result.released, stillParked: result.stillParked },
        userId: session.user.id,
      })
    }
    revalidatePath('/sync')
    return { success: true, alreadyConfirmed: result.alreadyConfirmed, released: result.released, stillParked: result.stillParked, ...(stillParkedNotice(result.stillParked) ? { notice: stillParkedNotice(result.stillParked) } : {}) }
  } catch (error) {
    const failure = freshAuthFailureResult(error)
    if (failure) return failure
    return { success: false, code: 'ERROR', error: String(error instanceof Error ? error.message : error) }
  }
}

type VerifyInLedgerResult =
  | FreshAuthFailureResult
  | { success: false; error: string; code: VerifyRefusalCode | 'ERROR' | string }
  | {
      success: true
      shape: VerifyShape
      alreadyConfirmed: boolean
      /** Parked unearned revenue reversals this released (UNEARNED_REV_REVERSAL only). */
      releasedUnearned: Array<{ refundId: string; amount: number }>
      /** Full refunds whose withheld Allocated Inventory reversal this released (credit queued once, or nothing open). */
      releasedAllocation: Array<{ refundId: string; orderId: string; outcome: 'reversed' | 'nothing_open' }>
      /** Withheld full refunds that stay withheld, and why. */
      stillWithheld: Array<{ refundId: string; orderId: string; reason: string; operatorExit?: ReliefOperatorExit[] }>
      /** Parked unearned revenue reversals that stay parked (the release failed or could not queue), and why. */
      stillParkedUnearned: Array<{ refundId: string; orderId: string; reason: string; kind: StillParkedEntry['kind'] }>
      /** Set when parked unearned revenue reversals are still parked: names each with its reason (only a retryable one says to confirm again). */
      notice?: string
    }

/**
 * THE AUDITED "VERIFIED IN LEDGER" ACTION (see lib/domain/accounting/journal-verified-in-ledger.ts for the rules and the shapes it accepts).
 *
 * The operator opened the journal in the ledger and states the amount it carries (and, for an entry that never posted from IMS on a retired
 * connector, its document number). Same guard as the unearned-revenue confirmation and per-row settlement: `requireFreshPermission('sync')`,
 * a session re-verified in the last 15 minutes. Idempotent; bound to the row as shown (`observed`); every refused mismatch is logged.
 *
 * Every validation (stale, shape, document, amount) runs before anything is written. After the row is confirmed it (1) releases the unearned revenue
 * reversal a refund parked on it (an UNEARNED_REV_REVERSAL; idempotent), and (2) - only for a journal confirmed by THIS call, and only for the orders that
 * journal belongs to - retries the FULL refunds of those orders whose Allocated Inventory reversal was withheld on an operator assertion: released when
 * every journal of the order reads confirmed, otherwise it stays withheld and the page names what is still open.
 * The amount is the journal's TOTAL debit in the ledger (an unearned revenue reversal may also carry allocation lines).
 */
export async function confirmJournalVerifiedInLedgerAction(input: {
  syncLogId: string
  /** The row as the page showed it: the confirmation is refused if the row differs. */
  observed: ObservedSyncRow
  /** The amount the journal carries in the ledger. */
  amount: number | string
  /** The ledger document number: required when the entry has no document id yet (a retired connector's unfinished entry). */
  documentNumber?: string | null
  note?: string | null
}): Promise<VerifyInLedgerResult> {
  try {
    const session = await requireFreshPermission('sync')
    const userLabel = session.user.name ?? session.user.email ?? session.user.id
    const syncLogId = String(input?.syncLogId ?? '')
    const observed = input?.observed
    let releasedUnearned: Array<{ refundId: string; amount: number }> = []
    let stillParkedUnearned: Array<{ refundId: string; orderId: string; reason: string; kind: StillParkedEntry['kind'] }> = []

    const result = await confirmJournalVerifiedInLedger(
      {
        syncLogId,
        observed,
        amount: input?.amount,
        documentNumber: typeof input?.documentNumber === 'string' ? input.documentNumber : null,
        note: typeof input?.note === 'string' ? input.note : null,
        userId: session.user.id,
        userLabel,
      },
      { client: db, connectorRetired: (connector) => isAccountingConnectorRetired(db, connector) },
    )
    if (!result.ok) {
      if (result.code === 'AMOUNT_MISMATCH' || result.code === 'DOCUMENT_MISMATCH') {
        await logActivity({
          entityType: 'SYSTEM',
          action: 'accounting_journal_verified_in_ledger_mismatch',
          tag: 'accounting',
          level: 'WARNING',
          description: `${userLabel} tried to record sync entry ${syncLogId} as checked in the ledger, but the ${result.code === 'AMOUNT_MISMATCH' ? 'amount' : 'document number'} they stated did not match what IMS holds, so nothing was confirmed.`,
          metadata: { syncLogId, code: result.code },
          userId: session.user.id,
        })
      }
      return { success: false, error: result.error, code: result.code }
    }

    // EVERY check ran (and the row moved) inside confirmJournalVerifiedInLedger before anything below. The releases follow, each in its own order-locked transaction.
    const confirmed = { id: syncLogId, referenceType: result.referenceType, referenceId: result.referenceId }
    // A parked unearned revenue reversal waits only on this order's journals; releasing is idempotent, so a repeat also retries a release that could not queue earlier.
    if (result.type === 'UNEARNED_REV_REVERSAL') {
      const settings = await getAccountingSettings()
      const orderId = await orderIdOfSyncRow(db, confirmed)
      if (orderId) {
        const parked = await releaseParkedRefundsForOrder(orderId, {
          client: db,
          settings: { connector: settings.connector, unearnedRevenueAccount: settings.unearnedRevenueAccount, salesAccount: settings.salesAccount },
          queueJournal: (tx, request) => queueAccountingSyncTxWithOutcome(tx, { ...request, chartConnector: settings.connector, connector: settings.connector ?? undefined }),
        })
        releasedUnearned = parked.released
        await logUnearnedReleaseFailures(parked.failed, session.user.id, userLabel, `confirming sync entry ${syncLogId}`)
        stillParkedUnearned = parked.stillParked.map((entry) => ({ refundId: entry.refundId, orderId, reason: entry.reason, kind: entry.kind }))
      }
    }
    // The Allocated Inventory release runs ONLY for a journal confirmed by THIS call (a repeat on an already-confirmed journal releases nothing), only for the
    // orders that journal belongs to, and only when every other journal of the order is confirmed too.
    const release = result.alreadyConfirmed
      ? { released: [], stillWithheld: [], failed: [] }
      : await releaseWithheldFullRefundAllocationReversals(db, {
          orderIds: await orderIdsOfConfirmedJournal(db, confirmed),
          userId: session.user.id,
          userLabel,
          reason: `sync entry ${syncLogId} checked in the ledger`,
        })
    await logReleaseFailures(release.failed ?? [], session.user.id, userLabel, `confirming sync entry ${syncLogId}`)
    revalidatePath('/sync')
    return {
      success: true,
      shape: result.shape,
      alreadyConfirmed: result.alreadyConfirmed,
      releasedUnearned,
      releasedAllocation: release.released,
      ...(stillParkedNotice(stillParkedUnearned) ? { notice: stillParkedNotice(stillParkedUnearned) } : {}),
      stillParkedUnearned,
      stillWithheld: [...release.stillWithheld, ...(release.failed ?? []).map((entry) => ({ refundId: entry.refundId, orderId: entry.orderId, reason: RELEASE_FAILED_MESSAGE }))],
    }
  } catch (error) {
    const failure = freshAuthFailureResult(error)
    if (failure) return failure
    return { success: false, code: 'ERROR', error: String(error instanceof Error ? error.message : error) }
  }
}

/** What the operator sees when a release THREW (a lock or transaction timeout, a database error): never the raw error. */
const RELEASE_FAILED_MESSAGE = 'The release could not be completed because of a temporary error, and nothing was credited by this attempt. The scheduled re-check tries again every few minutes; if it keeps failing, ask support (the error is in the activity log).'

/** An unearned reversal release that threw: ERROR for an unexpected error, WARNING for a transient one. The operator is not shown the raw error. */
async function logUnearnedReleaseFailures(failed: ReadonlyArray<ReleaseFailure>, userId: string, userLabel: string, during: string): Promise<void> {
  for (const entry of failed) {
    await logActivity({
      entityType: 'SALES_ORDER',
      entityId: entry.orderId,
      action: 'refund_unearned_reversal_release_failed',
      tag: 'accounting',
      level: entry.retryable ? 'WARNING' : 'ERROR',
      description: `The release of the parked unearned revenue reversal of refund ${entry.refundId} FAILED while ${userLabel} was ${during}: ${entry.error}. The refund stays parked${entry.retryable ? '; confirm again to retry' : '; this is not a transient error, ask support'}.`,
      metadata: { orderId: entry.orderId, refundId: entry.refundId, error: entry.error, retryable: entry.retryable },
      userId,
    })
  }
}

/** A release that threw is logged at ERROR with the raw error (the operator is not shown it). */
async function logReleaseFailures(failed: ReadonlyArray<{ refundId: string; orderId: string; error: string }>, userId: string, userLabel: string, during: string): Promise<void> {
  for (const entry of failed) {
    await logActivity({
      entityType: 'SALES_ORDER',
      entityId: entry.orderId,
      action: 'refund_allocation_release_failed',
      tag: 'accounting',
      level: 'ERROR',
      description: `The release of the withheld Allocated Inventory reversal of full refund ${entry.refundId} FAILED while ${userLabel} was ${during}: ${entry.error}. Nothing was credited by this attempt; the scheduled re-check retries it.`,
      metadata: { orderId: entry.orderId, refundId: entry.refundId, error: entry.error },
      userId,
    })
  }
}

/**
 * "RETRY RELEASE" for the full refunds of ONE order that are withheld on an operator assertion. The release is the same gated, idempotent check the
 * confirmation and the accounting cron run (`releaseWithheldFullRefundAllocationReversals`): it queues the order's whole open Allocated Inventory credit
 * only when every journal of the order reads confirmed, and otherwise says exactly which one is still blocking. Same permission as the confirmation, with a
 * freshly verified session; every attempt writes an ActivityLog row.
 */
export async function retryWithheldRefundReleaseAction(input: { orderId: string }): Promise<
  | FreshAuthFailureResult
  | { success: false; error: string; code: string; failed?: Array<{ refundId: string; orderId: string }> }
  | ({ success: true } & WithheldRefundReleaseResult)
> {
  try {
    const session = await requireFreshPermission('sync')
    const userLabel = session.user.name ?? session.user.email ?? session.user.id
    const orderId = String(input?.orderId ?? '')
    if (!orderId) return { success: false, code: 'ORDER_REQUIRED', error: 'No order was named, so nothing was retried.' }
    const released = await releaseWithheldFullRefundAllocationReversals(db, { orderIds: [orderId], userId: session.user.id, userLabel, reason: 'retry release requested' })
    const failed = released.failed ?? []
    if (failed.length > 0) {
      // A release that THREW is not a result: it is reported once, as a failure, logged loudly with the raw error, and the operator sees a clean message.
      await logReleaseFailures(failed, session.user.id, userLabel, 'retry release')
      return { success: false, code: 'RELEASE_FAILED', error: RELEASE_FAILED_MESSAGE, failed: failed.map((entry) => ({ refundId: entry.refundId, orderId: entry.orderId })) }
    }
    const result = { released: released.released, stillWithheld: released.stillWithheld, failed: [] as WithheldRefundReleaseResult['failed'] }
    await logActivity({
      entityType: 'SALES_ORDER',
      entityId: orderId,
      action: 'refund_allocation_release_retried',
      tag: 'accounting',
      level: 'INFO',
      description: `${userLabel} retried the release of the withheld Allocated Inventory reversal on this order: `
        + (result.released.length > 0 ? `released (${result.released.map((r) => `${r.refundId}: ${r.outcome}`).join(', ')}).` : result.stillWithheld.length > 0 ? `still withheld (${result.stillWithheld.map((r) => r.reason).join('; ')}).` : 'no withheld full refund was found.'),
      metadata: { orderId, released: result.released, stillWithheld: result.stillWithheld },
      userId: session.user.id,
    })
    revalidatePath('/sync')
    return { success: true, ...result }
  } catch (error) {
    const failure = freshAuthFailureResult(error)
    if (failure) return failure
    return { success: false, code: 'ERROR', error: String(error instanceof Error ? error.message : error) }
  }
}

/**
 * THE OPERATOR EXIT for a withheld full refund that waits on Group B relief journals whose state will not change by itself (cancelled without proof, a shadow or an
 * operator-asserted "not posted" row IMS never sent, or a row retention has deleted). Nothing else can say whether the relief posted, so an administrator does, ON THE RECORD,
 * ONE ANSWER PER JOURNAL (never one answer for several):
 *   NOT_POSTED  the journal never reached the ledger: the relief of the shipments naming it is GBP 0, so the whole A2 amount it would have left open is credited.
 *   POSTED      the journal is in the ledger: the recorded relief is netted at face value (as for a confirmed journal).
 * Each decision is STORED against its journal (`accounting_relief_decisions`): the scheduled re-check applies it too (a reversal refused after the gate passed is retried with
 * the decision still applied), a contradicting second decision is refused, and a decision a later ledger fact contradicts is raised as an ERROR by the re-check. It is accepted ONLY
 * for a journal in that unknown state (never for one that is confirmed, proven not posted, queued or failed), every other journal of the order must still read confirmed, and the
 * credit is queued once in the same order-locked transaction as any release. Permission `settings.company` (administrators), a freshly verified session, a note of at least 10
 * characters; a WARNING audit row is written for each order that actually had a refund withheld.
 */
export async function resolveWithheldReliefAction(input: { decisions: Array<{ syncLogId: string; outcome: ReliefOutcome }>; note: string }): Promise<
  | FreshAuthFailureResult
  | { success: false; error: string; code: string; failed?: Array<{ refundId: string; orderId: string }>; ignored?: Array<{ syncLogId: string; reason: string }> }
  | { success: true; released: WithheldRefundReleaseResult['released']; stillWithheld: WithheldRefundReleaseResult['stillWithheld']; /** Decisions that were NOT taken, and why. */ ignored: Array<{ syncLogId: string; reason: string }> }
> {
  let stage = 'before anything was recorded'
  try {
    const session = await requireFreshPermission('settings.company')
    const userLabel = session.user.name ?? session.user.email ?? session.user.id
    const note = typeof input?.note === 'string' ? input.note.trim() : ''
    if (note.length < 10) return { success: false, code: 'NOTE_REQUIRED', error: 'A note of at least 10 characters is required: say what you checked in the ledger. Nothing was changed.' }
    const requested = Array.isArray(input?.decisions) ? input.decisions : []
    if (requested.length === 0) return { success: false, code: 'DECISION_REQUIRED', error: 'No journal was decided, so nothing was changed.' }
    const seen = new Map<string, ReliefOutcome>()
    for (const decision of requested) {
      if (typeof decision?.syncLogId !== 'string' || !decision.syncLogId || (decision.outcome !== 'NOT_POSTED' && decision.outcome !== 'POSTED')) return { success: false, code: 'DECISION_INVALID', error: 'Each decision needs a journal and an outcome (POSTED or NOT_POSTED). Nothing was changed.' }
      if (seen.has(decision.syncLogId) && seen.get(decision.syncLogId) !== decision.outcome) return { success: false, code: 'DECISION_CONTRADICTS_ITSELF', error: `Journal ${decision.syncLogId} was given two different answers. Nothing was changed.` }
      seen.set(decision.syncLogId, decision.outcome)
    }
    const ignored: Array<{ syncLogId: string; reason: string }> = []
    const accepted: string[] = []
    stage = 'while recording the decisions (decisions recorded before this point are kept and applied by the scheduled re-check)'
    for (const [syncLogId, outcome] of seen) {
      const recorded = await recordReliefDecision(db, { syncLogId, outcome, userId: session.user.id, note }, { userLabel })
      if (recorded.ok) accepted.push(syncLogId)
      else ignored.push({ syncLogId, reason: recorded.reason })
    }
    if (accepted.length === 0) return { success: false, code: 'NO_DECISION_TAKEN', error: `No decision was taken, so nothing was changed: ${ignored.map((entry) => entry.reason).join('; ')}`, ignored }
    const shipments = await db.shipment.findMany({ where: { allocatedReliefSyncLogId: { in: accepted } }, select: { orderId: true, allocatedReliefSyncLogId: true } })
    const orderIds = [...new Set(shipments.map((shipment) => shipment.orderId))]
    stage = 'while releasing (the decisions are recorded; a credit may already have been queued)'
    const released = await releaseWithheldFullRefundAllocationReversals(db, { orderIds, userId: session.user.id, userLabel, reason: 'an administrator decided the Group B relief journal(s)' })
    const failed = released.failed ?? []
    stage = 'after the release ran (a credit may already have been queued and the decisions are recorded)'
    // Audit only the orders that actually had a refund withheld: a whole-day batch names hundreds of orders that have nothing to release.
    const touched = new Set([...released.released.map((r) => r.orderId), ...released.stillWithheld.map((r) => r.orderId), ...failed.map((f) => f.orderId)])
    for (const id of touched) {
      const decided = [...new Set(shipments.filter((s) => s.orderId === id).map((s) => `${s.allocatedReliefSyncLogId}: ${seen.get(s.allocatedReliefSyncLogId as string)}`))]
      await logActivity({
        entityType: 'SALES_ORDER',
        entityId: id,
        action: 'refund_relief_resolution',
        tag: 'accounting',
        level: 'WARNING',
        description: `${userLabel} decided the Group B relief journal(s) of this order's shipments (${decided.join('; ')}) with the note "${note}". `
          + (released.released.some((r) => r.orderId === id) ? 'The withheld Allocated Inventory reversal was released.' : failed.some((f) => f.orderId === id) ? 'The release failed; nothing was credited, and the scheduled re-check retries it with the decisions applied.' : 'The refund stays withheld: another journal of the order still blocks it, or the reversal was refused. The decisions are kept and the scheduled re-check applies them.'),
        metadata: { orderId: id, decisions: decided, note },
        userId: session.user.id,
      })
    }
    if (failed.length > 0) {
      await logReleaseFailures(failed, session.user.id, userLabel, 'resolving the Group B relief')
      return { success: false, code: 'RELEASE_FAILED', error: RELEASE_FAILED_MESSAGE, failed: failed.map((entry) => ({ refundId: entry.refundId, orderId: entry.orderId })), ignored }
    }
    revalidatePath('/sync')
    return { success: true, released: released.released, stillWithheld: released.stillWithheld, ignored }
  } catch (error) {
    const failure = freshAuthFailureResult(error)
    if (failure) return failure
    console.error('resolveWithheldReliefAction failed', stage, error)
    return { success: false, code: 'ERROR', error: `A temporary error stopped this ${stage}. Reload and check the order before trying again; do not assume nothing happened.` }
  }
}
