'use server'

import { revalidatePath } from 'next/cache'
import { db } from '@/lib/db'
import { freshAuthFailureResult, requireFreshPermission } from '@/lib/auth/server'
import { logActivityInTransaction } from '@/lib/activity-log'
import { getAccountingSettingsFor, getActiveAccountingConnectorInfo } from '@/lib/accounting'
import { acknowledgeAllocatedLevelItem, recordAllocatedHandPosting, type AcknowledgeLevelItemResult } from '@/lib/domain/accounting/allocated-level'
import type { FreshAuthFailureResult } from '@/lib/auth/session-gates'

// ---------------------------------------------------------------------------
// ALLOCATED INVENTORY LEVEL RECONCILIATION: the two things an operator does to it.
//   - record a journal they posted BY HAND to the Allocated Inventory account (following IMS's own advice), so the level IMS expects includes it
//     and following the advice does not read as drift;
//   - acknowledge an open difference, which is the only thing that closes it.
// Both are ledger-adjacent assertions, so `requireFreshPermission('sync')` exactly as the neighbouring operator-check and settlement actions: a
// session re-verified in the last 15 minutes. The rules live in lib/domain/accounting/allocated-level.ts. A 'use server' module may export only
// async functions, so the types are imported from the lib module by consumers.
// ---------------------------------------------------------------------------

type HandPostingResult =
  | FreshAuthFailureResult
  | { ok: false; code: 'INPUT_INVALID' | 'NO_ACCOUNT'; error: string }
  | { ok: true; id: string; message: string }

/**
 * Record a hand posting to the Allocated Inventory account. `direction`: 'CREDIT_ALLOCATED' for "post CR Allocated Inventory / DR Inventory",
 * 'DEBIT_ALLOCATED' for the opposite. `amount` is the positive pounds; `postingDate` the journal's date in the ledger (YYYY-MM-DD); `postedAt` the
 * instant it was posted. Nothing is posted by this: it only records that a person did.
 */
export async function recordAllocatedHandPostingAction(input: {
  direction: 'CREDIT_ALLOCATED' | 'DEBIT_ALLOCATED'
  amount: number
  postingDate: string
  postedAt: string
  orderRef?: string | null
  note?: string | null
  /** The operator ticked: "I posted this journal in the ledger". Required. */
  confirmed: boolean
}): Promise<HandPostingResult> {
  try {
    const session = await requireFreshPermission('sync')
    if (input?.confirmed !== true) return { ok: false, code: 'INPUT_INVALID', error: 'Confirm that you posted this journal in the ledger. Nothing was recorded.' }
    const amount = Number(input.amount)
    if (!Number.isFinite(amount) || amount <= 0 || amount > 10_000_000) return { ok: false, code: 'INPUT_INVALID', error: 'The amount must be a positive figure in pounds. Nothing was recorded.' }
    if (input.direction !== 'CREDIT_ALLOCATED' && input.direction !== 'DEBIT_ALLOCATED') return { ok: false, code: 'INPUT_INVALID', error: 'Say whether Allocated Inventory was credited or debited. Nothing was recorded.' }
    if (typeof input.postingDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(input.postingDate) || Number.isNaN(new Date(`${input.postingDate}T00:00:00.000Z`).getTime())) {
      return { ok: false, code: 'INPUT_INVALID', error: 'The posting date must be a date (YYYY-MM-DD). Nothing was recorded.' }
    }
    const postedAt = new Date(String(input.postedAt ?? ''))
    if (Number.isNaN(postedAt.getTime()) || postedAt.getTime() > Date.now() + 60_000) return { ok: false, code: 'INPUT_INVALID', error: 'The time it was posted must be a past date and time. Nothing was recorded.' }
    const connector = await getActiveAccountingConnectorInfo()
    const accountCode = connector ? (await getAccountingSettingsFor(connector.id)).allocatedInventoryAccount?.trim() : null
    if (!connector || !accountCode) return { ok: false, code: 'NO_ACCOUNT', error: 'No Allocated Inventory account is configured, so there is nothing to record against.' }

    const signed = input.direction === 'CREDIT_ALLOCATED' ? -amount : amount
    const recorded = await db.$transaction(async (tx) => {
      const row = await recordAllocatedHandPosting({
        connector: connector.id, accountCode, amount: signed, postingDate: input.postingDate, postedAt,
        orderRef: typeof input.orderRef === 'string' ? input.orderRef : null, note: typeof input.note === 'string' ? input.note : null, userId: session.user.id, client: tx as never,
      })
      await logActivityInTransaction(tx, {
        entityType: 'SYNC',
        entityId: row.id,
        action: 'allocated_hand_posting_recorded',
        tag: 'accounting',
        level: 'WARNING',
        description: `${session.user.name ?? session.user.email ?? session.user.id} recorded a hand posting to Allocated Inventory (${accountCode}): ${input.direction === 'CREDIT_ALLOCATED' ? 'CR' : 'DR'} ${amount.toFixed(2)} dated ${input.postingDate}`,
        metadata: { handPostingId: row.id, accountCode, signedAmount: signed, postingDate: input.postingDate, postedAt: postedAt.toISOString(), orderRef: input.orderRef ?? null },
        userId: session.user.id,
      })
      return row
    })
    revalidatePath('/sync')
    return { ok: true, id: recorded.id, message: 'Recorded. The Allocated Inventory level now expects this posting from the balance date it is dated.' }
  } catch (error) {
    const freshAuthFailure = freshAuthFailureResult(error)
    if (freshAuthFailure) return freshAuthFailure
    throw error
  }
}

type AcknowledgeResult = AcknowledgeLevelItemResult | FreshAuthFailureResult

/**
 * Acknowledge an open Allocated Inventory difference. `expectedDifference` is the figure the operator was shown; if it has moved, nothing is
 * acknowledged. The note says what the difference is and why it is accepted.
 */
export async function acknowledgeAllocatedLevelDifference(input: { itemId: string; expectedDifference: number; note: string }): Promise<AcknowledgeResult> {
  try {
    const session = await requireFreshPermission('sync')
    const expected = Number(input?.expectedDifference)
    if (typeof input?.itemId !== 'string' || input.itemId === '' || !Number.isFinite(expected)) {
      return { ok: false, code: 'NOT_FOUND', error: 'No Allocated Inventory difference was named. Nothing was acknowledged.' }
    }
    const result = await db.$transaction(async (tx) => {
      const acknowledged = await acknowledgeAllocatedLevelItem({ itemId: input.itemId, expectedDifference: expected, note: String(input.note ?? ''), userId: session.user.id, client: tx as never })
      if (acknowledged.ok) {
        await logActivityInTransaction(tx, {
          entityType: 'SYNC',
          entityId: acknowledged.itemId,
          action: 'allocated_level_difference_acknowledged',
          tag: 'accounting',
          level: 'WARNING',
          description: `${session.user.name ?? session.user.email ?? session.user.id} acknowledged an Allocated Inventory difference of ${acknowledged.acknowledgedDifference.toFixed(2)}: ${String(input.note).trim().slice(0, 300)}`,
          metadata: { itemId: acknowledged.itemId, acknowledgedDifference: acknowledged.acknowledgedDifference },
          userId: session.user.id,
        })
      }
      return acknowledged
    })
    if (result.ok) revalidatePath('/sync')
    return result
  } catch (error) {
    const freshAuthFailure = freshAuthFailureResult(error)
    if (freshAuthFailure) return freshAuthFailure
    throw error
  }
}
