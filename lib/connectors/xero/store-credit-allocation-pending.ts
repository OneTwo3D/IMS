/**
 * THE DURABLE "ALLOCATION PENDING" MARKER of a store-credit sales invoice.
 *
 * The invoice POST and the allocation of the refund credit note(s) to it are two remote calls, so a worker can die between them. The marker is written on the sync row BEFORE the
 * invoice is sent (the row is the record of the posted invoice), and cleared only when every allocation is confirmed. A marker still set is what the nightly lost-allocation check
 * flags, whatever the row's settlementBasis: an operator who settles the row by hand (the retry is refused by the invoice-number check) has not applied the credit note.
 * A write that cannot be made refuses the post: nothing is sent without it.
 */

import { db } from '@/lib/db'
import type { BeforeRemoteWrite } from './invoices'

type SyncLogWriter = Pick<typeof db, 'accountingSyncLog'>

export async function markStoreCreditAllocationPending(entryId: string, client: SyncLogWriter = db, now: Date = new Date()): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    const { count } = await client.accountingSyncLog.updateMany({ where: { id: entryId }, data: { storeCreditAllocationPendingAt: now } })
    if (count !== 1) return { ok: false, error: `NOTHING WAS SENT. The sync row ${entryId} could not be marked "store-credit allocation pending" before the invoice was posted, so the invoice was not posted.` }
    return { ok: true }
  } catch (error) {
    return { ok: false, error: `NOTHING WAS SENT. The sync row ${entryId} could not be marked "store-credit allocation pending" before the invoice was posted (${error instanceof Error ? error.message : String(error)}), so the invoice was not posted.` }
  }
}

/** Clears the marker once every allocation is confirmed. Best effort: a failed clear leaves the marker set, which the nightly check reads as "unconfirmed" (it is then looked at once, never silently lost). */
export async function clearStoreCreditAllocationPending(entryId: string, client: SyncLogWriter = db): Promise<boolean> {
  try {
    await client.accountingSyncLog.updateMany({ where: { id: entryId }, data: { storeCreditAllocationPendingAt: null } })
    return true
  } catch (error) {
    console.error('store-credit allocation-pending marker could not be cleared', entryId, error instanceof Error ? error.message : String(error))
    return false
  }
}

/**
 * Wraps the invoice's last-word check: the marker is written as the LAST step before the request leaves (after every refusal that provably sends nothing: the claim fence, the contact gate, the
 * number fence, the scheme check), so a row that never reached the wire never carries it. A marker that cannot be written refuses the send.
 */
export function withStoreCreditAllocationPendingMarker(check: BeforeRemoteWrite, entryId: string, allocationOwed: boolean, client: SyncLogWriter = db): BeforeRemoteWrite {
  if (!allocationOwed) return check
  return async (request) => {
    const verdict = await check(request)
    if (!verdict.ok) return verdict
    const marked = await markStoreCreditAllocationPending(entryId, client)
    return marked.ok ? { ok: true } : { ok: false, error: marked.error }
  }
}
