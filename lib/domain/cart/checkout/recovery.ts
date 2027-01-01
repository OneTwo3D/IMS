import type { CartCheckoutStatus, Prisma } from '@/app/generated/prisma/client'
import { db } from '@/lib/db'
import { lockCartForPayment } from '../basket/service'
import { paymentProviderById, type PaymentProvider } from '../providers/payment'
import type { CheckoutCode } from './codes'
import { captureCheckoutPayment, completeCheckout, errorKind } from './complete'
import { deleteSpentHolds, endCheckout } from './holds'
import { resumePayment } from './pay'
import { tellOfFlaggedCheckouts, tellOfUnknownReferences } from './staff-notices'
import { RECOVERY_BACKOFF_MINUTES, RECOVERY_MIN_AGE_MINUTES } from './support'

/**
 * THE RECOVERY OF INTERRUPTED CHECKOUTS (docs/cart-engine.md, "Recovery"): what a lost browser, a lost notification or a crash left half done. It
 * makes no state change of its own but the flag and the count: it calls `resumePayment`, `completeCheckout`, `captureCheckoutPayment` and
 * `endCheckout`, each of which judges the checkout again under its locks, so it may run beside itself and beside a shopper.
 *
 * A flagged checkout is staff's and is not tried. One they settled by hand (`settled_by_hand_at`) is left altogether. Each checkout is handled on its
 * own with the time it is begun at, the longest waiting first, at most `limit` of each kind. Paid ones come before pending ones, and after
 * RECOVERY_RUN_BUDGET_MINUTES no further one is begun, so that a provider that hangs does not hold up what is paid.
 */

export const RECOVERY_MAX_ATTEMPTS = 5
/**
 * Counted from when the checkout was started. No column holds when its payment began; that was while the stock hold stood, within 15 minutes of the
 * start.
 */
export const PENDING_PAYMENT_ATTENTION_HOURS = 24
/** After this long a run begins no further checkout: what is left waits for the next one. */
export const RECOVERY_RUN_BUDGET_MINUTES = 4
/** For this long a checkout a run has taken up is left alone by another run. */
const CLAIM_MINUTES = 2

export type RecoveryResult = {
  completed: number // orders made, and captures of completed ones
  retried: number // completions and captures that failed and are tried again later
  flagged: number // checkouts this run left for staff
  expired: number // STARTED checkouts whose hold had passed
  pendingResolved: number // pending payments that are pending no longer
  failed: number // steps that threw: the run counts as failed
}

export type RecoveryOptions = {
  providerById?: (id: string | null) => PaymentProvider | null
  providerTimeoutMs?: number
  clock?: () => Date // not given: `now`, moved on by the time the run has taken
}

const minutesAfter = (from: Date, minutes: number) => new Date(from.getTime() + minutes * 60_000)

type Taken = { id: string; status: CartCheckoutStatus; nextAttemptAt: Date | null }
/** Not staff's and not being waited for. */
const due = (now: Date) => ({ needsAttentionAt: null, settledByHandAt: null, OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: now } }] })
const LONGEST_WAITING: Prisma.CartCheckoutOrderByWithRelationInput[] = [{ nextAttemptAt: { sort: 'asc', nulls: 'first' } }, { createdAt: 'asc' }, { id: 'asc' }]

/** Takes a checkout for this run by compare-and-set and answers what it set. That also marks when it was last tried: behind the others. */
async function claim(row: Taken, at: Date): Promise<Date | null> {
  const claimed = minutesAfter(at, CLAIM_MINUTES)
  const { count } = await db.cartCheckout.updateMany({
    where: { id: row.id, status: row.status, nextAttemptAt: row.nextAttemptAt, needsAttentionAt: null, settledByHandAt: null },
    data: { nextAttemptAt: claimed },
  })
  return count === 1 ? claimed : null
}

