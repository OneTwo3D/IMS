'use server'

import { revalidatePath } from 'next/cache'
import { db } from '@/lib/db'
import { freshAuthFailureResult, requireFreshPermission } from '@/lib/auth/server'
import { logActivity } from '@/lib/activity-log'
import { getAccountingSettings, queueAccountingSyncTxWithOutcome } from '@/lib/accounting'
import { confirmAssertedUnearnedReversal } from '@/lib/domain/sales/refund-unearned-hold'
import type { FreshAuthFailureResult } from '@/lib/auth/session-gates'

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
