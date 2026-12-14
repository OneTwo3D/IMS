/**
 * THE PACK'S XERO RUN BUDGET: what one `reconcile:pack --vendor-reads-only` run reserves from the shared Xero day count, and the cap that keeps it
 * to that.
 *
 * Every Xero request counts against Xero's 1,000 per organisation per rolling 24 hours, and the services (which stop at 950 by the shared count in
 * `xero_api_call_budget`) cannot see calls that are not in it. The pack holds no application database client, so its transport cannot reserve call by
 * call. Instead, BEFORE its first Xero request, the parent process reserves the run's WORST CASE in one step (`reserveSharedXeroCallsOnConnection`:
 * the same lock as the services' single reservations, writing only `xero_api_call_budget`) and refuses, sending nothing, when that many slots are
 * not there or the count cannot be read. The worst case is the sum of the request budgets of the Xero items selected: R12 (XERO_REQUEST_BUDGET) and
 * R16 (R16_XERO_REQUEST_BUDGET). `capXeroPort` then enforces ONE run-wide cap on the shared Xero port at exactly that number, so the run can never
 * send more than it reserved whatever the walkers' own budgets say. At the end the unused part is given back (best effort; a failed give-back only
 * over-counts, which is the safe direction).
 */

import { moveSharedXeroHeldCallsOnConnection, releaseSharedXeroCallsOnConnection, reserveSharedXeroCallsOnConnection, type SharedBudgetConnection, type SharedBudgetSlot } from '@/lib/connectors/xero/shared-call-budget'
import { R16_XERO_REQUEST_BUDGET, XERO_REQUEST_BUDGET, type PackItemId } from '@/lib/reconciliation-pack/constants'
import type { XeroGetPort } from '@/lib/reconciliation-pack/xero-source'

/** The worst-case Xero requests of a run: R12's budget plus R16's, for each of the two the run may execute (a run with no item list selects every item). */
export function xeroRunRequestCap(items: readonly PackItemId[] | null): number {
  const selected = (id: PackItemId): boolean => items === null || items.includes(id)
  return (selected('R12') ? XERO_REQUEST_BUDGET : 0) + (selected('R16') ? R16_XERO_REQUEST_BUDGET : 0)
}

export type XeroRunBudget = {
  /** The number of requests this run reserves and may send. */
  readonly cap: number
  /** Wrap the Xero port: one run-wide cap, whatever the callers' own budgets. Past the cap a request is refused (nothing is sent). */
  capPort(inner: XeroGetPort): XeroGetPort
  /** Reserve the whole cap on `client`. Returns null when reserved, otherwise the plain refusal to print. Makes no request. */
  reserve(client: SharedBudgetConnection, tenantId: string): Promise<string | null>
  /** Give back what was reserved and not sent, on a connection of its own. Never throws. */
  releaseUnused(open: () => Promise<{ client: SharedBudgetConnection; close: () => Promise<void> }>): Promise<void>
}

const HOUR_MS = 3_600_000
/**
 * The application clock decides WHEN to move the hold, but the bucket it moves into is chosen by the database clock (`now()` in the move statement).
 * The two clocks can differ by a few seconds, so the move is made EARLY: from this long before the hold's hour ends. In that window every request
 * moves the remainder again, into whichever bucket the database calls current (the same one until its own hour changes), so a request is never
 * counted in an earlier hour than the database's current one. The cost is a few extra moves, and requests sent in the window may be counted in the
 * next hour (over-counted, the safe direction).
 */
export const XERO_HOLD_MOVE_EARLY_MS = 120_000
const bucketHourMs = (bucketStart: string): number => Math.floor(Date.parse(`${bucketStart}Z`) / HOUR_MS) * HOUR_MS

export function createXeroRunBudget(
  cap: number,
  options: {
    limit?: number
    /** The clock that decides when to move the hold, a little before the hour ends (a test passes a fake one). The target bucket is the database's. */
    now?: () => Date
    /** Opens a connection of its own for moving the held remainder into a later hour. Absent = the hold is never moved (a test of the reservation alone). */
    open?: () => Promise<{ client: SharedBudgetConnection; close: () => Promise<void> }>
  } = {},
): XeroRunBudget {
  let sent = 0
  let held: { tenantId: string; slot: SharedBudgetSlot; count: number } | null = null
  return {
    cap,
    capPort(inner) {
      return {
        async get(resource, params) {
          if (sent >= cap) return { ok: false }
          // Every request must be counted in the hour it is SENT in: when the hour has changed since the hold was placed, the not-yet-sent remainder
          // (this request included) moves into the current hour first. If it cannot be moved, nothing more is sent.
          if (held !== null && options.open !== undefined && (options.now ?? (() => new Date()))().getTime() >= bucketHourMs(held.slot.bucketStart) + HOUR_MS - XERO_HOLD_MOVE_EARLY_MS) {
            const remaining = cap - sent
            let moved: SharedBudgetSlot | null = null
            try {
              const connection = await options.open()
              try { moved = await moveSharedXeroHeldCallsOnConnection(connection.client, held.tenantId, held.slot, remaining) } finally { await connection.close().catch(() => undefined) }
            } catch { moved = null }
            if (moved === null) return { ok: false }
            held = { ...held, slot: moved }
          }
          sent += 1
          return await inner.get(resource, params)
        },
      }
    },
    async reserve(client, tenantId) {
      const result = await reserveSharedXeroCallsOnConnection(client, tenantId, cap, options)
      if (result.ok) { held = { tenantId, slot: result.slot, count: result.count }; return null }
      if (result.reason === 'budget-unavailable') {
        return `Xero reads refused: the shared Xero daily call count could not be read or reserved from, so the room for this run's ${cap} calls is unknown. No Xero request was made.`
      }
      return `Xero reads refused: this run reserves its worst case of ${cap} Xero calls from the shared daily count, which has ${result.remaining} of ${result.limit} left (${result.used} used in the rolling 24 hours). No Xero request was made; run again once the count has room, or select fewer items.`
    },
    async releaseUnused(open) {
      const reservation = held
      if (reservation === null) return
      held = null
      const unused = reservation.count - sent
      if (unused < 1) return
      try {
        const connection = await open()
        try { await releaseSharedXeroCallsOnConnection(connection.client, reservation.tenantId, reservation.slot, unused) } finally { await connection.close().catch(() => undefined) }
      } catch { /* over-counted, which is safe */ }
    },
  }
}