export async function recoverCheckouts(now: Date, limit = 50, options: RecoveryOptions = {}): Promise<RecoveryResult> {
  const result: RecoveryResult = { completed: 0, retried: 0, flagged: 0, expired: 0, pendingResolved: 0, failed: 0 }
  const providerById = options.providerById ?? paymentProviderById
  const startedAt = Date.now()
  const clock = options.clock ?? (() => new Date(now.getTime() + (Date.now() - startedAt)))
  const settledBefore = minutesAfter(now, -RECOVERY_MIN_AGE_MINUTES)
  const row = (id: string) => db.cartCheckout.findUnique({ where: { id } })

  const failed = (what: string, error: unknown) => {
    result.failed++
    console.error(`[cart] recovery of ${what} failed: ${errorKind(error)}`)
  }
  /** A step's own query or one checkout's handling that throws is counted, and stops nothing else. */
  const step = async (name: string, run: () => Promise<void>) => {
    try {
      await run()
    } catch (error) {
      failed(name, error)
    }
  }
  const each = async <T extends { id: string }>(rows: T[], handle: (item: T) => Promise<void>) => {
    for (const item of rows) await step(`${item.id}`, () => handle(item))
  }
  /** `each` for checkouts: none is begun once the run's time is used up, and each is handled with the time it is begun at. */
  const eachInTime = async <T extends { id: string }>(rows: T[], handle: (item: T, at: Date) => Promise<void>) => {
    for (const item of rows) {
      const at = clock()
      if (at.getTime() >= minutesAfter(now, RECOVERY_RUN_BUDGET_MINUTES).getTime()) return
      await step(`${item.id}`, () => handle(item, at))
    }
  }

  /** The order of a paid checkout. A failure is counted by `completeCheckout`; after the fifth the sweep below flags it. */
  const complete = async (id: string, paymentProvider: string | null, at: Date, claimed: Date) => {
    const done = await completeCheckout(id, at, { provider: providerById(paymentProvider), providerTimeoutMs: options.providerTimeoutMs, claimed })
    if (done.ok && done.replayed) return
    const after = await row(id)
    if (done.ok) result.completed++
    if (after?.needsAttentionAt) result.flagged++ // also by the capture of an order just made
    else if (!done.ok && after?.status === 'PAID' && after.completeAttempts < RECOVERY_MAX_ATTEMPTS) result.retried++
  }

  await step('spent holds', async () => {
    await deleteSpentHolds(now)
  })

  await step('passed checkouts', async () => {
    const passed = await db.cartCheckout.findMany({
      where: { status: 'STARTED', holdExpiresAt: { lte: now }, settledByHandAt: null, OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: now } }] },
      orderBy: [{ nextAttemptAt: { sort: 'asc', nulls: 'first' } }, { holdExpiresAt: 'asc' }, { id: 'asc' }],
      take: limit,
      select: { id: true, cartId: true },
    })
    await eachInTime(passed, async (checkout, at) => {
      try {
        const ended = await db.$transaction(async (tx) => {
          if (checkout.cartId !== null) await lockCartForPayment(tx, checkout.cartId)
          // Judged again under the basket's lock: a start or staff may have changed it.
          return endCheckout(tx, checkout.id, ['STARTED'], 'EXPIRED', { holdExpiresAt: { lte: at }, settledByHandAt: null })
        })
        if (ended) result.expired++
      } catch (error) {
        // Behind the ones not yet tried, so that rows that keep failing do not fill every run.
        await db.cartCheckout.updateMany({ where: { id: checkout.id, status: 'STARTED' }, data: { nextAttemptAt: minutesAfter(at, RECOVERY_BACKOFF_MINUTES[0]) } })
        throw error
      }
    })
  })

  await step('paid checkouts', async () => {
    const paid = await db.cartCheckout.findMany({
      where: { status: 'PAID', paidAt: { lte: settledBefore }, completeAttempts: { lt: RECOVERY_MAX_ATTEMPTS }, ...due(now) },
      orderBy: [{ paidAt: 'asc' }, { id: 'asc' }],
      take: limit,
    })
    await eachInTime(paid, async (checkout, at) => {
      const claimed = await claim(checkout, at)
      if (claimed) await complete(checkout.id, checkout.paymentProvider, at, claimed)
    })
  })

  await step('captures', async () => {
    const uncaptured = await db.cartCheckout.findMany({
      where: {
        status: 'COMPLETED', captureState: 'pending', completedAt: { lte: settledBefore }, completeAttempts: { lt: RECOVERY_MAX_ATTEMPTS },
        salesOrderId: { not: null }, paymentReference: { not: null }, ...due(now),
      },
      orderBy: LONGEST_WAITING,
      take: limit,
    })
    await eachInTime(uncaptured, async (checkout, at) => {
      if (!(await claim(checkout, at))) return
      /** Counted like a failed completion, so that a capture nobody answers ends with staff. */
      const count = async (reason: string) => {
        console.error(`[cart] checkout ${checkout.id}: capture not answered (${reason})`)
        const wait = RECOVERY_BACKOFF_MINUTES[Math.min(checkout.completeAttempts, RECOVERY_BACKOFF_MINUTES.length - 1)]!
        await db.cartCheckout.updateMany({
          where: { id: checkout.id, captureState: 'pending', completeAttempts: checkout.completeAttempts },
          data: { completeAttempts: { increment: 1 }, nextAttemptAt: minutesAfter(at, wait) },
        })
        if (checkout.completeAttempts + 1 < RECOVERY_MAX_ATTEMPTS) result.retried++
      }
      let outcome: Awaited<ReturnType<typeof captureCheckoutPayment>>
      try {
        outcome = await captureCheckoutPayment(checkout.id, at, { provider: providerById(checkout.paymentProvider), providerTimeoutMs: options.providerTimeoutMs })
      } catch (error) {
        await count('error')
        throw error
      }
      if (outcome.result === 'pending') return count(outcome.reason)
      if (outcome.result === 'captured') result.completed++
      if ((await row(checkout.id))?.needsAttentionAt) result.flagged++
    })
  })

  await step('pending payments', async () => {
    const pending = await db.cartCheckout.findMany({
      // Chosen by when it was last tried, which the shopper's own calls do not move; a payment that has just begun carries a time to come.
      where: { status: 'PAYMENT_PENDING', createdAt: { lte: settledBefore }, ...due(now) },
      orderBy: LONGEST_WAITING,
      take: limit,
    })
    await eachInTime(pending, async (checkout, at) => {
      const claimed = await claim(checkout, at)
      if (!claimed) return
      try {
        // The provider that was asked, never the configured one. Where it is not there, only time passes.
        const provider = providerById(checkout.paymentProvider)
        if (provider) await resumePayment({ checkoutId: checkout.id, provider, now: at, providerTimeoutMs: options.providerTimeoutMs })
      } finally {
        if (checkout.createdAt <= minutesAfter(at, -PENDING_PAYMENT_ATTENTION_HOURS * 60)) {
          await db.cartCheckout.updateMany({
            where: { id: checkout.id, status: 'PAYMENT_PENDING', needsAttentionAt: null, settledByHandAt: null },
            data: { needsAttentionAt: at, lastErrorCode: 'payment_overdue' satisfies CheckoutCode, attentionToldAt: null },
          })
        }
      }
      const after = await row(checkout.id)
      if (!after) return
      if (after.status !== 'PAYMENT_PENDING') result.pendingResolved++
      if (after.needsAttentionAt) result.flagged++
      else if (after.status === 'PAID') await complete(after.id, after.paymentProvider, at, claimed)
    })
  })

  // The money of a completed checkout that cannot be taken at all: its order is gone, or no reference was stored.
  await step('captures that cannot be made', async () => {
    const { count } = await db.cartCheckout.updateMany({
      where: {
        status: 'COMPLETED', captureState: 'pending', completedAt: { lte: settledBefore }, needsAttentionAt: null, settledByHandAt: null,
        OR: [{ salesOrderId: null }, { paymentReference: null }],
      },
      data: { needsAttentionAt: clock(), lastErrorCode: 'capture_not_possible' satisfies CheckoutCode, attentionToldAt: null },
    })
    result.flagged += count
  })

  // After the fifth try. By the count, so that a run that stopped between the count and the flag is made up for.
  const exhausted = { completeAttempts: { gte: RECOVERY_MAX_ATTEMPTS }, needsAttentionAt: null, settledByHandAt: null }
  await step('exhausted completions', async () => {
    const { count } = await db.cartCheckout.updateMany({ where: { status: 'PAID', ...exhausted }, data: { needsAttentionAt: clock(), attentionToldAt: null } })
    result.flagged += count
  })
  await step('exhausted captures', async () => {
    const uncaptured = { status: 'COMPLETED' as const, captureState: 'pending', ...exhausted }
    const notRecorded: CheckoutCode = 'capture_not_recorded'
    // The money taken and not written down keeps saying so.
    const kept = await db.cartCheckout.updateMany({ where: { ...uncaptured, lastErrorCode: notRecorded }, data: { needsAttentionAt: clock(), attentionToldAt: null } })
    const others = await db.cartCheckout.updateMany({
      where: uncaptured,
      data: { needsAttentionAt: clock(), lastErrorCode: 'capture_unanswered' satisfies CheckoutCode, attentionToldAt: null },
    })
    result.flagged += kept.count + others.count
  })

  // Last, so that a flag of this run is told in it. Something to tell and no active administrator: the run counts as failed, once.
  let nobody = false
  const noAdmin = () => {
    nobody = true
  }
  await step('notices of flagged checkouts', () => tellOfFlaggedCheckouts(clock(), limit, each, noAdmin))
  await step('notices of unknown payments', () => tellOfUnknownReferences(clock(), limit, each, noAdmin))
  if (nobody) {
    result.failed++
    console.error('[cart] recovery: nobody was told, there is no active administrator')
  }
  return result
}
