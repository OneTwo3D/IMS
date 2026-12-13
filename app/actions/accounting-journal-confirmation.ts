'use server'

import { revalidatePath } from 'next/cache'
import { db } from '@/lib/db'
import { freshAuthFailureResult, requireFreshPermission } from '@/lib/auth/server'
import { logActivity } from '@/lib/activity-log'
import { getAccountingSettings, queueAccountingSyncTxWithOutcome } from '@/lib/accounting'
import { confirmAssertedUnearnedReversal } from '@/lib/domain/sales/refund-unearned-hold'
import type { FreshAuthFailureResult } from '@/lib/auth/session-gates'
import { LEDGER_STANDING_SELECT, ledgerStanding } from '@/lib/domain/accounting/ledger-standing'
import { isAccountingConnectorRetired } from '@/lib/domain/accounting/connector-retired'
import {
  confirmJournalVerifiedInLedger,
  type ObservedSyncRow,
  type VerifyRefusalCode,
  type VerifyShape,
} from '@/lib/domain/accounting/journal-verified-in-ledger'
import { releaseWithheldFullRefundAllocationReversals } from '@/lib/domain/sales/refund-allocation-release'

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
      stillWithheld: Array<{ refundId: string; orderId: string; reason: string }>
    }

/**
 * THE AUDITED "VERIFIED IN LEDGER" ACTION (see lib/domain/accounting/journal-verified-in-ledger.ts for the rules and the shapes it accepts).
 *
 * The operator opened the journal in the ledger and states the amount it carries (and, for an entry that never posted from IMS on a retired
 * connector, its document number). Same guard as the unearned-revenue confirmation and per-row settlement: `requireFreshPermission('sync')`,
 * a session re-verified in the last 15 minutes. Idempotent; bound to the row as shown (`observed`); every refused mismatch is logged.
 *
 * After the row is confirmed it (1) releases the unearned revenue reversal a refund parked on it (an UNEARNED_REV_REVERSAL), via the same
 * path as the "Confirm in Xero" confirmation, and (2) retries every FULL refund whose Allocated Inventory reversal was withheld on an operator
 * assertion: the order's whole open debit is now proved, capped and credited once, or the refund stays withheld with the reason.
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

    // An UNEARNED_REV_REVERSAL an operator asserted: the existing confirmation runs first (it releases what a refund parked on it, and writes the audit row).
    // Bound to the shown row first, so a stale page never reaches it.
    const head = syncLogId
      ? await db.accountingSyncLog.findUnique({ where: { id: syncLogId }, select: { type: true, attemptRevision: true, ...LEDGER_STANDING_SELECT } })
      : null
    if (head && head.type === 'UNEARNED_REV_REVERSAL' && ledgerStanding(head) === 'ASSERTED_POSTED') {
      const same = observed != null
        && observed.status === head.status
        && observed.attemptRevision === head.attemptRevision
        && (observed.externalTransactionId ?? '').trim() === (head.externalTransactionId ?? '').trim()
        && (observed.settlementBasis ?? null) === (head.settlementBasis ?? null)
      if (!same) {
        return { success: false, code: 'STALE_ROW', error: 'This entry changed after it was shown to you, so nothing was confirmed. Reload the sync page and check it again.' }
      }
      const unearned = await confirmAssertedUnearnedReversalAction({ syncLogId, amount: input.amount, note: input.note ?? null })
      if (!unearned.success) return unearned
      releasedUnearned = unearned.released
    }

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

    // Retried on every call, including an idempotent repeat: a release that was refused earlier (another journal still asserted) is picked up once that one is confirmed.
    const release = await releaseWithheldFullRefundAllocationReversals(db, {
      userId: session.user.id,
      userLabel,
      reason: `sync entry ${syncLogId} checked in the ledger`,
    })
    revalidatePath('/sync')
    return {
      success: true,
      shape: result.shape,
      alreadyConfirmed: result.alreadyConfirmed,
      releasedUnearned,
      releasedAllocation: release.released,
      stillWithheld: release.stillWithheld,
    }
  } catch (error) {
    const failure = freshAuthFailureResult(error)
    if (failure) return failure
    return { success: false, code: 'ERROR', error: String(error instanceof Error ? error.message : error) }
  }
}
