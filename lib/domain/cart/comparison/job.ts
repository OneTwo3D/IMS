import { acquirePinnedAdvisoryLockOrNull } from '@/lib/db/pinned-advisory-lock'
import { CART_COMPARISON_LOCK_KEY } from '@/lib/db/advisory-locks'
import { getSettingValue } from '@/lib/settings-store'
import { isCartComparisonEnabled } from '../settings'
import { comparisonLivePorts } from './live-ports'
import { runCartComparison, type ComparisonKind, type ComparisonSummary, type OrderSelection } from './run'

/** ONE comparison run, as the hourly job and `npm run cart:compare` start it: switches, then the lock, then the run. */

export const CART_COMPARISON_MAX_ORDERS_KEY = 'cart_comparison_max_orders_per_run'
export const DEFAULT_MAX_ORDERS = 25

/** The stored cap of a run; the default where nothing or no whole number is stored. The run itself holds it to 200. */
export async function storedMaxOrders(): Promise<number> {
  const stored = await getSettingValue(CART_COMPARISON_MAX_ORDERS_KEY)
  return stored !== null && /^\d{1,9}$/.test(stored) ? Number(stored) : DEFAULT_MAX_ORDERS
}

export type CartComparisonSkip = { skipped: 'switch_off' | 'already_running' }
export type CartComparisonJobResult = CartComparisonSkip | ComparisonSummary

export type CartComparisonRun = { kind: ComparisonKind; maxOrders?: number; selection?: OrderSelection }

/**
 * Runs `run` alone: with either switch off, or while another run holds the lock, no port is called. `run` is given `lockLost`: the lock ends
 * with its connection, and the run has to stop then.
 */
export async function underComparisonLock<T>(run: (lockLost: () => boolean) => Promise<T>): Promise<T | CartComparisonSkip> {
  if (!(await isCartComparisonEnabled())) return { skipped: 'switch_off' }
  const lock = await acquirePinnedAdvisoryLockOrNull(CART_COMPARISON_LOCK_KEY)
  if (!lock) return { skipped: 'already_running' }
  try {
    return await run(() => lock.lost)
  } finally {
    await lock.release()
  }
}

export async function runCartComparisonJob({ kind, maxOrders, selection }: CartComparisonRun): Promise<CartComparisonJobResult> {
  return underComparisonLock(async (lockLost) => runCartComparison(comparisonLivePorts(), { kind, maxOrders: maxOrders ?? (await storedMaxOrders()), now: new Date(), selection, lockLost }))
}
