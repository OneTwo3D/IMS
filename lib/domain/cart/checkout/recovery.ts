import type { CartCheckoutStatus, Prisma } from '@/app/generated/prisma/client'
import { db } from '@/lib/db'
import { lockCartForPayment } from '../basket/service'
import { paymentProviderById, type PaymentProvider } from '../providers/payment'
import { captureCheckoutPayment, completeCheckout, errorKind } from './complete'
import { deleteSpentHolds, endCheckout } from './holds'
import { resumePayment } from './pay'
import { tellOfFlaggedCheckouts, tellOfUnknownReferences } from './staff-notices'
import { RECOVERY_BACKOFF_MINUTES } from './support'

/**
 * THE RECOVERY OF INTERRUPTED CHECKOUTS (docs/cart-engine.md, "Recovery"): what a lost browser, a lost notification or a crash left half done. It
 * makes no state change of its own but the flag and the count: it calls `resumePayment`, `completeCheckout`, `captureCheckoutPayment` and
 * `endCheckout`, each of which judges the checkout again under its locks, so it may run beside itself and beside a shopper.
 *
 * A flagged checkout is staff's and is not tried. One they settled by hand (`settled_by_hand_at`) is left altogether. Each checkout is handled on its
 * own, the longest waiting first, at most `limit` of each kind.
 */

export const RECOVERY_MAX_ATTEMPTS = 5
export const PENDING_PAYMENT_ATTENTION_HOURS = 24
/** A checkout younger than this in its state is left to the call that is at work on it. */
const RECOVERY_MIN_AGE_MINUTES = 2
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

export type RecoveryOptions = { providerById?: (id: string | null) => PaymentProvider | null; providerTimeoutMs?: number }

const minutesAfter = (from: Date, minutes: number) => new Date(from.getTime() + minutes * 60_000)

type Taken = { id: string; status: CartCheckoutStatus; nextAttemptAt: Date | null }
/** Not staff's and not being waited for. */
const due = (now: Date) => ({ needsAttentionAt: null, settledByHandAt: null, OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: now } }] })
const LONGEST_WAITING: Prisma.CartCheckoutOrderByWithRelationInput[] = [{ nextAttemptAt: { sort: 'asc', nulls: 'first' } }, { createdAt: 'asc' }, { id: 'asc' }]

/** Takes a checkout for this run by compare-and-set. It also marks when it was last tried, which puts it behind the others. */
async function claim(row: Taken, now: Date): Promise<boolean> {
  const { count } = await db.cartCheckout.updateMany({
    where: { id: row.id, status: row.status, nextAttemptAt: row.nextAttemptAt, needsAttentionAt: null, settledByHandAt: null },
    data: { nextAttemptAt: minutesAfter(now, CLAIM_MINUTES) },
  })
  return count === 1
}

