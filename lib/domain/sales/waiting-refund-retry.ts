/**
 * THE AUTOMATIC RETRY OF WAITING REFUNDS (findWaitingRefund's test): the refund is saved, but its accounting reversals and
 * returned stock are not booked, and its reservations wait for that. The release job runs this before its drain, so the gap
 * normally lasts minutes and nobody has to notice it.
 *
 * It does nothing while accounting is off (no connector, or its sync switched off): a retry then would discharge the
 * reversals as "will never post". It never touches a refund that is already staged (a held credit note), here by the
 * selection and again under the order lock by the retry itself.
 */

import { db } from '@/lib/db'
import { getAccountingSettings } from '@/lib/accounting'
import { INTERNAL_ACTION_BYPASS } from '@/lib/internal-action-bypass'
import { WAITING_REFUND_WHERE } from '@/lib/domain/sales/refund-staging-pending'

/** The creation request stages the refund itself right after its commit; a younger one is left to it. */
export const WAITING_REFUND_RETRY_MIN_AGE_MS = 2 * 60_000
export const WAITING_REFUND_RETRY_LIMIT = 20
/** Where the last run stopped, so that more permanently refused refunds than one run takes cannot starve the rest. */
export const WAITING_REFUND_RETRY_CURSOR_KEY = 'waiting_refund_retry_cursor'

export type WaitingRefundCandidate = { id: string; accountingWarning: string | null }

export type WaitingRefundRetryResult = { attempted: number; succeeded: number; refused: number; accountingOff?: true; error?: string }

export type WaitingRefundRetryDeps = {
  accountingOn: () => Promise<boolean>
  /** Waiting refunds created before `before`, oldest first. */
  loadWaiting: (before: Date) => Promise<WaitingRefundCandidate[]>
  readCursor: () => Promise<string | null>
  writeCursor: (refundId: string) => Promise<void>
  retry: (refundId: string, previousWarning: string | null) => Promise<{ success: boolean; error?: string; skipped?: true }>
}

const defaultDeps = (): WaitingRefundRetryDeps => ({
  accountingOn: async () => {
    const settings = await getAccountingSettings()
    return Boolean(settings.connector) && settings.syncEnabled
  },
  loadWaiting: (before) => db.salesOrderRefund.findMany({
    where: { ...WAITING_REFUND_WHERE, createdAt: { lt: before } },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: { id: true, accountingWarning: true },
  }),
  readCursor: async () => (await db.setting.findUnique({ where: { key: WAITING_REFUND_RETRY_CURSOR_KEY }, select: { value: true } }))?.value ?? null,
  writeCursor: async (value) => {
    await db.setting.upsert({ where: { key: WAITING_REFUND_RETRY_CURSOR_KEY }, create: { key: WAITING_REFUND_RETRY_CURSOR_KEY, value }, update: { value } })
  },
  // Lazy import: the retry lives in a server-action module.
  retry: async (refundId, previousWarning) => {
    const { retryRefundAccounting } = await import('@/app/actions/sales')
    return retryRefundAccounting(refundId, { internalBypassToken: INTERNAL_ACTION_BYPASS, automatic: { previousWarning } })
  },
})

/**
 * This run's share: everything while it fits, oldest first; otherwise the next `limit` after the one the last run stopped
 * at, wrapping round, so every waiting refund is reached however many are permanently refused.
 */
export function selectWaitingRefundsForRun(
  waiting: readonly WaitingRefundCandidate[],
  cursor: string | null,
  limit = WAITING_REFUND_RETRY_LIMIT,
): WaitingRefundCandidate[] {
  if (waiting.length <= limit) return [...waiting]
  const start = waiting.findIndex((refund) => refund.id === cursor) + 1
  return [...waiting.slice(start), ...waiting.slice(0, start)].slice(0, limit)
}

export async function retryWaitingRefundAccounting(
  deps: WaitingRefundRetryDeps = defaultDeps(),
  now: Date = new Date(),
): Promise<WaitingRefundRetryResult> {
  const result: WaitingRefundRetryResult = { attempted: 0, succeeded: 0, refused: 0 }
  if (!await deps.accountingOn()) return { ...result, accountingOff: true }
  const waiting = await deps.loadWaiting(new Date(now.getTime() - WAITING_REFUND_RETRY_MIN_AGE_MS))
  if (waiting.length === 0) return result
  const run = selectWaitingRefundsForRun(waiting, waiting.length > WAITING_REFUND_RETRY_LIMIT ? await deps.readCursor() : null)
  // Written before the work: a run that dies half way still moves on.
  if (waiting.length > WAITING_REFUND_RETRY_LIMIT) await deps.writeCursor(run[run.length - 1]!.id)
  for (const refund of run) {
    result.attempted++
    try {
      const retried = await deps.retry(refund.id, refund.accountingWarning)
      if (retried.success) result.succeeded++
      // A refusal is recorded on the refund (and logged when it changes); it is not a failure of the job.
      else if (!retried.skipped) result.refused++
    } catch (error) {
      console.error(`[refund] automatic accounting retry of refund ${refund.id} threw`, error)
      result.refused++
    }
  }
  return result
}
