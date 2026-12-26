/**
 * THE DAILY COUNTERS OF THE CART ENGINE'S PROVIDER CALLS (Calcurates, Dutify), and the removal of the engine's old rows. Both are rows of the
 * settings table: the counter of one UTC day is the row of its prefix and the date.
 *
 * A call is counted BEFORE it is sent, so a failed call counts too. Counting of one prefix goes one at a time (advisory lock held to the end of
 * the transaction), so two callers at one below a budget cannot both go.
 *
 * The database client is loaded inside the functions: a connector whose tests pass their own counter must not load it.
 */

import type { Prisma } from '@/app/generated/prisma/client'

export const CART_ROWS = {
  shippingCalls: 'cart_shipping_calls:',
  dutyCalls: 'cart_duty_calls:',
  dutyLiveCalls: 'cart_duty_live_calls:',
  dutyCache: 'cart_duty_cache:',
} as const

export type CounterPrefix = typeof CART_ROWS.shippingCalls | typeof CART_ROWS.dutyCalls | typeof CART_ROWS.dutyLiveCalls

const KEPT_DAYS = 7
const KEPT_CACHE_DAYS = 2 // an answer is usable for one day
const dayOf = (date: Date): string => date.toISOString().slice(0, 10)
/** A count or a budget as stored: a whole number, else null. */
export const wholeNumber = (value: string): number | null => (/^\d{1,9}$/.test(value) ? Number(value) : null)

type SettingClient = Pick<Prisma.TransactionClient, 'setting'>

/**
 * Removes the engine's old rows: a counter more than 7 days old by the date in its name, a cached duty answer more than 2 days after it was
 * written (repeated in the delete, so that one written again in between stays). The prefixes are compared here, not only in the query: `_` in a
 * LIKE pattern matches any character.
 */
export async function pruneCartRows(client: SettingClient, now: Date): Promise<void> {
  const prefixes: string[] = Object.values(CART_ROWS)
  const daysAgo = (days: number) => new Date(now.getTime() - days * 86_400_000)
  const [oldestDay, cacheCutoff] = [dayOf(daysAgo(KEPT_DAYS)), daysAgo(KEPT_CACHE_DAYS)]
  const rows = await client.setting.findMany({ where: { OR: prefixes.map((startsWith) => ({ key: { startsWith } })) }, select: { key: true, updatedAt: true } })
  const counters: string[] = []
  const answers: string[] = []
  for (const { key, updatedAt } of rows) {
    const prefix = prefixes.find((candidate) => key.startsWith(candidate))
    if (prefix === undefined) continue
    if (prefix === CART_ROWS.dutyCache) { if (updatedAt < cacheCutoff) answers.push(key) }
    else if (key.slice(prefix.length) < oldestDay) counters.push(key)
  }
  if (counters.length + answers.length === 0) return
  await client.setting.deleteMany({ where: { OR: [{ key: { in: counters } }, { key: { in: answers }, updatedAt: { lt: cacheCutoff } }] } })
}

/** Runs `work` on the day's counter of `prefix`, one caller at a time. `lockTimeoutMs`: a caller with a time limit does not wait for the lock past it. */
async function onCounter<T>(
  prefix: CounterPrefix,
  now: Date,
  lockTimeoutMs: number | undefined,
  work: (tx: Prisma.TransactionClient, key: string, used: string | null) => Promise<T>,
): Promise<T> {
  const { db } = await import('@/lib/db')
  return db.$transaction(async (tx) => {
    if (lockTimeoutMs !== undefined) await tx.$executeRaw`SELECT set_config('lock_timeout', ${String(Math.max(1, Math.ceil(lockTimeoutMs)))}, true)`
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${prefix}))`
    const key = `${prefix}${dayOf(now)}`
    const row = await tx.setting.findUnique({ where: { key } })
    await pruneCartRows(tx, now)
    return work(tx, key, row?.value ?? null)
  })
}

const write = (tx: SettingClient, key: string, count: number) =>
  tx.setting.upsert({ where: { key }, create: { key, value: String(count) }, update: { value: String(count) } })

// A budget that is set but is not a whole number is 0; a counter that cannot be read is spent (null).
const budgetOf = (set: { value: string } | null, fallback: number) => (set ? wholeNumber(set.value) ?? 0 : fallback)
const usedOf = (stored: string | null) => (stored === null ? 0 : wholeNumber(stored))

/** What the day's budget still allows, as `takeBudgetedCall` reads budget and counter. Counts and writes nothing. */
export async function budgetedCallsLeft(
  client: SettingClient,
  { prefix, budgetSetting, defaultBudget, now }: { prefix: CounterPrefix; budgetSetting: string; defaultBudget: number; now: Date },
): Promise<{ left: number; budget: number }> {
  const budget = budgetOf(await client.setting.findUnique({ where: { key: budgetSetting } }), defaultBudget)
  const used = usedOf((await client.setting.findUnique({ where: { key: `${prefix}${dayOf(now)}` } }))?.value ?? null)
  return { left: used === null ? 0 : Math.max(0, budget - used), budget }
}

/**
 * Counts one call against the day's budget, or refuses it. A budget that is set but is not a whole number is 0; a counter that cannot be read is
 * spent.
 */
export async function takeBudgetedCall(
  { prefix, budgetSetting, defaultBudget, now = new Date(), lockTimeoutMs }:
  { prefix: CounterPrefix; budgetSetting: string; defaultBudget: number; now?: Date; lockTimeoutMs?: number },
): Promise<boolean> {
  return onCounter(prefix, now, lockTimeoutMs, async (tx, key, stored) => {
    const set = await tx.setting.findUnique({ where: { key: budgetSetting } })
    const budget = budgetOf(set, defaultBudget)
    const used = usedOf(stored)
    if (used === null || used >= budget) return false
    await write(tx, key, used + 1)
    return true
  })
}

/** Counts one call that no budget can stop, and returns the day's count with it. A counter that cannot be read starts again. */
export async function countCall({ prefix, now = new Date(), lockTimeoutMs }: { prefix: CounterPrefix; now?: Date; lockTimeoutMs?: number }): Promise<number> {
  return onCounter(prefix, now, lockTimeoutMs, async (tx, key, stored) => {
    const count = (wholeNumber(stored ?? '') ?? 0) + 1
    await write(tx, key, count)
    return count
  })
}
