import { classifyStockEnqueueFailure } from '@/lib/domain/integrations/stock-enqueue-failure'
import { db } from '@/lib/db'
import { logActivity } from '@/lib/activity-log'
import { INTERNAL_ACTION_BYPASS } from '@/lib/internal-action-bypass'
import { enqueueStockSync } from '@/lib/shopping'
import {
  selectOrdersNeedingAllocation,
  type CoverageOrder,
} from '@/lib/fulfillment/order-allocation-coverage'
import {
  REALLOCATION_ELIGIBLE_STATUSES,
  REALLOCATION_SWEEP_SELECTION,
} from '@/lib/fulfillment/reallocation-sweep-selection'
import type { SalesOrderStatus } from '@/app/generated/prisma/client'

// Bound the work per tick. A durable keyset cursor (below) advances across ticks so EVERY eligible
// order is scanned within ceil(total/limit) runs — a stable page of permanent no-stock backorders can't
// monopolise the sweep and starve later stranded orders (o3d-9lx Codex review).
const DEFAULT_SWEEP_LIMIT = 200
const CURSOR_SETTING_KEY = 'reallocation_sweep_cursor'
// Each cycle is bounded by a high-watermark id snapshotted when the cycle starts, so eligible orders
// inserted ABOVE the watermark mid-cycle (a sustained influx of higher ids) can't keep every page full
// and prevent the wrap — the wrap is guaranteed once the fixed snapshot is exhausted, and rows below the
// cursor are then picked up on the next cycle (o3d-9lx Codex review).
const WATERMARK_SETTING_KEY = 'reallocation_sweep_watermark'
/**
 * Monotonic generation, bumped on every successful cursor write (o3d-lvcb Codex review r2).
 *
 * Comparing only cursor+watermark is an ABA hole: both are REUSABLE values, so a stalled run can
 * wake to find the exact tuple it read — after newer runs completed a whole cycle and wrapped back
 * to it — and its compare-and-swap would pass, persisting a page computed from the old cycle. The
 * generation never repeats, so "unchanged tuple" and "same generation" are no longer the same
 * claim.
 */
const GENERATION_SETTING_KEY = 'reallocation_sweep_generation'

/**
 * The sweep's selection, re-asserted under the order lock (o3d-6ab/o3d-lvcb).
 *
 * ONE definition, in lib/fulfillment/reallocation-sweep-selection.ts, drives the watermark query,
 * the candidate page, requireStatusUnderLock — and every OTHER module that needs to know whether
 * this sweep would take a given order. It used to be a private constant here plus a copy
 * elsewhere pinned by a parity test; a copy of the status half cannot express `shipments: none`,
 * so an order that matched the list exactly could still never be selected (Codex review r5).
 */

// autoAllocateOrder reports these via { success:false, error } for orders that simply can't be covered
// right now (a genuine backorder) or already have shipments — expected, not a failure to log.
const BENIGN_ALLOC_ERRORS = new Set([
  'No stock available for allocation',
  'Order has existing shipments; reallocation refused',
])

type SweepCandidate = CoverageOrder & {
  orderNumber: string | null
  externalOrderNumber: string | null
  /** Set only on a candidate selected as a RELEASED ON-HOLD order (see REALLOCATION_SWEEP_SELECTION): it is re-reserved under an ON_HOLD guard, not the in-flight one. */
  releasedOnHold?: boolean
}

type AllocResult = {
  success: boolean
  error?: string
  allocationCount?: number
  syncProductIds?: string[]
  /** o3d-6ab: the under-lock status was no longer allocation-eligible; nothing was written. */
  skipped?: boolean
  /** A refund of the order still owes its accounting: nothing was written. */
  waitingForRefund?: boolean
}

export type ReallocationSweepResult = {
  scanned: number
  needing: number
  allocated: number
  /** left the eligible set between selection and the order lock — a deliberate no-op, not a failure. */
  skipped: number
  errors: number
  /** PRESENT ONLY WHEN NON-ZERO: the coalesced storefront stock enqueue failed (the store keeps advertising the pre-allocation quantities). */
  stockEnqueueFailures?: number
  /** PRESENT ONLY WHEN NON-ZERO: the enqueue the outbound-write hold refused. */
  stockEnqueueHeld?: number
  /** true when this tick's keyset page was full — more orders remain for the next tick. */
  hasRemainder: boolean
  /** the cursor persisted for the next run ('' means the scan wrapped back to the start). */
  nextCursor: string
  /**
   * false when a concurrent sweep had already advanced the cursor, so this run's progress was
   * DISCARDED rather than overwriting newer state (o3d-lvcb). The work it did was still done and
   * is idempotent; only the bookkeeping was dropped.
   */
  cursorPersisted: boolean
}

