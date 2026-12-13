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
import { orderIdsOfConfirmedJournal, releaseWithheldFullRefundAllocationReversals, type ReliefOperatorExit, type ReliefOutcome, type ReliefOverrides, type WithheldRefundReleaseResult } from '@/lib/domain/sales/refund-allocation-release'
import { orderIdOfSyncRow, releaseParkedRefundsForOrder } from '@/lib/domain/sales/refund-unearned-hold'

type ConfirmAssertedJournalResult =
  | FreshAuthFailureResult
  | { success: false; error: string; code: string }
  | {
      success: true
      alreadyConfirmed: boolean
      /** The parked refund reversals this confirmation released (queued once, under their own key). */
      released: Array<{ refundId: string; amount: number }>
      /** Parked refunds that stay parked, and why. */
      stillParked: Array<{ refundId: string; reason: string }>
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
    if (!result.alreadyConfirmed || result.released.length > 0) {
      await logActivity({
        entityType: 'SYSTEM',
        action: 'asserted_unearned_reversal_confirmed',
        tag: 'accounting',
        level: 'WARNING',
        description: `${session.user.name ?? session.user.email ?? session.user.id} confirmed in the ledger the operator-asserted UNEARNED_REV_REVERSAL ${input.syncLogId} for £${Number(input.amount).toFixed(2)} (an operator assertion; IMS did not read the journal). `
          + (result.released.length > 0
            ? `Released ${result.released.length} parked refund reversal(s): ${result.released.map((entry) => `${entry.refundId} £${entry.amount.toFixed(2)}`).join(', ')}.`
            : 'No parked refund reversal was waiting on it.'),
        metadata: { syncLogId: input.syncLogId, released: result.released, stillParked: result.stillParked },
        userId: session.user.id,
      })
    }
    revalidatePath('/sync')
    return { success: true, alreadyConfirmed: result.alreadyConfirmed, released: result.released, stillParked: result.stillParked }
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
 * THE OPERATOR EXIT for a withheld full refund that waits on a Group B relief journal whose state will not change by itself (cancelled without proof, a shadow
 * IMS never sent, or a row retention has deleted). Nothing else can say whether the relief posted, so an administrator does, on the record.
 *   NOT_POSTED  the journal never reached the ledger: that shipment's relief is GBP 0, so the whole A2 amount it would have left open is credited.
 *   POSTED      the journal is in the ledger: the recorded relief is netted at face value (as for a confirmed journal).
 * Honoured ONLY for a journal in that state: a journal the ledger or the queue already answers (confirmed, queued, proven or asserted not posted, still able to
 * post) is never overridden, and every other journal of the order must still read confirmed. The credit is queued once, in the same order-locked transaction as
 * the release (a repeat finds nothing to release). Permission `settings.company` (administrators) with a freshly verified session; a note is required and
 * every call writes an audit row (WARNING) against the order. Name the order, or the journal (every order whose shipments name it).
 */
export async function resolveWithheldReliefAction(input: { orderId?: string; syncLogId?: string; outcome: ReliefOutcome; note: string }): Promise<
  | FreshAuthFailureResult
  | { success: false; error: string; code: string; failed?: Array<{ refundId: string; orderId: string }> }
  | { success: true; released: WithheldRefundReleaseResult['released']; stillWithheld: WithheldRefundReleaseResult['stillWithheld'] }
> {
  try {
    const session = await requireFreshPermission('settings.company')
    const userLabel = session.user.name ?? session.user.email ?? session.user.id
    const outcome = input?.outcome
    if (outcome !== 'NOT_POSTED' && outcome !== 'POSTED') return { success: false, code: 'OUTCOME_REQUIRED', error: 'Say whether the relief journal posted (POSTED) or did not (NOT_POSTED); nothing was changed.' }
    const note = typeof input?.note === 'string' ? input.note.trim() : ''
    if (note.length < 10) return { success: false, code: 'NOTE_REQUIRED', error: 'A note of at least 10 characters is required: say what you checked in the ledger. Nothing was changed.' }
    const orderId = typeof input?.orderId === 'string' ? input.orderId : ''
    const syncLogId = typeof input?.syncLogId === 'string' ? input.syncLogId : ''
    if (!orderId && !syncLogId) return { success: false, code: 'TARGET_REQUIRED', error: 'No order or journal was named, so nothing was changed.' }
    const shipments = await db.shipment.findMany({
      where: syncLogId ? { allocatedReliefSyncLogId: syncLogId } : { orderId },
      select: { id: true, orderId: true },
    })
    const orderIds = [...new Set(shipments.map((shipment) => shipment.orderId))]
    if (orderIds.length === 0) return { success: false, code: 'NOTHING_TO_RESOLVE', error: 'No shipment names that journal or belongs to that order, so nothing was changed.' }
    const reliefOverrides: ReliefOverrides = Object.fromEntries(shipments.map((shipment) => [shipment.id, outcome]))
    const released = await releaseWithheldFullRefundAllocationReversals(db, {
      orderIds,
      userId: session.user.id,
      userLabel,
      reason: `an administrator stated the Group B relief journal ${outcome === 'POSTED' ? 'posted' : 'did not post'}`,
      reliefOverrides,
      reliefOverrideNote: note,
    })
    const failed = released.failed ?? []
    for (const id of orderIds) {
      await logActivity({
        entityType: 'SALES_ORDER',
        entityId: id,
        action: 'refund_relief_resolution',
        tag: 'accounting',
        level: 'WARNING',
        description: `${userLabel} stated that the Group B relief journal for this order's shipments ${outcome === 'POSTED' ? 'POSTED to the ledger' : 'did NOT post (relief GBP 0)'} (${note}). `
          + (released.released.some((r) => r.orderId === id) ? 'The withheld Allocated Inventory reversal was released.' : failed.some((f) => f.orderId === id) ? 'The release failed and nothing was credited.' : 'The refund stays withheld: another journal still blocks it, or the decision did not apply to any journal in an unknown state.'),
        metadata: { orderId: id, syncLogId: syncLogId || null, outcome, note, shipmentIds: shipments.filter((s) => s.orderId === id).map((s) => s.id) },
        userId: session.user.id,
      })
    }
    if (failed.length > 0) {
      await logReleaseFailures(failed, session.user.id, userLabel, 'resolving the Group B relief')
      return { success: false, code: 'RELEASE_FAILED', error: RELEASE_FAILED_MESSAGE, failed: failed.map((entry) => ({ refundId: entry.refundId, orderId: entry.orderId })) }
    }
    revalidatePath('/sync')
    return { success: true, released: released.released, stillWithheld: released.stillWithheld }
  } catch (error) {
    const failure = freshAuthFailureResult(error)
    if (failure) return failure
    return { success: false, code: 'ERROR', error: 'The relief could not be resolved because of a temporary error; nothing was changed. Reload and try again, or ask support.' }
  }
}
