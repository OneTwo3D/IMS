// Pure wording for refunds that stay parked after an unearned-revenue release attempt (no database, so the actions and their tests can use it directly).

/**
 * Why a refund is still parked after a release attempt, for the operator:
 *  - `retry`: a transient lock/connection failure, or the journal could not be queued yet: confirming again retries it;
 *  - `support`: an unexpected error (in the activity log): confirming again will not fix it;
 *  - `held`: another operator-asserted journal on the order is unconfirmed, or a figure cannot be established: confirm / fix THAT first;
 *  - `released`: it was already released (a concurrent confirmation); nothing is parked.
 */
export type StillParkedKind = 'retry' | 'support' | 'held' | 'released'
export type StillParkedEntry = { refundId: string; reason: string; kind: StillParkedKind }

/**
 * The operator notice for refunds that stay parked: one clause per refund with ITS reason, and a "confirm again" only inside the reasons of the retryable ones.
 * Returns undefined when nothing is really parked (an 'already released' entry is not). No trailing full stop (callers add their own).
 */
export function stillParkedNotice(entries: ReadonlyArray<StillParkedEntry>): string | undefined {
  const parked = entries.filter((entry) => entry.kind !== 'released')
  if (parked.length === 0) return undefined
  return `${parked.length} refund(s) still parked: ${parked.map((entry) => `${entry.refundId} (${entry.reason})`).join('; ')}`
}