export type SweepCursorState = {
  cursor: string
  watermark: string
  /** Monotonic; identifies WHICH write produced this tuple. See GENERATION_SETTING_KEY. */
  generation: number
}

export interface ReallocationSweepDeps {
  readState: () => Promise<SweepCursorState>
  /**
   * Persist the cursor only if the stored state still equals `expected` (o3d-lvcb Codex review).
   * Returns false when a concurrent run has already moved it — the caller must not treat that as
   * an error, and must not retry: the other run's progress is the newer truth.
   */
  writeState: (state: SweepCursorState, expected: SweepCursorState) => Promise<boolean>
  /** The current max eligible order id — the per-cycle upper id bound. '' when there are none. */
  snapshotWatermark: () => Promise<string>
  /** Up to `limit + 1` eligible, shipment-free orders with cursor < id <= watermark, id ascending. */
  loadCandidatesPage: (cursor: string, watermark: string, limit: number) => Promise<SweepCandidate[]>
  /**
   * `onUnreadablePin` is called once per order whose pinned fulfilment recipe cannot be read; that
   * order is left out of the result (never answered from the live graph) and the rest are judged.
   */
  selectNeedingAllocation: (
    candidates: SweepCandidate[],
    onUnreadablePin?: (order: SweepCandidate, error: Error) => void,
  ) => Promise<SweepCandidate[]>
  autoAllocateOrder: (
    orderId: string,
    opts: {
      internalBypassToken: symbol
      deferStockSync: boolean
      refuseIfShipmentsExist: boolean
      requireStatusUnderLock: readonly SalesOrderStatus[]
    },
  ) => Promise<AllocResult>
  enqueueStockSync: (productIds: string[], reason: 'IMS_CHANGE' | 'WC_WEBHOOK' | 'MANUAL') => Promise<unknown>
  logActivity: typeof logActivity
}

function parseGeneration(raw: string | undefined): number {
  const parsed = Number.parseInt(raw ?? '0', 10)
  return Number.isFinite(parsed) ? parsed : 0
}

async function defaultReadState(): Promise<SweepCursorState> {
  const rows = await db.setting.findMany({
    where: { key: { in: [CURSOR_SETTING_KEY, WATERMARK_SETTING_KEY, GENERATION_SETTING_KEY] } },
    select: { key: true, value: true },
  })
  const byKey = new Map(rows.map((r) => [r.key, r.value]))
  return {
    cursor: byKey.get(CURSOR_SETTING_KEY) ?? '',
    watermark: byKey.get(WATERMARK_SETTING_KEY) ?? '',
    generation: parseGeneration(byKey.get(GENERATION_SETTING_KEY)),
  }
}

/**
 * Advisory-lock key serializing the read-check-write of the sweep cursor. Distinct from every
 * other key in the codebase; the single-argument (int8) form.
 */
import { SWEEP_CURSOR_LOCK_KEY } from '@/lib/db/advisory-locks'

/**
 * Persist the cursor ONLY if it still holds the value this run read (o3d-lvcb Codex review).
 *
 * The writes used to be unconditional upserts. Nothing gives the sweep mutual exclusion — the
 * cron endpoint's rate limit is not a lease — so a slow run finishing after a newer one would
 * overwrite the newer cursor with its own stale value, or blank a freshly started cycle. Pages
 * then repeat and later pages are postponed indefinitely, which is exactly the bounded
 * cursor-cycle guarantee the keyset design exists to provide.
 *
 * The comparison is on the GENERATION, not on cursor+watermark: those two are reusable values, so
 * a stalled run could wake to find the very tuple it read after newer runs completed a whole cycle
 * and wrapped back to it — an ABA pass that would persist a page computed from the old cycle. The
 * generation never repeats.
 *
 * Returns false when the state moved: the other run's progress stands and this run simply does
 * not persist. The advisory lock is what makes the compare and the swap one step.
 */