export async function recoverCheckouts(now: Date, limit = 50, options: RecoveryOptions = {}): Promise<RecoveryResult> {
  const result: RecoveryResult = { completed: 0, retried: 0, flagged: 0, expired: 0, pendingResolved: 0, failed: 0 }
  const providerById = options.providerById ?? paymentProviderById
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

  /** The order of a paid checkout. A failure is counted by `completeCheckout`; after the fifth the sweep below flags it. */
  const complete = async (id: string, paymentProvider: string | null) => {
    const done = await completeCheckout(id, now, { provider: providerById(paymentProvider), providerTimeoutMs: options.providerTimeoutMs })
    if (done.ok) {
      if (!done.replayed) result.completed++
      return
    }
    const after = await row(id)
    if (after?.needsAttentionAt) result.flagged++
    else if (after?.status === 'PAID' && after.completeAttempts < RECOVERY_MAX_ATTEMPTS) result.retried++
  }

  await step('spent holds', async () => {
    await deleteSpentHolds(now)
  })

  await step('passed checkouts', async () => {
    const passed = await db.cartCheckout.findMany({
      where: { status: 'STARTED', holdExpiresAt: { lte: now }, settledByHandAt: null },
      orderBy: [{ holdExpiresAt: 'asc' }, { id: 'asc' }],
      take: limit,
      select: { id: true, cartId: true },
    })
    await each(passed, async (checkout) => {
      const ended = await db.$transaction(async (tx) => {
        if (checkout.cartId !== null) await lockCartForPayment(tx, checkout.cartId)
        // Read again under the basket's lock: a start may have given it a new hold.
        const still = await tx.cartCheckout.count({ where: { id: checkout.id, status: 'STARTED', holdExpiresAt: { lte: now } } })
        return still === 1 && (await endCheckout(tx, checkout.id, ['STARTED'], 'EXPIRED'))
      })
      if (ended) result.expired++
    })
  })

  await step('pending payments', async () => {
    const pending = await db.cartCheckout.findMany({
      where: { status: 'PAYMENT_PENDING', updatedAt: { lte: settledBefore }, ...due(now) },
      orderBy: LONGEST_WAITING,
      take: limit,
    })
    await each(pending, async (checkout) => {
      if (!(await claim(checkout, now))) return
      try {
        // The provider that was asked, never the configured one. Where it is not there, only time passes.
        const provider = providerById(checkout.paymentProvider)
        if (provider) await resumePayment({ checkoutId: checkout.id, provider, now, providerTimeoutMs: options.providerTimeoutMs })
      } finally {
        if (checkout.createdAt <= minutesAfter(now, -PENDING_PAYMENT_ATTENTION_HOURS * 60)) {
          await db.cartCheckout.updateMany({
            where: { id: checkout.id, status: 'PAYMENT_PENDING', needsAttentionAt: null, settledByHandAt: null },
            data: { needsAttentionAt: now, lastErrorCode: 'payment_overdue', attentionToldAt: null },
          })
        }
      }
      const after = await row(checkout.id)
      if (!after) return
      if (after.status !== 'PAYMENT_PENDING') result.pendingResolved++
      if (after.needsAttentionAt) result.flagged++
      else if (after.status === 'PAID') await complete(after.id, after.paymentProvider)
    })
  })

  await step('paid checkouts', async () => {
    const paid = await db.cartCheckout.findMany({
      where: { status: 'PAID', paidAt: { lte: settledBefore }, completeAttempts: { lt: RECOVERY_MAX_ATTEMPTS }, ...due(now) },
      orderBy: LONGEST_WAITING,
      take: limit,
    })
    await each(paid, async (checkout) => {
      if (await claim(checkout, now)) await complete(checkout.id, checkout.paymentProvider)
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
    await each(uncaptured, async (checkout) => {
      if (!(await claim(checkout, now))) return
      /** Counted like a failed completion, so that a capture nobody answers ends with staff. */
      const count = async (reason: string) => {
        console.error(`[cart] checkout ${checkout.id}: capture not answered (${reason})`)
        const wait = RECOVERY_BACKOFF_MINUTES[Math.min(checkout.completeAttempts, RECOVERY_BACKOFF_MINUTES.length - 1)]!
        await db.cartCheckout.updateMany({
          where: { id: checkout.id, captureState: 'pending', completeAttempts: checkout.completeAttempts },
          data: { completeAttempts: { increment: 1 }, nextAttemptAt: minutesAfter(now, wait) },
        })
        if (checkout.completeAttempts + 1 < RECOVERY_MAX_ATTEMPTS) result.retried++
      }
      let outcome: Awaited<ReturnType<typeof captureCheckoutPayment>>
      try {
        outcome = await captureCheckoutPayment(checkout.id, now, { provider: providerById(checkout.paymentProvider), providerTimeoutMs: options.providerTimeoutMs })
      } catch (error) {
        await count('error')
        throw error
      }
      if (outcome.result === 'pending') return count(outcome.reason)
      if (outcome.result === 'captured') result.completed++
      if ((await row(checkout.id))?.needsAttentionAt) result.flagged++
    })
  })

  // After the fifth try. By the count, so that a run that stopped between the count and the flag is made up for.
  const exhausted = { completeAttempts: { gte: RECOVERY_MAX_ATTEMPTS }, needsAttentionAt: null, settledByHandAt: null }
  await step('exhausted completions', async () => {
    const { count } = await db.cartCheckout.updateMany({ where: { status: 'PAID', ...exhausted }, data: { needsAttentionAt: now, attentionToldAt: null } })
    result.flagged += count
  })
  await step('exhausted captures', async () => {
    const { count } = await db.cartCheckout.updateMany({
      where: { status: 'COMPLETED', captureState: 'pending', ...exhausted },
      data: { needsAttentionAt: now, lastErrorCode: 'capture_unanswered', attentionToldAt: null },
    })
    result.flagged += count
  })

  // Last, so that a flag of this run is told in it.
  await step('notices of flagged checkouts', () => tellOfFlaggedCheckouts(now, limit, each))
  await step('notices of unknown payments', () => tellOfUnknownReferences(now, limit, each))
  return result
}