async function defaultWriteState(
  state: SweepCursorState,
  expected: SweepCursorState,
): Promise<boolean> {
  return db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${SWEEP_CURSOR_LOCK_KEY})`

    const rows = await tx.setting.findMany({
      where: { key: { in: [CURSOR_SETTING_KEY, WATERMARK_SETTING_KEY, GENERATION_SETTING_KEY] } },
      select: { key: true, value: true },
    })
    const byKey = new Map(rows.map((r) => [r.key, r.value]))

    // The generation alone decides. cursor/watermark are reusable and therefore ABA-prone; this
    // is not. They are still compared, as a cheap consistency check on the stored triple.
    const currentGeneration = parseGeneration(byKey.get(GENERATION_SETTING_KEY))
    if (currentGeneration !== expected.generation) return false
    if ((byKey.get(CURSOR_SETTING_KEY) ?? '') !== expected.cursor) return false
    if ((byKey.get(WATERMARK_SETTING_KEY) ?? '') !== expected.watermark) return false

    const nextGeneration = String(currentGeneration + 1)
    await tx.setting.upsert({
      where: { key: CURSOR_SETTING_KEY },
      create: { key: CURSOR_SETTING_KEY, value: state.cursor },
      update: { value: state.cursor },
    })
    await tx.setting.upsert({
      where: { key: WATERMARK_SETTING_KEY },
      create: { key: WATERMARK_SETTING_KEY, value: state.watermark },
      update: { value: state.watermark },
    })
    await tx.setting.upsert({
      where: { key: GENERATION_SETTING_KEY },
      create: { key: GENERATION_SETTING_KEY, value: nextGeneration },
      update: { value: nextGeneration },
    })
    return true
  })
}

async function defaultSnapshotWatermark(): Promise<string> {
  const row = await db.salesOrder.findFirst({
    // The SAME fragment the candidate page uses. A watermark taken over a wider set would name an
    // id the page can never reach, which is harmless; taking it over the same set keeps "the
    // highest id this cycle covers" true by construction rather than by argument.
    where: REALLOCATION_SWEEP_SELECTION,
    orderBy: { id: 'desc' },
    select: { id: true },
  })
  return row?.id ?? ''
}

async function defaultLoadCandidatesPage(
  cursor: string,
  watermark: string,
  limit: number,
): Promise<SweepCandidate[]> {
  // Keyset pagination within the cycle snapshot: cursor < id <= watermark. Shipped orders are excluded —
  // reallocating one would decrement stock against stale ShipmentLines. take = limit + 1 so the caller
  // can tell a full page (remainder exists) from the final page (wrap) without a separate count.
  return db.salesOrder.findMany({
    where: {
      // Spread, never re-typed: this IS the sweep's eligibility, and isSelectedByReallocationSweep
      // answers with the same object. The cursor/watermark below are the schedule, not eligibility.
      ...REALLOCATION_SWEEP_SELECTION,
      ...(cursor ? { id: { gt: cursor, lte: watermark } } : { id: { lte: watermark } }),
    },
    select: {
      id: true,
      orderNumber: true,
      externalOrderNumber: true,
      // o3d-jby: the coverage selector needs this to match allocateSalesOrder, which treats
      // FULL as unconditional zero demand rather than netting individual refund lines.
      refundStatus: true,
      status: true,
      unpaidReservationReleasedAt: true,
      lines: { select: { id: true, qty: true, productId: true } },
    },
    orderBy: { id: 'asc' },
    take: limit + 1,
  }).then((rows) => rows.map(({ status, unpaidReservationReleasedAt, ...row }) => (
    status === 'ON_HOLD' && unpaidReservationReleasedAt !== null ? { ...row, releasedOnHold: true } : row
  )))
}

/**
 * Periodic backstop that re-runs allocation for eligible sales orders left with outstanding demand
 * (o3d-9lx). The payment pollers advance a paid order PENDING_PAYMENT->PROCESSING and then call
 * autoAllocateOrder best-effort; if that call fails transiently the order is never retried, because the
 * pollers only re-select unpaid (paidAt:null) orders. This sweep is gated on ALLOCATION state, not
 * payment state, and walks the eligible set (see REALLOCATION_ELIGIBLE_STATUSES) via a durable keyset cursor so a stable page of permanent
 * backorders can't starve later stranded orders. It is a pure internal stock operation — idempotent
 * (fully-allocated orders are pre-filtered out) and connector-independent — so it catches stranded
 * allocations regardless of which poller (or crash) caused them.
 *
 * The sweep relies on the SAME under-lock allocation semantics as the shipped backorder allocator:
 * allocateSalesOrder re-reads status/refundStatus and nets refunded qty under the order lock, so a
 * concurrently CANCELLED/fully-refunded order is deallocated correctly. It also passes
 * requireStatusUnderLock (o3d-6ab), so a candidate that left that set between selection and the lock
 * is skipped rather than silently re-reserved.
 *
 * That guard and this sweep are only correct TOGETHER (o3d-lvcb), which is why they ship in one change:
 *   - the guard alone turns a wrong write into a LOST write on the backorder path. A stock receipt is a
 *     ONE-SHOT replenishment trigger; if allocation skips because the order was briefly ON_HOLD, the
 *     trigger is consumed and nothing re-runs allocation when the order becomes eligible again.
 *   - this sweep is that missing backstop: it is gated on ALLOCATION state, not on any trigger, so the
 *     order is re-selected on a later cycle and allocated then.
 *
 * That backstop covers a skipped order for as long as it stays in REALLOCATION_ELIGIBLE_STATUSES.
 * It is NOT total: ON_HOLD -> PICKING and ON_HOLD -> PACKING are legal transitions, PICKING only
 * checks that SOME allocation exists and PACKING checks none, so a partially-allocated skipped
 * order can leave the recovery set with its trigger already consumed (o3d-c9mi). Widening the set
 * to PICKING/PACKING is the WRONG fix — fulfilment may already own those allocations — so the
 * check belongs on the transition, not here.
 *   - and this sweep WITHOUT the guard would reintroduce the very ON_HOLD race the guard closes.
 *
 * The remaining stale-pre-filter edge case (the selector counting gross vs net-of-refund demand) is
 * pre-existing to autoAllocateOrder/backorder-allocator and tracked as o3d-jby.
 */
export async function sweepUnallocatedProcessingOrders(
  opts: { limit?: number; deps?: Partial<ReallocationSweepDeps> } = {},
): Promise<ReallocationSweepResult> {
  const limit = opts.limit ?? DEFAULT_SWEEP_LIMIT
  const deps: ReallocationSweepDeps = {
    readState: defaultReadState,
    writeState: defaultWriteState,
    snapshotWatermark: defaultSnapshotWatermark,
    loadCandidatesPage: defaultLoadCandidatesPage,
    selectNeedingAllocation: (candidates, onUnreadablePin) =>
      selectOrdersNeedingAllocation(candidates, undefined, undefined, { onUnreadablePin }),
    autoAllocateOrder: async (orderId, o) =>
      (await import('@/app/actions/allocation')).autoAllocateOrder(orderId, o),
    enqueueStockSync,
    logActivity,
    ...opts.deps,
  }

  const result: ReallocationSweepResult = {
    scanned: 0,
    needing: 0,
    allocated: 0,
    skipped: 0,
    errors: 0,
    hasRemainder: false,
    nextCursor: '',
    cursorPersisted: false,
  }

  const state = await deps.readState()
  const cursor = state.cursor
  let watermark = state.watermark
  // Start of a new cycle (cursor cleared): snapshot the current max eligible id as the fixed upper
  // bound for this cycle, so a mid-cycle influx of higher ids can't stop the wrap.
  if (!cursor) {
    watermark = await deps.snapshotWatermark()
    if (!watermark) {
      // No eligible orders at all — clear any stale state and finish.
      result.cursorPersisted = await deps.writeState(
        { cursor: '', watermark: '', generation: state.generation },
        state,
      )
      return result
    }
  }

  const page = await deps.loadCandidatesPage(cursor, watermark, limit)
  const hasRemainder = page.length > limit
  const batch = hasRemainder ? page.slice(0, limit) : page

  // The cursor advances over the RAW batch (not the allocation-filtered subset) so benign no-stock
  // backorders still move the scan forward — that is what guarantees progress. A full page continues the
  // cycle from the last-scanned id; a short/empty page means the snapshot is exhausted, so wrap (clear
  // both, re-snapshot next run). The state is persisted AFTER the batch is processed, so a mid-batch
  // throw/crash leaves the cursor unchanged and the batch is retried idempotently next tick.
  const nextState: SweepCursorState =
    hasRemainder && batch.length > 0
      ? { cursor: batch[batch.length - 1].id, watermark, generation: state.generation }
      : { cursor: '', watermark: '', generation: state.generation }

  result.scanned = batch.length
  result.hasRemainder = hasRemainder
  result.nextCursor = nextState.cursor

  if (batch.length === 0) {
    result.cursorPersisted = await deps.writeState(nextState, state)
    return result
  }

  // One unreadable pin must cost the sweep THAT ORDER, not the page: the order is skipped (it cannot
  // be judged, and is deliberately not answered from the live graph), counted and logged so it is
  // visible, and the cursor still advances over it.
  const unreadablePins: Array<{ order: SweepCandidate; error: Error }> = []
  const needing = await deps.selectNeedingAllocation(batch, (badOrder, error) => {
    unreadablePins.push({ order: badOrder, error })
  })
  result.needing = needing.length
  for (const { order: badOrder, error } of unreadablePins) {
    result.errors += 1
    const orderRef = badOrder.orderNumber ?? badOrder.externalOrderNumber ?? badOrder.id.slice(0, 8)
    await deps.logActivity({
      entityType: 'SALES_ORDER',
      entityId: badOrder.id,
      action: 'reallocation_sweep_failed',
      tag: 'sales',
      level: 'ERROR',
      description: `Reallocation sweep skipped ${orderRef}: ${error.message}`,
      resolveUser: false,
    })
  }

  const syncProductIds = new Set<string>()
  for (const order of needing) {
    const orderRef = order.orderNumber ?? order.externalOrderNumber ?? order.id.slice(0, 8)
    try {
      const res = await deps.autoAllocateOrder(order.id, {
        internalBypassToken: INTERNAL_ACTION_BYPASS,
        deferStockSync: true,
        refuseIfShipmentsExist: true,
        // o3d-6ab/o3d-lvcb: candidates are selected by status OUTSIDE the order lock. Without
        // this the sweep would re-reserve stock for an order that moved to ON_HOLD in the window —
        // exactly the race o3d-6ab exists to close, reintroduced through the sweep's own door.
        // A released ON-HOLD order is guarded as ON_HOLD (the only status it was selected in); everything else keeps the in-flight guard.
        requireStatusUnderLock: order.releasedOnHold ? ['ON_HOLD'] : REALLOCATION_ELIGIBLE_STATUSES,
      })
      for (const pid of res.syncProductIds ?? []) syncProductIds.add(pid)
      if (res.success && (res.allocationCount ?? 0) > 0) {
        result.allocated += 1
      } else if (res.waitingForRefund) {
        // A refund of the order still owes its accounting: its reservations wait. Neither done nor failed.
      } else if (res.skipped) {
        // The order left the eligible set between selection and the lock. Nothing was written. It is
        // not an error and not lost: the sweep is cyclic, so if it becomes eligible again while still
        // under-allocated a later cycle re-selects it. Counted so a persistently skipped order is
        // visible in telemetry rather than being an invisible no-op (o3d-lvcb).
        result.skipped += 1
      } else if (res.error && !BENIGN_ALLOC_ERRORS.has(res.error)) {
        result.errors += 1
        await deps.logActivity({
          entityType: 'SALES_ORDER',
          entityId: order.id,
          action: 'reallocation_sweep_failed',
          tag: 'sales',
          level: 'ERROR',
          description: `Reallocation sweep failed for ${orderRef}: ${res.error}`,
          resolveUser: false,
        })
      }
    } catch (e) {
      result.errors += 1
      await deps.logActivity({
        entityType: 'SALES_ORDER',
        entityId: order.id,
        action: 'reallocation_sweep_failed',
        tag: 'sales',
        level: 'ERROR',
        description: `Reallocation sweep failed for ${orderRef}: ${e instanceof Error ? e.message : String(e)}`,
        resolveUser: false,
      })
    }
  }

  // Coalesce the per-order storefront syncs (each autoAllocateOrder deferred its own) into one push.
  if (syncProductIds.size > 0) {
    try {
      await deps.enqueueStockSync([...syncProductIds], 'IMS_CHANGE')
    } catch (syncError) {
      console.error(syncError)
      // The store keeps advertising the old quantities until a sync runs: counted so the run does not read healthy (held apart).
      if (classifyStockEnqueueFailure(syncError) === 'held') result.stockEnqueueHeld = 1
      else result.stockEnqueueFailures = 1
    }
  }

  if (result.allocated > 0) {
    await deps.logActivity({
      entityType: 'SALES_ORDER',
      entityId: 'reallocation-sweep',
      action: 'reallocation_sweep_allocated',
      tag: 'sales',
      level: 'INFO',
      description: `Reallocation sweep allocated ${result.allocated} previously-stranded order(s)`,
      resolveUser: false,
    })
  }

  // Persist the cursor ONLY after the batch has been fully processed. A batch-level throw (selection,
  // a timeout) above this point leaves the cursor unchanged, so the unprocessed batch is retried next
  // tick rather than skipped until a full rotation. Per-order allocation failures are caught above and
  // still advance (they're benign/logged), so a single bad order can't wedge the cursor.
  result.cursorPersisted = await deps.writeState(nextState, state)

  return result
}
